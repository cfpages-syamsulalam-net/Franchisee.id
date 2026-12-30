/**
 * Phone behaviour shared by every page (plan: docs/ux/mobile/README.md). Everything here is switched
 * on only at phone width; on larger screens the page is exactly as before.
 */
const phone = window.matchMedia("(max-width: 767px)");
const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
};

/** WhatsApp and phone bars become two small round buttons: tap to open, tap again to call or chat. */
function contactButtons() {
  if (document.querySelector(".fr-fab")) return;
  const sources = [...document.querySelectorAll(".whatsapp-floating a[href], .tlp-floating a[href], .fr-brand-contact-floats a[href]")];
  if (!sources.length) return;
  const stack = make("div", "fr-fab");
  const seen = new Set();
  for (const source of sources) {
    const href = source.getAttribute("href");
    // The home page links go through short links, so the box they sit in says which is which.
    const chat = !source.closest(".tlp-floating, .is-phone") && (Boolean(source.closest(".whatsapp-floating, .is-whatsapp")) || /wa\.me|whatsapp/i.test(href));
    if (seen.has(chat)) continue;
    seen.add(chat);
    const number = source.textContent.replace(/\s+/g, " ").trim() || href.replace(/^tel:/, "");
    const who = source.closest(".fr-brand-contact-floats") ? (source.getAttribute("aria-label") || "").replace(/^(WhatsApp|Telepon)\s*/i, "") : "Franchisee.id";
    const item = make("div", "fr-fab-item " + (chat ? "is-chat" : "is-call"));
    const link = source.cloneNode(false);
    link.removeAttribute("style");
    link.className = "fr-fab-link";
    const verb = chat ? "Chat WhatsApp" : "Telepon";
    const label = make("span", "fr-fab-label");
    label.append(make("strong", "", verb + " " + who), make("small", "", number));
    link.append(make("i", chat ? "fab fa-whatsapp" : "fas fa-phone"), label);
    link.setAttribute("aria-label", `${verb} ${who}. Ketuk sekali untuk membuka, ketuk lagi untuk menghubungi.`);
    link.setAttribute("aria-expanded", "false");
    const close = make("button", "fr-fab-close", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "Kecilkan tombol " + verb);
    item.append(link, close);
    stack.appendChild(item);
  }
  const setOpen = (item, open) => {
    item.classList.toggle("is-open", open);
    item.querySelector(".fr-fab-link").setAttribute("aria-expanded", String(open));
  };
  const closeAll = (except) => stack.querySelectorAll(".fr-fab-item.is-open").forEach((item) => item !== except && setOpen(item, false));
  stack.addEventListener("click", (event) => {
    const item = event.target.closest(".fr-fab-item");
    if (!item) return;
    if (event.target.closest(".fr-fab-close")) { setOpen(item, false); return; }
    if (!item.classList.contains("is-open")) {
      event.preventDefault();
      closeAll(item);
      setOpen(item, true);
    }
  });
  document.addEventListener("click", (event) => { if (!stack.contains(event.target)) closeAll(); });
  document.body.appendChild(stack);
  document.documentElement.classList.add("fr-has-fab");
}

/** The "is this your business?" bar can be made small, and opened again. */
function claimBar() {
  const bar = document.getElementById("claim-sticky-bar");
  if (!bar || bar.querySelector(".fr-claim-toggle")) return;
  const toggle = make("button", "fr-claim-toggle");
  toggle.type = "button";
  const set = (small) => {
    bar.classList.toggle("is-small", small);
    toggle.textContent = small ? "Bisnis Anda? Klaim ▲" : "Kecilkan ▼";
    toggle.setAttribute("aria-expanded", String(!small));
    document.documentElement.style.setProperty("--fr-bar-height", bar.offsetHeight + "px");
  };
  toggle.addEventListener("click", () => set(!bar.classList.contains("is-small")));
  bar.prepend(toggle);
  set(true);
}

/** A heading followed by a list of links (side menus, footer) opens and closes by touch. */
function foldMenus() {
  for (const heading of document.querySelectorAll(".elementor-widget-heading")) {
    const list = heading.nextElementSibling;
    if (heading.dataset.frFold || !list?.matches(".elementor-widget-icon-list") || list.querySelectorAll("a[href]").length < 2) continue;
    const title = heading.querySelector("h1, h2, h3, h4, h5, h6, .elementor-heading-title");
    if (!title) continue;
    heading.dataset.frFold = "1";
    fold(title, [list]);
  }
  for (const grid of document.querySelectorAll("[data-phone-fold]")) {
    for (const card of grid.children) {
      const title = card.querySelector("h3, h4, summary");
      if (!title || card.dataset.frFold || card.tagName === "DETAILS") continue;
      card.dataset.frFold = "1";
      fold(title, [...card.children].filter((child) => child !== title && child.tagName !== "I"));
    }
  }
}

function fold(title, parts) {
  const button = make("button", "fr-fold-button");
  button.type = "button";
  button.setAttribute("aria-expanded", "false");
  button.append(...title.childNodes, make("span", "fr-fold-mark"));
  title.appendChild(button);
  parts.forEach((part) => part.classList.add("fr-folded"));
  button.addEventListener("click", () => {
    const open = button.getAttribute("aria-expanded") !== "true";
    button.setAttribute("aria-expanded", String(open));
    parts.forEach((part) => part.classList.toggle("fr-folded", !open));
  });
}

/** Long rule pages: each heading opens its own section; a link to a section arrives with it open. */
function foldSections() {
  if (!/^\/(peraturan-waralaba|privacy-policy|terms-of-service)/.test(location.pathname)) return;
  const headings = [...document.querySelectorAll(".rw-section > h2, .legal-content > h2")].filter((h) => !h.dataset.frFold);
  if (!headings.length) return;
  for (const heading of headings) {
    heading.dataset.frFold = "1";
    const parts = [];
    for (let el = heading.nextElementSibling; el && el.tagName !== "H2"; el = el.nextElementSibling) {
      if (!el.matches("form, script, style")) parts.push(el);
    }
    fold(heading, parts);
  }
  const reveal = () => {
    let id = location.hash.slice(1);
    try { id = decodeURIComponent(id); } catch { /* a badly written link: use it as it is */ }
    const target = id && document.getElementById(id);
    if (!target) return;
    // The link may point at a whole section, a heading or something inside one.
    let heading = target.querySelector?.(":scope > h2") || null;
    for (let el = target; el && !heading; el = el.previousElementSibling || el.parentElement) {
      if (el.tagName === "H2") heading = el;
      else if (el.matches(".rw-section")) heading = el.querySelector(":scope > h2");
    }
    const button = heading?.querySelector(".fr-fold-button");
    if (button?.getAttribute("aria-expanded") === "false") button.click();
    target.scrollIntoView();
  };
  reveal();
  window.addEventListener("hashchange", reveal);
}

/** Directory: the search box stays, the other filters open on demand. */
function directoryFilters() {
  const form = document.querySelector("form[data-directory-controls]");
  if (!form || form.querySelector(".fr-filter-toggle")) return;
  const search = form.querySelector(".franchise-directory-search");
  if (!search) return;
  const toggle = make("button", "fr-filter-toggle");
  toggle.type = "button";
  const count = () => [...form.querySelectorAll("select")].filter((s) => s.value && s.name !== "sort").length;
  const label = () => {
    const open = form.classList.contains("is-filters-open");
    const used = count();
    toggle.textContent = (open ? "Tutup filter ▲" : "Filter dan urutkan ▼") + (used ? ` (${used} dipakai)` : "");
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => { form.classList.toggle("is-filters-open"); label(); });
  form.addEventListener("change", label);
  form.addEventListener("reset", () => setTimeout(label));
  search.after(toggle);
  label();
}

/** Directory: show twenty brands at a time instead of one page dozens of screens long. */
function directoryPages() {
  const grid = document.querySelector("form[data-directory-controls]") && document.querySelector(".ue_post_grid_item")?.parentElement;
  if (!grid || grid.dataset.frPaged) return;
  grid.dataset.frPaged = "1";
  const step = 20;
  let limit = step;
  const more = make("button", "fr-more-button");
  more.type = "button";
  grid.after(more);
  const refresh = () => {
    const cards = [...grid.querySelectorAll(".ue_post_grid_item")];
    cards.forEach((card) => card.classList.remove("fr-beyond-page"));
    const visible = cards.filter((card) => !card.hidden && card.style.display !== "none" && getComputedStyle(card).display !== "none");
    visible.slice(limit).forEach((card) => card.classList.add("fr-beyond-page"));
    const left = visible.length - limit;
    more.hidden = left <= 0;
    more.textContent = `Tampilkan ${Math.min(step, left)} brand lagi (${left} belum tampil)`;
  };
  more.addEventListener("click", () => { limit += step; refresh(); });
  let pending = 0;
  const again = () => { limit = step; clearTimeout(pending); pending = setTimeout(refresh, 50); };
  const form = document.querySelector("form[data-directory-controls]");
  for (const type of ["input", "change", "submit", "reset"]) form.addEventListener(type, again);
  new MutationObserver((changes) => {
    if (changes.some((c) => c.type === "childList" || c.attributeName === "hidden" || c.attributeName === "style")) again();
  }).observe(grid, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "hidden"] });
  refresh();
}

/** Rows of tabs stick below whatever header is stuck to the top of the screen, not behind it. */
function topOffset() {
  if (!document.querySelector(".e-n-tabs-heading, .fr-profile-root, [data-profile-form], .fr-profile-tabs")) return;
  let el = document.elementFromPoint(window.innerWidth / 2, 2);
  let bottom = 0;
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.matches(".e-n-tabs-heading, .fr-profile-tabs")) return;
    if (/fixed|sticky/.test(getComputedStyle(el).position)) { bottom = Math.max(0, el.getBoundingClientRect().bottom); break; }
  }
  document.documentElement.style.setProperty("--fr-top", Math.round(bottom) + "px");
}
let offsetPending = false;
window.addEventListener("scroll", () => {
  if (offsetPending || !phone.matches) return;
  offsetPending = true;
  requestAnimationFrame(() => { offsetPending = false; topOffset(); });
}, { passive: true });

/** The account tabs are one swipeable row: keep the chosen one in sight each time it is redrawn. */
let shownTab = null;
function keepActiveTabInView() {
  const row = document.querySelector(".fr-profile-tabs");
  const tab = row?.querySelector(".is-active");
  if (!phone.matches || !tab || tab === shownTab) return;
  shownTab = tab;
  row.scrollLeft += tab.getBoundingClientRect().left - row.getBoundingClientRect().left - (row.clientWidth - tab.offsetWidth) / 2;
}
if (location.pathname.startsWith("/profil")) {
  new MutationObserver(keepActiveTabInView).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
}

function start() {
  if (!phone.matches) return;
  keepActiveTabInView();
  contactButtons();
  claimBar();
  foldMenus();
  foldSections();
  directoryFilters();
  directoryPages();
}

start();
phone.addEventListener("change", start);
window.addEventListener("load", start);
