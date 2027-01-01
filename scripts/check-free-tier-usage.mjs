// Fails when yesterday or today passed half of a daily free limit, so the owner hears about it
// early. Prints pass or fail only: the run log of a public repository is public.
const LIMITS = { "server requests": 100000, "database rows read": 5000000, "database rows written": 100000, "stored file bytes": 10e9 };
const WARN_AT = 0.5;

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;

const QUERY = `query($account: string!, $since: Date!) {
  viewer { accounts(filter: { accountTag: $account }) {
    pages: pagesFunctionsInvocationsAdaptiveGroups(limit: 1000, filter: { date_geq: $since }) { sum { requests } dimensions { date } }
    workers: workersInvocationsAdaptive(limit: 1000, filter: { date_geq: $since }) { sum { requests } dimensions { date } }
    d1: d1AnalyticsAdaptiveGroups(limit: 1000, filter: { date_geq: $since }) { sum { rowsRead rowsWritten } dimensions { date } }
    r2: r2StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $since }) { max { payloadSize } dimensions { date bucketName } }
  } }
}`;

export function highestDay(rows, field) {
  const days = new Map();
  for (const row of rows) days.set(row.dimensions.date, (days.get(row.dimensions.date) || 0) + Number(row.sum[field] || 0));
  return Math.max(0, ...days.values());
}

// Storage is a size, not a sum of events: the largest size of each bucket on a day, added together.
export function storedBytes(rows) {
  return highestDay(rows.map((row) => ({ dimensions: row.dimensions, sum: { bytes: row.max?.payloadSize } })), "bytes");
}

export function overHalf(usage) {
  return Object.keys(LIMITS).filter((name) => (usage[name] || 0) >= LIMITS[name] * WARN_AT);
}

// Brand proof uploads are open only while this date lies ahead (functions/_brand-proof-core.js). A run with room to
// spare renews it. A busy day, a failed run or a stopped schedule lets it lapse, and new uploads close by themselves.
const DATABASE_ID = "812cd8ac-edd0-45d9-981f-c9a15358317b";
const RENEW_SQL = "UPDATE brand_proof_control SET capacity_confirmed_until = datetime('now', '+7 days'), "
  + "updated_at = datetime('now') WHERE control_key = ? AND auto_enabled = 1";

export async function renewProofHeadroom(over, fetchImpl = fetch) {
  if (over.length) return false;
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql: RENEW_SQL, params: ["site_franchisee_id"] }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) throw new Error("The upload headroom date could not be renewed.");
  return true;
}

async function main() {
  if (!token || !account) throw new Error("The Cloudflare account and token are not set.");
  const since = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { account, since } }),
  });
  const body = await response.json().catch(() => null);
  const data = body?.data?.viewer?.accounts?.[0];
  if (!response.ok || body?.errors?.length || !data) throw new Error("Usage could not be read with this token.");

  const over = overHalf({
    "server requests": highestDay([...data.pages, ...data.workers], "requests"),
    "database rows read": highestDay(data.d1, "rowsRead"),
    "database rows written": highestDay(data.d1, "rowsWritten"),
    "stored file bytes": storedBytes(data.r2),
  });
  for (const name of Object.keys(LIMITS)) console.log(`${over.includes(name) ? "FAIL" : "PASS"} ${name}`);
  if (over.length) process.exit(1);
  await renewProofHeadroom(over);
  console.log("PASS upload headroom date renewed");
}

if (process.argv.includes("--self-test")) {
  const rows = [
    { dimensions: { date: "a" }, sum: { requests: 30000 } },
    { dimensions: { date: "a" }, sum: { requests: 25000 } },
    { dimensions: { date: "b" }, sum: { requests: 10 } },
  ];
  const result = overHalf({ "server requests": highestDay(rows, "requests"), "database rows read": 1 });
  const stored = storedBytes([
    { dimensions: { date: "a", bucketName: "x" }, max: { payloadSize: 3e9 } },
    { dimensions: { date: "a", bucketName: "y" }, max: { payloadSize: 2e9 } },
  ]);
  const sent = [];
  const fake = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ success: true }) }; };
  const busy = await renewProofHeadroom(result, fake);
  const quiet = await renewProofHeadroom([], fake);
  if (result.join() !== "server requests" || stored !== 5e9 || busy || !quiet || sent.length !== 1 || sent[0].sql !== RENEW_SQL) {
    console.error("FAIL self-test");
    process.exit(1);
  }
  console.log("PASS self-test");
} else {
  main().catch((error) => {
    console.error(`FAIL ${error.message}`);
    process.exit(1);
  });
}
