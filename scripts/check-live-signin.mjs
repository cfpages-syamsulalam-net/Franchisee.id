// Checks the published site the way a visitor's browser starts sign-in. A page answering 200 is not enough:
// a wrong sign-in setting leaves every page up while nobody can log in. Prints no setting values.
const SITE = process.env.LIVE_BASE || "https://franchisee.id";

export async function checkSignin(fetchImpl = fetch, site = SITE) {
  const problems = [];
  const get = (url, headers = {}) => fetchImpl(url, { headers: { "Cache-Control": "no-cache", ...headers } });

  const config = await get(`${site}/auth-config`);
  const key = config.ok ? String((await config.json()).publishableKey || "") : "";
  const host = key.startsWith("pk_live_") ? Buffer.from(key.slice(8), "base64").toString("utf8") : "";
  if (!/^[a-z0-9.-]+\.franchisee\.id\$$/.test(host)) {
    problems.push("the sign-in setting served by /auth-config is missing or not the live one");
  } else {
    const environment = await get(`https://${host.slice(0, -1)}/v1/environment?_clerk_js_version=6.17.0`, { Origin: site });
    if (!environment.ok) problems.push(`the sign-in service refuses the setting (${environment.status})`);
  }

  for (const page of ["/login/", "/daftar/", "/js/auth-clerk-core.js"]) {
    const response = await get(`${site}${page}`);
    const text = response.ok ? await response.text() : "";
    if (!response.ok) problems.push(`${page} answers ${response.status}`);
    if (/placeholder_review|\b(pk|sk)_placeholder|data-[a-z-]*token="removed"/i.test(text)) problems.push(`${page} holds a dummy value`);
    // A key built into the script is used without asking, so it must be the one the site serves.
    const built = page.endsWith(".js") ? text.match(/const PUBLIC_CLERK_PUBLISHABLE_KEY = "([^"]+)";/)?.[1] : "";
    if (built && built !== key) problems.push(`${page} has a different sign-in setting from /auth-config`);
  }
  const script = await get(`${site}/clerk/clerk.browser.js`);
  if (!script.ok) problems.push(`the sign-in script answers ${script.status}`);
  for (const api of ["/profile-data", "/dashboard-data"]) {
    const response = await get(`${site}${api}`);
    if (response.status !== 401) problems.push(`${api} answers ${response.status} to a signed-out visitor, expected 401`);
  }
  // The brochure PDF is built in the visitor's browser, which needs the picture storage to let site pages read it.
  const picture = await get("https://assets.franchisee.id/live-check?pdf", { Origin: site });
  if (picture.headers.get("access-control-allow-origin") !== site) problems.push("the picture storage no longer lets site pages read brochure pictures");
  return problems;
}

async function selfTest() {
  const fake = (key) => async (url) => ({
    ok: true,
    headers: new Headers({ "access-control-allow-origin": "https://example.test" }),
    status: String(url).includes("-data") ? 401 : 200,
    json: async () => ({ publishableKey: key }),
    text: async () => "",
  });
  const live = "pk_live_" + Buffer.from("clerk.franchisee.id$").toString("base64");
  const bad = await checkSignin(fake("pk_" + "placeholder_review"), "https://example.test");
  const good = await checkSignin(fake(live), "https://example.test");
  if (!bad.length || good.length) throw new Error(`self-test failed: bad=${bad.length} good=${good.join("; ")}`);
  console.log("self-test passed: a dummy setting fails, a live one passes");
}

async function main() {
  if (process.argv.includes("--self-test")) return selfTest();
  let problems = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    problems = await checkSignin().catch((error) => [`check could not run: ${error.message}`]);
    if (!problems.length) return console.log("live sign-in check passed");
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
  console.error("LIVE SIGN-IN CHECK FAILED:\n  " + problems.join("\n  "));
  process.exit(1);
}
main();
