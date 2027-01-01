// The prepared base letter (table brand_proof_preparations, 0065). The worker sends the validated stage-one result
// with the letter it uploads; a later lease submits that saved result when a reply was lost, so one stored letter and
// one challenge serve the whole check. The record is private: no projection reads it.
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import { parseStrictJsonObject } from "./_strict-json.js";
import { assignmentCondition } from "./_brand-proof-assignment.js";
import { certificateReceipt, isContention, isValidLeaseResult, leaseDigestHex, leaseOperationId, sqlNowIso } from "./_brand-proof-core.js";
import { policyVersions } from "../src/lib/brand-proof-versions.mjs";

export const PREPARED_CONTENT_TYPE = "application/vnd.brand-proof.prepared";
export const PREPARED_METADATA_BYTES = 32 * 1024;
export const PREPARED_HEADER_BYTES = 4 + PREPARED_METADATA_BYTES;
// Members of a result that the server, not the upload, supplies.
const SERVER_MEMBERS = ["action", "proof_id", "lease_token", "stage", "ok", "base_file_id"];

const invalid = { ok: false, status: 400, error: "INVALID_UPLOAD_METADATA" };

// `length (4 bytes, big-endian) | strict UTF-8 JSON object | PDF`.
export function splitPreparedBody(bytes) {
  if (bytes.length < 4) return invalid;
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  if (length < 1 || length > PREPARED_METADATA_BYTES || 4 + length > bytes.length) return invalid;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + length));
    return { ok: true, metadata: parseStrictJsonObject(text, { maxBytes: PREPARED_METADATA_BYTES }), pdf: bytes.subarray(4 + length) };
  } catch {
    return invalid;
  }
}

// The same result schema and receipt that issuance requires, checked before anything is reserved.
export async function checkPrepared({ proof, leaseToken, metadata, fileId, actualSha, receiptSha }) {
  if (SERVER_MEMBERS.some((name) => Object.hasOwn(metadata, name))) return invalid;
  const result = {
    ...metadata, action: "submit_lease_result", proof_id: proof.id, lease_token: leaseToken,
    stage: "certificate_check", ok: true, base_file_id: fileId,
  };
  if (!isValidLeaseResult(result)) return invalid;
  const refused = (error) => ({ ok: false, status: 409, error });
  if (metadata.operation_id !== await leaseOperationId(proof)) return refused("OPERATION_ID_MISMATCH");
  if (metadata.certificate_sha256 !== proof.certificate_sha256) return refused("CERTIFICATE_DIGEST_MISMATCH");
  if (metadata.base_pdf_sha256 !== actualSha) return refused("BASE_PDF_DIGEST_MISMATCH");
  if (metadata.holder_kind !== policyVersions(proof.policy_version)?.candidate_kind) return refused("HOLDER_NOT_ELIGIBLE");
  if (await certificateReceipt({ ...metadata, policy_version: proof.policy_version }) !== receiptSha) {
    return refused("CERTIFICATE_RECEIPT_MISMATCH");
  }
  return { ok: true };
}

const dropForProof = (db, proofId) => db.prepare("DELETE FROM brand_proof_preparations WHERE proof_id = ?").bind(proofId);

// Part of the reservation batch, after the file slot: one current preparation per proof.
export function preparationStatements(db, { proof, fileId, receiptSha, prepared, nowIso }) {
  if (!prepared) return [dropForProof(db, proof.id)];
  return [
    dropForProof(db, proof.id),
    db.prepare(
      `INSERT INTO brand_proof_preparations (proof_id, base_file_id, operation_id, policy_version, receipt_sha256, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(proof.id, fileId, prepared.operation_id, proof.policy_version, receiptSha, JSON.stringify(prepared), nowIso),
  ];
}

// Confirmed storage binds the object version to the preparation.
export function bindPreparationStatement(db, { proofId, fileId, objectVersion }) {
  return db
    .prepare("UPDATE brand_proof_preparations SET object_version = ? WHERE proof_id = ? AND base_file_id = ?")
    .bind(objectVersion, proofId, fileId);
}

// The stored letter exactly as it was read. `f` is brand_proof_files.
const EXACT_FILE_SQL = `f.id = ? AND f.proof_id = ? AND f.role = 'base_letter' AND f.state = ?
  AND f.object_version IS ? AND f.sha256 IS ? AND f.receipt_sha256 IS ?`;
const exactFileParams = (row, proofId) => [row.id, proofId, row.state, row.object_version, row.sha256, row.receipt_sha256];
const FILE_UNEXPIRED_SQL = "datetime(julianday(f.purge_due_at)) = f.purge_due_at AND f.purge_due_at >= datetime('now')";
const CHANGED = Object.freeze({ action: "refused", error: "ASSIGNMENT_CHANGED" });

// The saved result, only while it still names this certificate and this stored letter.
function savedResult(row, proof) {
  const { operation_id: _operation, ...saved } = JSON.parse(row.result_json);
  return saved.base_pdf_sha256 === row.sha256 && saved.certificate_sha256 === proof.certificate_sha256
    ? { ...saved, base_file_id: row.id }
    : null;
}

// What a certificate lease does with the base letter an earlier lease left:
//   fresh          nothing usable is stored (a missing or unmatched one is retired first)
//   resume         the stored letter and its saved result are to be submitted
//   unrecoverable  a stored letter has no saved result: the caller closes the revision, under `guard`
//   refused        a write is still unconfirmed, a challenge exists, or the assignment or the letter changed
// Storage answers late, so nothing read before it is returned or acted on without being checked again. A storage
// fault is thrown, never read as "missing".
export async function resumePreparation(db, bucket, { env, proof, leaseToken, now }) {
  const nowIso = sqlNowIso(now);
  const row = await db
    .prepare(
      `SELECT f.id, f.state, f.object_key, f.object_version, f.sha256, f.receipt_sha256,
              CASE WHEN ${FILE_UNEXPIRED_SQL} THEN 1 ELSE 0 END AS unexpired,
              p.operation_id, p.object_version AS prepared_version, p.receipt_sha256 AS prepared_receipt, p.result_json,
              EXISTS (SELECT 1 FROM brand_proof_challenges c WHERE c.proof_id = f.proof_id) AS issued
       FROM brand_proof_files f LEFT JOIN brand_proof_preparations p ON p.proof_id = f.proof_id AND p.base_file_id = f.id
       WHERE f.proof_id = ? AND f.role = 'base_letter' AND f.state IN ('put_in_flight', 'reserved', 'stored') LIMIT 1`,
    )
    .bind(proof.id)
    .first();
  if (!row) return { action: "fresh" };
  if (row.state === "put_in_flight") return { action: "refused", error: "BASE_UPLOAD_IN_FLIGHT" };
  if (Number(row.issued)) return { action: "refused", error: "DUPLICATE_FILE_SLOT" };

  const operationId = await leaseOperationId(proof);
  const held = assignmentCondition({ env, proof, leaseToken, digest: await leaseDigestHex(leaseToken), operationId });
  // The current assignment, with no challenge issued and the letter still the one read.
  const same = `${held.sql} AND NOT EXISTS (SELECT 1 FROM brand_proof_challenges WHERE proof_id = ?)
    AND EXISTS (SELECT 1 FROM brand_proof_files f WHERE ${EXACT_FILE_SQL})`;
  const sameParams = [...held.params, proof.id, ...exactFileParams(row, proof.id)];

  if (row.state === "stored" && !row.operation_id) {
    return {
      action: "unrecoverable",
      guard: {
        sql: `${same} AND NOT EXISTS (SELECT 1 FROM brand_proof_preparations WHERE proof_id = ?)`,
        params: [...sameParams, proof.id],
      },
    };
  }

  if (row.state === "stored" && row.operation_id === operationId && row.object_version
    && row.object_version === row.prepared_version && row.receipt_sha256 === row.prepared_receipt
    && Number(row.unexpired) && savedResult(row, proof)) {
    const head = await bucket.head(row.object_key);
    if (head && (head.version || head.etag) === row.object_version) {
      const current = await db
        .prepare(
          `SELECT f.id, f.sha256, p.result_json
           FROM brand_proof_files f JOIN brand_proof_preparations p ON p.proof_id = f.proof_id AND p.base_file_id = f.id
           WHERE ${EXACT_FILE_SQL} AND ${FILE_UNEXPIRED_SQL} AND p.operation_id = ? AND p.object_version IS ?
             AND p.receipt_sha256 = ? AND p.policy_version = ? AND ${held.sql}
             AND NOT EXISTS (SELECT 1 FROM brand_proof_challenges WHERE proof_id = ?)`,
        )
        .bind(
          ...exactFileParams(row, proof.id), operationId, row.object_version, row.receipt_sha256, proof.policy_version,
          ...held.params, proof.id,
        )
        .first();
      const result = current && savedResult(current, proof);
      return result ? { action: "resume", result } : CHANGED;
    }
  }

  // Confirmed missing or not this operation's letter: queue exactly it for removal, with its own saved result.
  try {
    await db.batch([
      ...commitGuardStatements(db, decisionToken(), same, sameParams),
      db.prepare(
        `UPDATE brand_proof_files SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE id = ? AND proof_id = ? AND state = ?`,
      ).bind(nowIso, nowIso, row.id, proof.id, row.state),
      ...(row.operation_id ? [db.prepare(
        `DELETE FROM brand_proof_preparations
         WHERE proof_id = ? AND base_file_id = ? AND operation_id = ? AND object_version IS ? AND receipt_sha256 = ?`,
      ).bind(proof.id, row.id, row.operation_id, row.prepared_version, row.prepared_receipt)] : []),
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proof_files WHERE id = ? AND proof_id = ? AND state = 'delete_pending')
         AND NOT EXISTS (SELECT 1 FROM brand_proof_preparations WHERE proof_id = ? AND base_file_id = ?)`,
        [row.id, proof.id, proof.id, row.id],
      ),
    ]);
  } catch (err) {
    if (!isContention(err)) throw err;
    return CHANGED;
  }
  return { action: "fresh" };
}
