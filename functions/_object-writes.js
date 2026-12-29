// Uploads reserve their key in the cleanup queue before anything is stored. A reservation is never sent for deletion;
// account erasure waits for it; and it goes away only in the same batch that records the pointer to the object.
// A replaced text pointer hands its old key to the queue in that same batch, unless something else still names it.
import {
  CLEANUP_READY_REASON,
  CLEANUP_WRITING_REASON,
  CleanupError,
  PUBLIC_BUCKET,
  classifyCleanupObject,
  compound,
  objectReferenceSelects,
  outboxInsertStatement,
  runClock,
  validateCleanupKey,
  withDeadline,
} from "./_asset-cleanup.mjs";
import { acknowledged, commitGuard } from "./_active-actor.js";

/** Time for one upload or text save, from its reservation to its reconciliation. */
export const writeLimits = { budgetMs: 30_000 };

/**
 * One deadline for every stage of a write: `run(work)` starts `work` only while time is left and stops waiting for it
 * when the time is up. A put that cannot be cancelled keeps its reservation, and nothing is linked afterwards.
 */
export function writeClock() {
  const remaining = runClock(writeLimits.budgetMs);
  return async (work) => {
    const left = remaining();
    if (left <= 0) throw new CleanupError("deadline exceeded");
    return withDeadline(Promise.resolve(work()), left);
  };
}

export const isDeadline = (error) => error instanceof CleanupError && /deadline/.test(error.message);

const OPEN = "status = 'pending' AND reason = 'erasure:v1:writing'";

/** The key must never have named anything: not in the queue, not as a stored object pointer. */
function unused(key) {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE r2_key = ?)
      AND NOT EXISTS (SELECT 1 FROM franchise_assets WHERE r2_key = ?)
      AND NOT EXISTS (SELECT 1 FROM franchise_asset_knowledge WHERE source_text_r2_key = ?)
      AND NOT EXISTS (SELECT 1 FROM ocr_content_cache WHERE text_r2_key = ?)`,
    params: [key, key, key, key],
  };
}

function guard(db, conditions) {
  return commitGuard(db, conditions.map((condition) => `(${condition.sql})`).join(" AND "), conditions.flatMap((c) => c.params));
}

/**
 * Record the intention to write `key`, only while `requires` (actor, owner or job, source) holds. Throws unless the
 * one reservation row is acknowledged, so the caller never stores anything without it.
 */
export async function reserveObjectWrite(db, { key, userId = null, franchiseId = null, requires = [] }) {
  if (!validateCleanupKey(key)) throw new Error("object key refused");
  const reservation = { id: `write_${crypto.randomUUID()}`, key, userId, franchiseId };
  const statements = [
    ...guard(db, [...requires, unused(key)]),
    db
      .prepare(
        `INSERT INTO asset_cleanup_outbox (id, r2_bucket, r2_key, reason, user_id, franchise_id, status, attempts, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, CURRENT_TIMESTAMP)`,
      )
      .bind(reservation.id, PUBLIC_BUCKET, key, CLEANUP_WRITING_REASON, userId, franchiseId),
  ];
  const results = await db.batch(statements);
  if (!acknowledged(results, statements, new Map(statements.map((statement) => [statement, { exact: 1 }])))) {
    throw new Error("object reservation unconfirmed");
  }
  return reservation;
}

/**
 * Create-only put. Anything but a matching acknowledgement leaves it unknown whether the object exists, so the
 * reservation stays for reconciliation.
 */
export async function putOnce(bucket, key, body, size, options = {}) {
  const result = await bucket.put(key, body, { ...options, onlyIf: new Headers({ "If-None-Match": "*" }) });
  if (
    !result || typeof result !== "object" || Array.isArray(result) || result.key !== key
    || !Number.isSafeInteger(result.size) || result.size !== size
  ) {
    throw new Error("object write unconfirmed");
  }
}

/**
 * The text pointer a knowledge row holds now, before it is replaced. Throws for a row of another listing or a key
 * that cannot be handed over. `requires` holds the write to this exact row, or to its absence, and to no job for the
 * old key other than the one this handoff records. `handoff` records that job when nothing else names the key;
 * `covered` is true while the old key is still named or queued.
 */
export async function captureTextPointer(db, { assetId, franchiseId }) {
  const row = await db
    .prepare(
      `SELECT k.id, k.franchise_id, k.source_text_r2_bucket AS bucket, k.source_text_r2_key AS key,
              (SELECT COALESCE(f.owner_user_id, p.user_id) FROM franchises f
                 LEFT JOIN franchisor_profiles p ON p.id = f.franchisor_profile_id WHERE f.id = ?) AS owner
       FROM franchise_asset_knowledge k WHERE k.asset_id = ?`,
    )
    .bind(franchiseId, assetId)
    .first();
  if (!row) {
    return {
      requires: [{ sql: "NOT EXISTS (SELECT 1 FROM franchise_asset_knowledge WHERE asset_id = ?)", params: [assetId] }],
      handoff: [],
      covered: null,
    };
  }
  if (row.franchise_id !== franchiseId) throw new Error("stored text belongs to another listing");
  const tuple = {
    sql: `EXISTS (SELECT 1 FROM franchise_asset_knowledge WHERE id = ? AND asset_id = ? AND franchise_id = ?
      AND source_text_r2_bucket IS ? AND source_text_r2_key IS ?)`,
    params: [row.id, assetId, franchiseId, row.bucket ?? null, row.key ?? null],
  };
  if (!row.key) return { requires: [tuple], handoff: [], covered: null };
  const old = classifyCleanupObject(row.bucket, row.key);
  if (!old.ok) throw new Error("stored text pointer cannot be handed over");

  const job = "r2_key = ? AND status IN ('pending', 'failed_retryable')";
  const exact = "r2_bucket IS ? AND reason = ? AND user_id IS ? AND franchise_id IS ?";
  const exactParams = [old.bucket, CLEANUP_READY_REASON, row.owner ?? null, franchiseId];
  const noOtherJob = {
    sql: `NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE ${job}
      AND (r2_bucket IS NULL OR r2_bucket NOT IN ('FRANCHISE_ASSETS_PRIVATE', 'franchise-assets-private'))
      AND NOT (${exact}))`,
    params: [old.key, ...exactParams],
  };
  // Every reference except the row being replaced, never every row of the listing. Public-bucket jobs are judged above.
  const refs = objectReferenceSelects(() => "1", { knowledge: [row.id], jobBuckets: ["FRANCHISE_ASSETS", PUBLIC_BUCKET] });
  const shared = {
    sql: `EXISTS (WITH cand(id, k) AS MATERIALIZED (VALUES (?, ?)) ${compound(refs.selects)})`,
    params: [old.key, old.key, ...refs.params],
  };
  const queued = {
    sql: `EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE ${job} AND ${exact})`,
    params: [old.key, ...exactParams],
  };
  return {
    requires: [tuple, noOtherJob],
    handoff: [
      outboxInsertStatement(db, {
        id: `cleanup_${crypto.randomUUID()}`,
        r2Bucket: old.bucket,
        r2Key: old.key,
        userId: row.owner,
        franchiseId,
        when: { sql: `NOT ${shared.sql} AND NOT ${queued.sql}`, params: [...shared.params, ...queued.params] },
      }),
    ],
    covered: { sql: `${shared.sql} OR ${queued.sql}`, params: [...shared.params, ...queued.params] },
  };
}

/**
 * The statements that record the pointer and drop exactly this reservation, or neither. Without a reservation (the
 * new value is inline or empty) the same conditions still hold the write.
 */
export function linkedWriteStatements(db, reservation, { requires = [], writes, pointer }) {
  const held = reservation
    ? [{
      sql: `EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND ${OPEN})`,
      params: [reservation.id, PUBLIC_BUCKET, reservation.key],
    }]
    : [];
  const dropped = reservation
    ? [{ sql: "NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE id = ?)", params: [reservation.id] }]
    : [];
  const entry = guard(db, [...held, ...requires]);
  const drop = reservation
    ? [db
      .prepare(`DELETE FROM asset_cleanup_outbox WHERE id = ? AND r2_bucket = ? AND r2_key = ? AND ${OPEN}`)
      .bind(reservation.id, PUBLIC_BUCKET, reservation.key)]
    : [];
  const exit = guard(db, [pointer, ...dropped]);
  // `exact`: the statements a complete reply must report as one changed row each. The caller's writes are its own.
  return Object.assign([...entry, ...writes, ...drop, ...exit], { exact: [...entry, ...drop, ...exit] });
}

/** After a lost or failed reply: whether the pointer is recorded and the reservation, if any, is gone. */
export async function writeSettled(db, reservation, pointer) {
  const gone = reservation ? " AND NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE id = ?)" : "";
  const row = await db
    .prepare(`SELECT CASE WHEN (${pointer.sql})${gone} THEN 1 ELSE 0 END AS settled`)
    .bind(...pointer.params, ...(reservation ? [reservation.id] : []))
    .first();
  return row?.settled === 1;
}
