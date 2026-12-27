import { createHash } from "node:crypto";
import { createRealSchemaDb, makeD1, seedUser } from "./db-fixtures";

export { createRealSchemaDb, makeD1, seedUser };

export function fakeD1Fetch(db: any, extra?: (url: string, init: any) => Promise<Response | null> | Response | null) {
  return async (url: any, init: any = {}): Promise<Response> => {
    const textUrl = String(url);
    if (textUrl.startsWith("https://api.cloudflare.com/")) {
      const body = JSON.parse(String(init.body || "{}"));
      const sql = String(body.sql || "");
      const params = Array.isArray(body.params) ? body.params : [];
      const select = /^\s*(select|with)\b/i.test(sql);
      const stmt = db.prepare(sql);
      let rows: any[] = [];
      let changes = 0;
      if (select) rows = stmt.all(...params);
      else changes = Number(stmt.run(...params).changes || 0);
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows, meta: { changes } }] }), { status: 200 });
    }
    if (extra) {
      const result = await extra(textUrl, init);
      if (result) return result;
    }
    throw new Error(`unexpected fetch ${textUrl.slice(0, 120)}`);
  };
}

export function sha256Hex(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function count(db: any, sql: string, ...params: unknown[]) {
  return Number(db.prepare(sql).get(...params)?.n || 0);
}

export function detailRow(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    id: "f-base",
    brand_name: "Kopi Uji",
    slug: "kopi-uji",
    category: "Makanan & Minuman",
    subcategory: null,
    label: null,
    status: "free",
    verification_tier: "free",
    source_sheet: "FRANCHISOR",
    year_established: 2020,
    city_origin: "Bandung",
    brand_country: "Indonesia",
    outlet_type: "Booth",
    target_market: "Indonesia",
    location_requirement: null,
    min_area_sqm: null,
    min_staff_count: null,
    setup_duration_days: null,
    rent_cost_text: null,
    contract_duration_months: null,
    fee_license_idr: 5000000,
    fee_capex_idr: null,
    fee_construction_idr: null,
    working_capital_idr: null,
    additional_cost_notes: null,
    total_investment_idr: 10000000,
    min_investment_idr: 10000000,
    max_investment_idr: null,
    estimated_bep_months: 12,
    estimated_bep_min_months: null,
    estimated_bep_max_months: null,
    omzet_monthly_idr: null,
    omzet_monthly_min_idr: null,
    omzet_monthly_max_idr: null,
    hpp_percent: null,
    net_profit_percent: null,
    net_profit_monthly_min_idr: null,
    net_profit_monthly_max_idr: null,
    royalty_percent: null,
    royalty_basis: null,
    royalty_period: null,
    short_desc: "Deskripsi singkat kedai kopi.",
    full_desc: "Deskripsi lengkap kedai kopi untuk pengujian.",
    support_system: null,
    phone: "08123456789",
    office_address: null,
    outlets_location: null,
    structured_locations: "[]",
    logo_url: "https://example.test/logo.png",
    cover_url: null,
    gallery_urls: null,
    video_url: null,
    proposal_url: null,
    company_name: "PT Uji",
    pic_name: "PIC Uji",
    email_contact: "kopi@example.test",
    whatsapp: "628123456789",
    website_url: null,
    instagram_url: null,
    facebook_url: null,
    tiktok_url: null,
    youtube_url: null,
    linkedin_url: null,
    package_name: null,
    package_price_idr: null,
    package_min_capital_idr: null,
    package_max_capital_idr: null,
    canonical_url: "https://franchisee.id/peluang-usaha/kopi-uji",
    publication_status: "published",
    is_primary: 1,
    first_published_at: "2026-12-26 10:00:00",
    updated_at: "2026-12-26 10:00:00",
    listing_declared: 0,
    stpw_number: null,
  };
  return { ...base, ...overrides };
}
