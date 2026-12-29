import { auditStatement, randomId } from "./_profile-utils.js";
import { activeActorStatements, unreservedObjectStatements } from "./_active-actor.js";
import { SITE_FRANCHISEE_ID, siteRebuildStatements } from "./_site-publish-queue.js";
import {
  INVALID_WHATSAPP_PAIR_MESSAGE,
  decideListingPhoneSync,
  sqlCanonicalDialExpr,
  validateStoredWhatsappPair,
  whatsappDestinationCandidates,
} from "./_phone-dial.js";

export { INVALID_WHATSAPP_PAIR_MESSAGE };

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_error) {
    return {};
  }
}

export const OWNER_REVIEW_REASON = "Perubahan pemilik setelah listing diterbitkan";
export const REFUSED_ADDRESS_MESSAGE = "Salah satu alamat file tidak bisa dipakai lagi. Muat ulang, lalu pakai alamat lain atau unggah ulang.";

export async function queueOwnerReview(db, actor, franchiseId, changes, previous, fieldName) {
  const pending = await db.prepare(`SELECT id, old_value, suggested_value FROM listing_edit_suggestions
    WHERE franchise_id = ? AND suggested_by_user_id = ? AND field_name = ? AND status = 'pending' LIMIT 1`)
    .bind(franchiseId, actor.id, fieldName).first();
  const oldValues = Object.fromEntries(Object.keys(changes).map((field) => [field, previous[field] ?? null]));
  const suggestedValues = { ...changes };
  if (fieldName === 'franchisor_profile' && (hasOwn(changes, 'profile_whatsapp') || hasOwn(changes, 'profile_country_code'))) {
    oldValues.profile_whatsapp = previous.profile_whatsapp ?? null;
    oldValues.profile_country_code = previous.profile_country_code ?? null;
    if (!hasOwn(suggestedValues, 'profile_whatsapp')) {
      suggestedValues.profile_whatsapp = previous.profile_whatsapp ?? null;
    }
    if (!hasOwn(suggestedValues, 'profile_country_code')) {
      suggestedValues.profile_country_code = previous.profile_country_code ?? null;
    }
  }
  if (pending) return { pending: true, suggestion_id: pending.id, existing: true };
  const id = `suggestion_${randomId()}`;
  // Neither the proposal nor its old snapshot may attach an object that cleanup holds or has removed.
  const objects = unreservedObjectStatements(db, [...Object.values(oldValues), ...Object.values(suggestedValues)]);
  const statements = [
    db.prepare(`INSERT INTO listing_edit_suggestions
      (id, franchise_id, site_id, suggested_by_user_id, status, field_name, old_value, suggested_value, reason)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`)
      .bind(id, franchiseId, SITE_FRANCHISEE_ID, actor.id, fieldName,
        JSON.stringify(oldValues), JSON.stringify(suggestedValues), OWNER_REVIEW_REASON),
    auditStatement(db, 'profile.listing.review_requested', 'franchises', franchiseId,
      { suggestion_id: id, fields: Object.keys(suggestedValues), field_name: fieldName }, actor.id),
    ...objects,
    ...activeActorStatements(db, actor.id),
  ];
  try {
    await db.batch(statements);
  } catch (error) {
    if (!objects.length || !/review_commit_guards|CHECK constraint/.test(String(error?.message || error))) throw error;
    return { pending: false, refused: true, message: REFUSED_ADDRESS_MESSAGE };
  }
  return { pending: true, suggestion_id: id };
}
// Public brand identity/contact fields an owner may change only through admin review.
// Exported as an array so the dashboard action schema can build one exact allowlist
// from the same source instead of keeping a second hand-written list in step.
export const OWNER_PROFILE_FIELDS = [
  'company_name', 'country_code', 'whatsapp', 'website_url', 'instagram_url',
  'facebook_url', 'tiktok_url', 'youtube_url', 'linkedin_url', 'nib_number',
  'haki_status', 'haki_number', 'pic_name', 'email_contact',
];

const PROFILE_FIELDS = new Set(OWNER_PROFILE_FIELDS);

const CONTACT_SNAPSHOT_COLUMNS = new Set([
  'company_name', 'pic_name', 'email_contact', 'country_code', 'whatsapp', 'website_url',
  'instagram_url', 'facebook_url', 'tiktok_url', 'youtube_url', 'linkedin_url',
]);

export function resolveProposedOwnerPhonePair(oldValues, fullProposed) {
  const proposedHasWa = hasOwn(fullProposed, 'profile_whatsapp');
  const proposedHasCc = hasOwn(fullProposed, 'profile_country_code');
  if (!proposedHasWa && !proposedHasCc) {
    return {
      ok: true,
      hasPairInProposal: false,
      hasPairChange: false,
      changedMembers: [],
      whatsapp: null,
      country_code: null,
    };
  }
  if (!hasOwn(oldValues, 'profile_whatsapp') || !hasOwn(oldValues, 'profile_country_code')) {
    return { ok: false, stale: true };
  }
  const oldWa = oldValues.profile_whatsapp ?? null;
  const oldCc = oldValues.profile_country_code ?? null;
  const isCompleteProposal = proposedHasWa && proposedHasCc;
  const rawWa = proposedHasWa ? fullProposed.profile_whatsapp : oldWa;
  const rawCc = proposedHasCc ? fullProposed.profile_country_code : oldCc;
  if (rawWa !== null && typeof rawWa !== 'string') {
    return { ok: false, invalid: true, field: 'whatsapp', message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  if (rawCc !== null && typeof rawCc !== 'string') {
    return { ok: false, invalid: true, field: 'country_code', message: INVALID_WHATSAPP_PAIR_MESSAGE };
  }
  let intendedWa = null;
  let intendedCc = rawCc ?? null;
  if (rawWa === null || rawWa === '') {
    // Explicit removal is preserved separately from phone parsing.
    intendedWa = rawWa ?? null;
  } else if (isCompleteProposal) {
    // Complete normalized proposals use strict stored-pair validation and never
    // re-parse resolved digits through the national parser.
    const stored = validateStoredWhatsappPair({ country_code: rawCc, whatsapp: rawWa });
    if (stored.ok) {
      intendedWa = stored.whatsapp;
      intendedCc = stored.country_code;
    } else {
      const cand = whatsappDestinationCandidates(rawWa, String(rawCc || ''));
      if (!cand.ok) {
        return { ok: false, invalid: true, field: cand.field, message: cand.message };
      }
      if (cand.candidates.length !== 1) {
        return { ok: false, stale: true };
      }
      intendedWa = cand.candidates[0];
      intendedCc = cand.country_code;
    }
  } else {
    // Older partial proposals: reconstruct strictly from proposal + old values
    // and return stale if the destination is not unique.
    const cand = whatsappDestinationCandidates(rawWa, String(rawCc || ''));
    if (!cand.ok || cand.candidates.length !== 1) {
      return { ok: false, stale: true };
    }
    intendedWa = cand.candidates[0];
    intendedCc = cand.country_code;
  }
  const changedMembers = [];
  if (intendedWa !== oldWa) changedMembers.push('profile_whatsapp');
  if (intendedCc !== oldCc) changedMembers.push('profile_country_code');
  return {
    ok: true,
    hasPairInProposal: true,
    hasPairChange: changedMembers.length > 0,
    changedMembers,
    whatsapp: intendedWa,
    country_code: intendedCc,
  };
}

const PAIR_FIELDS = ['profile_country_code', 'profile_whatsapp'];

export function buildOwnerProfileApprovalPlan(oldValues, fullProposed, requestedFields = null) {
  const previous = parseJsonObject(oldValues);
  const proposed = parseJsonObject(fullProposed);
  const proposedKeys = Object.keys(proposed);
  const explicitSelection = Array.isArray(requestedFields);
  const requestedList = explicitSelection ? [...new Set(requestedFields)] : proposedKeys;
  if (explicitSelection && !requestedList.length) {
    return {
      ok: false,
      error: 'NO_FIELDS_SELECTED',
      status: 400,
      message: 'Pilih minimal satu field untuk disetujui.',
    };
  }
  const requestedSet = new Set(requestedList);
  const selectedProposedKeys = requestedList.filter((field) => hasOwn(proposed, field));
  if (!selectedProposedKeys.length) {
    return {
      ok: false,
      error: 'NO_VALID_FIELDS_SELECTED',
      status: 400,
      message: 'Field yang dipilih tidak ada di suggestion ini.',
    };
  }

  const requestedPairMembers = PAIR_FIELDS.filter((field) => requestedSet.has(field));
  let pairResolved = null;
  let applyPairChange = false;
  let approvedPairFields = [];
  if (requestedPairMembers.length > 0) {
    pairResolved = resolveProposedOwnerPhonePair(previous, proposed);
    if (!pairResolved.ok) {
      if (pairResolved.stale) {
        return {
          ok: false,
          stale: true,
          error: 'PROFILE_REVIEW_STALE',
          status: 409,
          message: 'Data pemilik sudah berubah. Tolak usulan lama dan minta pengajuan baru.',
        };
      }
      return {
        ok: false,
        invalid: true,
        field: pairResolved.field || 'whatsapp',
        error: 'VALIDATION_ERROR',
        status: 400,
        message: pairResolved.message || INVALID_WHATSAPP_PAIR_MESSAGE,
      };
    }
    if (!pairResolved.hasPairInProposal) {
      return {
        ok: false,
        stale: true,
        error: 'PROFILE_REVIEW_STALE',
        status: 409,
        message: 'Data pemilik sudah berubah. Tolak usulan lama dan minta pengajuan baru.',
      };
    }
    const omittedChanged = pairResolved.changedMembers.filter((field) => !requestedSet.has(field));
    if (omittedChanged.length > 0) {
      const selectedField = requestedPairMembers[0] === 'profile_whatsapp' ? 'whatsapp' : 'country_code';
      return {
        ok: false,
        invalid: true,
        field: selectedField,
        error: 'VALIDATION_ERROR',
        status: 400,
        message: INVALID_WHATSAPP_PAIR_MESSAGE,
      };
    }
    applyPairChange = pairResolved.hasPairChange;
    approvedPairFields = applyPairChange ? [...pairResolved.changedMembers] : [];
  }

  const nonPairApprovedFields = selectedProposedKeys.filter((field) => !PAIR_FIELDS.includes(field));
  const decisionFields = [
    ...nonPairApprovedFields,
    ...(applyPairChange
      ? approvedPairFields
      : (nonPairApprovedFields.length === 0 ? requestedPairMembers.filter((field) => hasOwn(proposed, field)) : [])),
  ];
  for (const field of decisionFields) {
    const column = field.startsWith('profile_') ? field.slice(8) : '';
    const value = proposed[field];
    if (!PROFILE_FIELDS.has(column) || (value !== null && typeof value !== 'string')) {
      throw new Error('Invalid franchisor profile review field');
    }
  }
  const decisionColumns = decisionFields.map((field) => field.slice(8));

  const writeMap = {};
  for (const field of nonPairApprovedFields) {
    writeMap[field.slice(8)] = proposed[field];
  }
  if (applyPairChange) {
    writeMap.country_code = pairResolved.country_code;
    writeMap.whatsapp = pairResolved.whatsapp;
  }
  const writeChanges = Object.entries(writeMap);
  const contactChanges = writeChanges.filter(([column]) => CONTACT_SNAPSHOT_COLUMNS.has(column));
  const sharedChanges = writeChanges.filter(([column]) => !CONTACT_SNAPSHOT_COLUMNS.has(column));
  const oldGuardCols = new Set(writeChanges.map(([column]) => column));
  if (applyPairChange) {
    oldGuardCols.add('country_code');
    oldGuardCols.add('whatsapp');
  }

  const decisionFieldSet = new Set(decisionFields);
  const unchangedCompanionPair = new Set(
    applyPairChange ? PAIR_FIELDS.filter((field) => !pairResolved.changedMembers.includes(field)) : [],
  );
  const skippedFields = proposedKeys.filter((field) => !decisionFieldSet.has(field) && !unchangedCompanionPair.has(field));

  return {
    ok: true,
    decisionFields,
    decisionColumns,
    skippedFields,
    applyPairChange,
    pairResolved,
    writeChanges,
    contactChanges,
    sharedChanges,
    oldGuardCols: [...oldGuardCols],
    expectedContact: Object.fromEntries(contactChanges),
    expectedShared: Object.fromEntries(sharedChanges),
    nextWhatsapp: applyPairChange ? pairResolved.whatsapp : null,
    nextCountryCode: applyPairChange ? pairResolved.country_code : null,
  };
}

export function validateSelectedProfilePairFields(oldValues, fullProposed, requestedFields) {
  if (!Array.isArray(requestedFields)) return { ok: true };
  const plan = buildOwnerProfileApprovalPlan(oldValues, fullProposed, requestedFields);
  if (!plan.ok) {
    if (plan.stale) return { ok: false, stale: true };
    if (plan.invalid) return { ok: false, invalid: true, field: plan.field, message: plan.message };
  }
  return { ok: true, resolved: plan.ok ? plan.pairResolved : null };
}

export async function prepareReviewedProfile(db, suggestion, selected, reviewerId, guard = null, precomputedPlan = null) {
  if (!precomputedPlan) {
    const rawEntries = Object.entries(selected || {});
    if (!rawEntries.length) throw new Error('Empty franchisor profile review');
    for (const [field, value] of rawEntries) {
      const column = field.startsWith('profile_') ? field.slice(8) : '';
      if (!PROFILE_FIELDS.has(column) || (value !== null && typeof value !== 'string')) {
        throw new Error('Invalid franchisor profile review field');
      }
    }
  }
  const oldValues = parseJsonObject(suggestion.old_value);
  const fullProposed = suggestion.suggested_value !== undefined ? parseJsonObject(suggestion.suggested_value) : parseJsonObject(selected);
  const plan = precomputedPlan || buildOwnerProfileApprovalPlan(oldValues, fullProposed, Object.keys(selected));
  if (!plan.ok) {
    if (plan.stale) return null;
    if (plan.invalid) return { invalid: true, field: plan.field, message: plan.message };
    throw new Error(plan.message || 'Invalid franchisor profile review');
  }

  const profile = await db.prepare(`SELECT fp.*, f.phone AS listing_phone FROM franchisor_profiles fp
    JOIN franchises f ON f.franchisor_profile_id = fp.id
    WHERE f.id = ? AND f.owner_user_id = ? LIMIT 1`)
    .bind(suggestion.franchise_id, suggestion.suggested_by_user_id).first();
  if (!profile) return null;
  const listingContact = await db.prepare(`SELECT * FROM listing_contacts
    WHERE franchise_id = ? AND owner_user_id = ? LIMIT 1`)
    .bind(suggestion.franchise_id, suggestion.suggested_by_user_id).first();
  const useListingContact = Boolean(listingContact);
  const contactBaseline = useListingContact ? listingContact : profile;
  const hasPairChange = plan.applyPairChange;
  const pairResolved = plan.pairResolved;

  if (hasPairChange) {
    if ((contactBaseline.whatsapp ?? null) !== (oldValues.profile_whatsapp ?? null)) return null;
    if ((contactBaseline.country_code ?? null) !== (oldValues.profile_country_code ?? null)) return null;
  }

  let phoneDecision = null;
  if (useListingContact && hasPairChange) {
    phoneDecision = decideListingPhoneSync(
      profile.listing_phone,
      { country_code: listingContact.country_code, whatsapp: listingContact.whatsapp },
      pairResolved.whatsapp,
      "owner",
    );
    if (phoneDecision.kind === 'unresolved') return null;
  }

  const changes = plan.writeChanges;
  const contactChanges = plan.contactChanges;
  const sharedChanges = plan.sharedChanges;

  if (useListingContact) {
    if (contactChanges.some(([column]) => (listingContact[column] ?? null) !== (oldValues[`profile_${column}`] ?? null))) return null;
    if (sharedChanges.some(([column]) => (profile[column] ?? null) !== (oldValues[`profile_${column}`] ?? null))) return null;
  } else {
    if (changes.some(([column]) => (profile[column] ?? null) !== (oldValues[`profile_${column}`] ?? null))) return null;
  }

  // Guard duplicate email/whatsapp against other accounts before approving.
  const emailChange = changes.find(([column]) => column === 'email_contact');
  const nextEmail = emailChange ? (emailChange[1] ? emailChange[1].trim().toLowerCase() : null) : null;
  const nextWaCanonical = hasPairChange && pairResolved?.whatsapp ? pairResolved.whatsapp : null;
  const fpDialExpr = sqlCanonicalDialExpr('fp.whatsapp', 'fp.country_code');
  const lcDialExpr = sqlCanonicalDialExpr('lc.whatsapp', 'lc.country_code');
  const fpConflictDialExpr = sqlCanonicalDialExpr('fp_c.whatsapp', 'fp_c.country_code');
  const lcConflictDialExpr = sqlCanonicalDialExpr('lc_c.whatsapp', 'lc_c.country_code');
  if (nextEmail || nextWaCanonical) {
    const conflictCheck = await db.prepare(`
      SELECT 1 AS hit FROM franchisor_profiles fp
       WHERE ((? IS NOT NULL AND LOWER(COALESCE(fp.email_contact, '')) = LOWER(?))
           OR (? IS NOT NULL AND (${fpDialExpr}) = ?))
         AND COALESCE(fp.user_id, '') <> COALESCE(?, '')
      UNION ALL
      SELECT 1 AS hit FROM listing_contacts lc
       WHERE ((? IS NOT NULL AND LOWER(COALESCE(lc.email_contact, '')) = LOWER(?))
           OR (? IS NOT NULL AND (${lcDialExpr}) = ?))
         AND COALESCE(lc.owner_user_id, '') <> COALESCE(?, '')
      LIMIT 1`)
      .bind(
        nextEmail, nextEmail, nextWaCanonical, nextWaCanonical, suggestion.suggested_by_user_id,
        nextEmail, nextEmail, nextWaCanonical, nextWaCanonical, suggestion.suggested_by_user_id,
      ).first();
    if (conflictCheck) return { conflict: true };
  }

  if (!useListingContact || sharedChanges.length > 0) {
    const allPublished = await db.prepare(`SELECT COUNT(*) AS total FROM franchises f
      JOIN franchise_site_publications p ON p.franchise_id = f.id
      WHERE f.franchisor_profile_id = ? AND p.publication_status = 'published'`)
      .bind(profile.id).first();
    const ownedPublished = await db.prepare(`SELECT COUNT(*) AS total FROM franchises f
      JOIN franchise_site_publications p ON p.franchise_id = f.id
      WHERE f.franchisor_profile_id = ? AND p.publication_status = 'published' AND f.owner_user_id = ?`)
      .bind(profile.id, suggestion.suggested_by_user_id).first();
    if (Number(allPublished?.total || 0) !== Number(ownedPublished?.total || 0)) return null;
  }

  const publications = useListingContact && sharedChanges.length === 0
    ? await db.prepare(`SELECT DISTINCT f.id AS franchise_id, p.site_id FROM franchises f
        JOIN franchise_site_publications p ON p.franchise_id = f.id
        WHERE f.id = ? AND f.owner_user_id = ? AND p.publication_status = 'published'`)
      .bind(suggestion.franchise_id, suggestion.suggested_by_user_id).all()
    : await db.prepare(`SELECT DISTINCT f.id AS franchise_id, p.site_id FROM franchises f
        JOIN franchise_site_publications p ON p.franchise_id = f.id
        WHERE f.franchisor_profile_id = ? AND f.owner_user_id = ?
          AND p.publication_status = 'published'`)
      .bind(profile.id, suggestion.suggested_by_user_id).all();
  if (!publications.results?.length) return null;

  const fields = plan.decisionColumns;
  const writeFields = changes.map(([column]) => column);
  const token = guard?.token || null;
  const wonSql = token ? `EXISTS (SELECT 1 FROM listing_edit_suggestions s WHERE s.id = ? AND s.status = 'approved' AND s.decision_token = ?)` : '1 = 1';
  const wonParams = token ? [suggestion.id, token] : [];
  const conflictGuardSql = (nextEmail || nextWaCanonical)
    ? `AND NOT EXISTS (SELECT 1 FROM franchisor_profiles fp_c WHERE ((? IS NOT NULL AND LOWER(COALESCE(fp_c.email_contact, '')) = LOWER(?)) OR (? IS NOT NULL AND (${fpConflictDialExpr}) = ?)) AND COALESCE(fp_c.user_id, '') <> COALESCE(?, ''))
       AND NOT EXISTS (SELECT 1 FROM listing_contacts lc_c WHERE ((? IS NOT NULL AND LOWER(COALESCE(lc_c.email_contact, '')) = LOWER(?)) OR (? IS NOT NULL AND (${lcConflictDialExpr}) = ?)) AND COALESCE(lc_c.owner_user_id, '') <> COALESCE(?, ''))`
    : '';
  const conflictGuardParams = (nextEmail || nextWaCanonical)
    ? [
      nextEmail, nextEmail, nextWaCanonical, nextWaCanonical, suggestion.suggested_by_user_id,
      nextEmail, nextEmail, nextWaCanonical, nextWaCanonical, suggestion.suggested_by_user_id,
    ]
    : [];

  const oldPairGuardCols = (list) => {
    const cols = new Set(list.map(([column]) => column));
    if (hasPairChange) {
      cols.add('whatsapp');
      cols.add('country_code');
    }
    return [...cols];
  };

  const statements = [];
  if (useListingContact) {
    if (sharedChanges.length) {
      const sharedFields = sharedChanges.map(([column]) => column);
      const oldSharedGuards = sharedChanges.map(([column]) => `${column} IS ?`).join(' AND ');
      const oldSharedValues = sharedChanges.map(([column]) => oldValues[`profile_${column}`] ?? null);
      statements.push(
        db.prepare(
          `UPDATE franchisor_profiles SET ${sharedFields.map((field) => `${field} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND ${oldSharedGuards} AND ${wonSql}`,
        ).bind(...sharedChanges.map(([, value]) => value), profile.id, ...oldSharedValues, ...wonParams),
      );
    }
    if (contactChanges.length) {
      const contactSet = contactChanges.map(([column]) => `${column} = ?`).join(', ');
      const guardedContactCols = oldPairGuardCols(contactChanges);
      const oldContactGuards = guardedContactCols.map((column) => `${column} IS ?`).join(' AND ');
      const oldContactValues = guardedContactCols.map((column) => oldValues[`profile_${column}`] ?? null);
      statements.push(
        db.prepare(
          `UPDATE listing_contacts SET ${contactSet}, updated_at = CURRENT_TIMESTAMP
           WHERE franchise_id = ? AND owner_user_id = ? AND ${oldContactGuards} AND ${wonSql} ${conflictGuardSql}`,
        ).bind(
          ...contactChanges.map(([, value]) => value),
          suggestion.franchise_id,
          suggestion.suggested_by_user_id,
          ...oldContactValues,
          ...wonParams,
          ...conflictGuardParams,
        ),
      );
    }
    // Apply secondary-phone decision computed once against the old listing pair (including NULL on removal).
    if (phoneDecision && phoneDecision.kind === 'copy' && phoneDecision.after !== phoneDecision.before) {
      statements.push(
        db.prepare(
          `UPDATE franchises SET phone = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND owner_user_id = ? AND phone IS ? AND ${wonSql}`,
        ).bind(phoneDecision.after, suggestion.franchise_id, suggestion.suggested_by_user_id, phoneDecision.before, ...wonParams),
      );
    }
  } else if (changes.length) {
    const guardedCols = oldPairGuardCols(changes);
    const oldFieldGuards = guardedCols.map((column) => `${column} IS ?`).join(' AND ');
    const oldFieldValues = guardedCols.map((column) => oldValues[`profile_${column}`] ?? null);
    const updateSql = token
      ? `UPDATE franchisor_profiles SET ${writeFields.map((field) => `${field} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND ${oldFieldGuards} AND ${wonSql} ${conflictGuardSql}`
      : `UPDATE franchisor_profiles SET ${writeFields.map((field) => `${field} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`;
    const updateBind = token
      ? [...changes.map(([, value]) => value), profile.id, ...oldFieldValues, ...wonParams, ...conflictGuardParams]
      : [...changes.map(([, value]) => value), profile.id];
    statements.push(db.prepare(updateSql).bind(...updateBind));
  }

  if (token) {
    statements.push(
      db
        .prepare(
          `INSERT INTO audit_events (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
           SELECT ?, ?, 'site_franchisee_id', 'dashboard.profile.review_applied', 'franchisor_profiles', ?, ?
           WHERE ${wonSql}`,
        )
        .bind(`audit_${randomId()}`, reviewerId || null, profile.id, JSON.stringify({ suggestion_id: suggestion.id, franchise_id: suggestion.franchise_id, mode: useListingContact ? 'listing_contacts' : 'franchisor_profiles', fields, decision_token: token }), ...wonParams),
    );
  } else {
    statements.push(
      auditStatement(db, 'dashboard.profile.review_applied', 'franchisor_profiles', profile.id,
        { suggestion_id: suggestion.id, franchise_id: suggestion.franchise_id, mode: useListingContact ? 'listing_contacts' : 'franchisor_profiles', fields }, reviewerId),
    );
  }
  for (const pub of publications.results) {
    statements.push(...siteRebuildStatements(db, {
      siteId: pub.site_id, franchiseId: pub.franchise_id, reason: 'franchisor_contact_review_approved',
      entityType: 'listing_edit_suggestions', entityId: suggestion.id, actorUserId: reviewerId,
      source: 'dashboard', metadata: { fields },
      guardSql: token ? wonSql : undefined,
      guardParams: token ? wonParams : undefined,
    }));
  }
  return { statements, hasListingContact: useListingContact, phoneDecision };
}
export async function reviewedProfileStatements(db, suggestion, selected, reviewerId, guard = null, precomputedPlan = null) {
  const prepared = await prepareReviewedProfile(db, suggestion, selected, reviewerId, guard, precomputedPlan);
  if (!prepared || prepared.invalid || prepared.conflict) return prepared;
  return prepared.statements;
}