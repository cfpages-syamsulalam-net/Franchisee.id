/**
 * While someone is filling in a form, a link to terms, policy or help opens in a window on the same
 * page. Closing it (button, tap outside, Escape) leaves everything they typed where it was.
 */
const INFO_PATHS = /^\/(peraturan-waralaba|privacy-policy|terms-of-service)(\/|\.html)?$/;
const hasForm = () => Boolean(document.querySelector("form input:not([type=hidden]):not([type=search]), .registration-tabs-wrapper"));

let dialog = null;
let opener = null;

function build() {
  if (dialog) return dialog;
  dialog = document.createElement("dialog");
  dialog.className = "fr-window";
  dialog.innerHTML = '<div class="fr-window-bar"><a class="fr-window-full" target="_blank" rel="noopener">Buka di tab baru</a>'
    + '<button type="button" class="fr-window-close">Tutup ✕</button></div><div class="fr-window-body" tabindex="-1"></div>';
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog || event.target.closest(".fr-window-close")) dialog.close();
  });
  dialog.addEventListener("close", () => { document.documentElement.classList.remove("fr-window-open"); opener?.focus({ preventScroll: true }); });
  document.body.appendChild(dialog);
  return dialog;
}

async function open(link, url) {
  opener = link;
  const box = build();
  const body = box.querySelector(".fr-window-body");
  box.querySelector(".fr-window-full").href = url.pathname + url.hash;
  body.textContent = "Memuat…";
  document.documentElement.classList.add("fr-window-open");
  box.showModal();
  try {
    const response = await fetch(url.pathname);
    if (!response.ok) throw new Error(String(response.status));
    const page = new DOMParser().parseFromString(await response.text(), "text/html");
    const content = page.querySelector(".fr-page-content main, .fr-page-content, main");
    if (!content) throw new Error("no content");
    content.querySelectorAll("script, style, form, nav").forEach((node) => node.remove());
    // Words and links only: nothing from the other page may run here.
    for (const node of [content, ...content.querySelectorAll("*")]) {
      for (const { name } of [...node.attributes]) if (name.startsWith("on")) node.removeAttribute(name);
    }
    body.replaceChildren(document.importNode(content, true));
    body.scrollTop = 0;
    const target = url.hash && body.querySelector("#" + CSS.escape(url.hash.slice(1)));
    if (target) target.scrollIntoView({ block: "start" });
    body.focus({ preventScroll: true });
  } catch {
    body.textContent = "Halaman ini belum bisa dimuat di sini. Gunakan \"Buka di tab baru\" di atas; isian Anda tetap aman.";
  }
}

document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const link = event.target.closest("a[href]");
  if (!link || link.closest(".fr-window-bar")) return;
  let url;
  try { url = new URL(link.href, location.href); } catch { return; }
  if (url.origin !== location.origin || url.pathname === location.pathname) return;
  if (!link.hasAttribute("data-fr-window") && !(INFO_PATHS.test(url.pathname) && hasForm())) return;
  event.preventDefault();
  if (dialog?.open) { window.open(url.pathname + url.hash, "_blank", "noopener"); return; }
  open(link, url);
});
