const MAX_WORKER_SAFETY_CAP = 100_000;
const RESETTABLE_QUOTA_PERIODS = ["daily", "monthly", "compute_daily"];

/**
 * Units counted this UTC day across every configured provider, disabled ones included. The worker summary and the
 * reservation guard use this one expression. `created_at` is the column default, `YYYY-MM-DD HH:MM:SS` UTC.
 */
export const DAY_UNITS = `(SELECT COALESCE(SUM((
  SELECT SUM(e.units) FROM ocr_provider_usage_events e
  WHERE e.provider_key = c.provider_key AND e.created_at >= date('now') AND e.status = 'counted'
)), 0) FROM ocr_provider_configs c)`;

/** The one form a stored time is trusted in, as written here. Any other value is never compared or cleared. */
const written = (column) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') = ${column}`;
const WRITTEN_BOUNDARY = written("quota_reset_at");

/** True without a trial end, or with one still ahead by the database's UTC clock. */
export const TRIAL_CURRENT = `(trial_ends_at IS NULL OR (${written("trial_ends_at")} AND julianday(trial_ends_at) > julianday('now')))`;

/** True for a period that does not reset, or whose boundary is still ahead by the database's UTC clock. */
export const PERIOD_CURRENT = `(COALESCE(free_quota_period, '') NOT IN (${RESETTABLE_QUOTA_PERIODS.map((period) => `'${period}'`).join(", ")})
  OR (${WRITTEN_BOUNDARY} AND julianday(quota_reset_at) > julianday('now')))`;

export async function getOcrWorkerUsage(db, env = {}) {
  const capacity = await getActiveProviderQuotaCapacity(db);
  const safetyCap = boundedOptionalWorkerDailyCap(env.OCR_WORKER_DAILY_CAP);
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const row = await db.prepare(`SELECT ${DAY_UNITS} AS used`).first();
  const usedToday = row?.used;
  if (!Number.isInteger(usedToday) || usedToday < 0) throw new Error("OCR_USAGE_UNREADABLE");
  const hasOnlyUnknownQuotaProviders = capacity.known_count === 0 && capacity.unknown_count > 0;
  const knownRemaining = hasOnlyUnknownQuotaProviders ? MAX_WORKER_SAFETY_CAP : capacity.known_remaining;
  const safetyRemaining = safetyCap === null ? null : Math.max(0, safetyCap - usedToday);
  const remaining = safetyRemaining === null ? knownRemaining : Math.min(knownRemaining, safetyRemaining);
  const cap = safetyCap === null
    ? (hasOnlyUnknownQuotaProviders ? 0 : capacity.known_limit)
    : (hasOnlyUnknownQuotaProviders ? safetyCap : Math.min(capacity.known_limit, safetyCap));
  const used = safetyCap === null ? capacity.known_used : Math.max(cap - remaining, usedToday);
  const resetAt = capacity.next_reset_at || new Date(midnight.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const status = capacity.active_count <= 0
    ? "no_provider"
    : hasOnlyUnknownQuotaProviders
      ? "account_specific"
      : remaining <= 0
        ? "exhausted"
        : remaining <= Math.max(1, Math.floor(Math.max(cap, 1) * 0.2))
          ? "near_limit"
          : "available";
  return {
    cap,
    used,
    used_today: usedToday,
    remaining,
    reset_at: resetAt,
    status,
    active_provider_count: capacity.active_count,
    known_provider_count: capacity.known_count,
    unknown_provider_count: capacity.unknown_count,
    safety_cap: safetyCap,
    is_combined_provider_quota: safetyCap === null,
    has_only_unknown_quota_providers: hasOnlyUnknownQuotaProviders,
    providers: capacity.providers,
  };
}

export function providerQuotaCanReset(provider, now = new Date()) {
  const period = provider.free_quota_period || "account_specific";
  const resetAt = provider.quota_reset_at ? new Date(provider.quota_reset_at) : null;
  return Boolean(Number(provider.free_quota_limit || 0) && RESETTABLE_QUOTA_PERIODS.includes(period) && resetAt && resetAt <= now);
}

/**
 * Starts or rolls the provider's period, only if the stored boundary and period are still the ones this snapshot saw,
 * then decides from the stored state, whoever wrote it. `period`, `resetAt`, `limit` and `trialEndsAt` are the stored
 * values a reservation is made under, and `requiresPeriod` says whether its period can run out; `stale` means no
 * running period, valid count or readable trial end could be read, so nothing may be charged or sent.
 */
export async function prepareQuota(db, provider) {
  const now = new Date();
  const seenPeriod = provider.free_quota_period ?? null;
  const seenReset = provider.quota_reset_at ?? null;
  if (Number(provider.free_quota_limit || 0) && RESETTABLE_QUOTA_PERIODS.includes(seenPeriod)
    && !(provider.trial_ends_at && new Date(provider.trial_ends_at) < now)) {
    // The database decides whether the period it holds has ended and names the next boundary in the same update.
    const unchanged = `provider_key = ? AND quota_reset_at IS ? AND free_quota_period IS ?
      AND typeof(free_quota_limit) = 'integer' AND free_quota_limit BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
      AND typeof(COALESCE(quota_used, 0)) = 'integer' AND COALESCE(quota_used, 0) BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}`;
    const next = `strftime('%Y-%m-%dT00:00:00.000Z', 'now', ${seenPeriod === "monthly" ? "'start of month', '+1 month'" : "'start of day', '+1 day'"})`;
    const update = seenReset === null
      ? `UPDATE ocr_provider_configs SET quota_reset_at = ${next}, updated_at = CURRENT_TIMESTAMP WHERE ${unchanged}`
      : `UPDATE ocr_provider_configs SET quota_used = 0, quota_reset_at = ${next}, health_status = 'ready', updated_at = CURRENT_TIMESTAMP
         WHERE ${unchanged} AND ${WRITTEN_BOUNDARY} AND julianday(quota_reset_at) <= julianday('now')`;
    await db.prepare(update).bind(provider.provider_key, seenReset, seenPeriod).run();
  }

  const state = await db
    .prepare(`SELECT free_quota_limit, free_quota_period, quota_used, quota_reset_at, trial_ends_at,
      CASE WHEN trial_ends_at IS NULL THEN 'none' WHEN ${TRIAL_CURRENT} THEN 'running' WHEN ${written("trial_ends_at")} THEN 'ended' END AS trial,
      ${PERIOD_CURRENT} AS current FROM ocr_provider_configs WHERE provider_key = ?`)
    .bind(provider.provider_key)
    .first();
  if (!state) return { allowed: false, reason: "Provider OCR tidak ditemukan." };
  provider.quota_used = state.quota_used;
  provider.quota_reset_at = state.quota_reset_at;
  const captured = {
    period: state.free_quota_period,
    resetAt: state.quota_reset_at,
    limit: state.free_quota_limit,
    trialEndsAt: state.trial_ends_at,
  };
  const unproven = { allowed: false, stale: true, reason: "Periode, hitungan kuota, atau trial provider tidak valid.", ...captured };
  // Both must actually have been read: null means no limit or no trial, a missing field proves neither.
  if (captured.limit === undefined || captured.trialEndsAt === undefined) return unproven;
  const limit = captured.limit ?? 0;
  const used = state.quota_used ?? 0;
  if (!isCount(limit)) return unproven;
  if (state.trial === "ended") return { allowed: false, reason: "Trial provider sudah berakhir.", ...captured };
  if (state.trial !== "none" && state.trial !== "running") return unproven;
  captured.requiresPeriod = limit > 0 && RESETTABLE_QUOTA_PERIODS.includes(captured.period);
  if (!limit) return { allowed: true, ...captured };
  if (!isCount(used) || state.current !== 1) return unproven;
  return used < limit
    ? { allowed: true, ...captured }
    : { allowed: false, reason: "Limit gratis provider sudah tercapai di sistem.", ...captured };
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

export function quotaIncrementStatement(db, providerKey) {
  return db
    .prepare(
      `UPDATE ocr_provider_configs
       SET quota_used = COALESCE(quota_used, 0) + 1,
           last_checked_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE provider_key = ?`,
    )
    .bind(providerKey);
}

async function getActiveProviderQuotaCapacity(db) {
  const result = await db
    .prepare(
      `SELECT provider_key, display_name, free_quota_limit, free_quota_period, quota_unit,
              quota_used, quota_reset_at, is_enabled, health_status,
              CASE WHEN COALESCE(api_key, '') <> '' THEN 1 ELSE 0 END has_api_key
       FROM ocr_provider_configs
       WHERE is_enabled = 1
         AND COALESCE(api_key, '') <> ''
       ORDER BY priority, display_name`,
    )
    .all();
  const now = new Date();
  const providers = (result.results || []).map((provider) => providerQuotaSnapshot(provider, now));
  const knownProviders = providers.filter((provider) => Number(provider.limit || 0) > 0);
  const unknownProviders = providers.filter((provider) => !Number(provider.limit || 0));
  const nextReset = knownProviders
    .map((provider) => provider.reset_at ? new Date(provider.reset_at) : null)
    .filter((date) => date && date > now)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  return {
    active_count: providers.length,
    known_count: knownProviders.length,
    unknown_count: unknownProviders.length,
    known_limit: knownProviders.reduce((sum, provider) => sum + Number(provider.limit || 0), 0),
    known_used: knownProviders.reduce((sum, provider) => sum + Number(provider.used || 0), 0),
    known_remaining: knownProviders.reduce((sum, provider) => sum + Number(provider.remaining || 0), 0),
    next_reset_at: nextReset ? nextReset.toISOString() : "",
    providers,
  };
}

function providerQuotaSnapshot(provider, now) {
  const limit = Number(provider.free_quota_limit || 0);
  const period = provider.free_quota_period || "account_specific";
  const resetAt = provider.quota_reset_at ? new Date(provider.quota_reset_at) : null;
  const shouldReset = Boolean(limit && RESETTABLE_QUOTA_PERIODS.includes(period) && resetAt && resetAt <= now);
  const used = shouldReset ? 0 : Number(provider.quota_used || 0);
  return {
    provider_key: provider.provider_key,
    display_name: provider.display_name || provider.provider_key,
    limit: limit || null,
    period,
    quota_unit: provider.quota_unit || "requests",
    used,
    remaining: limit ? Math.max(0, limit - used) : null,
    reset_at: shouldReset ? nextQuotaReset(period, now) : (provider.quota_reset_at || null),
    status: limit && used >= limit ? "exhausted" : provider.health_status || "ready",
  };
}

function boundedOptionalWorkerDailyCap(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.min(Math.max(Math.trunc(number), 1), MAX_WORKER_SAFETY_CAP);
}

function nextQuotaReset(period, now) {
  const next = new Date(now);
  if (period === "monthly") {
    next.setUTCMonth(next.getUTCMonth() + 1, 1);
    next.setUTCHours(0, 0, 0, 0);
    return next.toISOString();
  }
  next.setUTCDate(next.getUTCDate() + 1);
  next.setUTCHours(0, 0, 0, 0);
  return next.toISOString();
}
