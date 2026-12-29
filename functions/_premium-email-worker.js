import {
  processPremiumLifecycle,
  queuePremiumRenewalReminders,
  textOrNull,
} from "./_premium-ops.js";
import { sendOutcome, writeOutcome } from "./_mail-outcome.js";

const DEFAULT_BATCH_LIMIT = 20;
const MAX_ATTEMPTS = 5;
const RESEND_ENDPOINT = "https://api.resend.com/emails";
const MAX_REPLY_BYTES = 4096;

/** The queue could not be read well enough to claim anything. */
class MailQueueReadError extends Error {
  constructor() {
    super("MAIL_QUEUE_UNREADABLE");
    this.code = "MAIL_QUEUE_UNREADABLE";
  }
}

/** Time for one send, from the request to the end of its reply. */
export const mailLimits = { sendMs: 10_000 };

export async function processPremiumEmailWorker(env, options = {}) {
  const db = env.franchise_db;
  if (!db) throw new Error("D1 binding `franchise_db` belum tersedia.");

  const lifecycle = await processPremiumLifecycle(db);
  const renewalRemindersQueued = await queuePremiumRenewalReminders(db);
  const deliveryConfigured = Boolean(textOrNull(env.RESEND_API_KEY));
  const summary = {
    delivery_configured: deliveryConfigured,
    expired_subscriptions: lifecycle.expired_subscriptions || 0,
    grace_emails_queued: lifecycle.grace_emails_queued || 0,
    annual_reports_queued: lifecycle.annual_reports_queued || 0,
    renewal_reminders_queued: renewalRemindersQueued,
    attempted: 0,
    sent: 0,
    failed: 0,
    unresolved: 0,
    skipped: 0,
  };

  if (!deliveryConfigured) {
    summary.skipped = await countDueEmails(db);
    return summary;
  }

  const rows = await loadDueEmails(db, options.limit || DEFAULT_BATCH_LIMIT);
  // A claim that may or may not have been taken is reported, never sent and never released.
  summary.unresolved += rows.unresolved;
  for (const row of rows) {
    summary.attempted += 1;
    const attempt = Number(row.attempt_count || 0) + 1;
    const delivery = await sendWithResend(env, row);
    // Only a confirmed send or a definite refusal ends the claim; anything else stays locked for reconciliation.
    let recorded = false;
    try {
      if (delivery.outcome === "sent") recorded = await markEmailSent(db, row, attempt, delivery.providerMessageId);
      else if (delivery.outcome === "refused") recorded = await markEmailFailed(db, row, attempt, delivery.reason);
    } catch (_error) {
      recorded = false;
    }
    if (!recorded) summary.unresolved += 1;
    else if (delivery.outcome === "sent") summary.sent += 1;
    else summary.failed += 1;
  }

  return summary;
}

/** Claims due rows. Returns the confirmed claims; `unresolved` on the list counts claims of unknown result. */
export async function loadDueEmails(db, limit) {
  const size = Math.max(1, Math.min(Number(limit || DEFAULT_BATCH_LIMIT), 50));
  const result = await db
    .prepare(
      `SELECT id, user_id, to_email, subject, body_text, body_html, category, status, attempt_count, updated_at
       FROM notification_email_queue
       WHERE status IN ('pending', 'failed')
         AND COALESCE(attempt_count, 0) < ?
         AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
         AND locked_at IS NULL
         AND provider_message_id IS NULL
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(MAX_ATTEMPTS, size)
    .all();
  const candidates = queueRows(result, size);
  const claimed = Object.assign([], { unresolved: 0 });
  for (const row of candidates) {
    const claim = claimStamp();
    let outcome = "unknown";
    try {
      const update = await db
      .prepare(
        `UPDATE notification_email_queue
         SET locked_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
           AND status IN ('pending', 'failed')
           AND COALESCE(attempt_count, 0) < ?
           AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
           AND locked_at IS NULL
           AND provider_message_id IS NULL
           AND user_id IS ? AND to_email IS ? AND status IS ? AND updated_at IS ?
           AND subject IS ? AND body_text IS ? AND body_html IS ?
           AND COALESCE(attempt_count, 0) = ?`,
      )
      // What is sent is the row read above, so the claim succeeds only while that row is unchanged.
      .bind(
        claim, row.id, MAX_ATTEMPTS,
        row.user_id, row.to_email, row.status, row.updated_at, row.subject, row.body_text, row.body_html,
        Number(row.attempt_count || 0),
      )
      .run();
      outcome = writeOutcome(update);
    } catch (_error) {
      outcome = "unknown";
    }
    if (outcome === "confirmed") claimed.push({ ...row, claim });
    else if (outcome === "unknown") claimed.unresolved += 1;
  }
  return claimed;
}

/** The whole page is checked before the first claim: one complete, typed, sendable row per id. */
function queueRows(result, size) {
  const rows = result?.results;
  if (result?.success !== true || result.error != null || !Array.isArray(rows) || rows.length > size) throw new MailQueueReadError();
  const text = (value) => typeof value === "string";
  const optional = (value) => value === null || typeof value === "string";
  const ids = new Set();
  for (const row of rows) {
    const whole = row && text(row.id) && row.id && !ids.has(row.id)
      && optional(row.user_id) && text(row.to_email) && row.to_email.trim() && text(row.subject) && text(row.body_text)
      && optional(row.body_html) && text(row.category) && (row.status === "pending" || row.status === "failed")
      && Number.isSafeInteger(row.attempt_count) && row.attempt_count >= 0 && row.attempt_count < MAX_ATTEMPTS
      && text(row.updated_at);
    if (!whole) throw new MailQueueReadError();
    ids.add(row.id);
  }
  return rows;
}

/** When this claim was made, to the millisecond, with random digits so no two claims share a stamp. */
function claimStamp() {
  const random = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return `${new Date().toISOString().slice(0, 23).replace("T", " ")}${String(random).padStart(6, "0")}`;
}

async function countDueEmails(db) {
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM notification_email_queue
         WHERE status IN ('pending', 'failed')
           AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
           AND locked_at IS NULL
           AND provider_message_id IS NULL`,
      )
      .first();
    return Number(row?.count || 0);
  } catch (_error) {
    return 0;
  }
}

/**
 * One attempt under one deadline, which also cancels the request. `sent` needs the provider's message id; `refused`
 * is a reply that says nothing was accepted; everything else is `unknown`, because the message may have gone out.
 */
async function sendWithResend(env, row) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ outcome: "unknown" });
    }, mailLimits.sendMs);
  });
  try {
    return await Promise.race([requestSend(env, row, controller.signal), expired]);
  } catch (_error) {
    return { outcome: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}

async function requestSend(env, row, signal) {
  const from = textOrNull(env.PREMIUM_EMAIL_FROM) || "Franchisee.id <premium@franchisee.id>";
  const replyTo = textOrNull(env.PREMIUM_EMAIL_REPLY_TO);
  const payload = {
    from,
    to: [row.to_email],
    subject: row.subject,
    text: row.body_text,
  };
  if (textOrNull(row.body_html)) payload.html = row.body_html;
  if (replyTo) payload.reply_to = replyTo;

  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal,
  });
  const body = await boundedText(response);
  return body === null ? { outcome: "unknown" } : sendOutcome(response.status, body);
}

/** The reply body, or null when there is none or it is larger than any reply this worker accepts. */
async function boundedText(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_REPLY_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Ends this worker's own claim, only on the row it claimed; true when exactly that one row changed. */
const OWN_CLAIM = "id = ? AND locked_at = ? AND user_id IS ? AND to_email IS ? AND status IS ? AND COALESCE(attempt_count, 0) = ?";
const ownClaim = (row) => [row.id, row.claim, row.user_id, row.to_email, row.status, Number(row.attempt_count || 0)];

async function markEmailSent(db, row, attempt, providerMessageId) {
  const update = await db
    .prepare(
      `UPDATE notification_email_queue
       SET status = 'sent',
           provider = 'resend',
           provider_message_id = ?,
           attempt_count = ?,
           next_attempt_at = NULL,
           locked_at = NULL,
           last_error = NULL,
           sent_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE ${OWN_CLAIM}`,
    )
    .bind(providerMessageId, attempt, ...ownClaim(row))
    .run();
  return writeOutcome(update) === "confirmed";
}

async function markEmailFailed(db, row, attempt, reason) {
  const delayMinutes = Math.min(15 * Math.max(1, attempt), 360);
  const nextAttempt = attempt >= MAX_ATTEMPTS ? null : `+${delayMinutes} minutes`;
  const update = await db
    .prepare(
      `UPDATE notification_email_queue
       SET status = 'failed',
           provider = 'resend',
           attempt_count = ?,
           next_attempt_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', ?) END,
           locked_at = NULL,
           last_error = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE ${OWN_CLAIM}`,
    )
    .bind(attempt, nextAttempt, nextAttempt, reason, ...ownClaim(row))
    .run();
  return writeOutcome(update) === "confirmed";
}
