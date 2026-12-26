import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import {
  PUBLIC_LISTING_PREDICATE,
  isPublicListingRow,
  isReservedListingSlug,
  isValidListingSlug,
} from "../src/lib/public-listing.js";

export const BUILD_SITE_ID = "site_franchisee_id";

export const BUILD_SQL = `SELECT f.id,f.brand_name,p.slug,f.category,f.subcategory,f.label,f.status,f.verification_tier,f.source_sheet,f.year_established,f.city_origin,f.brand_country,f.outlet_type,f.target_market,f.location_requirement,f.min_area_sqm,f.min_staff_count,f.setup_duration_days,f.rent_cost_text,f.contract_duration_months,f.fee_license_idr,f.fee_capex_idr,f.fee_construction_idr,f.working_capital_idr,f.additional_cost_notes,f.total_investment_idr,f.min_investment_idr,f.max_investment_idr,f.estimated_bep_months,f.estimated_bep_min_months,f.estimated_bep_max_months,f.omzet_monthly_idr,f.omzet_monthly_min_idr,f.omzet_monthly_max_idr,f.hpp_percent,f.net_profit_percent,f.net_profit_monthly_min_idr,f.net_profit_monthly_max_idr,f.royalty_percent,f.royalty_basis,f.royalty_period,f.short_desc,f.full_desc,f.support_system,f.phone,f.office_address,f.logo_url,f.cover_url,f.gallery_urls,f.video_url,f.proposal_url,f.outlets_location,(SELECT COALESCE(json_group_array(json_object('city',l.city,'slug',l.slug,'province',l.province,'location_type',fl.location_type,'location_text',fl.location_text,'source_field',fl.source_field,'confidence_score',fl.confidence_score)),'[]') FROM franchise_locations fl LEFT JOIN locations l ON l.id=fl.location_id WHERE fl.franchise_id=f.id AND l.city IS NOT NULL AND (fl.source_field='owner_profile' OR NOT EXISTS (SELECT 1 FROM franchise_locations manual WHERE manual.franchise_id=f.id AND manual.source_field='owner_profile'))) structured_locations,fp.company_name,fp.pic_name,fp.email_contact,fp.whatsapp,fp.website_url,fp.instagram_url,fp.facebook_url,fp.tiktok_url,fp.youtube_url,fp.linkedin_url,(SELECT package_name FROM franchise_packages pkg WHERE pkg.franchise_id=f.id AND pkg.is_active=1 ORDER BY pkg.display_order,pkg.created_at LIMIT 1) package_name,(SELECT price_idr FROM franchise_packages pkg WHERE pkg.franchise_id=f.id AND pkg.is_active=1 ORDER BY pkg.display_order,pkg.created_at LIMIT 1) package_price_idr,(SELECT min_capital_idr FROM franchise_packages pkg WHERE pkg.franchise_id=f.id AND pkg.is_active=1 ORDER BY pkg.display_order,pkg.created_at LIMIT 1) package_min_capital_idr,(SELECT max_capital_idr FROM franchise_packages pkg WHERE pkg.franchise_id=f.id AND pkg.is_active=1 ORDER BY pkg.display_order,pkg.created_at LIMIT 1) package_max_capital_idr,p.canonical_url,p.publication_status,p.is_primary,p.first_published_at,f.updated_at FROM franchises f JOIN franchise_site_publications p ON p.franchise_id=f.id LEFT JOIN franchisor_profiles fp ON fp.id=f.franchisor_profile_id WHERE p.site_id='${BUILD_SITE_ID}' AND ${PUBLIC_LISTING_PREDICATE} ORDER BY CASE f.verification_tier WHEN 'premium' THEN 4 WHEN 'verified' THEN 3 WHEN 'free' THEN 2 WHEN 'unclaimed' THEN 1 ELSE 0 END DESC,f.brand_name ASC;`;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertMeta(meta, label) {
  if (!isRecord(meta)) throw new Error(`${label}: D1 meta is missing`);
  if (meta.truncated === true) throw new Error(`${label}: D1 result is truncated`);
  if (!Number.isSafeInteger(meta.changes) || meta.changes < 0) throw new Error(`${label}: D1 meta.changes is missing or malformed`);
  if (!Number.isSafeInteger(meta.rows_read) || meta.rows_read < 0) throw new Error(`${label}: D1 meta.rows_read is missing or malformed`);
  return meta;
}

function validateEnvelope(envelope, label, seenMeta) {
  if (!isRecord(envelope)) throw new Error(`${label}: D1 statement envelope is invalid`);
  if (envelope.success !== true) throw new Error(`${label}: D1 statement did not succeed`);
  if (!Array.isArray(envelope.results)) throw new Error(`${label}: D1 statement results are missing`);
  const meta = assertMeta(envelope.meta, label);
  seenMeta.push(meta);
  return envelope.results;
}

export function validateD1HttpPayload(payload, transport = {}) {
  const label = "D1 HTTP query";
  if (transport.status !== 200 || transport.ok === false || transport.redirected === true) {
    throw new Error(`${label} failed: HTTP ${transport.status ?? "invalid"}`);
  }
  if (!isRecord(payload)) throw new Error(`${label}: response is not an object`);
  if (payload.success !== true) throw new Error(`${label}: response success is not true`);
  if (Array.isArray(payload.errors) && payload.errors.length > 0) throw new Error(`${label}: response reported errors`);
  if (!Array.isArray(payload.result) || payload.result.length !== 1) throw new Error(`${label}: response result shape is invalid`);
  const meta = [];
  const rawRows = validateEnvelope(payload.result[0], label, meta);
  const rows = z.array(D1FranchiseRowSchema).parse(rawRows);
  return validateRowsForBuild(rows, `${label} rows`);
}

export function validateD1WranglerOutput(output) {
  const label = "D1 wrangler query";
  if (typeof output !== "string" || !output.trim()) throw new Error(`${label}: output is empty`);
  let parsed = null;
  for (let start = 0; start < output.length && parsed === null; start += 1) {
    if (output[start] !== "[") continue;
    for (let end = output.length - 1; end > start; end -= 1) {
      if (output[end] !== "]") continue;
      try {
        const candidate = JSON.parse(output.slice(start, end + 1));
        if (Array.isArray(candidate) && candidate.some((item) => isRecord(item) && "results" in item)) {
          parsed = candidate;
          break;
        }
      } catch {
        // keep scanning for the JSON envelope
      }
    }
  }
  if (!parsed) throw new Error(`${label}: no JSON result envelope found`);
  const meta = [];
  const rawRows = [];
  for (const envelope of parsed) {
    if (!isRecord(envelope)) continue;
    if (!("results" in envelope)) continue;
    rawRows.push(...validateEnvelope(envelope, label, meta));
  }
  if (meta.length === 0) throw new Error(`${label}: no statement result metadata found`);
  const rows = z.array(D1FranchiseRowSchema).parse(rawRows);
  return validateRowsForBuild(rows, `${label} rows`);
}

export function validateRowsForBuild(rows, label = "build rows") {
  if (!Array.isArray(rows)) throw new Error(`${label}: rows are not an array`);
  const seen = new Set();
  for (const row of rows) {
    if (!isRecord(row)) throw new Error(`${label}: row is not an object`);
    if (row.publication_status !== "published") throw new Error(`${label}: non-public row reached the build: ${row.id}`);
    if (!isPublicListingRow(row)) throw new Error(`${label}: ineligible listing status reached the build: ${row.id}`);
    if (!isValidListingSlug(row.slug)) {
      if (isReservedListingSlug(row.slug)) throw new Error(`${label}: listing slug collides with a reserved route: ${row.slug}`);
      throw new Error(`${label}: invalid listing slug: ${row.slug}`);
    }
    if (seen.has(row.slug)) throw new Error(`${label}: duplicate listing route: ${row.slug}`);
    seen.add(row.slug);
  }
  return rows;
}

export function validateBuildOutputs(rows, detailHtmlBySlug, indexHtml) {
  const slugs = new Set(rows.map((row) => row.slug));
  if (detailHtmlBySlug.size !== slugs.size) throw new Error("build outputs do not cover every listing route once");
  for (const slug of slugs) {
    const html = detailHtmlBySlug.get(slug);
    if (typeof html !== "string" || html.length === 0) throw new Error(`missing detail output for ${slug}`);
    if (!html.includes(`slug=${slug}`)) throw new Error(`detail output marker mismatch for ${slug}`);
    if (rows.length > 0 && indexHtml && !indexHtml.includes(`/peluang-usaha/${slug}`)) {
      throw new Error(`directory index does not link to generated route ${slug}`);
    }
  }
  for (const key of detailHtmlBySlug.keys()) {
    if (!slugs.has(key)) throw new Error(`unexpected detail output route ${key}`);
  }
  return { routeCount: slugs.size };
}

export function stageAndPromote(rootDir, outputs, removals = [], options = {}) {
  const root = path.resolve(rootDir);
  const stagingDir = fs.mkdtempSync(path.join(root, ".d1-build-staging-"));
  const backupDir = fs.mkdtempSync(path.join(root, ".d1-build-backup-"));
  const actions = [];
  const removalActions = [];
  const resolveInside = (relativePath) => {
    if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath) || relativePath.includes("..")) {
      throw new Error(`output path escapes the build root: ${relativePath}`);
    }
    const absolute = path.resolve(root, relativePath);
    if (absolute !== root && !absolute.startsWith(root + path.sep)) {
      throw new Error(`output path escapes the build root: ${relativePath}`);
    }
    let current = root;
    for (const part of path.relative(root, absolute).split(path.sep)) {
      if (!part) continue;
      current = path.join(current, part);
      if (fs.existsSync(current)) {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error(`output path crosses a symlink or junction: ${relativePath}`);
      }
    }
    return absolute;
  };
  try {
    const stagedFiles = outputs.map((output, index) => {
      const target = resolveInside(output.path);
      const staged = path.join(stagingDir, `${String(index).padStart(5, "0")}`);
      fs.writeFileSync(staged, output.content, "utf8");
      const written = fs.readFileSync(staged, "utf8");
      if (written !== output.content) throw new Error(`staged output changed unexpectedly: ${output.path}`);
      return { target, staged, display: output.path };
    });
    let writeIndex = 0;
    for (const file of stagedFiles) {
      if (options.simulateFailureAt === `write:${writeIndex}`) throw new Error(`simulated promotion failure at ${file.display}`);
      fs.mkdirSync(path.dirname(file.target), { recursive: true });
      const existed = fs.existsSync(file.target);
      if (existed) {
        const backup = path.join(backupDir, `file-${String(writeIndex).padStart(5, "0")}`);
        fs.copyFileSync(file.target, backup);
        actions.push({ target: file.target, backup, existed: true });
      } else {
        actions.push({ target: file.target, backup: null, existed: false });
      }
      fs.copyFileSync(file.staged, file.target);
      writeIndex += 1;
    }
    let removalIndex = 0;
    for (const removal of removals) {
      const target = resolveInside(removal.path);
      if (!fs.existsSync(target)) continue;
      const content = fs.readFileSync(target, "utf8");
      if (removal.marker && !content.includes(removal.marker)) continue;
      if (options.simulateFailureAt === `remove:${removalIndex}`) throw new Error(`simulated removal failure at ${removal.path}`);
      const backup = path.join(backupDir, `remove-${String(removalIndex).padStart(5, "0")}`);
      fs.copyFileSync(target, backup);
      removalActions.push({ target, backup });
      fs.rmSync(target, { force: true });
      removalIndex += 1;
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    return { written: stagedFiles.length, removed: removalActions.length };
  } catch (error) {
    for (let index = removalActions.length - 1; index >= 0; index -= 1) {
      const action = removalActions[index];
      try { fs.copyFileSync(action.backup, action.target); } catch { /* best effort restore below */ }
    }
    for (let index = actions.length - 1; index >= 0; index -= 1) {
      const action = actions[index];
      try {
        if (action.existed && action.backup) fs.copyFileSync(action.backup, action.target);
        else if (!action.existed) fs.rmSync(action.target, { force: true });
      } catch { /* preserve the original failure */ }
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}
