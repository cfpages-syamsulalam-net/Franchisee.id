// The top bar's "Masuk" is hidden on phones, so the phone menu carries its own sign-in links.
// css/legacy-shell.css shows them on phones only; js/auth-navbar.js swaps them for the account.
const item = (href, icon, label) =>
  `<li class="menu-item menu-item-type-custom menu-item-object-custom parent hfe-creative-menu fr-phone-account"><a href="${href}" class="hfe-menu-item"><i class="fas ${icon}" aria-hidden="true" style="margin-right: 5px;"></i>${label}</a></li>`;

// Browsers keep a stylesheet for hours, so its address changes with its content (check-layout enforces it).
export const LEGACY_SHELL_HREF = "/css/legacy-shell.css?v=32f5361a";

// Every page gets the same input cleaning, on-page windows and phone behaviour, whichever way it is built.
export const SHARED_ASSETS_VERSION = "20261230b";
const SHARED_ASSETS = [
  `<script type="module" src="/js/form-sanitizer.js?v=${SHARED_ASSETS_VERSION}"></script>`,
  `<script type="module" src="/js/info-window.js?v=${SHARED_ASSETS_VERSION}"></script>`,
  `<link rel="stylesheet" href="/css/phone-ui.css?v=${SHARED_ASSETS_VERSION}">`,
  `<script type="module" src="/js/phone-ui.js?v=${SHARED_ASSETS_VERSION}"></script>`,
].join("\n");

function addSharedAssets(page) {
  if (page.includes("/js/form-sanitizer.js") || !page.includes("</head>")) return page;
  return page.replace("</head>", () => `${SHARED_ASSETS}\n</head>`);
}

export function addPhoneAccountLinks(page) {
  const html = addSharedAssets(page).replaceAll('href="/css/legacy-shell.css"', `href="${LEGACY_SHELL_HREF}"`);
  if (html.includes("fr-phone-account")) return html;
  return html.replace(
    /(<ul id="menu-1-66d02b6"[\s\S]*?)(<\/ul>\s*<\/nav>)/,
    (_match, menu, end) => `${menu}${item("/login", "fa-user-circle", "Masuk")}${item("/login/?mode=register", "fa-user-plus", "Daftar")}${end}`,
  );
}
