// Chooses files on the real profile page scripts and checks what is sent. The server side is in check-object-writes.ts.
import assert from "node:assert/strict";
import { renderProfile } from "./lib/render-profile.mjs";

const listeners = {};
const calls = [];
await renderProfile({ roles: ["franchisor"] }, {
  listeners, calls, search: "?tab=franchisor",
  data: { owned_franchises: [{ id: "f1", brand_name: "Uji", slug: "uji", status: "draft" }] },
});

const picker = (match, extra, size, type) => {
  const file = { name: "a", size, type };
  return { file, target: { value: "x", files: [file], matches: (selector) => selector.includes(match), closest: () => null, ...extra } };
};
const choose = async (assetType, size, type = "image/png") => {
  const pick = picker("[data-media-upload]", { getAttribute: () => assetType }, size, type);
  calls.length = 0;
  listeners.change(pick);
  await new Promise((resolve) => setTimeout(resolve, 30));
  return { ...pick, sent: calls.filter((call) => call.url.startsWith("/profile-upload")) };
};

const MB = 1024 * 1024;
for (const [assetType, limit] of [["logo", 2], ["cover", 5], ["proposal", 10]]) {
  const over = await choose(assetType, limit * MB + 1);
  assert.equal(over.sent.length, 0, `${assetType}: an oversized file is not sent`);
  assert.equal(over.target.value, "", `${assetType}: the pick is emptied`);
  const ok = await choose(assetType, limit * MB);
  assert.equal(ok.sent.length, 1, `${assetType}: a file at the limit is sent`);
  assert.equal(ok.sent[0].url, `/profile-upload?franchise_id=f1&asset_type=${assetType}`);
  assert.equal(ok.sent[0].options.method, "POST");
  assert.equal(ok.sent[0].options.headers["Content-Type"], "image/png");
  assert.equal(ok.sent[0].options.body, ok.file, `${assetType}: the file itself is the body`);
}

for (const [size, kept] of [[2 * MB + 1, ""], [2 * MB, "x"]]) {
  const pick = picker("certificate_pdf", {}, size, "application/pdf");
  listeners.change(pick);
  assert.equal(pick.target.value, kept, `certificate of ${size} bytes`);
}
console.log("Profile upload check passed.");
