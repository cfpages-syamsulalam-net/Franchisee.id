#!/usr/bin/env node
/**
 * Fails when the layout of a public page changes without anybody meaning it to.
 *
 *   node scripts/check-layout.mjs            compare with tests/layout-baseline.json
 *   node scripts/check-layout.mjs --update   accept the current layout (look at --shots first)
 *   node scripts/check-layout.mjs --shots d  also write a screenshot of every page into folder d
 *
 * Each page is opened in headless Chrome with page scripts and outside requests off, so only the
 * HTML and CSS of this repository decide the result. Recorded per block: spacing, background,
 * width against its parent and whether it is centred. Text heights are not recorded.
 * No dependencies: Node 22+ and an installed Chrome (set CHROME_BIN if it is not found).
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderProfile } from "./lib/render-profile.mjs";
import { createHash } from "node:crypto";
import { addPhoneAccountLinks, LEGACY_SHELL_HREF } from "../src/lib/phone-account-links.mjs";
import { useSiteShell } from "../src/lib/site-shell.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const shellVersion = createHash("sha256").update(fs.readFileSync(path.join(ROOT, "css/legacy-shell.css"), "utf8").replace(/\r\n/g, "\n")).digest("hex").slice(0, 8);
if (!LEGACY_SHELL_HREF.endsWith("?v=" + shellVersion)) {
  console.error("css/legacy-shell.css changed: set LEGACY_SHELL_HREF in src/lib/phone-account-links.mjs to ?v=" + shellVersion);
  process.exit(1);
}
const BASELINE = path.join(ROOT, "tests", "layout-baseline.json");
const PAGES = [
  { name: "daftar-franchisee", url: "/daftar/", show: "tab-franchisee" },
  { name: "daftar-franchisor", url: "/daftar/", show: "tab-franchisor" },
  { name: "daftar-klaim", url: "/daftar/", show: "tab-klaim" },
  { name: "login", url: "/login/" },
  { name: "home", url: "/" },
  { name: "peraturan-waralaba", url: "/peraturan-waralaba/" },
  { name: "daftar-outlet", url: "/daftar-outlet/" },
  // Signed-in pages: the real profile scripts draw them from made-up data (scripts/lib/render-profile.mjs).
  { name: "profil-franchisee", url: "/__profil/franchisee", profile: { roles: ["franchisee"] } },
  { name: "profil-franchisor", url: "/__profil/franchisor", profile: { roles: ["franchisor"] } },
  { name: "profil-franchisor-listing", url: "/__profil/listing", profile: { roles: ["franchisor"] }, search: "?tab=listing",
    data: { application_history: [{ review_id: "r1", brand_name: "Uji", awaiting_declaration: true }] }, need: "section#bukti-merek" },
];
const VIEWPORTS = [
  { name: "laptop", width: 1366, height: 700 },
  { name: "tablet", width: 600, height: 900 },
  { name: "tablet-wide", width: 820, height: 1100 },
  { name: "phone", width: 390, height: 800 },
];
const BLOCKS = ".elementor-section, .elementor-column, .elementor-widget-wrap, .e-con, .tab-content, " +
  ".registration-tabs-wrapper, .form-section-card, header, footer, h1, " +
  ".fr-profile-main, .fr-profile-hero, .fr-profile-layout, .fr-profile-tabs, .fr-profile-panel, .fr-profile-next-action, .fr-profile-stat, .fr-profile-notice, .fr-profile-applicant";
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf" };

/** Runs inside the page. */
function measure(blocks, show) {
  if (show) {
    for (const tab of document.querySelectorAll(".tab-content")) tab.style.display = tab.id === show ? "block" : "none";
  }
  const out = {};
  const seen = {};
  for (const el of document.querySelectorAll(blocks)) {
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const style = getComputedStyle(el);
    const outer = el.parentElement.getBoundingClientRect();
    const inner = getComputedStyle(el.parentElement);
    // The space the parent actually offers: its box without its own padding and border.
    const parent = {
      left: outer.left + parseFloat(inner.paddingLeft) + parseFloat(inner.borderLeftWidth),
      right: outer.right - parseFloat(inner.paddingRight) - parseFloat(inner.borderRightWidth),
    };
    parent.width = parent.right - parent.left;
    const label = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
      (el.dataset.id ? "[" + el.dataset.id + "]" : "") + "." + [...el.classList].slice(0, 2).join(".");
    seen[label] = (seen[label] || 0) + 1;
    const left = box.left - parent.left;
    const right = parent.right - box.right;
    out[label + (seen[label] > 1 ? " #" + seen[label] : "")] = {
      padding: style.padding,
      margin: style.marginTop + " " + style.marginBottom,
      background: style.backgroundImage.replace(/url\("[^"]*\/([^/"]+)"\)/g, "url($1)") + " " + style.backgroundColor,
      widthPercent: parent.width ? Math.round((box.width / parent.width) * 100) : 0,
      centred: Math.abs(left - right) <= 4,
      fontSize: el.tagName === "H1" ? style.fontSize : undefined,
    };
  }
  // Sideways overflow is kept in the baseline: it may not appear or grow unnoticed.
  const bar = document.querySelector(".registration-tabs");
  const cut = bar ? [...bar.querySelectorAll(".tab-btn")].filter((b) => b.getBoundingClientRect().right > window.innerWidth).length : 0;
  out["page"] = { sideScroll: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) };
  // The top menu scrolls when it does not fit; a link left of the screen could never be reached.
  const lost = [...document.querySelectorAll(".elementor-element-e81b515 li")].filter((li) => li.getBoundingClientRect().width && li.getBoundingClientRect().left < 0).length;
  // Signed in, the phone menu's sign-in item becomes the account; wider screens must still hide it.
  const phoneItem = window.innerWidth >= 768 && document.querySelector("li.fr-phone-account");
  let doubled = 0;
  if (phoneItem) {
    phoneItem.classList.add("fr-auth-nav-account");
    doubled = getComputedStyle(phoneItem).display === "none" ? 0 : 1;
    phoneItem.classList.remove("fr-auth-nav-account");
  }
  return { blocks: out, cut, lost, doubled };
}

/** Rules that hold whatever the baseline says. */
function brokenRules(result, page) {
  const problems = [];
  if (result.cut) problems.push(result.cut + " form tab(s) are off the screen");
  if (result.doubled) problems.push("the phone menu's account item shows on a wide screen");
  if (result.lost) problems.push(result.lost + " top menu link(s) start left of the screen");
  if (page.show) {
    const key = Object.keys(result.blocks).find((k) => k.startsWith("div#" + page.show));
    const tab = key && result.blocks[key];
    if (!tab) problems.push(page.show + " is not on the page");
    else if (tab.widthPercent < 95 || !tab.centred) problems.push(page.show + " does not fill its column (" + tab.widthPercent + "%)");
  }
  if (page.need && !Object.keys(result.blocks).some((k) => k.startsWith(page.need))) problems.push(page.need + " is not on the page");
  return problems;
}

function differences(before, after) {
  const list = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!after[key]) { list.push("gone: " + key); continue; }
    if (!before[key]) { list.push("new: " + key); continue; }
    for (const prop of ["padding", "margin", "background", "widthPercent", "centred", "fontSize", "sideScroll"]) {
      const a = before[key][prop];
      const b = after[key][prop];
      // Fonts differ between Windows and the Linux check machine, so an already-overflowing page may
      // measure a few pixels apart. Overflow appearing or disappearing still fails.
      const sameOverflow = prop === "sideScroll" && a > 0 && b > 0 && Math.abs(a - b) <= 8;
      if (prop === "widthPercent" ? Math.abs((a || 0) - (b || 0)) > 3 : a !== b && !sameOverflow) list.push(key + " " + prop + ": " + a + " -> " + b);
    }
  }
  return list;
}

function findChrome() {
  const options = [process.env.CHROME_BIN,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  const found = options.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error("Chrome not found; set CHROME_BIN");
  return found;
}

/** The top bar and footer the build puts around pages that are written on their own. */
const frame = () => addPhoneAccountLinks(fs.readFileSync(path.join(ROOT, "templates", "peluang-usaha-tpl.html"), "utf8")
  .replace("</head>", '<link rel="stylesheet" href="/css/legacy-shell.css">\n</head>'));

/** The /profil page as a signed-in user sees it, with its scripts already run. */
async function profilePages() {
  const astro = fs.readFileSync(path.join(ROOT, "src", "pages", "profil", "index.astro"), "utf8");
  const shell = astro.slice(astro.indexOf("<!doctype html>")).replace("{title}", "Profil").replace(/<script[^>]*><\/script>\s*/g, "");
  const slot = /(data-profile-root>)[\s\S]*?(<\/section>\s*<\/main>)/;
  if (!slot.test(shell)) throw new Error("the profile page shell changed: update profilePages()");
  const pages = new Map();
  for (const page of PAGES.filter((p) => p.profile)) {
    const inner = await renderProfile(page.profile, { search: page.search || "", data: page.data });
    pages.set(page.url, useSiteShell(shell.replace(slot, (_, open, close) => open + inner + close), frame()));
  }
  return pages;
}

function serve(virtual) {
  const server = createServer((req, res) => {
    if (virtual.has(req.url)) { res.writeHead(200, { "Content-Type": MIME[".html"] }).end(virtual.get(req.url)); return; }
    let file;
    try { file = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname)); } catch { file = null; }
    if (!file || (file !== ROOT && !file.startsWith(ROOT + path.sep))) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    // Cloudflare Pages serves public/ at the root.
    if (!fs.existsSync(file)) file = path.join(ROOT, "public", path.relative(ROOT, file));
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
    // The build adds the shared stylesheet and the phone sign-in links to every copied page; measure what visitors get.
    if (path.extname(file) === ".html") {
      const own = addPhoneAccountLinks(fs.readFileSync(file, "utf8"));
      const html = path.relative(ROOT, file).replaceAll("\\", "/") === "peraturan-waralaba/index.html" ? useSiteShell(own, frame()) : own;
      // auth-gate.js adds the account styles once someone is signed in.
      const sheets = (html.includes("/js/auth-gate.js") ? ["auth-clerk.css"] : [])
        .concat(html.includes("/css/legacy-shell.css") ? [] : ["legacy-shell.css"]);
      res.writeHead(200, { "Content-Type": MIME[".html"] })
        .end(html.replace("</head>", sheets.map((name) => `<link rel="stylesheet" href="/css/${name}">\n`).join("") + "</head>"));
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function startChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
  const chrome = spawn(findChrome(), ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    "--no-first-run", "--hide-scrollbars", "--disable-gpu", ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !(fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n")); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const [port, wsPath] = fs.readFileSync(portFile, "utf8").split("\n");
  const socket = new WebSocket("ws://127.0.0.1:" + port + wsPath.trim());
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map();
  const listeners = [];
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      message.error ? reject(new Error(message.error.message)) : resolve(message.result);
    } else listeners.forEach((fn) => fn(message));
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const close = async () => {
    await send("Browser.close").catch(() => {});
    await new Promise((r) => (chrome.exitCode !== null ? r() : chrome.once("exit", r)));
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp folder */ }
  };
  return { send, listeners, close };
}

async function run() {
  const args = process.argv.slice(2);
  const update = args.includes("--update");
  const shots = args.includes("--shots") ? path.resolve(args[args.indexOf("--shots") + 1]) : null;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const server = await serve(await profilePages());
  const origin = "http://127.0.0.1:" + server.address().port;
  const chrome = await startChrome();
  const results = {};
  const failures = [];
  try {
    for (const view of VIEWPORTS) {
      for (const page of PAGES) {
        const key = page.name + " @ " + view.name;
        const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
        const send = (method, params) => chrome.send(method, params, sessionId);
        await send("Page.enable");
        await send("Emulation.setDeviceMetricsOverride", { width: view.width, height: view.height, deviceScaleFactor: 1, mobile: false });
        await send("Emulation.setScriptExecutionDisabled", { value: true });
        // Nothing outside this machine may decide the result.
        await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
        const gate = (message) => {
          if (message.sessionId !== sessionId || message.method !== "Fetch.requestPaused") return;
          const local = message.params.request.url.startsWith(origin) || message.params.request.url.startsWith("data:");
          send(local ? "Fetch.continueRequest" : "Fetch.failRequest",
            local ? { requestId: message.params.requestId } : { requestId: message.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        };
        chrome.listeners.push(gate);
        const loaded = new Promise((resolve) => {
          const done = (message) => { if (message.sessionId === sessionId && message.method === "Page.loadEventFired") resolve(); };
          chrome.listeners.push(done);
          setTimeout(resolve, 20000).unref();
        });
        await send("Page.navigate", { url: origin + page.url });
        await loaded;
        const evaluated = await send("Runtime.evaluate", {
          expression: "(" + measure.toString() + ")(" + JSON.stringify(BLOCKS) + "," + JSON.stringify(page.show || "") + ")",
          returnByValue: true,
        });
        if (evaluated.exceptionDetails) throw new Error(key + ": " + evaluated.exceptionDetails.text);
        const result = evaluated.result.value;
        if (Object.keys(result.blocks).length <= 1) failures.push(key + ": nothing to measure; is the page missing?");
        results[key] = result.blocks;
        for (const problem of brokenRules(result, page)) failures.push(key + ": " + problem);
        if (shots) {
          const image = await send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(path.join(shots, page.name + "-" + view.name + ".png"), Buffer.from(image.data, "base64"));
        }
        chrome.listeners.length = 0;
        await chrome.send("Target.closeTarget", { targetId });
      }
    }
  } finally {
    await chrome.close();
    server.close();
  }
  // JSON round trip drops the undefined fields, so both sides compare alike.
  const current = JSON.parse(JSON.stringify(results));
  if (update && !failures.length) {
    fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
    fs.writeFileSync(BASELINE, JSON.stringify(current, null, 1) + "\n");
    console.log("Layout baseline saved: " + Object.keys(current).length + " page views.");
    return;
  }
  if (!update) {
    if (!fs.existsSync(BASELINE)) throw new Error("no baseline yet: look at --shots, then run --update");
    const baseline = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
    for (const key of Object.keys(baseline)) if (!current[key]) failures.push(key + ": in the baseline but no longer checked");
    for (const key of Object.keys(current)) {
      if (!baseline[key]) { failures.push(key + ": no baseline (run --update after looking at it)"); continue; }
      const changes = differences(baseline[key], current[key]);
      if (changes.length) failures.push(key + ": " + changes.length + " layout change(s)\n    " + changes.slice(0, 6).join("\n    "));
    }
  }
  if (failures.length) {
    console.error("LAYOUT CHECK FAILED\n  " + failures.join("\n  "));
    console.error("\nIf a change is intended: look at it with --shots, then accept it with --update.");
    process.exitCode = 1;
  } else console.log("Layout check passed: " + Object.keys(current).length + " page views.");
}

await run();
