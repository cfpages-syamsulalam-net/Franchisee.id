// The top bar's "Masuk" is hidden on phones, so the phone menu carries its own sign-in links.
// css/legacy-shell.css shows them on phones only; js/auth-navbar.js swaps them for the account.
const item = (href, icon, label) =>
  `<li class="menu-item menu-item-type-custom menu-item-object-custom parent hfe-creative-menu fr-phone-account"><a href="${href}" class="hfe-menu-item"><i class="fas ${icon}" aria-hidden="true" style="margin-right: 5px;"></i>${label}</a></li>`;

// Browsers keep a stylesheet for hours, so its address changes with its content (check-layout enforces it).
export const LEGACY_SHELL_HREF = "/css/legacy-shell.css?v=32f5361a";

export function addPhoneAccountLinks(page) {
  const html = page.replaceAll('href="/css/legacy-shell.css"', `href="${LEGACY_SHELL_HREF}"`);
  if (html.includes("fr-phone-account")) return html;
  return html.replace(
    /(<ul id="menu-1-66d02b6"[\s\S]*?)(<\/ul>\s*<\/nav>)/,
    (_match, menu, end) => `${menu}${item("/login", "fa-user-circle", "Masuk")}${item("/login/?mode=register", "fa-user-plus", "Daftar")}${end}`,
  );
}
