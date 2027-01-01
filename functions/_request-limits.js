// Keeps the server addresses inside the free daily limits. Every address in functions/ is either listed
// here, behind the sign-in check (which applies "signed-in"), or named with a reason in
// scripts/check-request-limits.mjs.
//
// burst   calls one visitor may make in BURST_SECONDS, counted in memory (costs nothing).
// visitor calls one visitor (or account) may make in a day, counted in the database.
// total   calls everyone together may make in a day. A refused call writes nothing.
export const REQUEST_LIMITS = {
  "auth-config": { burst: 20 },
  "brand-match": { burst: 10, visitor: 100, total: 2000 },
  "get-franchises": { burst: 10, visitor: 60, total: 1000 },
  "listing-report": { burst: 5, visitor: 10, total: 200 },
  "premium-event": { burst: 10, visitor: 20, total: 500 },
  "premium-promo": { burst: 10 },
  "product-event": { burst: 10, visitor: 50, total: 2000 },
  "proposal-download": { burst: 3 },
  "signed-in": { visitor: 1000, total: 20000 },
  // Files stay stored and storage beyond the free 10 GB is billed, so uploads have their own, smaller cap.
  "upload": { visitor: 20, total: 100 },
};

export const BURST_SECONDS = 10;

const BURST_MEMORY = 5000;
const recent = new Map();

// Cloudflare sets this header on every request that reaches the site. An IPv6 visitor holds a whole
// block of addresses, so the block is what counts.
export function visitorAddress(request) {
  const address = (request.headers.get("cf-connecting-ip") || "").trim().toLowerCase();
  if (!address.includes(":")) return address;
  const [head, tail = ""] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (address.includes("::")) {
    const after = tail ? tail.split(":") : [];
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return groups.slice(0, 4).join(":");
}

export function burstExceeded(name, who, limit, now = Date.now()) {
  const key = `${name}:${who}`;
  let entry = recent.get(key);
  if (!entry || now - entry.start >= BURST_SECONDS * 1000) {
    if (recent.size >= BURST_MEMORY) recent.clear();
    entry = { start: now, count: 0 };
    recent.set(key, entry);
  }
  entry.count += 1;
  return entry.count > limit;
}

export function resetBurstMemory() {
  recent.clear();
}

// Counts one call against the day's caps. A database that cannot answer must not take the site
// down, so the call is allowed then; the burst limit above still applies.
export async function dailyCapReached(db, name, who, limit, now = new Date()) {
  if (!db || (!limit.visitor && !limit.total)) return false;
  const day = now.toISOString().slice(0, 10);
  const buckets = [
    limit.visitor ? { bucket: `${name}:${who}`, cap: limit.visitor } : null,
    limit.total ? { bucket: name, cap: limit.total } : null,
  ].filter(Boolean);
  try {
    const found = await db
      .prepare(`SELECT bucket, used FROM request_limits WHERE day = ? AND bucket IN (${buckets.map(() => "?").join(",")})`)
      .bind(day, ...buckets.map((item) => item.bucket))
      .all();
    const used = new Map((found.results || []).map((row) => [row.bucket, Number(row.used)]));
    if (buckets.some((item) => (used.get(item.bucket) || 0) >= item.cap)) return true;

    const statements = buckets.map((item) => db
      .prepare(
        `INSERT INTO request_limits (day, bucket, used) VALUES (?, ?, 1)
         ON CONFLICT(day, bucket) DO UPDATE SET used = used + 1 WHERE used < ?`,
      )
      .bind(day, item.bucket, item.cap));
    // The first counted call of a day for this address also clears the earlier days.
    if (limit.total && !used.has(name)) {
      statements.push(db.prepare("DELETE FROM request_limits WHERE day < ?").bind(day));
    }
    await db.batch(statements);
    return false;
  } catch {
    return false;
  }
}

// For an address open to anyone: returns the refusal to send, or null when the call may go on.
export async function limitRequest(request, env, name) {
  const limit = REQUEST_LIMITS[name];
  if (!limit) throw new Error(`No request limit is declared for ${name}`);
  const address = visitorAddress(request);
  if (!address) return null;
  if (limit.burst && burstExceeded(name, address, limit.burst)) {
    return refusal("Terlalu banyak permintaan. Coba lagi sebentar lagi.", BURST_SECONDS);
  }
  if (!limit.visitor && !limit.total) return null;
  const who = await hashVisitor(env, address);
  if (await dailyCapReached(env.franchise_db, name, who, limit)) {
    return refusal("Batas harian sudah tercapai. Coba lagi besok.", secondsToNextDay());
  }
  return null;
}

// For a signed-in account, after its sign-in has been checked.
export async function accountCapReached(request, env, accountId) {
  if (!visitorAddress(request)) return false;
  return dailyCapReached(env.franchise_db, "signed-in", accountId, REQUEST_LIMITS["signed-in"]);
}

// For a file upload, after sign-in and before the file is read. The admin is not held back.
export async function uploadCapReached(request, env, actor) {
  if (!visitorAddress(request)) return false;
  if ((actor.roles || []).some((item) => (item.role || item) === "admin")) return false;
  return dailyCapReached(env.franchise_db, "upload", actor.id, REQUEST_LIMITS.upload);
}

// Addresses are not stored: only a fingerprint that changes every day.
async function hashVisitor(env, address) {
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${env.USER_BLOCK_SALT || "request-limits"}|${day}|${address}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest).slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function secondsToNextDay(now = Date.now()) {
  return Math.ceil((86400000 - (now % 86400000)) / 1000);
}

function refusal(message, retryAfter) {
  return new Response(JSON.stringify({ success: false, error: "REQUEST_LIMIT", message }), {
    status: 429,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfter),
    },
  });
}
