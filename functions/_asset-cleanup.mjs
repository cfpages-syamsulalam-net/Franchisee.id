/**
 * Shared object-cleanup policy for the scheduled drain and the account-erasure batch.
 *
 * One module so the two paths cannot drift: the same bucket aliases, the same admissibility rules, the same
 * reference checks and the same guarded outbox transitions. The outbox has only three schema statuses
 * (`pending`, `failed_retryable`, `done`), so the workflow state lives in `reason` with explicit versioned values:
 *
 *   - `erasure:v1:ready`    the only work that is ever sent; unversioned legacy rows wait for reconciliation
 *   - `erasure:v1:claimed`  claimed by a drain run; never selected again by age
 *   - `erasure:v1:held`     uncertain outcome; leave for reconciliation, never auto-retry
 *   - `erasure:v1:writing`  an upload reserved this key before storing it; removed when the object is linked, never
 *                           sent, and reported once it is stale
 *
 * `runCleanup` below is the only consumer. The scheduled script and `drainAssetCleanup` differ only in the
 * database and storage adapters they hand it. It deletes only on a complete decision: one row per claim with an
 * explicit "not referenced", and every stored value that needed decoding, classified.
 */
import { namedPaths, namesKey } from "./_object-paths.mjs";

export class CleanupError extends Error {}

export const CLEANUP_READY_REASON = "erasure:v1:ready";
export const CLEANUP_CLAIMED_REASON = "erasure:v1:claimed";
export const CLEANUP_HELD_REASON = "erasure:v1:held";
export const CLEANUP_WRITING_REASON = "erasure:v1:writing";
export const MAX_CLEANUP_ATTEMPTS = 5;
export const PUBLIC_BUCKET = "franchise-assets";
export const PRIVATE_BUCKET = "franchise-assets-private";
export const PROTECTED_KEY_PREFIX = "premium-receipts/";

const BUCKETS = Object.freeze({
  FRANCHISE_ASSETS: PUBLIC_BUCKET,
  "franchise-assets": PUBLIC_BUCKET,
  FRANCHISE_ASSETS_PRIVATE: PRIVATE_BUCKET,
  "franchise-assets-private": PRIVATE_BUCKET,
});

const PUBLIC_ALIASES = Object.freeze(["FRANCHISE_ASSETS", PUBLIC_BUCKET]);

/** Canonical physical bucket name for a stored binding label or physical name; null when unknown. */
export function resolveBucket(stored) {
  if (typeof stored !== "string" || !stored) return null;
  return Object.prototype.hasOwnProperty.call(BUCKETS, stored) ? BUCKETS[stored] : null;
}

/** The binding label and physical name forms that identify one canonical bucket in outbox rows. */
export function bucketAliases(bucket) {
  const canonical = resolveBucket(bucket);
  if (canonical === PUBLIC_BUCKET) return [...PUBLIC_ALIASES];
  if (canonical === PRIVATE_BUCKET) return ["FRANCHISE_ASSETS_PRIVATE", PRIVATE_BUCKET];
  return [];
}

export function isProtectedBucket(bucket) {
  return resolveBucket(bucket) === PRIVATE_BUCKET;
}

/** Validate and return a key, or null when it cannot be addressed safely. */
export function validateCleanupKey(value) {
  if (typeof value !== "string") return null;
  if (!value || value.length > 1024) return null;
  if (value.startsWith("/") || value.endsWith("/")) return null;
  if (value.includes("\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.includes("?") || value.includes("#") || value.includes("%")) return null;
  if (value === "." || value === "..") return null;
  if (value === "premium-receipts" || value.startsWith(PROTECTED_KEY_PREFIX)) return null;
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return value;
}

/**
 * Decide whether a stored outbox tuple is an admissible cleanup target.
 * Returns `{ ok: true, bucket, key }` with the canonical public bucket, or `{ ok: false, code }`.
 */
export function classifyCleanupObject(storedBucket, storedKey) {
  const bucket = resolveBucket(storedBucket);
  if (!bucket) return { ok: false, code: "unknown_bucket" };
  if (bucket === PRIVATE_BUCKET) return { ok: false, code: "protected_bucket" };
  const key = validateCleanupKey(storedKey);
  if (!key) return { ok: false, code: "invalid_key" };
  if (key === "premium-receipts" || key.startsWith(PROTECTED_KEY_PREFIX)) {
    return { ok: false, code: "protected_key" };
  }
  return { ok: true, bucket, key };
}

// Ready work that may be sent now. Held, claimed, exhausted and still-cooling rows are left out before LIMIT.
// The cooldown after attempts 1-4 is 1, 2, 4 and 8 minutes.
const ELIGIBLE_SQL = `status IN ('pending', 'failed_retryable')
  AND reason = 'erasure:v1:ready'
  AND attempts < ?
  AND r2_bucket IS NOT NULL AND length(r2_bucket) > 0
  AND r2_key IS NOT NULL AND length(r2_key) > 0
  AND (attempts = 0 OR updated_at <= datetime('now',
    CASE attempts WHEN 1 THEN '-1 minutes' WHEN 2 THEN '-2 minutes' WHEN 3 THEN '-4 minutes' ELSE '-8 minutes' END))`;

const CLAIMED_VERSION_SQL = `id = ? AND r2_bucket = ? AND r2_key = ? AND status = ? AND reason = 'erasure:v1:claimed' AND attempts = ?`;

const PRIVATE_LABELS = "('FRANCHISE_ASSETS_PRIVATE', 'franchise-assets-private')";
const notIn = (column) => `${column} NOT IN (SELECT value FROM json_each(?))`;

export const MAX_ODD_VALUES = 100;
export const MAX_ODD_BYTES = 32 * 1024;

// Every stored value that can carry an address: source, table, row id column, value columns, what erasure removes.
const URL_SOURCES = [
  ["asset", "franchise_assets", "t.id", ["public_url", "legacy_url"], "assets"],
  ["cache", "ocr_content_cache", "t.content_hash", ["source_url"], "cache"],
  ["ocr_job", "ocr_jobs", "t.asset_id", ["source_url"], "assets"],
  ["listing", "franchises", "t.id", ["logo_url", "cover_url", "gallery_urls", "video_url", "proposal_url"], "brands"],
  ["edit", "listing_edit_suggestions", "t.id", ["old_value", "suggested_value"], "edits"],
  ["rebuild", "site_rebuild_requests", null, ["metadata"], null],
];

/**
 * Values the literal match cannot settle: an address with an escape, a backslash or a dot segment. Only a string
 * that can be an address counts (it has `http`, or is a path without spaces), as `_object-paths.mjs` reads it, so
 * "dan/atau 50%" in a description does not. `values` is `[source, row id, column values in listed order]`, so each
 * original value keeps its source, row and column; `test` is true when any column holds such an address.
 */
function oddParts(source, columns) {
  // In a JSON document the escapes for a line break, a tab or a quote say nothing about an address.
  const plain = `CASE WHEN substr(ltrim(value), 1, 1) IN ('{', '[', '"')
      THEN replace(replace(replace(replace(replace(value, char(92, 92), '%'), char(92) || 'n', ' '), char(92) || 'r', ' '), char(92) || 't', ' '), char(92) || '"', ' ')
      ELSE value END`;
  const list = columns.map((column) => `t.${column}`).join(", ");
  const values = `json_array('${source}', t.rowid, ${list})`;
  // `l` walks each string inside a document; a plain value is its own single string. A backslash left in the raw
  // text (an escaped slash or letter) counts for every address in that value.
  const test = `EXISTS (SELECT 1 FROM (SELECT value AS v, ${plain} AS x FROM json_each(json_array(${list})) WHERE value IS NOT NULL) AS s,
      json_tree(CASE WHEN json_valid(s.v) THEN s.v ELSE json_quote(s.v) END) AS l
      WHERE l.type = 'text'
        AND (instr(lower(l.atom), 'http') > 0
          OR ((instr(l.atom, ' ') = 0 OR instr(l.atom, char(10)) > 0) AND instr(l.atom, '/') + instr(l.atom, char(92)) > 0))
        AND (l.atom GLOB '*[%\\]*' OR l.atom GLOB '*./*' OR l.atom GLOB '*/.*' OR instr(s.x, char(92)) > 0))`;
  return { values, test };
}

/**
 * D1 refuses more than 5 SELECTs in one compound statement (plain SQLite allows 500), so a longer chain is grouped
 * in fives. Order, parameters and the column names of the first operand are unchanged.
 */
export function compound(selects, operator = "UNION ALL") {
  if (selects.length <= 5) return selects.join(`\n    ${operator} `);
  const groups = [];
  for (let start = 0; start < selects.length; start += 5) {
    groups.push(`SELECT * FROM (${compound(selects.slice(start, start + 5), operator)})`);
  }
  return compound(groups, operator);
}

/** One row per source row with such a value, `odd` being that array. `UNION ALL` operands and their parameters. */
export function oddValueSelects(gone = {}) {
  const params = [];
  const selects = URL_SOURCES.map(([source, table, id, columns, kind]) => {
    const { values, test } = oddParts(source, columns);
    if (id) params.push(JSON.stringify([...(gone[kind] || [])]));
    return `SELECT ${values} AS odd FROM ${table} t WHERE ${id ? `${notIn(id)} AND ` : ""}${test}`;
  });
  return { selects, params };
}

/**
 * The paths named by the `odd` values of one reply, or null when the reply does not carry them whole: each value is
 * a known source, a row ID and every listed column of that source, each source row once, within the same bounds as
 * the query that returned it.
 */
export function oddValuePaths(values) {
  if (!Array.isArray(values) || values.length > MAX_ODD_VALUES) return null;
  const encoder = new TextEncoder();
  const paths = [];
  const rows = new Set();
  let bytes = 0;
  for (const value of values) {
    if (typeof value !== "string") return null;
    bytes += encoder.encode(value).length;
    if (bytes > MAX_ODD_BYTES) return null;
    let columns;
    try {
      columns = JSON.parse(value);
    } catch {
      return null;
    }
    const source = Array.isArray(columns) && URL_SOURCES.find(([name]) => name === columns[0]);
    if (!source || columns.length !== 2 + source[3].length || !Number.isSafeInteger(columns[1])) return null;
    const row = `${columns[0]}:${columns[1]}`;
    if (rows.has(row)) return null;
    rows.add(row);
    for (const column of columns.slice(2)) {
      if (column === null) continue;
      const named = typeof column === "string" ? namedPaths(column) : null;
      if (!named) return null;
      paths.push(...named);
    }
  }
  return paths;
}

/**
 * Everything that can still name an object, for both the erasure planner and the consumer. The caller supplies a
 * `cand(id, k)` relation and what it is about to remove (nothing, for the consumer). Each source is read once. A
 * matching key with a null or unknown bucket counts; only an established private bucket is a different object.
 * `head(source)` is the select list; returns the `UNION ALL` operands and their parameters in order. With `odd`,
 * each operand also returns an `odd` column, so one pass over a source finds both its references and its exceptional
 * values; a row with only such a value has a null candidate.
 */
export function objectReferenceSelects(head, gone = {}, { odd = false } = {}) {
  const uses = (bucket, key) => `${key} = c.k AND (${bucket} IS NULL OR ${bucket} NOT IN ${PRIVATE_LABELS})`;
  // URLs under either public alias, including an encoded slash or space.
  const names = (column) => `instr(replace(replace(replace(COALESCE(${column}, ''), '%2F', '/'), '%2f', '/'), '%20', ' '), c.k) > 0`;
  const any = (source) => URL_SOURCES.find(([name]) => name === source)[3].map((column) => names(`t.${column}`)).join(" OR ");
  const sources = [
    ["asset", "franchise_assets", notIn("t.id"), `(${uses("t.r2_bucket", "t.r2_key")}) OR ${any("asset")}`, gone.assets],
    ["knowledge", "franchise_asset_knowledge", notIn("t.id"), uses("t.source_text_r2_bucket", "t.source_text_r2_key"), gone.knowledge],
    ["cache", "ocr_content_cache", notIn("t.content_hash"), `(${uses("t.text_r2_bucket", "t.text_r2_key")}) OR ${any("cache")}`, gone.cache],
    ["ocr_job", "ocr_jobs", notIn("t.asset_id"), any("ocr_job"), gone.assets],
    ["listing", "franchises", notIn("t.id"), any("listing"), gone.brands],
    ["edit", "listing_edit_suggestions", notIn("t.id"), any("edit"), gone.edits],
    ["rebuild", "site_rebuild_requests", null, any("rebuild"), null],
    // Another open job or write reservation. The planner leaves public-bucket jobs to its own conflict rule.
    [
      "outbox",
      "asset_cleanup_outbox",
      notIn("COALESCE(t.r2_bucket, '')"),
      `t.id <> c.id AND t.status IN ('pending', 'failed_retryable') AND ${uses("t.r2_bucket", "t.r2_key")}`,
      gone.jobBuckets,
    ],
  ];
  const params = [];
  const selects = sources.map(([source, table, exclude, condition, removed]) => {
    if (exclude) params.push(JSON.stringify([...(removed || [])]));
    const where = exclude ? `${exclude} AND ` : "";
    const urls = odd && URL_SOURCES.find(([name]) => name === source);
    if (!urls) {
      return `SELECT ${head(source)}${odd ? ", NULL AS odd" : ""} FROM ${table} t CROSS JOIN cand c WHERE ${where}(${condition})`;
    }
    const { values, test } = oddParts(source, urls[3]);
    return `SELECT ${head(source)}, CASE WHEN ${test} THEN ${values} END AS odd FROM ${table} t
      LEFT JOIN cand c ON (${condition}) WHERE ${where}(c.id IS NOT NULL OR ${test})`;
  });
  return { selects, params };
}

/** The next bounded page of work that may be claimed. */
export const PAGE_CLEANUP_SQL = `SELECT id, r2_bucket, r2_key, status, reason, attempts FROM asset_cleanup_outbox
WHERE ${ELIGIBLE_SQL} ORDER BY created_at, id LIMIT ?`;

/**
 * One statement decides every claimed job: a row per job still exactly as claimed, with `referenced` 0 or 1 and the
 * number of exceptional values, then one row per exceptional value. Each source is read a fixed number of times.
 */
export function claimedWorkQuery(claimed) {
  const tuples = claimed.map((job) => [job.id, job.r2_bucket, job.r2_key, job.status, job.reason, job.attempts]);
  const column = (index) => `json_extract(value, '$[${index}]')`;
  const refs = objectReferenceSelects(() => "c.id AS id", {}, { odd: true });
  const sql = `SELECT * FROM (WITH want AS MATERIALIZED (
      SELECT ${column(0)} AS id, ${column(1)} AS b, ${column(2)} AS k, ${column(3)} AS s, ${column(4)} AS reason, ${column(5)} AS n
      FROM json_each(?)
    ),
    cand AS MATERIALIZED (SELECT id, k FROM want),
    hits AS MATERIALIZED (${compound(refs.selects)}),
    refs AS MATERIALIZED (SELECT DISTINCT id FROM hits WHERE id IS NOT NULL),
    odd AS MATERIALIZED (SELECT DISTINCT odd FROM hits WHERE odd IS NOT NULL LIMIT ${MAX_ODD_VALUES + 1}),
    bound AS MATERIALIZED (SELECT CASE WHEN COUNT(*) <= ${MAX_ODD_VALUES}
      AND COALESCE(SUM(length(CAST(odd AS BLOB))), 0) <= ${MAX_ODD_BYTES} THEN COUNT(*) ELSE -1 END AS n FROM odd),
    checked AS (SELECT o.id, o.r2_bucket, o.r2_key, o.status, o.reason, o.attempts
      FROM want w CROSS JOIN asset_cleanup_outbox o
      ON o.id = w.id AND o.r2_bucket = w.b AND o.r2_key = w.k AND o.status = w.s AND o.reason = w.reason AND o.attempts = w.n)
    SELECT checked.*, CASE WHEN refs.id IS NULL THEN 0 ELSE 1 END AS referenced, bound.n AS odd_count, NULL AS odd
      FROM checked CROSS JOIN bound LEFT JOIN refs ON refs.id = checked.id
    UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, odd.odd FROM odd CROSS JOIN bound WHERE bound.n >= 0)`;
  return { sql, params: [JSON.stringify(tuples), ...refs.params] };
}

/** The page of eligible jobs; throws on anything untyped or duplicated. */
function readWork(rows) {
  const seen = new Set();
  for (const row of rows) {
    if (
      !row || typeof row !== "object" || typeof row.id !== "string" || !row.id || seen.has(row.id)
      || typeof row.r2_bucket !== "string" || typeof row.r2_key !== "string" || typeof row.reason !== "string"
      || (row.status !== "pending" && row.status !== "failed_retryable")
      || !Number.isSafeInteger(row.attempts) || row.attempts < 0
    ) {
      throw new CleanupError("cleanup read returned an invalid row");
    }
    seen.add(row.id);
  }
  return rows;
}

const CLAIM_FIELDS = ["id", "r2_bucket", "r2_key", "status", "reason", "attempts"];
const DECISION_FIELDS = [...CLAIM_FIELDS, "referenced", "odd_count", "odd"];

/** Every decision field and no other; a claim row has no value, a value row has nothing but the value. */
function decisionShape(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  if (Object.keys(row).length !== DECISION_FIELDS.length || !DECISION_FIELDS.every((name) => Object.hasOwn(row, name))) return false;
  if (row.id === null) return typeof row.odd === "string" && DECISION_FIELDS.slice(0, -1).every((name) => row[name] === null);
  return row.odd === null;
}

/**
 * The ids of the claimed jobs whose object is still named, or a label saying why the reply proves nothing: it must
 * carry each claim once, exactly as claimed, with a 0 or 1, and every exceptional value it counted, whole.
 */
function readDecision(rows, claimed) {
  const incomplete = { label: "reference check incomplete" };
  if (!Array.isArray(rows)) return incomplete;
  const byId = new Map(claimed.map((job) => [job.id, job]));
  const referenced = new Set();
  const seen = new Set();
  const odd = [];
  let count;
  for (const row of rows) {
    if (!decisionShape(row)) return incomplete;
    if (row.id === null) {
      odd.push(row.odd);
      continue;
    }
    const job = byId.get(row.id);
    if (!job || seen.has(row.id) || !CLAIM_FIELDS.every((name) => row[name] === job[name])) return incomplete;
    if (row.referenced !== 0 && row.referenced !== 1) return incomplete;
    if (!Number.isSafeInteger(row.odd_count) || row.odd_count < 0 || row.odd_count > MAX_ODD_VALUES) return incomplete;
    if (count !== undefined && row.odd_count !== count) return incomplete;
    count = row.odd_count;
    seen.add(row.id);
    if (row.referenced === 1) referenced.add(row.id);
  }
  if (seen.size !== claimed.length || odd.length !== count) return incomplete;
  const paths = oddValuePaths(odd);
  if (!paths) return { label: "reference check unreadable" };
  for (const job of claimed) if (namesKey(paths, job.r2_key)) referenced.add(job.id);
  return { referenced };
}

/** Resolves with the call, or rejects when the deadline passes; the caller treats that as an unknown outcome. */
export async function withDeadline(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CleanupError("deadline exceeded")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const CLAIM_CLEANUP_SQL = `UPDATE asset_cleanup_outbox
SET reason = 'erasure:v1:claimed', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP
WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND status = ? AND reason = ? AND attempts = ?`;

export const ACK_CLEANUP_SQL = `UPDATE asset_cleanup_outbox
SET status = 'done', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP, last_error = NULL
WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND status = ? AND reason = 'erasure:v1:claimed' AND attempts = ?`;

export const BACKOFF_CLEANUP_SQL = `UPDATE asset_cleanup_outbox
SET status = 'failed_retryable', reason = 'erasure:v1:ready', last_error = ?, updated_at = CURRENT_TIMESTAMP
WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND status = ? AND reason = 'erasure:v1:claimed' AND attempts = ?`;

export const HOLD_CLEANUP_SQL = `UPDATE asset_cleanup_outbox
SET reason = 'erasure:v1:held', last_error = ?, updated_at = CURRENT_TIMESTAMP
WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND status = ? AND reason = 'erasure:v1:claimed' AND attempts = ?`;

// Open work that no run can finish: anything not ready, exhausted or unsendable ready rows, and write reservations
// left over for 15 minutes. Cooling rows, later pages and uploads in progress are ordinary.
export const UNRESOLVED_CLEANUP_SQL = `SELECT COUNT(*) AS n FROM asset_cleanup_outbox
WHERE status IN ('pending', 'failed_retryable') AND NOT (
  (reason IS 'erasure:v1:ready' AND typeof(attempts) = 'integer' AND attempts >= 0 AND attempts < 5
    AND r2_bucket IS NOT NULL AND r2_bucket IN ('FRANCHISE_ASSETS', 'franchise-assets') AND length(r2_key) > 0)
  OR (reason IS 'erasure:v1:writing' AND updated_at > datetime('now', '-15 minutes'))
)`;

export const OUTBOX_OPEN_CONFLICT_SQL = `SELECT id, status, reason, attempts FROM asset_cleanup_outbox
WHERE status IN ('pending', 'failed_retryable') AND r2_bucket IN (?, ?) AND r2_key = ?
ORDER BY created_at, id LIMIT 1`;

async function changeOne(call, io, sql, params, what) {
  const changes = await call((options) => io.write(sql, params, options));
  if (changes !== 1) throw new CleanupError(`${what} did not change exactly one row`);
}

/** Milliseconds left of one run budget. A wall-clock jump forward also counts; nothing gives time back. */
export function runClock(budgetMs) {
  const started = performance.now();
  const startedAt = Date.now();
  let spent = 0;
  return () => {
    spent = Math.max(spent, performance.now() - started, Date.now() - startedAt);
    return budgetMs - spent;
  };
}

/** One claimed and rechecked job: admit, send once, record. Returns true only for a recorded deletion. */
async function settleJob(call, io, job, decision) {
  const version = [job.id, job.r2_bucket, job.r2_key, job.status, job.attempts];
  const hold = async (label) => {
    await changeOne(call, io, HOLD_CLEANUP_SQL, [label, ...version], "hold");
    return false;
  };
  const admitted = classifyCleanupObject(job.r2_bucket, job.r2_key);
  if (!admitted.ok) return hold(`object not admissible (${admitted.code})`);
  if (!decision.referenced) return hold(decision.label);
  if (decision.referenced.has(job.id)) return hold("object still referenced");

  let outcome;
  let dispatched = false;
  try {
    // `call` checks the run budget immediately before this starts: nothing is sent after it has run out.
    outcome = await call((options) => {
      dispatched = true;
      return io.remove(admitted.bucket, admitted.key, options);
    });
  } catch (error) {
    if (!dispatched) throw error;
    outcome = { label: "delete outcome unknown" };
  }
  if (outcome?.deleted === true) {
    const acknowledged = await call((options) => io.write(ACK_CLEANUP_SQL, version, options));
    if (acknowledged === 0) return false;
    if (acknowledged !== 1) throw new CleanupError("acknowledgement did not change exactly one row");
    return true;
  }
  // Only a request that provably never left may be tried again, and only while attempts remain.
  if (outcome?.unsent === true && job.attempts < MAX_CLEANUP_ATTEMPTS) {
    await changeOne(call, io, BACKOFF_CLEANUP_SQL, ["delete not sent", ...version], "backoff");
    return false;
  }
  return hold(outcome?.label || "delete outcome unknown");
}

/**
 * The single consumer of the outbox: take one page, claim each job by its exact version, recheck all claimed jobs in
 * one query, then send them one at a time.
 *
 * `io.read(sql, params, options)` returns rows, `io.write(sql, params, options)` returns the exact change count, and
 * `io.remove(bucket, key, options)` returns `{ deleted: true }` only for an unambiguous success, `{ unsent: true }`
 * only when nothing was sent, and anything else (or a throw) for an unknown outcome, which is held. `options` is
 * `{ timeoutMs, signal }`: the time this call may take out of the one run budget.
 */
export async function runCleanup(io, { limit, timeoutMs = 10000, runDeadlineMs = 30000 }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new CleanupError("cleanup limit must be an integer between 1 and 200");
  }
  const remaining = runClock(runDeadlineMs);
  const controller = new AbortController();
  const expiry = setTimeout(() => controller.abort(), runDeadlineMs);
  const call = async (work) => {
    const left = remaining();
    if (left <= 0) throw new CleanupError("cleanup run deadline exceeded");
    const cap = Math.max(1, Math.ceil(Math.min(timeoutMs, left)));
    return withDeadline(Promise.resolve(work({ timeoutMs: cap, signal: controller.signal })), cap);
  };
  const summary = { attempted: 0, deleted: 0, failed: 0, unresolved: 0 };
  const claimed = [];
  let settled = 0;
  try {
    const page = readWork(await call((options) => io.read(PAGE_CLEANUP_SQL, [MAX_CLEANUP_ATTEMPTS, limit], options)));
    if (page.length > limit || page.some((job) => job.reason !== CLEANUP_READY_REASON || job.attempts >= MAX_CLEANUP_ATTEMPTS)) {
      throw new CleanupError("cleanup read returned an ineligible row");
    }
    for (const job of page) {
      const version = [job.id, job.r2_bucket, job.r2_key, job.status, job.reason, job.attempts];
      const changes = await call((options) => io.write(CLAIM_CLEANUP_SQL, version, options));
      // Someone else holds it: a missed claim is never sent.
      if (changes === 0) continue;
      if (changes !== 1) throw new CleanupError("claim did not change exactly one row");
      claimed.push({ ...job, reason: CLEANUP_CLAIMED_REASON, attempts: job.attempts + 1 });
      summary.attempted += 1;
    }
    if (claimed.length) {
      const recheck = claimedWorkQuery(claimed);
      // A reply that does not prove every claim proves nothing about any of them: all are held.
      const decision = readDecision(await call((options) => io.read(recheck.sql, recheck.params, options)), claimed);
      for (const job of claimed) {
        const deleted = await settleJob(call, io, job, decision);
        settled += 1;
        if (deleted) summary.deleted += 1;
        else summary.failed += 1;
      }
    }
    const open = await call((options) => io.read(UNRESOLVED_CLEANUP_SQL, [], options));
    if (open.length !== 1 || !Number.isSafeInteger(open[0]?.n) || open[0].n < 0) {
      throw new CleanupError("cleanup read returned an invalid count");
    }
    summary.unresolved = open[0].n;
  } catch (error) {
    if (!claimed.length || remaining() > 0) throw error;
    // Time ran out with claims open: they stay claimed, never sent again, and are reported.
    summary.failed += claimed.length - settled;
    summary.unresolved = Math.max(1, claimed.length - settled);
  } finally {
    clearTimeout(expiry);
  }
  return summary;
}

/** One ready job; with `input.when` it is recorded only while that condition holds. */
export function outboxInsertStatement(db, input) {
  const columns = "(id, r2_bucket, r2_key, reason, user_id, franchise_id, status, attempts, updated_at)";
  const values = "?, ?, ?, ?, ?, ?, 'pending', 0, CURRENT_TIMESTAMP";
  return db
    .prepare(
      input.when
        ? `INSERT INTO asset_cleanup_outbox ${columns} SELECT ${values} WHERE ${input.when.sql}`
        : `INSERT INTO asset_cleanup_outbox ${columns} VALUES (${values})`
    )
    .bind(
      input.id,
      input.r2Bucket,
      input.r2Key,
      CLEANUP_READY_REASON,
      input.userId || null,
      input.franchiseId || null,
      ...(input.when?.params || [])
    );
}

