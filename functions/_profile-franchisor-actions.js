import { buildUpdate, listingPatch } from "./_profile-listing-patch.js";
import { queueOwnerReview, REFUSED_ADDRESS_MESSAGE } from "./_profile-owner-review.js";
import { resolveWhatsappPair } from "./_phone-dial.js";
import { auditStatement, jsonResponse, normalizeWhatsapp, textOrNull } from "./_profile-utils.js";
import { manualLocationSummary, manualLocationWriteStatements } from "./_location-writes.js";
import { SITE_FRANCHISEE_ID, fanoutSiteRebuildStatements, getPublishedSiteIdsForFranchise, siteRebuildStatements } from "./_site-publish-queue.js";
import { ownableFranchiseSql } from "./_ownership.js";
import { activeActorStatements, ownedListingStatements, unreservedObjectStatements } from "./_active-actor.js";

export const OWNER_LISTING_EDIT_INTERVAL_HOURS = 6;
const OWNED_LISTING_QUERY_CHUNK_SIZE = 80;

export async function updateFranchisorProfile(db, actor, data) {
  const existing = await db
    .prepare("SELECT * FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();
  if (!existing) {
    return jsonResponse({ success: false, message: "Silakan lengkapi form data brand terlebih dahulu." }, { status: 404 });
  }

  const requestedFranchiseId = typeof data.franchise_id === "string" && data.franchise_id.trim() ? data.franchise_id.trim() : null;
  let ownerListing = null;
  if (requestedFranchiseId) {
    ownerListing = await db
      .prepare(
        `SELECT f.id, f.phone,
                lc.franchise_id AS lc_franchise_id, lc.company_name AS lc_company_name, lc.pic_name AS lc_pic_name,
                lc.email_contact AS lc_email_contact, lc.country_code AS lc_country_code, lc.whatsapp AS lc_whatsapp,
                lc.website_url AS lc_website_url, lc.instagram_url AS lc_instagram_url, lc.facebook_url AS lc_facebook_url,
                lc.tiktok_url AS lc_tiktok_url, lc.youtube_url AS lc_youtube_url, lc.linkedin_url AS lc_linkedin_url
         FROM franchises f
         JOIN franchise_site_publications p ON p.franchise_id = f.id
         LEFT JOIN listing_contacts lc ON lc.franchise_id = f.id AND lc.owner_user_id = f.owner_user_id
         WHERE f.id = ? AND f.owner_user_id = ?
           AND p.site_id = ? AND p.publication_status = 'published'
         LIMIT 1`,
      )
      .bind(requestedFranchiseId, actor.id, SITE_FRANCHISEE_ID)
      .first();
    if (!ownerListing) {
      return jsonResponse({ success: false, message: "Listing yang dipilih tidak ditemukan atau bukan milik akun ini." }, { status: 404 });
    }
  } else {
    const ownedPublished = await db
      .prepare(
        `SELECT f.id, f.phone,
                lc.franchise_id AS lc_franchise_id, lc.company_name AS lc_company_name, lc.pic_name AS lc_pic_name,
                lc.email_contact AS lc_email_contact, lc.country_code AS lc_country_code, lc.whatsapp AS lc_whatsapp,
                lc.website_url AS lc_website_url, lc.instagram_url AS lc_instagram_url, lc.facebook_url AS lc_facebook_url,
                lc.tiktok_url AS lc_tiktok_url, lc.youtube_url AS lc_youtube_url, lc.linkedin_url AS lc_linkedin_url
         FROM franchises f
         JOIN franchise_site_publications p ON p.franchise_id = f.id
         LEFT JOIN listing_contacts lc ON lc.franchise_id = f.id AND lc.owner_user_id = f.owner_user_id
         WHERE f.franchisor_profile_id = ? AND f.owner_user_id = ?
           AND p.site_id = ? AND p.publication_status = 'published'
         LIMIT 2`,
      )
      .bind(existing.id, actor.id, SITE_FRANCHISEE_ID)
      .all();
    const rows = ownedPublished.results || [];
    if (rows.length > 1) {
      return jsonResponse({ success: false, error: "FRANCHISE_SELECTION_REQUIRED", message: "Pilih brand yang ingin diperbarui kontaknya." }, { status: 400 });
    }
    ownerListing = rows[0] || null;
  }

  if (ownerListing) {
    const hasSnapshot = Boolean(ownerListing.lc_franchise_id);
    const baseline = {
      company_name: hasSnapshot ? ownerListing.lc_company_name : existing.company_name,
      country_code: hasSnapshot ? ownerListing.lc_country_code : existing.country_code,
      whatsapp: hasSnapshot ? ownerListing.lc_whatsapp : existing.whatsapp,
      website_url: hasSnapshot ? ownerListing.lc_website_url : existing.website_url,
      instagram_url: hasSnapshot ? ownerListing.lc_instagram_url : existing.instagram_url,
      facebook_url: hasSnapshot ? ownerListing.lc_facebook_url : existing.facebook_url,
      tiktok_url: hasSnapshot ? ownerListing.lc_tiktok_url : existing.tiktok_url,
      youtube_url: hasSnapshot ? ownerListing.lc_youtube_url : existing.youtube_url,
      linkedin_url: hasSnapshot ? ownerListing.lc_linkedin_url : existing.linkedin_url,
      nib_number: existing.nib_number,
      haki_status: existing.haki_status,
      haki_number: existing.haki_number,
    };
    const waInputChanged = data.whatsapp !== undefined && (baseline.whatsapp ?? null) !== (data.whatsapp ? textOrNull(data.whatsapp) : null);
    const ccInputChanged = data.country_code !== undefined && (baseline.country_code ?? null) !== textOrNull(data.country_code);
    let nextCountryCode = data.country_code !== undefined ? textOrNull(data.country_code) : (baseline.country_code ?? null);
    let nextWhatsapp = data.whatsapp !== undefined ? normalizeWhatsapp(data.whatsapp) : (baseline.whatsapp ?? null);
    if ((waInputChanged || ccInputChanged) && (data.whatsapp !== undefined ? textOrNull(data.whatsapp) : baseline.whatsapp)) {
      const rawWa = data.whatsapp !== undefined ? String(data.whatsapp || "") : String(baseline.whatsapp || "");
      const rawCc = data.country_code !== undefined ? String(data.country_code || "") : String(baseline.country_code || "");
      const resolved = resolveWhatsappPair(rawWa, rawCc);
      if (!resolved.ok) {
        return jsonResponse(
          { success: false, error: "VALIDATION_ERROR", field: resolved.field, message: resolved.message },
          { status: 400 },
        );
      }
      nextWhatsapp = resolved.whatsapp;
      nextCountryCode = resolved.country_code;
    }
    const proposed = {
      company_name: data.company_name !== undefined ? textOrNull(data.company_name) : (baseline.company_name ?? null),
      country_code: nextCountryCode,
      whatsapp: nextWhatsapp,
      website_url: data.website_url !== undefined ? textOrNull(data.website_url) : (baseline.website_url ?? null),
      instagram_url: data.instagram_url !== undefined ? textOrNull(data.instagram_url) : (baseline.instagram_url ?? null),
      facebook_url: data.facebook_url !== undefined ? textOrNull(data.facebook_url) : (baseline.facebook_url ?? null),
      tiktok_url: data.tiktok_url !== undefined ? textOrNull(data.tiktok_url) : (baseline.tiktok_url ?? null),
      youtube_url: data.youtube_url !== undefined ? textOrNull(data.youtube_url) : (baseline.youtube_url ?? null),
      linkedin_url: data.linkedin_url !== undefined ? textOrNull(data.linkedin_url) : (baseline.linkedin_url ?? null),
      nib_number: data.nib_number !== undefined ? textOrNull(data.nib_number) : (baseline.nib_number ?? null),
      haki_status: data.haki_status !== undefined ? textOrNull(data.haki_status) : (baseline.haki_status ?? null),
      haki_number: data.haki_number !== undefined ? textOrNull(data.haki_number) : (baseline.haki_number ?? null),
    };
    const changed = Object.fromEntries(Object.entries(proposed)
      .filter(([field, value]) => (baseline[field] ?? null) !== value)
      .map(([field, value]) => [`profile_${field}`, value]));
    if (Object.keys(changed).length) {
      if (!hasSnapshot) {
        const shared = await db.prepare(`SELECT COUNT(*) AS total FROM franchises
          WHERE franchisor_profile_id = ? AND owner_user_id IS NOT ?`)
          .bind(existing.id, actor.id).first();
        if (Number(shared?.total || 0) > 0) {
          return jsonResponse({ success: false, message: 'Profil ini terhubung dengan listing lain. Hubungi admin untuk memperbarui kontak.' }, { status: 409 });
        }
      }
      const current = Object.fromEntries(Object.keys(changed)
        .map((field) => [field, baseline[field.slice(8)] ?? null]));
      if (Object.prototype.hasOwnProperty.call(changed, 'profile_whatsapp') || Object.prototype.hasOwnProperty.call(changed, 'profile_country_code')) {
        current.profile_whatsapp = baseline.whatsapp ?? null;
        current.profile_country_code = baseline.country_code ?? null;
        changed.profile_whatsapp = nextWhatsapp;
        changed.profile_country_code = nextCountryCode;
      }
      const review = await queueOwnerReview(db, actor, ownerListing.id, changed, current, 'franchisor_profile');
      if (!review.pending) return jsonResponse({ success: false, message: review.refused ? review.message : 'Usulan sebelumnya baru saja diputuskan. Muat ulang dan ajukan ulang.' }, { status: 409 });
      return jsonResponse({ success: true, status: 'pending', message: review.existing
        ? 'Perubahan sebelumnya masih menunggu pemeriksaan admin.'
        : 'Perubahan kontak dan identitas diajukan untuk diperiksa admin. Data publik tetap seperti semula.' });
    }
    return jsonResponse({ success: true, profile: hasSnapshot ? { ...existing, ...baseline } : existing });
  }
  let draftCountryCode = textOrNull(data.country_code);
  let draftWhatsapp = normalizeWhatsapp(data.whatsapp);
  if (textOrNull(data.whatsapp)) {
    const resolved = resolveWhatsappPair(String(data.whatsapp || ""), String(data.country_code || ""));
    if (!resolved.ok) {
      return jsonResponse(
        { success: false, error: "VALIDATION_ERROR", field: resolved.field, message: resolved.message },
        { status: 400 },
      );
    }
    draftWhatsapp = resolved.whatsapp;
    draftCountryCode = resolved.country_code;
  }
  await db.batch([
    db
      .prepare(
        `UPDATE franchisor_profiles
            SET company_name = ?, country_code = ?, whatsapp = ?, website_url = ?, instagram_url = ?,
                facebook_url = ?, tiktok_url = ?, youtube_url = ?, linkedin_url = ?,
                nib_number = ?, haki_status = ?, haki_number = ?, updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ?`,
      )
      .bind(
        textOrNull(data.company_name),
        draftCountryCode,
        draftWhatsapp,
        textOrNull(data.website_url),
        textOrNull(data.instagram_url),
        textOrNull(data.facebook_url),
        textOrNull(data.tiktok_url),
        textOrNull(data.youtube_url),
        textOrNull(data.linkedin_url),
        textOrNull(data.nib_number),
        textOrNull(data.haki_status),
        textOrNull(data.haki_number),
        actor.id,
      ),
    auditStatement(db, "profile.franchisor.update", "franchisor_profiles", existing.id, { source: "profile" }, actor.id),
    ...activeActorStatements(db, actor.id),
  ]);

  return jsonResponse({ success: true, profile: await loadFranchisorProfile(db, actor.id) });
}

export async function updateOwnedListing(db, actor, data) {
  const franchisorProfile = await loadFranchisorProfile(db, actor.id);
  const listing = await db
    .prepare(
      `SELECT *
       FROM franchises f
       WHERE f.id = ?
         AND (f.owner_user_id = ? OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`,
    )
    .bind(data.franchise_id, actor.id, franchisorProfile?.id || null, franchisorProfile?.id || null)
    .first();

  if (!listing) {
    return jsonResponse({ success: false, message: "Listing tidak ditemukan atau bukan milik akun ini." }, { status: 404 });
  }

  const rate = await db
    .prepare(
      `SELECT MAX(created_at) AS last_edit_at, COUNT(*) AS edits
       FROM audit_events
       WHERE actor_user_id = ?
         AND action = 'profile.listing.update'
         AND entity_type = 'franchises'
         AND entity_id = ?
         AND created_at >= datetime('now', ?)`,
    )
    .bind(actor.id, listing.id, `-${OWNER_LISTING_EDIT_INTERVAL_HOURS} hours`)
    .first();

  if (Number(rate?.edits || 0) > 0) {
    return jsonResponse(
      {
        success: false,
        error: "LISTING_EDIT_RATE_LIMITED",
        message: `Listing hanya bisa diedit sekali setiap ${OWNER_LISTING_EDIT_INTERVAL_HOURS} jam. Silakan coba lagi nanti.`,
        last_owner_edit_at: rate.last_edit_at,
        edit_interval_hours: OWNER_LISTING_EDIT_INTERVAL_HOURS,
      },
      { status: 429 },
    );
  }

  const patch = listingPatch(data);
  if (!Object.keys(patch).length) {
    return jsonResponse({ success: false, message: "Tidak ada field listing yang berubah." }, { status: 400 });
  }

  const published = await db.prepare(`SELECT 1 AS published FROM franchise_site_publications
    WHERE franchise_id = ? AND site_id = ? AND publication_status = 'published' LIMIT 1`)
    .bind(listing.id, SITE_FRANCHISEE_ID).first();
  if (published) {
    if (listing.owner_user_id !== actor.id) return jsonResponse({ success: false, message: 'Listing ini bukan milik akun Anda.' }, { status: 403 });
    const review = await queueOwnerReview(db, actor, listing.id, patch, listing, 'json_diff');
    if (!review.pending) return jsonResponse({ success: false, message: review.refused ? review.message : 'Usulan sebelumnya baru saja diputuskan. Muat ulang dan ajukan ulang.' }, { status: 409 });
    return jsonResponse({ success: true, status: 'pending', message: review.existing
      ? 'Perubahan sebelumnya masih menunggu pemeriksaan admin.'
      : 'Perubahan diajukan untuk diperiksa admin. Listing publik tetap seperti semula.' });
  }  const update = buildUpdate("franchises", patch, "id");
  const objects = unreservedObjectStatements(db, Object.values(patch));
  const statements = [
    db.prepare(update.sql).bind(...update.values, listing.id),
    ...objects,
    auditStatement(db, "profile.listing.update", "franchises", listing.id, { source: "profile", fields: Object.keys(patch) }, actor.id),
    ...fanoutSiteRebuildStatements(db, await getPublishedSiteIdsForFranchise(db, listing.id, SITE_FRANCHISEE_ID), {
      franchiseId: listing.id,
      reason: "owner_listing_update",
      entityType: "franchises",
      entityId: listing.id,
      actorUserId: actor.id,
      source: "profile",
      metadata: {
        slug: listing.slug,
        brand_name: patch.brand_name || listing.brand_name,
        fields: Object.keys(patch),
      },
    }),
    ...activeActorStatements(db, actor.id),
    ...ownedListingStatements(db, listing.id, actor.id),
  ];

  try {
    await db.batch(statements);
  } catch (error) {
    if (!objects.length || !/review_commit_guards|CHECK constraint/.test(String(error?.message || error))) throw error;
    return jsonResponse({ success: false, message: REFUSED_ADDRESS_MESSAGE }, { status: 409 });
  }

  return jsonResponse({
    success: true,
    franchise: await loadOwnedListing(db, actor, listing.id, franchisorProfile?.id || null),
    edit_interval_hours: OWNER_LISTING_EDIT_INTERVAL_HOURS,
  });
}

export async function updateListingLocations(db, actor, data) {
  const franchisorProfile = await loadFranchisorProfile(db, actor.id);
  const listing = await loadOwnedListing(db, actor, data.franchise_id, franchisorProfile?.id || null);
  if (!listing) {
    return jsonResponse({ success: false, message: "Listing tidak ditemukan atau bukan milik akun ini." }, { status: 404 });
  }

  const { locations, statements } = manualLocationWriteStatements(db, listing.id, data.locations || []);

  statements.push(
    auditStatement(
      db,
      "profile.listing.locations.update",
      "franchise_locations",
      listing.id,
      { source: "profile", count: locations.length, locations: manualLocationSummary(locations) },
      actor.id,
    ),
    ...fanoutSiteRebuildStatements(db, await getPublishedSiteIdsForFranchise(db, listing.id, SITE_FRANCHISEE_ID), {
      franchiseId: listing.id,
      reason: "owner_listing_locations_update",
      entityType: "franchise_locations",
      entityId: listing.id,
      actorUserId: actor.id,
      source: "profile",
      metadata: {
        slug: listing.slug,
        brand_name: listing.brand_name,
        count: locations.length,
      },
    }),
    ...activeActorStatements(db, actor.id),
    ...ownedListingStatements(db, listing.id, actor.id),
  );

  await db.batch(statements);
  const locationMap = await loadOwnedStructuredLocations(db, [listing.id]);

  return jsonResponse({
    success: true,
    structured_locations: locationMap.get(listing.id) || [],
  });
}

export async function updateFranchiseLeadStatus(db, actor, data) {
  const lead = await db
    .prepare(
      `SELECT fl.id, fl.franchise_id, f.owner_user_id, f.franchisor_profile_id
       FROM franchise_leads fl
       INNER JOIN franchises f ON f.id = fl.franchise_id
       LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id
       WHERE fl.id = ?
         AND (f.owner_user_id = ? OR fp.user_id = ?)
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`,
    )
    .bind(data.lead_id, actor.id, actor.id)
    .first();

  if (!lead) {
    return jsonResponse({ success: false, message: "Lead tidak ditemukan atau bukan milik akun ini." }, { status: 404 });
  }

  await db.batch([
    db
      .prepare("UPDATE franchise_leads SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(data.status, lead.id),
    auditStatement(db, "profile.franchisor.lead_status", "franchise_leads", lead.id, { status: data.status, franchise_id: lead.franchise_id }, actor.id),
    ...activeActorStatements(db, actor.id),
    ...ownedListingStatements(db, lead.franchise_id, actor.id),
  ]);

  const franchisorProfile = await loadFranchisorProfile(db, actor.id);
  return jsonResponse({
    success: true,
    franchisor_leads: await loadFranchisorLeadInbox(db, actor.id, franchisorProfile?.id || null),
  });
}

export async function loadOwnedStructuredLocations(db, franchiseIds) {
  const ids = Array.from(new Set((franchiseIds || []).filter(Boolean)));
  if (!ids.length) return new Map();
  try {
    const locationRows = [];
    for (const chunk of chunkList(ids, OWNED_LISTING_QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => "?").join(",");
      const result = await db
        .prepare(
          `SELECT
            fl.id,
            fl.franchise_id,
            fl.location_text,
            fl.location_type,
            fl.source_field,
            fl.confidence_score,
            l.city,
            l.slug,
            l.province
           FROM franchise_locations fl
           LEFT JOIN locations l ON l.id = fl.location_id
           WHERE fl.franchise_id IN (${placeholders})
             AND COALESCE(l.city, fl.location_text) IS NOT NULL
           ORDER BY
             CASE fl.source_field WHEN 'owner_profile' THEN 0 ELSE 1 END,
             CASE fl.location_type WHEN 'head_office' THEN 0 WHEN 'origin' THEN 1 WHEN 'outlet' THEN 2 ELSE 3 END,
             COALESCE(l.city, fl.location_text) ASC`,
        )
        .bind(...chunk)
        .all();
      locationRows.push(...(result.results || []));
    }
    const byFranchise = new Map();
    for (const row of locationRows) {
      const rows = byFranchise.get(row.franchise_id) || [];
      rows.push({
        ...row,
        city: row.city || row.location_text || "",
        source_label: row.source_field === "owner_profile" ? "Diatur pemilik" : "Data awal",
      });
      byFranchise.set(row.franchise_id, rows);
    }
    return byFranchise;
  } catch (_error) {
    return new Map();
  }
}

export async function loadOwnedPublicationDistribution(db, franchiseIds) {
  const ids = Array.from(new Set((franchiseIds || []).filter(Boolean)));
  if (!ids.length) return new Map();
  try {
    const publicationRows = [];
    for (const chunk of chunkList(ids, OWNED_LISTING_QUERY_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => "?").join(",");
      const result = await db
        .prepare(
          `SELECT
            p.franchise_id,
            p.site_id,
            p.slug,
            p.canonical_url,
            p.publication_status,
            p.is_primary,
            p.updated_at,
            ns.domain,
            ns.name,
            ns.site_type
           FROM franchise_site_publications p
           LEFT JOIN network_sites ns ON ns.id = p.site_id
           WHERE p.franchise_id IN (${placeholders})
           ORDER BY p.is_primary DESC, ns.domain ASC`,
        )
        .bind(...chunk)
        .all();
      publicationRows.push(...(result.results || []));
    }
    const byFranchise = new Map();
    for (const row of publicationRows) {
      const rows = byFranchise.get(row.franchise_id) || [];
      rows.push(row);
      byFranchise.set(row.franchise_id, rows);
    }
    return byFranchise;
  } catch (_error) {
    return new Map();
  }
}

function chunkList(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export async function loadFranchisorLeadInbox(db, userId, franchisorProfileId) {
  const result = await db
    .prepare(
      `SELECT fl.id, fl.franchise_id, fl.franchisee_user_id, fl.name, fl.email, fl.country_code,
              fl.whatsapp, fl.city_origin, fl.budget_range, fl.message, fl.status,
              fl.created_at, fl.updated_at,
              f.brand_name, f.slug,
              p.canonical_url
       FROM franchise_leads fl
       INNER JOIN franchises f ON f.id = fl.franchise_id
       LEFT JOIN franchise_site_publications p
         ON p.franchise_id = f.id
        AND p.site_id = ?
       WHERE (f.owner_user_id = ?
          OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       ORDER BY fl.created_at DESC
       LIMIT 80`,
    )
    .bind(SITE_FRANCHISEE_ID, userId, franchisorProfileId || null, franchisorProfileId || null)
    .all();

  return result.results || [];
}

export async function loadFranchisorProfile(db, userId) {
  return await db
    .prepare(
      `SELECT id, user_id, company_name, pic_name, email_contact, country_code, whatsapp,
              website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url,
              nib_number, haki_status, haki_number, created_at, updated_at
       FROM franchisor_profiles
       WHERE user_id = ?
       LIMIT 1`,
    )
    .bind(userId)
    .first();
}

export async function loadOwnedListing(db, actor, franchiseId, franchisorProfileId) {
  return await db
    .prepare(
      `SELECT f.*, p.publication_status, p.canonical_url, p.last_synced_at
       FROM franchises f
       LEFT JOIN franchise_site_publications p
         ON p.franchise_id = f.id
        AND p.site_id = ?
       WHERE f.id = ?
         AND (f.owner_user_id = ? OR (? IS NOT NULL AND f.franchisor_profile_id = ?))
         AND ${ownableFranchiseSql("f")}
       LIMIT 1`,
    )
    .bind(SITE_FRANCHISEE_ID, franchiseId, actor.id, franchisorProfileId || null, franchisorProfileId || null)
    .first();
}
