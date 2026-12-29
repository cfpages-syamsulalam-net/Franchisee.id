import { isValidListingSlug } from "./listing-slug-rules.mjs";

export const REMOVED_LISTING_STUB_MARKER = "<!-- d1-removed-listing:v1 -->";
export const REMOVED_LISTING_STUB_SENTENCE = "Penawaran ini sudah tidak tersedia.";

export const REMOVED_LISTING_STUB_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Peluang usaha tidak tersedia</title>
</head>
<body>
${REMOVED_LISTING_STUB_MARKER}
<main>
<p>${REMOVED_LISTING_STUB_SENTENCE}</p>
<p><a href="/peluang-usaha/">Lihat peluang usaha lain</a></p>
</main>
</body>
</html>
`;

export function renderRemovedListingPage() {
  return REMOVED_LISTING_STUB_HTML;
}

export function parseRemovedListingSlugRows(rows, label = "removed listing slugs") {
  if (!Array.isArray(rows)) throw new Error(`${label}: rows are not an array`);
  const slugs = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`${label}: row is not an object`);
    }
    const keys = Object.keys(row);
    if (keys.length !== 1 || keys[0] !== "slug") {
      throw new Error(`${label}: row must contain only the slug`);
    }
    if (typeof row.slug !== "string") {
      throw new Error(`${label}: slug is not a string`);
    }
    slugs.push(row.slug);
  }
  return slugs;
}

export function resolveRemovedListingStubSlugs(removedSlugs, publicSlugs) {
  if (!Array.isArray(removedSlugs)) throw new Error("removed listing slugs are invalid");
  const publicSet = new Set();
  if (publicSlugs && typeof publicSlugs[Symbol.iterator] === "function") {
    for (const slug of publicSlugs) publicSet.add(String(slug));
  } else {
    throw new Error("public listing slugs are invalid");
  }
  const stubs = new Set();
  for (const slug of removedSlugs) {
    if (typeof slug !== "string") throw new Error("removed listing slug is invalid");
    if (!isValidListingSlug(slug)) continue;
    if (publicSet.has(slug)) continue;
    stubs.add(slug);
  }
  return [...stubs].sort();
}
