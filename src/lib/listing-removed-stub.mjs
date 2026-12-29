const REMOVED_LISTING_STUB_MARKER = "<!-- d1-removed-listing:v1 -->";
const REMOVED_LISTING_STUB_SENTENCE = "Penawaran ini sudah tidak tersedia.";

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
