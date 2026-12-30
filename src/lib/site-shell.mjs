// One top bar and footer for the whole site: a standalone page is placed inside the WordPress frame
// that the directory pages already use, so it looks and navigates like the rest of the site.

// Pages that are written on their own (Astro or plain HTML) and get the frame at build time.
export const FRAMED_PAGES = [
  "404.html",
  "alat-franchise/index.html",
  "bandingkan/index.html",
  "laporkan/index.html",
  "peraturan-waralaba/index.html",
  "pengaturan/hapus-akun/index.html",
  "premium/index.html",
  "privacy-policy.html",
  "profil/index.html",
  "terms-of-service.html",
];

// The frame's own head entries that describe the directory page and must not leak into another page.
const FRAME_META = [
  /<title>[\s\S]*?<\/title>\s*/gi,
  /<meta\b[^>]*\b(?:name|property)=(["'])(?:description|robots|og:[^"']*|twitter:[^"']*|article:[^"']*)\1[^>]*>\s*/gi,
  /<link\b[^>]*\brel=(["'])(?:canonical|shortlink)\1[^>]*>\s*/gi,
  /<script\b[^>]*type=(["'])application\/ld\+json\1[^>]*>[\s\S]*?<\/script>\s*/gi,
];

export function useSiteShell(page, frame) {
  const headEnd = frame.indexOf("</head>");
  const bodyStart = frame.indexOf("<body", headEnd);
  const headerEnd = frame.indexOf("</header>", bodyStart);
  const footerStart = frame.indexOf("<footer", headerEnd);
  if (headEnd < 0 || bodyStart < 0 || headerEnd < 0 || footerStart < 0) throw new Error("site shell: the frame template changed");

  const pageHead = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(page);
  const pageBody = /<body([^>]*)>([\s\S]*)<\/body>/i.exec(page);
  if (!pageHead || !pageBody) throw new Error("site shell: page without head or body");

  const head = FRAME_META.reduce((html, pattern) => html.replace(pattern, ""), frame.slice(0, headEnd));
  const own = pageHead[1].replace(/<meta\b[^>]*(?:charset|name=(["'])viewport\1)[^>]*>\s*/gi, "");
  const pageClass = /class=(["'])(.*?)\1/i.exec(pageBody[1])?.[2] ?? "";
  const top = frame.slice(bodyStart, headerEnd + "</header>".length)
    .replace(/(<body\b[^>]*\bclass=(["']))/i, `$1fr-framed ${pageClass} `);

  // The page's own top bar and footer give way to the frame's.
  let content = pageBody[2];
  const main = content.search(/<main\b/i);
  if (main >= 0) {
    content = content.slice(0, main).replace(/<header\b[\s\S]*?<\/header>\s*/i, "")
      + content.slice(main).replace(/(<\/main>[\s\S]*?)<footer\b[\s\S]*?<\/footer>\s*/i, "$1");
  }

  let tail = frame.slice(footerStart);
  // A page that loads the sign-in scripts itself must not have them loaded a second time.
  if (content.includes("/js/auth-clerk.js")) tail = tail.replace(/<script\b[^>]*\/js\/auth-gate\.js[^>]*>\s*<\/script>\s*/gi, "");

  return `${head}${own}<link rel="stylesheet" href="/css/site-pages.css">\n</head>\n${top}\n`
    + `<div class="site-content fr-page-content">${content}</div>\n${tail}`;
}
