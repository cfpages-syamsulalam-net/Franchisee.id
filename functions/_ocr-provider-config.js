import { auditStatement, assertAdmin, jsonResponse, randomId } from "./_dashboard-utils.js";
import { SITE_ID } from "./_dashboard-schemas.js";
import { acknowledged } from "./_active-actor.js";
import { writeClock } from "./_object-writes.js";
import { credentialAad, hasStoredCredential, prepareStoredCredential } from "./_ocr-credential-crypto.js";
import { getOcrProviderLimitMetadata, getOcrProviderRequirementError } from "../src/lib/ocr-provider-metadata.js";

// What the dashboard may see of a provider: credential presence only, never a value.
const PROVIDER_PROJECTION_SQL = `SELECT provider_key, display_name, provider_type,
       CASE WHEN COALESCE(api_key, '') <> '' THEN 1 ELSE 0 END AS has_api_key,
       CASE WHEN COALESCE(api_secret, '') <> '' THEN 1 ELSE 0 END AS has_api_secret,
       account_id, endpoint_url, region, model, priority, is_enabled,
       free_quota_limit, free_quota_period, quota_unit, quota_used,
       quota_reset_at, trial_ends_at, rate_limit_window_seconds,
       rate_limit_max_requests, cooldown_until, health_status, last_error,
       last_checked_at, updated_at
FROM ocr_provider_configs`;
const PROVIDER_PROJECTION_FIELDS = [
  "provider_key", "display_name", "provider_type", "has_api_key", "has_api_secret", "account_id", "endpoint_url",
  "region", "model", "priority", "is_enabled", "free_quota_limit", "free_quota_period", "quota_unit", "quota_used",
  "quota_reset_at", "trial_ends_at", "rate_limit_window_seconds", "rate_limit_max_requests", "cooldown_until",
  "health_status", "last_error", "last_checked_at", "updated_at",
];

export async function getOcrProviderConfigs(db, auth) {
  if (!isAdmin(auth)) return { admin_only: true, providers: [] };
  try {
    const result = await db.prepare(`${PROVIDER_PROJECTION_SQL}\nORDER BY priority, display_name`).all();
    return {
      admin_only: false,
      providers: (result.results || []).map(maskProviderConfig),
    };
  } catch (error) {
    if (/ocr_provider_configs|no such table/i.test(error?.message || "")) {
      return { admin_only: false, providers: [], migration_required: true };
    }
    throw error;
  }
}

export async function handleUpdateOcrProviderConfig(db, auth, data, env = {}) {
  assertAdmin(auth);
  const providerKey = data.provider_key;
  const actorId = auth.id;
  // The form's fields only. Older clients also send quota and trial fields; those are never copied.
  const input = {
    api_key: data.api_key,
    api_secret: data.api_secret,
    clear_api_key: data.clear_api_key,
    clear_api_secret: data.clear_api_secret,
    account_id: data.account_id,
    endpoint_url: data.endpoint_url,
    region: data.region,
    model: data.model,
    priority: data.priority,
    is_enabled: data.is_enabled,
  };
  const current = await db
    .prepare("SELECT api_key, api_secret FROM ocr_provider_configs WHERE provider_key = ? LIMIT 1")
    .bind(providerKey)
    .first();
  if (!current) return jsonResponse({ success: false, error: "OCR_PROVIDER_NOT_FOUND", message: "Provider OCR tidak ditemukan." }, { status: 404 });

  let apiKey = null;
  let apiSecret = null;
  try {
    apiKey = await prepareStoredCredential({
      currentValue: current.api_key,
      newValue: input.api_key,
      clear: input.clear_api_key,
      rootSecret: env.OCR_KEY,
      aad: credentialAad(providerKey, "api_key"),
    });
    apiSecret = await prepareStoredCredential({
      currentValue: current.api_secret,
      newValue: input.api_secret,
      clear: input.clear_api_secret,
      rootSecret: env.OCR_KEY,
      aad: credentialAad(providerKey, "api_secret"),
    });
  } catch (error) {
    if (error?.message === "OCR_KEY_REQUIRED" || error?.message === "OCR_KEY_REQUIRED_FOR_PLAINTEXT_CREDENTIAL") {
      return jsonResponse({
        success: false,
        error: "OCR_KEY_REQUIRED",
        message: "Tambahkan Cloudflare Pages secret OCR_KEY sebelum menyimpan credential OCR.",
      }, { status: 400 });
    }
    throw error;
  }

  if (input.is_enabled && !textOrNull(env.OCR_KEY)) {
    return jsonResponse({
      success: false,
      error: "OCR_KEY_REQUIRED",
      message: "Tambahkan Cloudflare Pages secret OCR_KEY sebelum mengaktifkan provider OCR.",
    }, { status: 400 });
  }

  const apiKeyPresent = hasStoredCredential(apiKey);
  const apiSecretPresent = hasStoredCredential(apiSecret);
  const missingRequirement = input.is_enabled
    ? getOcrProviderRequirementError(providerKey, { ...input, apiKeyPresent, apiSecretPresent })
    : "";
  if (missingRequirement) {
    return jsonResponse({ success: false, error: "OCR_PROVIDER_CONFIG_INCOMPLETE", message: missingRequirement }, { status: 400 });
  }

  const row = await saveProviderSettings(
    db,
    providerKey,
    actorId,
    {
      apiKey,
      apiSecret,
      accountId: input.account_id,
      endpointUrl: input.endpoint_url,
      region: input.region,
      model: input.model,
      priority: input.priority,
      isEnabled: input.is_enabled,
      healthStatus: input.is_enabled ? "ready" : apiKeyPresent ? "disabled" : "unconfigured",
    },
    {
      has_api_key: Boolean(apiKey),
      has_api_secret: Boolean(apiSecret),
      api_key_changed: Boolean(input.api_key || input.clear_api_key),
      api_secret_changed: Boolean(input.api_secret || input.clear_api_secret),
      credentials_encrypted: Boolean(apiKeyPresent || apiSecretPresent),
    },
  );
  if (!row) {
    return jsonResponse({
      success: false,
      error: "OCR_PROVIDER_SAVE_UNCONFIRMED",
      message: "Penyimpanan belum dapat dipastikan. Muat ulang dasbor sebelum mencoba lagi.",
    }, { status: 503 });
  }
  return jsonResponse({ success: true, provider: maskProviderConfig(row) });
}

/**
 * The one writer of the form's settings. Trial and quota terms belong to the database and the job runner, so no
 * statement here assigns them. One batch writes, audits and reads back. Returns the saved row, or null when the
 * replies do not prove both writes: the save may or may not have happened, and it is not repeated.
 */
async function saveProviderSettings(db, providerKey, actorId, settings, auditFlags) {
  // Normalised once: what is bound is what the readback must show.
  const accountId = textOrNull(settings.accountId);
  const endpointUrl = textOrNull(settings.endpointUrl);
  const region = textOrNull(settings.region);
  const model = textOrNull(settings.model);
  const update = db
    .prepare(
      `UPDATE ocr_provider_configs
       SET api_key = ?, api_secret = ?, account_id = ?, endpoint_url = ?,
           region = ?, model = ?, priority = ?, is_enabled = ?,
           health_status = ?, last_error = NULL, cooldown_until = NULL,
           updated_by_user_id = ?, updated_at = CURRENT_TIMESTAMP
       WHERE provider_key = ?`,
    )
    .bind(
      settings.apiKey,
      settings.apiSecret,
      accountId,
      endpointUrl,
      region,
      model,
      settings.priority,
      settings.isEnabled ? 1 : 0,
      settings.healthStatus,
      actorId,
      providerKey,
    );
  // Right after the update: a provider that has gone leaves no audit of a save.
  const audit = db
    .prepare(
      `INSERT INTO audit_events
         (id, actor_user_id, source_site_id, action, entity_type, entity_id, metadata)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
    )
    .bind(
      `audit_${randomId()}`,
      actorId || null,
      SITE_ID,
      "dashboard.ocr_provider.update",
      "ocr_provider_configs",
      providerKey,
      JSON.stringify({ is_enabled: settings.isEnabled, priority: settings.priority, ...auditFlags }),
    );
  const readback = db.prepare(`${PROVIDER_PROJECTION_SQL}\nWHERE provider_key = ?`).bind(providerKey);

  const statements = [update, audit, readback];
  let results;
  try {
    const run = writeClock();
    results = await run(() => db.batch(statements));
  } catch (_error) {
    // Not logged: the error may carry what was bound.
    return null;
  }
  if (!acknowledged(results, statements, new Map([[update, { exact: 1 }], [audit, { exact: 1 }]]))) return null;
  const rows = results[2].results;
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const row = rows[0];
  const proven = Boolean(row)
    && PROVIDER_PROJECTION_FIELDS.every((field) => row[field] !== undefined)
    && row.provider_key === providerKey
    && row.priority === settings.priority
    && row.is_enabled === (settings.isEnabled ? 1 : 0)
    && row.has_api_key === Number(auditFlags.has_api_key)
    && row.has_api_secret === Number(auditFlags.has_api_secret)
    && row.account_id === accountId
    && row.endpoint_url === endpointUrl
    && row.region === region
    && row.model === model
    && row.health_status === settings.healthStatus
    && row.last_error === null
    && row.cooldown_until === null;
  return proven ? row : null;
}

export async function handleToggleOcrProviderEnabled(db, auth, data, env = {}) {
  assertAdmin(auth);
  const current = await db
    .prepare("SELECT * FROM ocr_provider_configs WHERE provider_key = ? LIMIT 1")
    .bind(data.provider_key)
    .first();
  if (!current) return jsonResponse({ success: false, error: "OCR_PROVIDER_NOT_FOUND", message: "Provider OCR tidak ditemukan." }, { status: 404 });

  const apiKeyPresent = hasStoredCredential(current.api_key);
  const apiSecretPresent = hasStoredCredential(current.api_secret);
  if (data.is_enabled) {
    if (!textOrNull(env.OCR_KEY)) {
      return jsonResponse({
        success: false,
        error: "OCR_KEY_REQUIRED",
        message: "Tambahkan Cloudflare Pages secret OCR_KEY sebelum mengaktifkan provider OCR.",
      }, { status: 400 });
    }
    const missingRequirement = getOcrProviderRequirementError(data.provider_key, {
      ...current,
      apiKeyPresent,
      apiSecretPresent,
    });
    if (missingRequirement) {
      return jsonResponse({ success: false, error: "OCR_PROVIDER_CONFIG_INCOMPLETE", message: missingRequirement }, { status: 400 });
    }
  }

  const healthStatus = data.is_enabled ? "ready" : (apiKeyPresent ? "disabled" : "unconfigured");
  await db.batch([
    db
      .prepare(
        `UPDATE ocr_provider_configs
         SET is_enabled = ?, health_status = ?, last_error = NULL, cooldown_until = NULL,
             updated_by_user_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE provider_key = ?`,
      )
      .bind(data.is_enabled ? 1 : 0, healthStatus, auth.id, data.provider_key),
    auditStatement(db, "dashboard.ocr_provider.toggle", "ocr_provider_configs", data.provider_key, {
      is_enabled: data.is_enabled,
      health_status: healthStatus,
      has_api_key: apiKeyPresent,
      has_api_secret: apiSecretPresent,
    }, auth.id),
  ]);

  return jsonResponse({
    success: true,
    provider: maskProviderConfig({
      ...current,
      is_enabled: data.is_enabled ? 1 : 0,
      health_status: healthStatus,
      last_error: null,
      cooldown_until: null,
    }),
  });
}

function maskProviderConfig(row) {
  const limitMetadata = getOcrProviderLimitMetadata(row.provider_key);
  return {
    provider_key: row.provider_key,
    display_name: row.display_name,
    provider_type: row.provider_type,
    has_api_key: Boolean(row.has_api_key || row.api_key),
    has_api_secret: Boolean(row.has_api_secret || row.api_secret),
    account_id: row.account_id || "",
    endpoint_url: row.endpoint_url || "",
    region: row.region || "",
    model: row.model || "",
    priority: Number(row.priority || 100),
    is_enabled: Boolean(row.is_enabled),
    free_quota_limit: row.free_quota_limit === null || row.free_quota_limit === undefined ? null : Number(row.free_quota_limit),
    free_quota_period: row.free_quota_period || "account_specific",
    quota_unit: row.quota_unit || "requests",
    quota_used: Number(row.quota_used || 0),
    quota_reset_at: row.quota_reset_at || null,
      trial_ends_at: row.trial_ends_at || "",
    rate_limit_window_seconds: Number(row.rate_limit_window_seconds || 0),
    rate_limit_max_requests: Number(row.rate_limit_max_requests || 0),
    cooldown_until: row.cooldown_until || null,
    health_status: row.health_status || "unconfigured",
    last_error: row.last_error || "",
    last_checked_at: row.last_checked_at || null,
    updated_at: row.updated_at || null,
    limit_details: {
      summary: limitMetadata.summary,
      file_limit: limitMetadata.file_limit,
      reset_hint: limitMetadata.reset_hint,
      source_label: limitMetadata.source_label,
      source_url: limitMetadata.source_url,
      note: limitMetadata.note,
      official_free_quota_limit: limitMetadata.free_quota_limit,
      official_free_quota_period: limitMetadata.free_quota_period,
      official_quota_unit: limitMetadata.quota_unit,
      official_rate_limit_window_seconds: limitMetadata.rate_limit_window_seconds,
      official_rate_limit_max_requests: limitMetadata.rate_limit_max_requests,
    },
  };
}

function isAdmin(auth) {
  return (auth.roles || []).some((role) => role.role === "admin");
}

function textOrNull(value) {
  const normalized = (value ?? "").toString().trim();
  return normalized || null;
}
