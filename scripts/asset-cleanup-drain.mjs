#!/usr/bin/env node
/**
 * Drain the asset cleanup outbox: delete the R2 objects that account erasure recorded.
 *
 * The policy lives in `functions/_asset-cleanup.mjs` so the scheduled drain and the erasure batch agree on bucket
 * resolution, key admissibility, reference checks and guarded outbox transitions.
 *
 * Object keys and buckets are never printed: the output is retained in CI logs. The consumer itself is
 * `runCleanup` in the shared module; this file only adapts it to the Cloudflare REST API. Only HTTP 200 with
 * `success: true` and no errors marks a job `done`. Every other reply, including 429 and an absence code, a
 * timeout or a lost reply, becomes `erasure:v1:held` and is never sent again. The run fails while any open job
 * is claimed, held or unversioned.
 */
import process from "node:process";
import { CleanupError, resolveBucket, runCleanup, withDeadline } from "../functions/_asset-cleanup.mjs";

export { CleanupError, resolveBucket };

function fail(message) {
  throw new CleanupError(message);
}

const REPOS = {
  "cfpages-syamsulalam-net/Franchisor.id": { account: "0ba63b7f0096bc267a93fe5c80b1f571", database: "812cd8ac-edd0-45d9-981f-c9a15358317b" },
  "cfpages-syamsulalam-net/Franchisee.id": { account: "0ba63b7f0096bc267a93fe5c80b1f571", database: "812cd8ac-edd0-45d9-981f-c9a15358317b" },
};

function parseLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return 50;
  const text = String(raw);
  if (!/^[0-9]+$/.test(text)) fail("CLEANUP_LIMIT must be a positive integer between 1 and 200");
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) {
    fail("CLEANUP_LIMIT must be a positive integer between 1 and 200");
  }
  return value;
}

export function validateConfiguration(env = process.env) {
  const repo = env.GITHUB_REPOSITORY;
  const scheduled = env.GITHUB_ACTIONS === "true" || (typeof repo === "string" && repo.length > 0);
  if (repo && !REPOS[repo]) fail("repository is not approved");
  if (scheduled) {
    if (!repo) fail("missing configuration: GITHUB_REPOSITORY");
    if (!REPOS[repo]) fail("repository is not approved");
    if (!env.GITHUB_RUN_ID && !env.GITHUB_SHA) fail("missing deployment identifier: GITHUB_RUN_ID or GITHUB_SHA");
  }
  const required = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_D1_DATABASE_ID", "CLOUDFLARE_API_TOKEN"];
  for (const key of required) if (!env[key]) fail(`missing configuration: ${key}`);
  if (repo) {
    const cfg = REPOS[repo];
    if (env.CLOUDFLARE_ACCOUNT_ID !== cfg.account) fail("account does not match repository allowlist");
    if (env.CLOUDFLARE_D1_DATABASE_ID !== cfg.database) fail("database does not match repository allowlist");
  }
  return {
    account: env.CLOUDFLARE_ACCOUNT_ID,
    database: env.CLOUDFLARE_D1_DATABASE_ID,
    token: env.CLOUDFLARE_API_TOKEN,
    limit: parseLimit(env.CLEANUP_LIMIT),
  };
}

/** Aborts at the call's own limit or when the run's signal fires, whichever is first; `left` is what remains. */
function callBudget(config, options) {
  const limit = options?.timeoutMs ?? config.timeoutMs ?? 10000;
  const started = performance.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timeoutId = setTimeout(abort, limit);
  options?.signal?.addEventListener("abort", abort, { once: true });
  if (options?.signal?.aborted) abort();
  return {
    signal: controller.signal,
    left: () => Math.max(1, limit - (performance.now() - started)),
    done() {
      clearTimeout(timeoutId);
      options?.signal?.removeEventListener("abort", abort);
    },
  };
}

async function d1(config, sql, params, fetchImpl, options) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.account}/d1/database/${config.database}/query`;
  const budget = callBudget(config, options);
  try {
    if (budget.signal.aborted) fail("deadline exceeded");
    const response = await withDeadline(fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: budget.signal,
    }), budget.left());
    if (response.redirected === true) fail("D1 redirect refused");
    const body = await withDeadline(response.json().catch(() => null), budget.left());
    if (!response.ok || !body || body.success !== true || hasErrors(body)) {
      fail(`D1 request failed (${response.status || 0})`);
    }
    const result = body.result;
    if (!Array.isArray(result) || result.length !== 1 || result[0]?.success !== true) {
      fail("D1 response missing one successful result");
    }
    return result[0];
  } finally {
    budget.done();
  }
}

function hasErrors(body) {
  return body.errors !== undefined && !(Array.isArray(body.errors) && body.errors.length === 0);
}

/** Slashes stay literal; only the characters inside each segment are escaped. */
function encodeKey(key) {
  return String(key).split("/").map(encodeURIComponent).join("/");
}

/**
 * Delete one object. Only HTTP 200 with `success: true` and no errors counts as gone. Everything else is an
 * unknown outcome: the object may or may not still exist.
 */
export async function deleteObject(config, bucket, key, fetchImpl = globalThis.fetch, options) {
  const budget = callBudget(config, options);
  try {
    if (budget.signal.aborted) return { deleted: false, unsent: true, label: "delete not sent" };
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      config.account
    )}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodeKey(key)}`;
    const response = await withDeadline(fetchImpl(url, {
      method: "DELETE",
      redirect: "manual",
      headers: { Authorization: `Bearer ${config.token}` },
      signal: budget.signal,
    }), budget.left());
    const body = await withDeadline(response.json().catch(() => null), budget.left());
    if (response.redirected !== true && response.status === 200 && body?.success === true && !hasErrors(body)) {
      return { deleted: true };
    }
    return { deleted: false, status: response.status || 0, label: `delete unresolved (status ${response.status || 0})` };
  } finally {
    budget.done();
  }
}

export async function drainOnce(config, fetchImpl = globalThis.fetch, log = () => {}) {
  const io = {
    async read(sql, params, options) {
      const result = await d1(config, sql, params, fetchImpl, options);
      if (!Array.isArray(result.results)) fail("D1 read returned no results array");
      return result.results;
    },
    async write(sql, params, options) {
      const changes = (await d1(config, sql, params, fetchImpl, options)).meta?.changes;
      if (!Number.isSafeInteger(changes) || changes < 0) fail("D1 write returned no change count");
      return changes;
    },
    remove: (bucket, key, options) => deleteObject(config, bucket, key, fetchImpl, options),
  };
  const summary = await runCleanup(io, {
    limit: Number(config && config.limit),
    timeoutMs: config?.timeoutMs,
    runDeadlineMs: config?.runDeadlineMs,
  });
  log(`asset cleanup: attempted=${summary.attempted} deleted=${summary.deleted} failed=${summary.failed} unresolved=${summary.unresolved}`);
  return summary;
}

/** CleanupError messages are written here or in the consumer and carry no data; anything else is only named. */
export function classifyFailure(error) {
  if (error instanceof CleanupError) return error.message;
  if (error?.name === "AbortError") return "deadline exceeded";
  return "unexpected failure";
}

const invokedDirectly = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("scripts/asset-cleanup-drain.mjs");
if (invokedDirectly) {
  try {
    const config = validateConfiguration();
    const summary = await drainOnce(config, globalThis.fetch, (line) => console.log(line));
    if (summary.failed > 0 || summary.unresolved > 0) {
      console.error(`asset cleanup: ${summary.failed} failed now, ${summary.unresolved} row(s) awaiting reconciliation`);
      process.exit(1);
    }
  } catch (error) {
    // Fixed wording only: a transport error can carry a URL with an object key in it, and these logs are retained.
    console.error(`asset cleanup failed: ${classifyFailure(error)}`);
    process.exit(1);
  }
}
