import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { capitalIndexCopy, capitalLandingCopy, getCapitalRouteEntries, getCapitalSummaries, getComparableCapital, capitalSlugFromValue } from "./franchise-capital";
import { canonicalCategoryHref, categorySlug, getCategoryRouteEntries, getCategorySummaries } from "./franchise-category";
import { canonicalCategoryLabel } from "../shared/franchise-category-route.mjs";
import { generateDirectoryControls } from "./franchise-directory-controls";
import { getFranchiseCategoryContent } from "./franchise-category-content";
import { applyDirectoryMeta, prepareDirectoryTemplate, renderCategoryEditorialContent } from "./franchise-directory-document";
import type { CategoryRouteEntry, DirectoryPageOptions } from "./franchise-directory-types";
import { cityIndexCopy, cityLandingCopy, citySlugs, getCityRouteEntries, getCitySummaries, type CityRouteEntry } from "./franchise-city";
import { generateContactBlock, replaceLegacyFloatingContacts } from "./franchise-contact";
import { countryDisplay, normalizeCountryName } from "./country-metadata";
import { generateDetailQuickFacts } from "./franchise-detail-summary";
import { generateDetailTabEntries, renderDetailTabsShell } from "./franchise-detail-tabs";
import { generateCssPlaceholder, injectDetailAssets, injectDirectoryAssets } from "./franchise-static-assets";
import { generatePremiumLeadPanel } from "./franchise-premium-detail";
import { compareFranchises, getAlphabeticalRows, getPopularRows, getRecommendedRows, scorePopularity, scoreRecommendation } from "./franchise-ranking";
import {
  applyCanonicalLegacyLinks,
  escapeAttr,
  escapeHtml,
  formatRupiah,
  getThumb,
  normalizeBrandName,
  normalizeCompanyName,
  normalizeDescriptionText,
  normalizeGeneratedHtml,
  normalizeText,
  normalizeUrl,
  slugify,
  truncate,
} from "./franchise-text";
import { D1FranchiseRowSchema } from "./shared-schemas";
import { escapeScriptJson, isPublicListingRow, isValidListingSlug } from "./public-listing.js";
import { listingDescriptionForDisplay, listingDisclosure, listingOptionalFieldForDisplay, renderDisclosureList } from "./listing-disclosure";
import { listingProjectionDigest } from "./listing-build-projection.mjs";
import { renderRemovedListingPage, resolveRemovedListingStubSlugs } from "./listing-removed-stub.mjs";
import { buyerTipHtml, escapeHtml as escapeRuleHtml, listingReportActionsHtml } from "./listing-rules.js";
export { slugify } from "./franchise-text";
export { renderRemovedListingPage };
export { getAlphabeticalRows, getCapitalRouteEntries, getCategoryRouteEntries, getCityRouteEntries, getPopularRows, getRecommendedRows };
export type { CategoryRouteEntry, DirectoryPageOptions } from "./franchise-directory-types";

const ROOT_DIR = resolve(process.cwd());
const DETAIL_TEMPLATE_PATH = join(ROOT_DIR, "templates", "detail-franchise-tpl.html");
const LISTING_TEMPLATE_PATH = join(ROOT_DIR, "templates", "peluang-usaha-tpl.html");
const STATIC_DATA_PATH = join(ROOT_DIR, "json", "d1-franchise-static-data.json");
const REMOVED_SLUGS_PATH = join(ROOT_DIR, "json", "d1-removed-listing-slugs.json");
const GENERATED_MARKER = "<!-- astro-generated:d1-franchisee.id";
const SITE_FALLBACK_IMAGE = "/wp-content/uploads/2025/09/franchise.id-favicon-logo.png";

export const FranchiseStaticRowSchema = D1FranchiseRowSchema;

export type FranchiseStaticRow = z.infer<typeof FranchiseStaticRowSchema>;

export function loadFranchiseStaticRows() {
  const parsed = JSON.parse(readFileSync(STATIC_DATA_PATH, "utf8"));
  const rows = z.array(FranchiseStaticRowSchema).parse(parsed);
  // Defense in depth: only public, eligible rows with non-reserved slugs become routes.
  return rows.filter((row) => isPublicListingRow(row as unknown as Record<string, unknown>) && isValidListingSlug(row.slug));
}

export function loadRemovedListingSlugs(): string[] {
  if (!existsSync(REMOVED_SLUGS_PATH)) {
    throw new Error("removed listing slug list is missing; run the D1 page build before Astro");
  }
  const parsed = JSON.parse(readFileSync(REMOVED_SLUGS_PATH, "utf8"));
  return z.array(z.string()).parse(parsed);
}

export type ListingDetailRouteProps =
  | { kind: "listing"; row: FranchiseStaticRow }
  | { kind: "stub" };

export type ListingDetailRoute = {
  params: { slug: string };
  props: ListingDetailRouteProps;
};

export function buildListingDetailRoutes(rows: FranchiseStaticRow[], removedSlugs: string[]): ListingDetailRoute[] {
  const stubSlugs = resolveRemovedListingStubSlugs(removedSlugs, rows.map((row) => row.slug));
  return [
    ...rows.map((row) => ({
      params: { slug: row.slug },
      props: { kind: "listing" as const, row },
    })),
    ...stubSlugs.map((slug) => ({
      params: { slug },
      props: { kind: "stub" as const },
    })),
  ];
}

export function loadListingDetailRoutes(): ListingDetailRoute[] {
  return buildListingDetailRoutes(loadFranchiseStaticRows(), loadRemovedListingSlugs());
}

export function renderListingPage(rows: FranchiseStaticRow[], options?: DirectoryPageOptions) {
  const pageOptions = options || {
    title: "Cari Franchise dan Peluang Usaha",
    description: `Temukan dan bandingkan ${rows.length} peluang franchise berdasarkan kategori, modal, status, dan kebutuhan operasional Anda.`,
    canonicalPath: "/peluang-usaha/",
  };
  const template = prepareDirectoryTemplate(readFileSync(LISTING_TEMPLATE_PATH, "utf8"));
  const sortedRows = pageOptions.rows || [...rows].sort(compareFranchises);
  const cards = sortedRows.map((row, index) => generateCard(row, index + 1)).join("");
  const html = template
    .replace("<!-- DYNAMIC_FRANCHISE_LISTING -->", cards)
    .replace(
      '<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">',
      `${generateDirectoryControls(rows, pageOptions)}<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">`,
    )
    .replace("<!-- end Post Grid -->", `<!-- end Post Grid -->${generateDirectoryIntro(pageOptions)}${generateFranchisorDirectoryCta()}`);
  return normalizeGeneratedHtml(
    applySiteBranding(injectDirectoryAssets(applyCanonicalLegacyLinks(applyDirectoryMeta(html, pageOptions, sortedRows)))),
  );
}

export function renderCategoryIndexPage(rows: FranchiseStaticRow[]) {
  const template = prepareDirectoryTemplate(readFileSync(LISTING_TEMPLATE_PATH, "utf8"));
  const summaries = getCategorySummaries(rows);
  const cards = summaries.map((summary, index) => generateCategoryCard(summary, index + 1)).join("");
  const html = template
    .replace("<!-- DYNAMIC_FRANCHISE_LISTING -->", cards)
    .replace(
      '<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">',
      `<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">`,
    )
    .replace(
      "<!-- end Post Grid -->",
      `<!-- end Post Grid -->${generateDirectoryIntro({
        title: "Kategori Franchise",
        description: "Jelajahi peluang franchise berdasarkan kategori bisnis, mulai dari makanan minuman, pendidikan, jasa, retail, otomotif, hingga kesehatan.",
        canonicalPath: "/peluang-usaha/kategori/",
        introHtml: "<p>Pilih kategori bisnis untuk melihat listing yang lebih relevan dengan minat, pengalaman, dan target lokasi Anda.</p>",
      })}${generateFranchisorDirectoryCta()}`,
    );
  return normalizeGeneratedHtml(
    applySiteBranding(injectDirectoryAssets(
      applyCanonicalLegacyLinks(applyDirectoryMeta(html, {
        title: "Kategori Franchise",
        description: "Jelajahi peluang franchise berdasarkan kategori bisnis, mulai dari makanan minuman, pendidikan, jasa, retail, otomotif, hingga kesehatan.",
        canonicalPath: "/peluang-usaha/kategori/",
      }, [])),
    )),
  );
}

export function renderCategoryLandingPage(entry: CategoryRouteEntry, allRows: FranchiseStaticRow[]) {
  const content = getFranchiseCategoryContent(entry.slug, entry.label, entry.rows.length);
  return renderListingPage(allRows, {
    title: content.seoTitle,
    description: content.metaDescription,
    canonicalPath: entry.canonicalPath,
    rows: entry.rows,
    introHtml: renderCategoryEditorialContent(content),
    subheading: content.subheading,
    indexable: entry.indexable,
  });
}

export function renderCapitalIndexPage(rows: FranchiseStaticRow[]) {
  const template = prepareDirectoryTemplate(readFileSync(LISTING_TEMPLATE_PATH, "utf8"));
  const cards = getCapitalSummaries(rows).map((summary, index) => generateCapitalCard(summary, index + 1)).join("");
  const html = template
    .replace("<!-- DYNAMIC_FRANCHISE_LISTING -->", cards)
    .replace(
      '<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">',
      `<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">`,
    )
    .replace(
      "<!-- end Post Grid -->",
      `<!-- end Post Grid -->${generateDirectoryIntro({
        title: "Franchise Berdasarkan Modal",
        description: "Pilih peluang franchise berdasarkan kisaran modal investasi agar pencarian lebih sesuai budget.",
        canonicalPath: "/peluang-usaha/modal/",
        introHtml: capitalIndexCopy(rows),
      })}${generateFranchisorDirectoryCta()}`,
    );
  return normalizeGeneratedHtml(
    applySiteBranding(injectDirectoryAssets(
      applyCanonicalLegacyLinks(applyDirectoryMeta(html, {
        title: "Franchise Berdasarkan Modal",
        description: "Pilih peluang franchise berdasarkan kisaran modal investasi agar pencarian lebih sesuai budget.",
        canonicalPath: "/peluang-usaha/modal/",
      }, [])),
    )),
  );
}

export function renderCapitalLandingPage(entry: ReturnType<typeof getCapitalRouteEntries>[number], allRows: FranchiseStaticRow[]) {
  return renderListingPage(allRows, {
    title: entry.label,
    description: entry.description,
    canonicalPath: entry.canonicalPath,
    rows: entry.rows,
    introHtml: capitalLandingCopy(entry),
  });
}

export function renderCityIndexPage(rows: FranchiseStaticRow[]) {
  const template = prepareDirectoryTemplate(readFileSync(LISTING_TEMPLATE_PATH, "utf8"));
  const cards = getCitySummaries(rows).map((summary, index) => generateCityCard(summary, index + 1)).join("");
  const html = template
    .replace("<!-- DYNAMIC_FRANCHISE_LISTING -->", cards)
    .replace(
      '<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">',
      `<div class="uc_post_grid_style_one " id="uc_post_grid_elementor_d0f4a5f">`,
    )
    .replace(
      "<!-- end Post Grid -->",
      `<!-- end Post Grid -->${generateDirectoryIntro({
        title: "Franchise Berdasarkan Kota",
        description: "Temukan peluang franchise berdasarkan data kota, kantor, outlet, atau ekspansi yang tersedia di listing.",
        canonicalPath: "/peluang-usaha/kota/",
        introHtml: cityIndexCopy(rows),
      })}${generateFranchisorDirectoryCta()}`,
    );
  return normalizeGeneratedHtml(
    applySiteBranding(injectDirectoryAssets(
      applyCanonicalLegacyLinks(applyDirectoryMeta(html, {
        title: "Franchise Berdasarkan Kota",
        description: "Temukan peluang franchise berdasarkan data kota, kantor, outlet, atau ekspansi yang tersedia di listing.",
        canonicalPath: "/peluang-usaha/kota/",
      }, [])),
    )),
  );
}

export function renderCityLandingPage(entry: CityRouteEntry, allRows: FranchiseStaticRow[]) {
  return renderListingPage(allRows, {
    title: `Peluang Franchise di ${entry.label}`,
    description: `Cari peluang franchise di ${entry.label}. Bandingkan modal, kategori, BEP, dan detail brand sebelum menghubungi franchisor.`,
    canonicalPath: entry.canonicalPath,
    rows: entry.rows,
    introHtml: cityLandingCopy(entry),
  });
}

export function renderDetailPage(row: FranchiseStaticRow) {
  const template = readFileSync(DETAIL_TEMPLATE_PATH, "utf8");
  const tier = normalizeText(row.verification_tier || row.status).toLowerCase();
  const isUnclaimed = tier === "unclaimed";
  const brandName = normalizeBrandName(row.brand_name);
  const category = canonicalCategoryLabel(normalizeText(row.category)) || "Bisnis Umum";
  const disclosure = listingDisclosure(row);
  const offerLabel = disclosure.offer_type === "waralaba" ? "Waralaba" : "Kemitraan / peluang usaha";
  const description = normalizeDescriptionText(
    listingDescriptionForDisplay(row, row.full_desc || row.short_desc, brandName),
    brandName,
  ) || `${offerLabel} ${brandName}.`;
  const logoUrl = normalizeUrl(row.logo_url);
  const heroImage = normalizeUrl(row.cover_url || row.logo_url);
  const ogImage = logoUrl || heroImage || SITE_FALLBACK_IMAGE;
  const minimumModal = formatRupiah(
    row.total_investment_idr || row.min_investment_idr || row.package_price_idr || row.package_min_capital_idr,
  );
  const seoTitle = `${offerLabel} ${brandName}: Modal ${minimumModal} - ${category}`;
  const seoDescription = truncate(
    `Lihat ${offerLabel} ${brandName} kategori ${category}, estimasi modal ${minimumModal}, label yang dinyatakan franchisor dan yang belum diverifikasi, serta kontak di Franchisee.id.`,
    155,
  );

  const replacements: Record<string, string> = {
    "{BRAND_NAME}": escapeHtml(brandName),
    "{SLUG}": escapeAttr(row.slug),
    "{CATEGORY}": escapeHtml(category),
    "{CATEGORY-SLUG}": escapeAttr(slugify(category)),
    "{COMPANY_NAME}": escapeHtml(normalizeCompanyName(row.company_name) || "Hubungi Admin"),
    "{MINIMUM_MODAL}": escapeHtml(minimumModal),
    "{FRANCHISE_FEE}": escapeHtml(formatRupiah(row.fee_license_idr)),
    "{ROYALTY_FEE}": escapeHtml(row.royalty_percent ? `${row.royalty_percent}%` : "Tanya Admin"),
    "{YEAR_ESTABLISHED}": escapeHtml(row.year_established ? String(row.year_established) : "-"),
    "{OUTLETS_NUMBER}": escapeHtml(listingOptionalFieldForDisplay(row, row.outlets_location) || "-"),
    "{BEP_PERIOD}": escapeHtml(row.estimated_bep_months ? `${row.estimated_bep_months} bulan` : "Tanya Admin"),
    "{ADVERTISING_FEE}": "Tanya Admin",
    "{INTERNATIONAL_FACTS}": generateInternationalFacts(row),
    "{LONG_DESCRIPTION}": escapeHtml(description),
    "{LOGO_URL}": escapeAttr(logoUrl),
    "{HERO_IMAGE}": escapeAttr(heroImage),
    "{OG_IMAGE}": escapeAttr(ogImage),
    "{SEO_TITLE}": escapeHtml(seoTitle),
    "{SEO_DESCRIPTION}": escapeHtml(seoDescription),
    "{VERIFIED_ICON}": "",
    "{TITLE_ACTIONS}": "",
    "{INFO_SECTION_ACTIONS}": generateDetailTitleActions(row),
    "{DETAIL_QUICK_FACTS}": generateDetailQuickFacts(row, tier),
    "{DETAIL_INFO_PANEL}": "",
    "{JSON_LD}": generateJsonLd(row, description, logoUrl, ogImage),
    "{BREADCRUMBS}": generateBreadcrumbs(row),
    "{CLAIM_STICKY_BAR}": isUnclaimed ? generateStickyBar(row) : "",
    "{DYNAMIC_TABS_CONTENT}": generateTabs(row, description, isUnclaimed, { logoUrl, category, minimumModal }),
  };

  let html = template.replace(
    "<!-- DYNAMIC_DISCLAIMER_BOX -->",
    `${isUnclaimed ? generateDisclaimer(row) : ""}${generateListingNotice(row)}`,
  );
  for (const [key, value] of Object.entries(replacements)) {
    html = html.split(key).join(value);
  }

  html = stripLegacyDetailTabComment(html);
  html = applyDetailEnhancements(html, row, { logoUrl, heroImage });
  html = applySiteBranding(html);

  const contentDigest = listingProjectionDigest(row);
  return normalizeGeneratedHtml(`${GENERATED_MARKER}:v1 slug=${escapeAttr(row.slug)} franchise_id=${escapeAttr(row.id)} content_digest=${contentDigest} -->\n${html}`);
}

function generateCard(row: FranchiseStaticRow, index: number) {
  const tier = normalizeText(row.verification_tier || row.status).toUpperCase() || "UNCLAIMED";
  const brandName = normalizeBrandName(row.brand_name);
  const category = canonicalCategoryLabel(normalizeText(row.category)) || "Bisnis Umum";
  const link = `/peluang-usaha/${row.slug}`;
  const imageUrl = getThumb(row.cover_url || row.logo_url);
  const imageBlock = imageUrl
    ? `<img loading="lazy" src="${escapeAttr(imageUrl)}" alt="${escapeAttr(brandName)}" width="300" height="150">`
    : generateCssPlaceholder(brandName, "franchise-css-placeholder");
  const modalSort = getComparableCapital(row);
  const modal = formatRupiah(modalSort);
  const disclosure = listingDisclosure(row);
  const cardOfferLabel = disclosure.offer_type === "waralaba" ? "Waralaba" : "Kemitraan / peluang usaha";
  const desc = truncate(normalizeDescriptionText(
    listingDescriptionForDisplay(row, row.short_desc || row.full_desc, brandName),
    brandName,
  ) || `${cardOfferLabel} ${brandName}.`, 90);
  const badge = generateStatusBadge(tier);
  const factChips = generateFactChips(row, modal);
  const categorySlugValue = categorySlug(row);
  const statusKey = tier.toLowerCase();
  const modalRange = capitalSlugFromValue(modalSort);

  return `
  <div id="uc_post_grid_elementor_d0f4a5f_item${index}" class="uc_post_grid_style_one_item ue_post_grid_item ue-item ${escapeAttr(statusKey)}-tier" data-franchise-card data-franchise-id="${escapeAttr(row.id)}" data-content-digest="${listingProjectionDigest(row)}" data-brand="${escapeAttr(brandName.toLowerCase())}" data-category="${escapeAttr(category.toLowerCase())}" data-category-raw="${escapeAttr(normalizeText(row.category).toLowerCase())}" data-category-slug="${escapeAttr(categorySlugValue)}" data-city-slugs="${escapeAttr(citySlugs(row).join(" "))}" data-modal-range="${escapeAttr(modalRange)}" data-status="${escapeAttr(statusKey)}" data-modal="${escapeAttr(modalSort)}" data-recommendation-score="${escapeAttr(scoreRecommendation(row))}" data-popularity-score="${escapeAttr(scorePopularity(row))}" data-index="${escapeAttr(index)}">
        <a class="uc_post_grid_style_one_image" href="${escapeAttr(link)}">
            <div class="uc_post_image">
                ${imageBlock}
                <div class="uc_post_image_overlay"></div>
            </div>
        </a>
        <div class="uc_content">
            <div class="uc_content_inner">
                <div class="uc_content-info-wrapper">
                    <div class="uc_post_title">
                        <a href="${escapeAttr(link)}" class="ue_p_title franchise-card-title">
                            ${escapeHtml(brandName)}
                        </a>
                    </div>
                    <div class="ue-meta-data">
                        <span class="ue-grid-item-category">
                            <a href="${escapeAttr(canonicalCategoryHref(category))}">${escapeHtml(category)}</a>
                        </span>
                        ${factChips}
                    </div>
                    <div class="franchise-card-status">${badge}</div>
                    ${renderDisclosureList(row, { compact: true })}
                    <div class="uc_post_text">${escapeHtml(desc)}</div>
                    ${buyerTipHtml()}
                    ${listingReportActionsHtml(row.slug)}
                </div>
                <div class="uc_post_button">
                    <a class="uc_more_btn" href="${escapeAttr(link)}">
                        <div class="uc_btn_inner"><div class="uc_btn_txt"><i class="fas fa-arrow-right" aria-hidden="true" style="margin-right: 5px;"></i>Lihat detail</div></div>
                    </a>
                    <span class="franchise-card-tools">
                        ${generateSaveOpportunityButton(row, "card")}
                        ${generateCompareButton(row, "card")}
                    </span>
                </div>
            </div>
        </div>
    </div>`;
}

function generateCompareButton(row: FranchiseStaticRow, variant: "card" | "detail" = "detail") {
  const brandName = normalizeBrandName(row.brand_name);
  const className = variant === "card" ? "fr-compare-button fr-compare-button--card" : "fr-compare-button fr-compare-button--detail";
  return `
    <span class="fr-compare-wrap fr-compare-wrap--${escapeAttr(variant)}">
      <button class="${className}" type="button" data-compare-franchise="${escapeAttr(row.id)}" data-compare-brand="${escapeAttr(brandName)}" aria-label="Bandingkan ${escapeAttr(brandName)}" data-fr-tooltip="Tambah ke perbandingan">
        <i class="fas fa-balance-scale" aria-hidden="true"></i><span>Bandingkan</span>
      </button>
    </span>`;
}

function generateCategoryCard(summary: { label: string; slug: string; count: number }, index: number) {
  const href = canonicalCategoryHref(summary.slug);
  return `
    <div id="uc_post_grid_elementor_d0f4a5f_item${index}" class="uc_post_grid_style_one_item ue_post_grid_item ue-item category-directory-card">
        <a class="uc_post_grid_style_one_image" href="${escapeAttr(href)}">
            <div class="uc_post_image">
                ${generateCssPlaceholder(summary.label, "franchise-css-placeholder category-css-placeholder")}
                <div class="uc_post_image_overlay"></div>
            </div>
        </a>
        <div class="uc_content">
            <div class="uc_content_inner">
                <div class="uc_content-info-wrapper">
                    <div class="uc_post_title">
                        <a href="${escapeAttr(href)}" class="ue_p_title">${escapeHtml(summary.label)}</a>
                    </div>
                    <div class="ue-meta-data">
                        <span class="ue-grid-item-category">
                            <a href="${escapeAttr(href)}">${escapeHtml(summary.count)} franchise</a>
                        </span>
                    </div>
                    <div class="uc_post_text">Lihat peluang franchise kategori ${escapeHtml(summary.label)}.</div>
                </div>
                <div class="uc_post_button">
                    <a class="uc_more_btn" href="${escapeAttr(href)}">
                        <div class="uc_btn_inner"><div class="uc_btn_txt">Lihat Kategori</div></div>
                    </a>
                </div>
            </div>
        </div>
    </div>`;
}

function generateCapitalCard(summary: { label: string; shortLabel: string; count: number; canonicalPath: string }, index: number) {
  return `
    <div id="uc_post_grid_elementor_d0f4a5f_item${index}" class="uc_post_grid_style_one_item ue_post_grid_item ue-item category-directory-card">
        <a class="uc_post_grid_style_one_image" href="${escapeAttr(summary.canonicalPath)}">
            <div class="uc_post_image">
                ${generateCssPlaceholder(summary.shortLabel, "franchise-css-placeholder category-css-placeholder")}
                <div class="uc_post_image_overlay"></div>
            </div>
        </a>
        <div class="uc_content">
            <div class="uc_content_inner">
                <div class="uc_content-info-wrapper">
                    <div class="uc_post_title">
                        <a href="${escapeAttr(summary.canonicalPath)}" class="ue_p_title">${escapeHtml(summary.label)}</a>
                    </div>
                    <div class="ue-meta-data">
                        <span class="ue-grid-item-category">
                            <a href="${escapeAttr(summary.canonicalPath)}">${escapeHtml(summary.count)} franchise</a>
                        </span>
                    </div>
                    <div class="uc_post_text">Lihat peluang franchise dengan kisaran modal ${escapeHtml(summary.shortLabel)}.</div>
                </div>
                <div class="uc_post_button">
                    <a class="uc_more_btn" href="${escapeAttr(summary.canonicalPath)}">
                        <div class="uc_btn_inner"><div class="uc_btn_txt">Lihat Modal</div></div>
                    </a>
                </div>
            </div>
        </div>
    </div>`;
}

function generateCityCard(summary: { label: string; count: number; canonicalPath: string }, index: number) {
  return `
    <div id="uc_post_grid_elementor_d0f4a5f_item${index}" class="uc_post_grid_style_one_item ue_post_grid_item ue-item category-directory-card">
        <a class="uc_post_grid_style_one_image" href="${escapeAttr(summary.canonicalPath)}">
            <div class="uc_post_image">
                ${generateCssPlaceholder(summary.label, "franchise-css-placeholder category-css-placeholder")}
                <div class="uc_post_image_overlay"></div>
            </div>
        </a>
        <div class="uc_content">
            <div class="uc_content_inner">
                <div class="uc_content-info-wrapper">
                    <div class="uc_post_title">
                        <a href="${escapeAttr(summary.canonicalPath)}" class="ue_p_title">Franchise di ${escapeHtml(summary.label)}</a>
                    </div>
                    <div class="ue-meta-data">
                        <span class="ue-grid-item-category">
                            <a href="${escapeAttr(summary.canonicalPath)}">${escapeHtml(summary.count)} franchise</a>
                        </span>
                    </div>
                    <div class="uc_post_text">Lihat brand dengan data lokasi atau outlet terkait ${escapeHtml(summary.label)}.</div>
                </div>
                <div class="uc_post_button">
                    <a class="uc_more_btn" href="${escapeAttr(summary.canonicalPath)}">
                        <div class="uc_btn_inner"><div class="uc_btn_txt">Lihat Kota</div></div>
                    </a>
                </div>
            </div>
        </div>
    </div>`;
}

function generateDirectoryIntro(options?: DirectoryPageOptions) {
  if (!options?.introHtml) return "";
  return `<section class="franchise-directory-intro" aria-label="Panduan direktori">${options.introHtml}</section>`;
}

function generateFranchisorDirectoryCta() {
  return `
    <section class="fr-owner-cta fr-owner-cta--directory" aria-label="Untuk pemilik brand franchise">
      <div class="fr-owner-cta__content">
        <span class="fr-owner-cta__eyebrow">Untuk pemilik brand</span>
        <h2>Punya peluang usaha franchise? Tampilkan brand franchise Anda gratis di Franchisee.id.</h2>
        <p>Lengkapi profil brand agar calon mitra dapat memahami penawaran, modal, dukungan, dan cara menghubungi tim Anda.</p>
      </div>
      <div class="fr-owner-cta__actions">
        <a class="fr-owner-cta__primary" href="/login/?mode=register&amp;role=franchisor&amp;next=%2Fdaftar%2F%3Frole%3Dfranchisor%26continue%3D1">Tampilkan Brand Gratis</a>
        <a class="fr-owner-cta__secondary" href="/premium/">Pelajari Premium</a>
      </div>
    </section>`;
}

function generateFranchisorDetailCta() {
  return `
            <section class="fr-owner-cta fr-owner-cta--detail" aria-label="Untuk pemilik brand franchise">
              <div class="fr-owner-cta__content">
                <span class="fr-owner-cta__eyebrow">Untuk pemilik brand</span>
                <h2>Ingin brand Anda lebih mudah dipercaya calon mitra?</h2>
                <p>Mulai dengan halaman brand gratis. Saat sudah siap menerima lebih banyak perhatian, aktifkan Premium agar langkah berikutnya lebih jelas bagi calon mitra.</p>
              </div>
              <div class="fr-owner-cta__actions">
                <a class="fr-owner-cta__primary" href="/login/?mode=register&amp;role=franchisor&amp;next=%2Fdaftar%2F%3Frole%3Dfranchisor%26continue%3D1">Mulai Gratis</a>
                <a class="fr-owner-cta__secondary" href="/premium/">Lihat Premium</a>
              </div>
            </section>`;
}

function generateSaveOpportunityButton(row: FranchiseStaticRow, variant: "card" | "detail" = "detail") {
  const wrapClass = variant === "card" ? "fr-save-opportunity-wrap fr-save-opportunity-wrap--card" : "fr-save-opportunity-wrap fr-save-opportunity-wrap--detail";
  const buttonClass =
    variant === "card"
      ? "fr-save-opportunity-button fr-save-opportunity-button--card"
      : "fr-save-opportunity-button fr-save-opportunity-button--detail";
  const labelClass = variant === "card" ? "fr-save-opportunity-label fr-save-opportunity-label--hidden" : "fr-save-opportunity-label";
  return `
    <span class="${wrapClass}" data-save-franchise-wrap>
      <button class="${buttonClass}" type="button" data-save-franchise="${escapeAttr(row.id)}" data-saved="false" aria-label="Simpan peluang" data-fr-tooltip="Simpan peluang">
        <i class="fas fa-bookmark" aria-hidden="true"></i><span class="${labelClass}">Simpan</span>
      </button>
    </span>`;
}

function generateStatusBadge(tier: string) {
  if (tier === "PREMIUM") {
    return `<span class="listing-placement-label franchise-status-premium">Premium · penempatan berbayar</span>`;
  }
  if (tier === "UNCLAIMED") {
    return `<span class="franchise-status-badge franchise-status-unclaimed" aria-label="Halaman Belum Dikelola"><i class="fas fa-store-slash" aria-hidden="true"></i> Halaman belum dikelola</span>`;
  }
  return "";
}

function generateListingNotice(row: FranchiseStaticRow) {
  return `<section class="listing-notice" aria-label="Informasi dan label penawaran">
    ${renderDisclosureList(row)}
    ${buyerTipHtml()}
    ${listingReportActionsHtml(row.slug)}
  </section>`;
}

function generateFactChips(row: FranchiseStaticRow, modal: string) {
  const origin = nonIndonesiaCountryDisplay(row.brand_country);
  const target = origin ? marketDisplay(row.target_market || "Indonesia") : "";
  const chips = [
    { label: "Modal", value: modal, icon: "fa-wallet", tip: "Perkiraan modal investasi awal franchise" },
    row.estimated_bep_months ? { label: "BEP", value: `${row.estimated_bep_months} bln`, icon: "fa-calculator", tip: "Estimasi Break Even Point (Balik Modal)" } : null,
    row.year_established ? { label: "Berdiri", value: String(row.year_established), icon: "fa-calendar-alt", tip: "Tahun brand mulai didirikan" } : null,
    origin ? { label: "Asal", value: origin, icon: "fa-globe-asia", tip: "Negara asal prinsipal brand" } : null,
    target ? { label: "Target", value: target, icon: "fa-bullseye", tip: "Target wilayah ekspansi pasar" } : null,
  ].filter(Boolean) as { label: string; value: string; icon: string; tip: string }[];

  return `<span class="franchise-card-facts">${chips
    .map(
      (chip) =>
        `<span class="franchise-fact-chip" data-fr-tooltip="${escapeAttr(chip.tip)}"><i class="fas ${escapeAttr(chip.icon)}" aria-hidden="true"></i><span>${escapeHtml(chip.label)}</span><strong>${escapeHtml(chip.value)}</strong></span>`,
    )
    .join("")}</span>`;
}

function generateDetailTitleActions(row: FranchiseStaticRow) {
  return `
            <div class="franchise-detail-actions" aria-label="Aksi cepat">
                ${generateSaveOpportunityButton(row)}
                ${generateCompareButton(row)}
            </div>`;
}

function generateInternationalFacts(row: FranchiseStaticRow) {
  const origin = nonIndonesiaCountryDisplay(row.brand_country);
  if (!origin) return "";

  const target = marketDisplay(row.target_market || "Indonesia");
  const facts = [
    ["Asal Brand", origin],
    target ? ["Target Pasar", target] : null,
  ].filter(Boolean) as [string, string][];

  return facts
    .map(
      ([label, value]) => `
                                                            <div class="elementor-element elementor-widget elementor-widget-icon-box" data-element_type="widget" data-widget_type="icon-box.default">
																<div class="elementor-widget-container">
																	<div class="elementor-icon-box-wrapper">
																		<div class="elementor-icon-box-content">
																			<h6 class="elementor-icon-box-title"><span>${escapeHtml(label)}</span></h6>
																			<p class="elementor-icon-box-description">${escapeHtml(value)}</p>
																		</div>
																	</div>
																</div>
															</div>`,
    )
    .join("");
}

function nonIndonesiaCountryDisplay(value: unknown) {
  const country = normalizeCountryName(value);
  if (!country || country === "Indonesia") return "";
  return countryDisplay(country);
}

function marketDisplay(value: unknown) {
  const country = normalizeCountryName(value);
  return country ? countryDisplay(country) : normalizeText(value);
}

function generateJsonLd(row: FranchiseStaticRow, description: string, logoUrl: string, imageUrl: string) {
  const disclosure = listingDisclosure(row);
  const brand = {
    "@context": "https://schema.org",
    "@type": "Brand",
    name: normalizeBrandName(row.brand_name),
    description,
    url: `https://franchisee.id/peluang-usaha/${row.slug}`,
    category: disclosure.jsonld_category,
  };
  if (logoUrl) Object.assign(brand, { logo: logoUrl, image: imageUrl });
  return `<script type="application/ld+json">${escapeScriptJson(brand)}</script>`;
}

function generateBreadcrumbs(row: FranchiseStaticRow) {
  const category = canonicalCategoryLabel(normalizeText(row.category)) || "Bisnis";
  const brandName = normalizeBrandName(row.brand_name);
  return `
    <nav class="ast-breadcrumbs" aria-label="Breadcrumbs">
        <div class="ast-breadcrumbs-wrapper">
            <span class="trail-browse">Anda di sini:</span>
            <ul class="trail-items">
                <li class="trail-item"><a href="/">Home</a></li>
                <li class="trail-item"><a href="/peluang-usaha">Peluang Usaha</a></li>
                <li class="trail-item"><a href="${escapeAttr(canonicalCategoryHref(category))}">${escapeHtml(category)}</a></li>
                <li class="trail-item"><span>${escapeHtml(brandName)}</span></li>
            </ul>
        </div>
    </nav>`;
}

function generateBreadcrumbJsonLd(row: FranchiseStaticRow) {
  const category = canonicalCategoryLabel(normalizeText(row.category)) || "Bisnis";
  const brandName = normalizeBrandName(row.brand_name);
  const schema = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: "https://franchisee.id/" },
      { "@type": "ListItem", position: 2, name: "Peluang Usaha", item: "https://franchisee.id/peluang-usaha/" },
      { "@type": "ListItem", position: 3, name: category, item: `https://franchisee.id${canonicalCategoryHref(category)}` },
      { "@type": "ListItem", position: 4, name: brandName, item: `https://franchisee.id/peluang-usaha/${row.slug}` },
    ],
  };
  return `<script type="application/ld+json" class="franchise-breadcrumb-schema">${escapeScriptJson(schema)}</script>`;
}

function generateStickyBar(row: FranchiseStaticRow) {
  return `
    <div id="claim-sticky-bar" class="fr-claim-sticky">
        <div class="fr-claim-sticky__copy">
            <strong>Apakah ini Bisnis Anda?</strong>
            <span>Klaim brand <strong>${escapeHtml(row.brand_name)}</strong> secara gratis untuk mengelola halaman ini.</span>
        </div>
        <a class="fr-claim-sticky__button" href="/daftar?claim=${escapeAttr(row.slug)}">Klaim Sekarang</a>
    </div>`;
}

function generateDisclaimer(row: FranchiseStaticRow) {
  return `
                <div class="disclaimer-box">
                    <i class="fas fa-info-circle me-2"></i>
                    <strong>Halaman Belum Diklaim:</strong> Informasi ini dikumpulkan dari sumber publik dan belum dikelola langsung oleh pemilik brand.
                </div>`;
}

function generateTabs(
  row: FranchiseStaticRow,
  description: string,
  isUnclaimed: boolean,
  options: { logoUrl: string; category: string; minimumModal: string },
) {
  const contact = generateContactBlock(row, isUnclaimed);
  const tabEntries = generateDetailTabEntries(row, { ...options, description, contactHtml: contact });

  return `
            ${generatePremiumLeadPanel(row)}
            ${renderDetailTabsShell(tabEntries)}
            ${generateFranchisorDetailCta()}`;
}

function applySiteBranding(html: string) {
  return html
    .replace(/Franchise\.id/g, "Franchisee.id")
    .replace(/logo website franchise\.id white/g, "logo website Franchisee.id white")
    .replace(/email@franchise\.id/g, "email@franchisee.id");
}

function applyDetailEnhancements(
  html: string,
  row: FranchiseStaticRow,
  assets: { logoUrl: string; heroImage: string },
) {
  let enhanced = html
    .replace(/<meta property="og:type" content="article">/, '<meta property="og:type" content="website">')
    .replace(/\s*<meta property="article:tag" content="[^"]*">\n?/g, "")
    .replace(/\s*<meta property="article:section" content="[^"]*">\n?/g, "")
    .replace(/\s*<meta property="og:updated_time" content="[^"]*">\n?/g, "")
    .replace(
      /<script type="application\/ld\+json" class="rank-math-schema">.*?<\/script><!-- \/Rank Math WordPress SEO plugin -->/,
      `${generateBreadcrumbJsonLd(row)}<!-- /Rank Math WordPress SEO plugin -->`,
    )
    .replace(/href="\/category\/([^"#?]+)"/g, 'href="/peluang-usaha/kategori/$1"')
    .replace(/href="\/kategori\/([^"#?]+)"/g, 'href="/peluang-usaha/kategori/$1"');
  enhanced = applyCanonicalLegacyLinks(enhanced);

  if (!assets.heroImage) {
    enhanced = enhanced.replace(
      /background-image: url\(''\); background-size: cover; background-position: center;/g,
      "background: radial-gradient(circle at 18% 20%, rgba(240, 202, 0, 0.28), transparent 28%), linear-gradient(135deg, #111111 0%, #3a3a3a 54%, #f0ca00 100%); background-size: cover; background-position: center;",
    );
  }

  if (!assets.logoUrl) {
    enhanced = enhanced.replace(
      /<img([^>]+)src=""([^>]*)>/g,
      generateCssPlaceholder(row.brand_name, "franchise-css-placeholder franchise-detail-image-placeholder"),
    );
  }

  return injectDetailAssets(replaceLegacyFloatingContacts(enhanced, row));
}

function stripLegacyDetailTabComment(html: string) {
  return html.replace(
    /\s*<!--\s*<div class="e-n-tabs" data-widget-number="26009074"[\s\S]*?<\/div>\s*-->/,
    "",
  );
}
