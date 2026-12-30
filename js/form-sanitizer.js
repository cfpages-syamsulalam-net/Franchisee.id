/**
 * Applies js/form-rules.js to every field of every form on the page, including forms drawn later by
 * other scripts (the listeners sit on the document). Loaded on every page by
 * src/lib/phone-account-links.mjs. A field is matched by its name, or by data-fr-kind.
 */
import { CHOICES, clean, digitsOnly, groupThousands, kindOf, maskIndonesianPhone, problem, scaleShortMoney } from "./form-rules.js?v=20261230";

const SKIP_TYPES = new Set(["password", "file", "hidden", "checkbox", "radio", "submit", "button", "date"]);

const isField = (el) => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && !SKIP_TYPES.has(el.type);
const kindFor = (el) => el.dataset.frKind || kindOf(el.name);

function countryCodeFor(el) {
  const code = el.form?.querySelector('[name="country_code"]')?.value || "+62";
  return "+" + (digitsOnly(code) || "62");
}

/** The value as the person should see it. */
function shown(el, kind, value) {
  if (kind === "money" || kind === "amount") return groupThousands(value);
  if (kind === "phone" && countryCodeFor(el) === "+62") return maskIndonesianPhone(value);
  return clean(kind, value);
}

/** Sets a value and keeps the cursor after the same digit. */
function setKeepingCursor(el, next) {
  if (next === el.value) return;
  let digitsBefore = null;
  try {
    if (document.activeElement === el && el.selectionStart !== null) digitsBefore = digitsOnly(el.value.slice(0, el.selectionStart)).length;
  } catch { /* some input types have no cursor */ }
  el.value = next;
  if (digitsBefore === null) return;
  let at = 0;
  for (let seen = 0; at < next.length && seen < digitsBefore; at++) if (/\d/.test(next[at])) seen++;
  try { el.setSelectionRange(at, at); } catch { /* not supported */ }
}

/** While typing: only the changes that cannot surprise (digits, grouping, no spaces). */
function mask(el) {
  const kind = kindFor(el);
  const value = el.value;
  if (el.type === "number") return;
  if (["money", "amount"].includes(kind)) setKeepingCursor(el, groupThousands(value));
  else if (kind === "phone" && countryCodeFor(el) === "+62") setKeepingCursor(el, maskIndonesianPhone(value));
  else if (["int", "year", "nib", "class", "digits"].includes(kind)) setKeepingCursor(el, clean(kind, value));
  else if (kind === "phonelist") setKeepingCursor(el, value.replace(/[^\d+\-(),\/.; ]/g, ""));
  else if (kind === "percent") setKeepingCursor(el, value.replace(/[^\d.,]/g, ""));
  else if (kind === "email" && /\s/.test(value)) el.value = value.replace(/\s/g, "");
}

/** The sign-up form already shows its own message for these; showing two would confuse. */
const ownMessage = (el, kind) => Boolean(window.validateSpecificField && el.closest(".registration-tabs-wrapper")
  && ["email", "phone", "person", "brand", "company", "nib", "haki", "year"].includes(kind));

function say(el, text, warnOnly) {
  const box = el.closest(".input-col, .fr-profile-field") || el.parentElement;
  el.frMessage?.remove(); // one message per field, even when two fields share a box
  if (!warnOnly) el.setAttribute("aria-invalid", text ? "true" : "false");
  if (!text) return;
  const note = document.createElement("div");
  note.className = "fr-field-message" + (warnOnly ? " is-warning" : "");
  note.setAttribute("role", warnOnly ? "status" : "alert");
  note.textContent = text;
  el.frMessage = note;
  box.appendChild(note);
}

function warning(el, kind, value) {
  if ((kind === "money") && Number(value) > 10_000_000_000) return "Nominal lebih dari 10 miliar. Pastikan angkanya benar.";
  if (el.name === "royalty_percent" && value !== "" && Number(value) === 0) return "0% berarti bebas biaya royalti.";
  if (el.name === "royalty_percent" && Number(value) > 30) return "Royalti di atas 30% sangat tinggi. Pastikan angkanya benar.";
  if (["fee_capex", "fee_construction"].includes(el.name) && value !== "" && Number(value) === 0) return "Diisi Rp 0. Pastikan ini memang gratis atau sudah termasuk paket.";
  return "";
}

/** Cleans one field and returns the message that blocks sending, or "". */
function tidy(el, quiet) {
  if (!isField(el) || el.readOnly || el.disabled) return "";
  const kind = kindFor(el);
  if (kind === "secret" || kind === "choice") return "";
  // A saved value the person has not touched is left exactly as it is, and never blocks saving.
  if (el.defaultValue !== "" && el.value === el.defaultValue) return "";
  const before = el.value;
  let value = clean(kind, before);
  if (kind === "money") value = scaleShortMoney(value);
  if (el.type !== "number") {
    const next = shown(el, kind, value);
    if (next !== before) {
      el.value = next;
      // Totals and the draft saver listen for these.
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
  let error = problem(kind, value);
  // The sign-up form's own city box already insists on a choice from its list.
  if (!error && kind === "city" && !el.classList.contains("city-autocomplete") && value && value !== (el.defaultValue || "").trim() && cities.length) {
    const match = cities.find((city) => city.toLowerCase() === value.toLowerCase());
    if (match) el.value = match;
    else error = "Pilih kota dari daftar yang muncul saat Anda mengetik.";
  }
  if (!ownMessage(el, kind) && !quiet) {
    if (error) say(el, error);
    else {
      say(el, "");
      const note = warning(el, kind, value);
      if (note) say(el, note, true);
    }
  }
  return ownMessage(el, kind) ? "" : error;
}

let cities = [];
let cityLoad = null;
function loadCities() {
  // The same two sources, in the same order, as the city box on the sign-up form.
  const from = (url) => fetch(url).then((res) => (res.ok ? res.json() : [])).catch(() => []);
  cityLoad ||= from("/json/data-kota-id.json").then((own) => (own.length ? own : from("https://cekkode.github.io/json/data-kota-id.json"))).then((list) => {
    cities = Array.isArray(list) ? list : [];
    if (!cities.length || document.getElementById("fr-city-list")) return;
    const box = document.createElement("datalist");
    box.id = "fr-city-list";
    for (const city of cities) box.appendChild(new Option(city, city));
    document.body.appendChild(box);
  }).catch(() => {});
  return cityLoad;
}

let countryLoad = null;
const countries = () => (countryLoad ||= fetch("/json/country-metadata.json").then((res) => (res.ok ? res.json() : [])).catch(() => []));

function toSelect(input, pairs) {
  const select = document.createElement("select");
  select.name = input.name;
  select.id = input.id;
  const current = input.value.trim();
  const list = [["", "Pilih..."], ...pairs];
  if (current && !list.some(([value]) => value === current)) list.push([current, current]);
  for (const [value, label] of list) select.add(new Option(label, value, value === current, value === current));
  input.replaceWith(select);
}

/** A field that is a dropdown on sign-up is a dropdown everywhere; amounts and cities look the same too. */
function upgrade(root) {
  for (const input of root.querySelectorAll('[data-profile-form] input:not([type="hidden"]):not([readonly])')) {
    if (input.dataset.frReady) continue;
    input.dataset.frReady = "1";
    const name = input.name;
    const kind = kindFor(input);
    if (CHOICES[name]) {
      toSelect(input, CHOICES[name].map((item) => (Array.isArray(item) ? item : [item, item])));
      continue;
    }
    if (name === "country_code" || name === "brand_country") {
      countries().then((list) => {
        if (!list.length || !input.isConnected) return;
        toSelect(input, list.map((c) => (name === "country_code"
          ? [c.dialCode, `${c.flag || ""} ${c.dialCode} ${c.name}`.trim()]
          : [c.name, `${c.flag || ""} ${c.name}`.trim()])));
      });
      continue;
    }
    if (kind === "city") { input.setAttribute("list", "fr-city-list"); input.autocomplete = "off"; loadCities(); }
    if (["money", "amount", "int", "year", "nib", "percent"].includes(kind)) input.inputMode = "numeric";
    if (["phone", "phonelist"].includes(kind)) input.type = "tel";
    if (kind === "email") input.type = "email";
    if (kind === "money" || kind === "amount") input.value = input.defaultValue = groupThousands(input.value);
  }
}

document.addEventListener("input", (event) => { if (isField(event.target) && !event.isComposing) mask(event.target); }, true);
document.addEventListener("focusin", (event) => { if (isField(event.target) && kindFor(event.target) === "city") loadCities(); });
document.addEventListener("focusout", (event) => { if (isField(event.target)) tidy(event.target); });
document.addEventListener("submit", (event) => {
  let first = null;
  for (const el of event.target.querySelectorAll("input, textarea")) {
    if (tidy(el) && !first) first = el;
  }
  if (!first) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  first.focus();
}, true);

upgrade(document);
new MutationObserver(() => upgrade(document)).observe(document.documentElement, { childList: true, subtree: true });
window.FrSanitizer = { tidy };
