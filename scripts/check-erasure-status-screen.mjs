// B03 — the settings screen reports the account result, outstanding media and page retirement separately.
// Run: node scripts/check-erasure-status-screen.mjs
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

let failures = 0;
function check(name, ok, detail = "") {
  console.log(ok ? "OK" : "FAIL", name, ok ? "" : detail);
  if (!ok) failures += 1;
}

async function submitWith(response) {
  const nodes = {};
  const element = (id) => {
    const handlers = {};
    const context = new Proxy({}, { get: () => () => undefined, set: () => true });
    return (nodes[id] ||= {
      value: "", checked: false, disabled: false, textContent: "", style: {}, width: 300, height: 100,
      addEventListener: (type, handler) => { handlers[type] = handler; },
      fire: (type, event = {}) => handlers[type]?.({ preventDefault() {}, ...event }),
      getContext: () => context,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 100 }),
      setPointerCapture() {}, releasePointerCapture() {},
      getAttribute: (name) => (name === "data-confirm-phrase" ? "HAPUS AKUN SAYA" : ""),
      dataset: {},
    });
  };
  const document = { getElementById: element, querySelector: element };
  const window = {
    addEventListener() {},
    devicePixelRatio: 1,
    FranchiseAuth: { init: async () => {}, getAuthHeaders: async () => ({}) },
    FranchiseFetch: { readJson: async () => response },
  };
  const source = await readFile("js/settings-delete-account.js", "utf8");
  runInNewContext(source, { window, document, btoa, fetch: async () => ({}) });

  const ids = [...source.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
  const byId = (suffix) => nodes[ids.find((id) => id.endsWith(suffix))];
  const canvas = byId("pad") || byId("canvas") || byId("signature");
  const at = (x, y) => ({ clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, buttons: 1 });
  canvas.fire("pointerdown", at(10, 10));
  canvas.fire("pointermove", at(60, 40));
  canvas.fire("pointerup", at(60, 40));
  byId("confirm").value = "HAPUS AKUN SAYA";
  byId("name").value = "Test User";
  byId("ack").checked = true;
  byId("ack").fire("change");
  await byId("form").fire("submit");
  return byId("status").textContent;
}

const done = { success: true, message: "LOCAL", media: "pending", cleanupPending: 2, pages: "pending", pagesPending: 1 };
const pending = await submitWith(done);
check("local result is its own line", pending.split("\n")[0] === "LOCAL", pending);
check("outstanding media is reported with its count", /\nBerkas media: 2 berkas masih menunggu/.test(pending), pending);
check("page retirement is reported separately", /\nHalaman publik: 1 pencabutan masih menunggu/.test(pending), pending);
check("nothing claims the sign-in provider account was removed", !/clerk|akun google|penyedia masuk/i.test(pending), pending);

const unknown = await submitWith({ ...done, media: "unknown", cleanupPending: null, pages: "unknown", pagesPending: null });
check("unprovable state is shown as not yet known", (unknown.match(/belum bisa dipastikan/g) || []).length === 2 && !/null/.test(unknown), unknown);

const refused = await submitWith({ success: false, message: "REFUSED" });
check("a refusal shows only the server message", refused === "REFUSED", refused);

console.log(failures ? `${failures} erasure status screen checks failed` : "all erasure status screen checks passed");
if (failures) process.exitCode = 1;
