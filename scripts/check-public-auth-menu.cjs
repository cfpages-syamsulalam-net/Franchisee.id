// Home and article pages show the signed-in menu, and cost nothing extra when signed out.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const pages = ["index.html", "artikel/index.html"].concat(
  fs.readdirSync(".").filter((name) => name.endsWith(".html") && name !== "index.html" && name !== "sheet_source.html"),
);
const tag = '<script src="/js/auth-gate.js" defer></script>';
for (const page of pages) {
  const html = fs.readFileSync(page, "utf8");
  assert.equal(html.split(tag).length - 1, 1, `${page} must load the menu gate once`);
  assert.ok(html.includes("hfe-nav-menu"), `${page} has no site menu to replace`);
  assert.ok(!html.includes("/js/auth-clerk"), `${page} must not load sign-in scripts for every visitor`);
}

function addedFor(cookie) {
  const added = [];
  const document = {
    cookie,
    createElement: (name) => ({ tagName: name }),
    head: { appendChild: (node) => added.push(node.src || node.href) },
  };
  const scripts = [];
  document.head.appendChild = (node) => {
    added.push(node.src || node.href);
    if (node.src) scripts.push(node);
  };
  vm.runInNewContext(fs.readFileSync("js/auth-gate.js", "utf8"), { window: {}, document });
  assert.ok(scripts.every((node) => node.async === false), "menu scripts must run in order");
  return added;
}

for (const signedOut of ["", "theme=dark", "__client_uat=0", "__client_uat=0; __client_uat_Ab1-_=0"]) {
  assert.deepEqual(addedFor(signedOut), [], `signed out (${signedOut || "no cookie"}) must add no request`);
}
const expected = [
  "/css/auth-clerk.css",
  "/css/shared-tooltip.css",
  "/js/auth-clerk-debug.js",
  "/js/auth-clerk-ui.js",
  "/js/fetch-json.js",
  "/js/auth-clerk-core.js",
  "/js/auth-clerk.js",
  "/js/auth-navbar.js",
  "/js/shared-tooltip.js",
];
for (const signedIn of ["__client_uat=1798000000", "a=1; __client_uat_Ab1-_=1798000000", "__client_uat=0; __client_uat_x=1798000000"]) {
  assert.deepEqual(addedFor(signedIn), expected, `signed in (${signedIn}) must load the menu`);
}
console.log(`Signed-in menu gate passed for ${pages.length} pages.`);
