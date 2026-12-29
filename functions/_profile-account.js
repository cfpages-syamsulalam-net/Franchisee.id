import { createClerkClient } from "@clerk/backend";
import { blockAccountStatements, hashBlockedEmail, membershipEventStatement, syncClerkMetadataForD1User, syncClerkMetadataFromD1, userStatusEventStatement } from "./_clerk-auth.js";
import { eraseAccount, erasedClerkIdPlaceholder, erasedEmailPlaceholder, readPendingWork } from "./_account-erasure.js";
import { activeActorStatements } from "./_active-actor.js";
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import { logOperationEvent } from "./_telemetry.js";
import { queueOwnerReview } from "./_profile-owner-review.js";
import { auditStatement, getPrimaryEmail, jsonResponse, randomId, splitDisplayName, validationError } from "./_profile-utils.js";
import { DeleteAccountSchema } from "./_profile-schemas.js";
import { SITE_FRANCHISEE_ID } from "./_site-publish-queue.js";

const MEMBERSHIP_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))?$/;
const MEMBERSHIP_UNAVAILABLE = {
  success: false,
  error: "MEMBERSHIP_UNAVAILABLE",
  message: "Status keanggotaan belum bisa diverifikasi. Akun belum diubah; coba lagi.",
};
const MEMBERSHIP_UNRESOLVED = {
  success: false,
  error: "MEMBERSHIP_UNRESOLVED",
  message: "Status keanggotaan belum bisa dipastikan. Akun belum diubah; hubungi admin.",
};
const ERASURE_CONFLICT = {
  success: false,
  error: "ERASURE_CONFLICT",
  message: "Data akun berubah saat proses penghapusan. Tidak ada data yang dihapus; muat ulang halaman lalu coba lagi.",
};
const MEMBERSHIP_CHANGED = {
  success: false,
  error: "MEMBERSHIP_CHANGED",
  message: "Status keanggotaan berubah saat proses penghapusan. Tidak ada data yang dihapus; muat ulang halaman lalu coba lagi.",
};

function isValidMembershipTimestamp(value) {
  if (typeof value !== "string") return false;
  // Untrimmed on purpose: the guard compares the stored bytes, so padded text is not a readable timestamp.
  const match = MEMBERSHIP_TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;
  const offsetHour = Number(match[7] ?? 0);
  const offsetMinute = Number(match[8] ?? 0);
  if (offsetMinute > 59 || offsetHour > 14 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return false;
  return true;
}

/**
 * One read for the two things the consent snapshot and the in-batch guard must agree on: the latest membership
 * event (id, status, effective time) and whether a live paid subscription still exists. Confirmed empty history is
 * a row with a null event, not a thrown error or a missing result — those are returned as typed refusals instead.
 */
async function readDeletionMembershipSnapshot(db, userId) {
  let row;
  try {
    row = await db
      .prepare(
        `SELECT event.id AS event_id,
                event.status AS event_status,
                event.effective_at AS event_effective_at,
                (SELECT COUNT(*) FROM franchise_subscriptions
                  WHERE user_id = ? AND status = 'active' AND ends_at > CURRENT_TIMESTAMP) AS active_paid_count
         FROM (SELECT 1) AS anchor
         LEFT JOIN (
           SELECT id, status, effective_at
           FROM user_membership_events
           WHERE user_id = ?
           ORDER BY effective_at DESC, recorded_at DESC, rowid DESC
           LIMIT 1
         ) AS event ON 1 = 1`
      )
      .bind(userId, userId)
      .first();
  } catch {
    return { ok: false, status: 503, body: MEMBERSHIP_UNAVAILABLE };
  }
  if (!row || typeof row !== "object") {
    return { ok: false, status: 503, body: MEMBERSHIP_UNAVAILABLE };
  }
  const required = ["event_id", "event_status", "event_effective_at", "active_paid_count"];
  // A missing or undefined column is missing evidence. Only explicit SQL nulls describe an empty history.
  if (!required.every((key) => Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined)) {
    return { ok: false, status: 503, body: MEMBERSHIP_UNAVAILABLE };
  }

  const rawActivePaid =
    typeof row.active_paid_count === "bigint" ? Number(row.active_paid_count) : row.active_paid_count;
  if (!Number.isSafeInteger(rawActivePaid) || rawActivePaid < 0) {
    return { ok: false, status: 409, body: MEMBERSHIP_UNRESOLVED };
  }

  const eventId = row.event_id;
  const eventStatus = row.event_status;
  const eventEffectiveAt = row.event_effective_at;
  if (eventId === null && eventStatus === null && eventEffectiveAt === null) {
    if (rawActivePaid > 0) return { ok: false, status: 409, body: MEMBERSHIP_UNRESOLVED };
    return { ok: true, status: null, effectiveAt: null, activePaidCount: 0, eventId: null };
  }
  if (
    typeof eventId !== "string" ||
    !eventId.trim() ||
    (eventStatus !== "free" && eventStatus !== "premium") ||
    !isValidMembershipTimestamp(eventEffectiveAt)
  ) {
    return { ok: false, status: 409, body: MEMBERSHIP_UNRESOLVED };
  }
  if (eventStatus === "free" && rawActivePaid > 0) {
    return { ok: false, status: 409, body: MEMBERSHIP_UNRESOLVED };
  }
  return {
    ok: true,
    status: eventStatus,
    effectiveAt: eventEffectiveAt,
    activePaidCount: rawActivePaid,
    eventId,
  };
}

function deletionMembershipGuardStatements(db, userId, snapshot) {
  const token = decisionToken();
  const condition = `EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')
       AND (
         SELECT id, status, effective_at
         FROM user_membership_events
         WHERE user_id = ?
         ORDER BY effective_at DESC, recorded_at DESC, rowid DESC
         LIMIT 1
       ) IS (?, ?, ?)
       AND (SELECT COUNT(*) FROM franchise_subscriptions
            WHERE user_id = ? AND status = 'active' AND ends_at > CURRENT_TIMESTAMP) = ?`;
  return commitGuardStatements(db, token, condition, [
    userId,
    userId,
    snapshot.eventId,
    snapshot.status,
    snapshot.effectiveAt,
    userId,
    snapshot.activePaidCount,
  ]);
}

function membershipSnapshotMatches(snapshot, current) {
  return (
    current.ok &&
    current.eventId === snapshot.eventId &&
    current.status === snapshot.status &&
    current.effectiveAt === snapshot.effectiveAt &&
    current.activePaidCount === snapshot.activePaidCount
  );
}

function membershipFailureResponse(snapshot) {
  if (!snapshot.ok) {
    return jsonResponse(snapshot.body, { status: snapshot.status });
  }
  return jsonResponse(MEMBERSHIP_CHANGED, { status: 409 });
}
async function reconcileCompletedErasure(db, actorId, emails, salt) {
  let user;
  try {
    user = await db.prepare("SELECT id, status, clerk_user_id, primary_email FROM users WHERE id = ?").bind(actorId).first();
    if (!user) return { state: "absent" };
    if (user.status !== "deleted") return { state: "active" };
    // The anonymous shell, and the events every reader picks as current.
    const latest = (table) =>
      db
        .prepare(`SELECT status, reason FROM ${table} WHERE user_id = ? ORDER BY effective_at DESC, recorded_at DESC, rowid DESC LIMIT 1`)
        .bind(actorId)
        .first();
    const currentMembership = await latest("user_membership_events");
    const currentStatus = await latest("user_status_events");
    const settled =
      user.clerk_user_id === erasedClerkIdPlaceholder(actorId) &&
      user.primary_email === erasedEmailPlaceholder(actorId) &&
      currentMembership?.status === "free" &&
      currentMembership.reason === "account_deleted" &&
      currentStatus?.status === "blocked" &&
      String(currentStatus.reason || "").startsWith("akun dihapus atas permintaan sendiri (");
    const consent = await db
      .prepare("SELECT COUNT(*) AS count FROM account_erasure_consents WHERE user_id = ?")
      .bind(actorId)
      .first();
    const membership = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM user_membership_events WHERE user_id = ? AND status = 'free' AND reason = 'account_deleted'"
      )
      .bind(actorId)
      .first();
    const statusEvent = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM user_status_events WHERE user_id = ? AND status = 'blocked' AND reason LIKE 'akun dihapus atas permintaan sendiri (%'"
      )
      .bind(actorId)
      .first();
    const emailHashes = [];
    for (const address of emails) {
      const hash = await hashBlockedEmail(address, salt);
      if (hash) emailHashes.push(hash);
    }
    let blockCount = 0;
    if (emailHashes.length) {
      const placeholders = emailHashes.map(() => "?").join(",");
      const blocks = await db
        .prepare(
          `SELECT COUNT(*) AS count FROM user_blocks
           WHERE user_id = ? AND revoked_at IS NULL AND email_hash IN (${placeholders})`
        )
        .bind(actorId, ...emailHashes)
        .first();
      blockCount = Number(blocks?.count ?? 0);
    }
    const one = Number(consent?.count ?? 0) === 1;
    const onePair = Number(membership?.count ?? 0) === 1 && Number(statusEvent?.count ?? 0) === 1;
    if (settled && one && onePair && blockCount === emailHashes.length) return { state: "completed" };
    return { state: "inconsistent" };
  } catch {
    return { state: "unavailable" };
  }
}

/**
 * What is still outstanding after the local erasure: every removal job of this person, held ones included, their
 * private brand-proof files, the page rebuilds attributed to this erasure and the removal of their published brand
 * marks. One read serves the first answer, a lost reply and a retry. Media and pages are read apart, and a count that
 * cannot be read and validated makes its own dimension `unknown` with null counts, never zero. Only counts leave.
 */
async function readErasureProgress(db, actorId) {
  const read = async (sql, params) => {
    try {
      return await db.prepare(sql).bind(...params).first();
    } catch {
      return null;
    }
  };
  const mediaRow = await read(
    `SELECT m.total AS jobs_total, m.open AS jobs_open, f.total AS proof_total, f.open AS proof_open
     FROM (SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status <> 'done' THEN 1 ELSE 0 END), 0) AS open
             FROM asset_cleanup_outbox WHERE user_id = ?) m,
          (SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN state <> 'deleted' THEN 1 ELSE 0 END), 0) AS open
             FROM brand_proof_files
            WHERE proof_id IN (SELECT id FROM brand_proofs WHERE requester_user_id = ? OR target_owner_user_id = ?)) f`,
    [actorId, actorId, actorId]
  );
  // A mark's removal is the receipt of the proof's current operation. It is published only when that receipt's own
  // rebuild request is deployed with a real UTC time, in SQL or publisher ISO form; anything else is outstanding.
  const pagesRow = await read(
    `SELECT p.total AS jobs_total, p.open AS jobs_open, b.total AS proof_total, b.open AS proof_open
     FROM (SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status <> 'deployed' THEN 1 ELSE 0 END), 0) AS open
             FROM site_rebuild_requests WHERE reason = 'brand_removed'
              AND json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.erasure_user') = ?) p,
          (SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN r.status = 'deployed' AND typeof(r.deployed_at) = 'text' AND r.deployed_at IN (
                      strftime('%Y-%m-%d %H:%M:%S', julianday(r.deployed_at)),
                      strftime('%Y-%m-%dT%H:%M:%SZ', julianday(r.deployed_at)),
                      strftime('%Y-%m-%dT%H:%M:%fZ', julianday(r.deployed_at))
                    ) THEN 0 ELSE 1 END), 0) AS open
             FROM brand_proofs bp
             JOIN brand_proof_rebuild_receipts rr
               ON rr.proof_id = bp.id AND rr.operation_token = bp.operation_token AND rr.effect = 'erased'
             LEFT JOIN site_rebuild_requests r
               ON r.id = rr.rebuild_request_id AND r.site_id = rr.site_id AND r.reason = 'brand_proof_erased'
              AND r.entity_type = 'brand_proofs' AND r.entity_id = bp.id
            WHERE bp.requester_user_id = ? OR bp.target_owner_user_id = ?) b`,
    [actorId, actorId, actorId]
  );
  const valid = (total, open) => Number.isSafeInteger(total) && Number.isSafeInteger(open) && open >= 0 && open <= total;
  const unknown = { state: "unknown", open: null, proofOpen: null };
  const part = (row) => {
    if (!valid(row?.jobs_total, row?.jobs_open) || !valid(row?.proof_total, row?.proof_open)) return unknown;
    const total = row.jobs_total + row.proof_total;
    const open = row.jobs_open + row.proof_open;
    // Two safe counts can add up to one that is not.
    if (!valid(total, open)) return unknown;
    return { state: open > 0 ? "pending" : total > 0 ? "complete" : "none", open, proofOpen: row.proof_open };
  };
  const media = part(mediaRow);
  const pages = part(pagesRow);
  return {
    media: media.state,
    cleanupPending: media.open,
    pages: pages.state,
    pagesPending: pages.open,
    cleanup_pending: media.open === null ? null : media.open > 0,
    brand_proof_cleanup_pending: media.proofOpen,
    brand_proof_public_removal_pending: pages.proofOpen,
  };
}

function completedErasureResponse(progress) {
  return jsonResponse({
    success: true,
    blocked: true,
    erased: true,
    ...progress,
    message:
      "Data akun Anda di situs ini sudah dihapus dan akunnya diblokir permanen. Anda tidak bisa masuk lagi ke sini, dan email ini tidak bisa dipakai untuk mendaftar lagi.",
  });
}

const DEFERRED_MESSAGES = {
  pending_brand:
    "Peninjauan brand masih dalam proses. Penghapusan ditolak sampai review selesai. Akun tetap dapat digunakan.",
  open_payment:
    "Pembayaran Anda masih menunggu pemeriksaan. Penghapusan bisa dijalankan setelah selesai. Akun tetap dapat digunakan.",
  uncovered_identity:
    "Ada identitas masuk tertaut yang alamatnya belum bisa diverifikasi sekarang. Tidak ada yang diubah; hubungi admin.",
  primary_unverified:
    "Email utama Anda belum terverifikasi pada sesi ini. Tidak ada yang diubah; verifikasi email lalu coba lagi.",
  changed_while_planning: "Data akun berubah saat diproses. Tidak ada yang diubah; muat ulang halaman lalu coba lagi.",
};

function deferredErasureResponse(reason) {
  return jsonResponse(
    {
      success: false,
      error: "ERASURE_DEFERRED",
      message:
        DEFERRED_MESSAGES[reason] ||
        "Sebagian data Anda masih dipakai bersama pihak lain atau sedang diproses, jadi penghapusan belum bisa dijalankan. Tidak ada yang diubah; hubungi admin.",
    },
    { status: 409 }
  );
}

const ERASURE_UNAVAILABLE = {
  success: false,
  error: "ERASURE_UNAVAILABLE",
  message: "Data akun belum bisa diperiksa sepenuhnya. Akun belum diubah; coba lagi.",
};
export async function deleteAccount(env, db, actor, data) {
  // The actor must be a live, identified account before any input is considered. A caller that reaches this
  // function directly still gets refused here even though the HTTP entry point already requires an active user.
  const actorId = typeof actor?.id === "string" ? actor.id.trim() : "";
  if (!actorId) {
    return jsonResponse(
      { success: false, error: "AUTH_REQUIRED", message: "Sesi login tidak valid. Masuk lagi lalu coba ulang." },
      { status: 401 }
    );
  }
  if (actor.status !== "active") {
    return jsonResponse(
      { success: false, error: "ACCOUNT_INACTIVE", message: "Akun ini tidak aktif, jadi penghapusan tidak diproses. Hubungi admin." },
      { status: 403 }
    );
  }

  // One strict boundary for every destructive request: phrase, both current versions, trimmed signer name, and a
  // decodable no-ink-less gesture with exact point count. Applied here at the handler start as well as in the
  // shared mutation schema because this function is callable directly.
  const parsed = DeleteAccountSchema.safeParse(data);
  if (!parsed.success) return validationError(parsed.error);
  const payload = parsed.data;

  // Every verified address the person holds, not just the one they signed in with. Erasure blocks the person,
  // and the block must name every address that could let them back in — blocking only the arriving address while
  // a sibling verified email goes unmentioned is exactly the re-entry the email-link path would then permit.
  // `actor.clerk_user` is the live Clerk record from authentication, so its addresses are the person's own doing,
  // not caller-supplied input.
  const verifiedEmails = uniqueVerifiedEmails(actor.clerk_user);
  const email = typeof actor.primary_email === "string" ? actor.primary_email.trim().toLowerCase() : "";
  const blockedEmails = [...new Set([email, ...verifiedEmails].filter(Boolean))];

  if (!email) {
    return jsonResponse(
      {
        success: false,
        error: "NO_EMAIL",
        message: "Akun ini tidak punya email utama, jadi belum bisa diblokir sendiri. Hubungi admin.",
      },
      { status: 400 }
    );
  }

  if (!env?.USER_BLOCK_SALT) {
    // Refused rather than half-done: without the salt we cannot write a hash that will ever match, so the block
    // would look enforced while blocking nothing at all.
    return jsonResponse(
      {
        success: false,
        error: "BLOCK_SALT_MISSING",
        message: "Pemblokiran akun belum bisa diproses sekarang. Hubungi admin.",
      },
      { status: 503 }
    );
  }

  // A repeated request after an unknown commit outcome reconciles the already-erased state instead of writing a
  // second consent, terminal event pair or block row.
  const existingErasure = await reconcileCompletedErasure(db, actorId, blockedEmails, env.USER_BLOCK_SALT);
  if (existingErasure.state === "completed") return completedErasureResponse(await readErasureProgress(db, actorId));
  if (existingErasure.state === "inconsistent") return jsonResponse(MEMBERSHIP_UNRESOLVED, { status: 503 });
  if (existingErasure.state === "unavailable") return jsonResponse(MEMBERSHIP_UNAVAILABLE, { status: 503 });

  // Snapshot the entitlement at the moment of signing, so the forfeiture can be shown to have applied to a real
  // membership rather than to nothing. Read before the batch, while the rows still describe the person. A read
  // error, malformed row, or conflict between a live paid subscription and a free/absent event refuses the
  // request with the account intact rather than guessing an entitlement.
  const membershipSnapshot = await readDeletionMembershipSnapshot(db, actorId);
  if (!membershipSnapshot.ok) {
    return jsonResponse(membershipSnapshot.body, { status: membershipSnapshot.status });
  }

  // A pending brand application refuses the erasure: nothing is cancelled, cleared or queued and the account stays
  // usable. A pending claim or edit is cancelled by the erasure itself; this early answer lets the planner notice
  // one that appears afterwards.
  let early;
  try {
    early = await readPendingWork(db, actorId);
  } catch {
    return jsonResponse(ERASURE_UNAVAILABLE, { status: 503 });
  }
  if (early.brand) return deferredErasureResponse("pending_brand");

  // The block and the erasure are committed as **one batch**. Previously the block was written first and the
  // erasure second, so a failed erasure left the person blocked with their data still present — a state with no
  // way out, because the block is exactly what stops them signing in to try again. Now either both land or
  // neither does, and the screen can simply be used again.
  const { statements: blockStatements, emailHash } = await blockAccountStatements(db, {
    userId: actorId,
    email,
    salt: env.USER_BLOCK_SALT,
    reason: `self-service deletion request (${payload.acknowledgement_version})`,
    requestSource: "self_service",
    acknowledgementVersion: payload.acknowledgement_version,
    actorUserId: actorId,
    // Every verified address, so no sibling email survives unblocked. The primary address is first; the block row
    // itself carries the primary hash (it is what the consent evidence references), and the extras are committed
    // in the same batch right after it.
    extraEmails: blockedEmails.filter((address) => address !== email),
  });

  const emailHashes = [emailHash];
  for (const address of blockedEmails) {
    const hash = await hashBlockedEmail(address, env.USER_BLOCK_SALT);
    if (hash && !emailHashes.includes(hash)) emailHashes.push(hash);
  }

  // The signed contract, committed with the erasure rather than before it: a signature without an erasure is a
  // record we have no right to hold, and an erasure without its evidence is a decision we cannot prove.
  // Row IDs are chosen here so the commit can require exactly these rows and no other.
  const consent = {
    id: `consent_${randomId()}`,
    statement: null,
  };
  consent.statement = db
      .prepare(
        `INSERT INTO account_erasure_consents
           (id, user_id, email_hash, signer_full_name, signature_format, signature_payload,
            signature_point_count, contract_version, acknowledgement_version,
            membership_status_at_signing, membership_effective_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
    .bind(
      consent.id,
      actorId,
      emailHash || null,
      payload.signer_full_name,
      payload.signature_format,
      payload.signature_payload,
      payload.signature_point_count || null,
      payload.contract_version,
      payload.acknowledgement_version,
      membershipSnapshot.status,
      membershipSnapshot.effectiveAt
    );
  const membershipEventId = `member_${randomId()}`;
  const statusEventId = `status_${randomId()}`;

  // The terminal events commit **inside** the erasure batch (passed as statements), not after it: they
  // describe the outcome of that batch, so a failure between the two would leave an erased-and-blocked person
  // whose timeline still says premium and active — with no screen left to retry from. Either everything lands or
  // nothing does.
  const terminalStatements = [
    // Entitlement ends here. `getCurrentMembership` reads the newest membership event, so without this an erased
    // paid user keeps reading as Premium — wrong on its own terms, and exactly what the forfeiture clause promises
    // will not happen. The billing rows (`premium_orders`, `franchise_subscriptions`) are deliberately retained as
    // the financial record; only the *current* status moves.
    membershipEventStatement(db, {
      id: membershipEventId,
      userId: actorId,
      status: "free",
      reason: "account_deleted",
      siteId: SITE_FRANCHISEE_ID,
    }),
    // The status is `blocked`, not `deleted`: `user_status_events.status` has a CHECK constraint allowing only
    // active/pending/suspended/blocked, so a `deleted` event is impossible to record — and `blocked` is what the
    // person actually is for access purposes, which is why `assertActiveD1User` already answers an erased account
    // with the "data dihapus dan diblokir" message. The `users` row separately carries `status = 'deleted'` to
    // record that the data is gone.
    userStatusEventStatement(
      db,
      actorId,
      "blocked",
      `akun dihapus atas permintaan sendiri (${payload.acknowledgement_version})`,
      actorId,
      null,
      statusEventId
    ),
  ];

  let erasure;
  try {
    erasure = await eraseAccount(db, actorId, {
      homeSiteId: SITE_FRANCHISEE_ID,
      early,
      identity: {
        clerkUserId: actor.clerk_user?.id || actor.clerk_user_id,
        primaryEmail: email,
        verifiedEmails,
      },
      guardStatements: deletionMembershipGuardStatements(db, actorId, membershipSnapshot),
      block: { statements: blockStatements, emailHashes },
      consent,
      terminal: { statements: terminalStatements, membershipEventId, statusEventId },
    });
  } catch (error) {
    const after = await reconcileCompletedErasure(db, actorId, blockedEmails, env.USER_BLOCK_SALT);
    if (after.state === "completed") return completedErasureResponse(await readErasureProgress(db, actorId));
    if (after.state === "inconsistent") return jsonResponse(MEMBERSHIP_UNRESOLVED, { status: 503 });
    if (after.state === "unavailable") return jsonResponse(MEMBERSHIP_UNAVAILABLE, { status: 503 });
    const current = await readDeletionMembershipSnapshot(db, actorId);
    if (!current.ok) return jsonResponse(current.body, { status: current.status });
    if (!membershipSnapshotMatches(membershipSnapshot, current)) {
      return jsonResponse(MEMBERSHIP_CHANGED, { status: 409 });
    }
    // A commit guard rejected the batch while the membership reread is unchanged: something else moved.
    if (/review_commit_guards|CHECK constraint/.test(String(error?.message || error || ""))) {
      return jsonResponse(ERASURE_CONFLICT, { status: 409 });
    }
    throw error;
  }

  if (erasure?.state === "deferred") return deferredErasureResponse(erasure.reason);
  if (erasure?.state !== "committed") {
    // The batch may have run without a readable acknowledgement: only durable state can say.
    const after = await reconcileCompletedErasure(db, actorId, blockedEmails, env.USER_BLOCK_SALT);
    if (after.state === "completed") return completedErasureResponse(await readErasureProgress(db, actorId));
    return jsonResponse(ERASURE_UNAVAILABLE, { status: 503 });
  }

  // Nothing is called done, or logged as done, until the durable records show it.
  const proven = await reconcileCompletedErasure(db, actorId, blockedEmails, env.USER_BLOCK_SALT);
  if (proven.state === "inconsistent") return jsonResponse(MEMBERSHIP_UNRESOLVED, { status: 503 });
  if (proven.state !== "completed") return jsonResponse(ERASURE_UNAVAILABLE, { status: 503 });

  const progress = await readErasureProgress(db, actorId);
  try {
    await logOperationEvent(db, {
      eventType: "account.erased",
      severity: "warning",
      entityType: "user",
      entityId: actorId,
      message:
        "self-service account erasure: identities removed, personal rows deleted, business records retained against an anonymous shell",
      metadata: {
        acknowledgement_version: payload.acknowledgement_version,
        brands_removed: erasure.brandsRemoved.length,
        // Recorded rather than ignored: a brand left standing is a decision (ownership was never proven), and an
        // operator should be able to see that it was one.
        brands_left_standing: erasure.brandsLeftStanding.length,
        objects_deleted: erasure.objectsDeleted,
        cleanup_pending: progress.cleanupPending,
        brand_proof_cleanup_pending: progress.brand_proof_cleanup_pending,
        brand_proof_public_removal_pending: progress.brand_proof_public_removal_pending,
      },
    });
  } catch {
    // The erasure is committed and proven; only its log entry is missing. The batch is never replayed for a log.
    console.error("account_erased_log_failed");
    const still = await reconcileCompletedErasure(db, actorId, blockedEmails, env.USER_BLOCK_SALT);
    if (still.state !== "completed") return jsonResponse(ERASURE_UNAVAILABLE, { status: 503 });
  }

  return completedErasureResponse(progress);
}


export async function updateAccount(env, db, actor, data, clerkClient) {
  const nextEmail = data.email.toLowerCase();
  const currentEmail = (actor.primary_email || getPrimaryEmail(actor.clerk_user) || "").toLowerCase();
  const clerk = clerkClient || createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
  const nameParts = splitDisplayName(data.display_name);

  // Check D1 **before** touching Clerk, and before Clerk is even called, because the two systems have separate
  // uniqueness. Clerk will happily accept an address that D1 has already given to somebody else on the sibling
  // site, and the D1 write only rejects it afterwards — by which point Clerk is already holding the new address
  // and the same person's two identity records disagree. A clear conflict here is also the difference between a
  // user who can correct their input and a generic server error after a half-applied change.
  let emailChanging = nextEmail !== currentEmail;
  if (emailChanging) {
    // The D1 uniqueness that protects the person being changed — and everyone else. `idx_users_primary_email_unique`
    // rejects a second row on the same address, but the check below also refuses an address that is *blocked*:
    // without it, changing to an erased address would pass the owner check (the shell holds a placeholder, not the
    // address) and then fail inside the batch on the block — or worse, succeed into a half-linked state. Refusing
    // here keeps the failure at the input, before Clerk is touched. Without a salt the hash cannot be computed,
    // so the check is skipped rather than guessed — the batch's unique index remains the backstop.
    let blockedTarget = null;
    if (env.USER_BLOCK_SALT) {
      const targetHash = await hashBlockedEmail(nextEmail, env.USER_BLOCK_SALT).catch(() => "");
      if (targetHash) {
        blockedTarget = await db
          .prepare("SELECT id FROM user_blocks WHERE email_hash = ? AND revoked_at IS NULL LIMIT 1")
          .bind(targetHash)
          .first()
          .catch(() => null);
      }
    }
    if (blockedTarget) {
      return jsonResponse(
        {
          success: false,
          error: "EMAIL_BLOCKED",
          message:
            "Email ini tidak bisa dipakai karena terikat pada akun yang sudah dihapus dan diblokir. Gunakan email lain.",
        },
        { status: 409 }
      );
    }
    const owner = await db
      .prepare("SELECT id FROM users WHERE lower(primary_email) = ? AND id <> ? LIMIT 1")
      .bind(nextEmail, actor.id)
      .first();

    if (owner) {
      return jsonResponse(
        {
          success: false,
          error: "EMAIL_TAKEN",
          message:
            "Email ini sudah dipakai akun lain di jaringan kami. Gunakan email lain, atau masuk memakai email tersebut.",
        },
        { status: 409 }
      );
    }
  }

  // Only an address this person has already proven may become the account address. Clerk's backend "replace" call
  // marks any address verified without a code, which would hand anyone an unclaimed address, including one a role
  // grant is waiting on. So the address must already be verified on their Clerk user; we only make it primary.
  let proven = null;
  let previousEmailId = null;
  if (emailChanging) {
    const current = await clerk.users.getUser(actor.clerk_user_id);
    previousEmailId = current.primaryEmailAddressId || null;
    proven = (current.emailAddresses || []).find(
      (item) => String(item.emailAddress || "").toLowerCase() === nextEmail && item.verification?.status === "verified"
    );
    if (!proven) {
      return jsonResponse(
        {
          success: false,
          error: "EMAIL_NOT_VERIFIED",
          message:
            "Email baru belum terbukti milik Anda, jadi email akun belum diubah. Masuk memakai email tersebut, atau hubungi tim kami lewat halaman https://franchisee.id/kontak-kami/.",
        },
        { status: 409 }
      );
    }
  }

  let clerkUser = await clerk.users.updateUser(actor.clerk_user_id, {
    firstName: nameParts.firstName,
    lastName: nameParts.lastName,
  });

  if (emailChanging) {
    clerkUser = await clerk.users.updateUser(actor.clerk_user_id, { primaryEmailAddressID: proven.id });
  }

  // Account identity edits apply immediately. A published brand's PIC and contact
  // e-mail are a different thing: they are public, trust-sensitive brand data, so they
  // go through the same owner review proposal the profile page uses and the live page
  // keeps its current values until an admin approves. An unpublished profile (or no
  // profile at all) can still be written directly — nothing public changes.
  const profile = await db
    .prepare("SELECT id, pic_name, email_contact FROM franchisor_profiles WHERE user_id = ? LIMIT 1")
    .bind(actor.id)
    .first();

  const statements = [
    db
      .prepare("UPDATE users SET primary_email = ?, display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(nextEmail, data.display_name, actor.id),
    db
      .prepare("UPDATE franchisee_profiles SET name = ?, email = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?")
      .bind(data.display_name, nextEmail, actor.id),
  ];

  let brandContactReview = null;
  if (profile) {
    const nextPicName = data.display_name ?? null;
    const nextContactEmail = nextEmail || null;
    const changes = {};
    if ((profile.pic_name ?? null) !== nextPicName) changes.profile_pic_name = nextPicName;
    if ((profile.email_contact ?? null) !== nextContactEmail) changes.profile_email_contact = nextContactEmail;

    if (Object.keys(changes).length) {
      const published = await db
        .prepare(
          `SELECT f.id FROM franchises f
           JOIN franchise_site_publications p ON p.franchise_id = f.id
           WHERE f.franchisor_profile_id = ? AND f.owner_user_id = ?
             AND p.site_id = ? AND p.publication_status = 'published' LIMIT 1`,
        )
        .bind(profile.id, actor.id, SITE_FRANCHISEE_ID)
        .first();
      if (published) {
        const previous = {
          profile_pic_name: profile.pic_name ?? null,
          profile_email_contact: profile.email_contact ?? null,
        };
        const review = await queueOwnerReview(db, actor, published.id, changes, previous, "franchisor_profile");
        brandContactReview = review.pending ? "pending" : "conflict";
      } else {
        statements.push(
          db
            .prepare("UPDATE franchisor_profiles SET pic_name = ?, email_contact = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
            .bind(nextPicName, nextContactEmail, profile.id),
        );
      }
    }
  }

  statements.push(
    auditStatement(db, "profile.account.update", "users", actor.id, {
      email_changed: nextEmail !== currentEmail,
      brand_contact_review: brandContactReview,
    }, actor.id),
    ...activeActorStatements(db, actor.id),
  );

  try {
    await db.batch(statements);
  } catch (error) {
    // The pre-flight above closes the ordinary case; this is the race guard for two requests claiming the same
    // address at once, where `0044`'s unique index is what finally decides. Clerk already holds the new address
    // by now, so put it back rather than leave the two systems disagreeing about who this person is.
    if (emailChanging && isUniqueEmailViolation(error)) {
      const restored = await restoreClerkEmail(clerk, actor.clerk_user_id, previousEmailId);
      return jsonResponse(
        {
          success: false,
          error: "EMAIL_TAKEN",
          message: restored
            ? "Email ini baru saja dipakai akun lain, jadi perubahan dibatalkan dan email Anda dikembalikan seperti semula. Coba lagi dengan email yang berbeda."
            : "Email ini bentrok dengan akun lain dan perubahan belum sepenuhnya dibatalkan. Hubungi tim kami sebelum mencoba lagi.",
        },
        { status: 409 }
      );
    }
    throw error;
  }

  const updatedUser = {
    id: actor.id,
    clerk_user_id: actor.clerk_user_id,
    primary_email: nextEmail,
    display_name: data.display_name,
    status: actor.status || "active",
  };
  await syncClerkMetadataFromD1(env, updatedUser, actor.roles || []);

  return jsonResponse({
    success: true,
    status: brandContactReview === "pending" ? "pending" : "saved",
    brand_contact_review: brandContactReview,
    user: {
      id: actor.id,
      email: getPrimaryEmail(clerkUser) || nextEmail,
      display_name: data.display_name,
      roles: (actor.roles || []).map((role) => role.role).filter(Boolean),
    },
  });
}

/**
 * Whether a D1 failure is `0044`'s one-address-one-person index rejecting the write.
 *
 * Matched on the message because the driver surfaces the constraint name rather than something structured. If the
 * wording ever changes this stops matching, and the failure falls through to the generic path — which is the safe
 * direction: an unrecognised error is rethrown rather than being reported as a duplicate-email conflict.
 */
function isUniqueEmailViolation(error) {
  return /unique constraint failed[\s\S]*primary_email|idx_users_primary_email_unique/i.test(
    String((error && error.message) || "")
  );
}

/**
 * Best-effort rollback of a Clerk email change after D1 refused it.
 *
 * Returns whether Clerk is back on the previous address. It may need re-verification afterwards, which is
 * acceptable: the address is the one D1 still holds, so the two systems agree, and the response tells the person
 * to contact support if the rollback itself failed.
 */
async function restoreClerkEmail(clerk, clerkUserId, previousEmailId) {
  try {
    if (!previousEmailId) return false;
    await clerk.users.updateUser(clerkUserId, { primaryEmailAddressID: previousEmailId });
    return true;
  } catch (error) {
    return false;
  }
}

export async function addPublicRole(env, db, actor, data, loadProfileData) {
  const currentRoles = new Set((actor.roles || []).map((row) => row.role));
  if (currentRoles.has("admin") || currentRoles.has("staff")) {
    return jsonResponse({ success: false, message: "Akses ini sudah tersedia untuk akun Anda." }, { status: 400 });
  }
  if (currentRoles.has(data.role)) {
    return jsonResponse({ success: true, already_has_role: true, role: data.role, profile: await loadProfileData(db, actor) });
  }

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO user_roles (id, user_id, role, scope_type, scope_id, site_id, assigned_by_user_id)
         VALUES (?, ?, ?, 'network', 'network', ?, ?)`,
      )
      .bind(`role_${randomId()}`, actor.id, data.role, SITE_FRANCHISEE_ID, actor.id),
    auditStatement(db, "profile.role.add", "users", actor.id, { role: data.role, source: "profile" }, actor.id),
    ...activeActorStatements(db, actor.id),
  ]);

  const synced = await syncClerkMetadataForD1User(env, db, {
    id: actor.id,
    clerk_user_id: actor.clerk_user_id,
    primary_email: actor.primary_email,
    display_name: actor.display_name,
    status: actor.status || "active",
  });

  return jsonResponse({
    success: true,
    role: data.role,
    profile: await loadProfileData(db, { ...actor, roles: synced.roles || [] }),
  });
}

/**
 * Every verified email on the authenticated Clerk user, normalised and deduplicated.
 *
 * Read from the live Clerk record (not from caller input): these are the person's own verified addresses, which
 * is what makes them safe to block on. Shares its shape with the resolver's `verifiedEmails` — the two must
 * agree on what "the person's addresses" means, or erasure blocks a different set than sign-in checks.
 */
function uniqueVerifiedEmails(clerkUser) {
  const addresses = clerkUser?.emailAddresses || clerkUser?.email_addresses || [];
  const seen = new Set();
  const verified = [];
  for (const item of addresses) {
    const status = item?.verification?.status || item?.verification_status || item?.status;
    if (status !== "verified") continue;
    const address = String(item?.emailAddress || item?.email_address || "").trim().toLowerCase();
    if (!address || seen.has(address)) continue;
    seen.add(address);
    verified.push(address);
  }
  return verified;
}
