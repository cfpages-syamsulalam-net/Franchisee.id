// /functions/form-submit.js
import { sanitizeBody } from "./_sanitize.js";
import { authErrorResponse, requireD1User } from "./_clerk-auth.js";
import {
  BaseSubmissionSchema,
  FranchiseeSubmissionSchema,
  FranchisorSubmissionSchema,
} from "./_shared-schemas.js";
import { handleFranchiseeSubmit } from "./_form-submit-franchisee.js";
import { handleFranchisorSubmit } from "./_form-submit-franchisor.js";
import { handleClearTestData, handleCreateUnclaimed } from "./_form-submit-test-actions.js";
import { jsonResponse, validationError } from "./_form-submit-utils.js";
import { logOperationEvent } from "./_telemetry.js";
import { JsonBoundaryError, parseStrictJsonObject } from "./_strict-json.js";
import { isTypedFormError } from "./_listing-declarations.js";

export async function onRequestGet() {
  return methodNotAllowedResponse();
}

export async function onRequestPut() {
  return methodNotAllowedResponse();
}

export async function onRequestPatch() {
  return methodNotAllowedResponse();
}

export async function onRequestDelete() {
  return methodNotAllowedResponse();
}

function boundaryErrorResponse(error) {
  return jsonResponse(
    {
      success: false,
      error: error.code,
      message: error.message,
      ...(error.field ? { field: error.field } : {}),
    },
    { status: error.status || 400 },
  );
}

function typedFormErrorResponse(error) {
  return jsonResponse(
    {
      success: false,
      error: error.code,
      message: error.message,
      ...(error.field ? { field: error.field } : {}),
      ...(error.fieldErrors ? { fields: error.fieldErrors } : {}),
    },
    { status: error.status || 400 },
  );
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.franchise_db) {
      return jsonResponse(
        {
          success: false,
          error: "D1_BINDING_MISSING",
          message: "Layanan formulir belum siap. Silakan coba lagi nanti.",
        },
        { status: 503 }
      );
    }

    let rawText;
    try {
      rawText = await request.text();
    } catch {
      throw new JsonBoundaryError("JSON_INVALID", "Isi permintaan tidak dapat dibaca.", 400);
    }
    const rawData = sanitizeBody(parseStrictJsonObject(rawText, { maxBytes: 128 * 1024 }));
    const baseParsed = BaseSubmissionSchema.safeParse(rawData);
    if (!baseParsed.success) return validationError(baseParsed.error);

    if (baseParsed.data.test_action === "create_unclaimed") {
      const actor = await requireD1User(request, env, env.franchise_db, { requiredRole: "staff" });
      return await handleCreateUnclaimed(env.franchise_db, rawData, actor);
    }

    if (baseParsed.data.test_action === "clear_test_data") {
      const actor = await requireD1User(request, env, env.franchise_db, { requiredRole: "staff" });
      return await handleClearTestData(env.franchise_db, actor);
    }

    const formType = rawData.form_type || "FRANCHISEE";
    if (formType === "FRANCHISEE") {
      const parsed = FranchiseeSubmissionSchema.safeParse(rawData);
      if (!parsed.success) return validationError(parsed.error);
      const actor = await requireD1User(request, env, env.franchise_db, { requiredRole: "franchisee" });
      return await handleFranchiseeSubmit(env.franchise_db, parsed.data, actor);
    }

    if (formType === "FRANCHISOR") {
      const actor = await requireD1User(request, env, env.franchise_db, { requiredRole: "franchisor" });
      const expectedSubject = request.headers.get("X-Declaration-Subject");
      const actorSubject = typeof actor?.clerk_user_id === "string" ? actor.clerk_user_id : "";
      if (!expectedSubject || !actorSubject || expectedSubject !== actorSubject) {
        return jsonResponse(
          {
            success: false,
            error: "DECLARATION_ACCOUNT_CHANGED",
            message: "Akun berubah. Periksa data dan centang ulang kedua pernyataan.",
          },
          { status: 409 },
        );
      }
      return await handleFranchisorSubmit(env.franchise_db, rawData, false, actor);
    }

    if (formType === "claim") {
      const parsed = FranchisorSubmissionSchema.safeParse(rawData);
      if (!parsed.success) return validationError(parsed.error);
      const actor = await requireD1User(request, env, env.franchise_db, { requiredRole: "franchisor" });
      return await handleFranchisorSubmit(env.franchise_db, rawData, true, actor);
    }

    return jsonResponse(
      {
        success: false,
        error: "INVALID_FORM_TYPE",
        message: "Tipe form tidak dikenali.",
      },
      { status: 400 }
    );
  } catch (err) {
    if (err instanceof JsonBoundaryError) return boundaryErrorResponse(err);
    if (isTypedFormError(err)) return typedFormErrorResponse(err);
    const authResponse = authErrorResponse(err);
    if (authResponse) return authResponse;
    await logOperationEvent(env.franchise_db, {
      eventType: "api.form_submit.failed",
      severity: "error",
      route: "/form-submit",
      message: err.message,
    });

    return jsonResponse(
      {
        success: false,
        error: err.message,
      },
      { status: 500 }
    );
  }
}

function methodNotAllowedResponse() {
  return jsonResponse(
    {
      success: false,
      error: "METHOD_NOT_ALLOWED",
      message: "Form hanya bisa dikirim dari halaman pendaftaran. Muat ulang halaman lalu coba lagi.",
    },
    { status: 405, headers: { Allow: "POST" } }
  );
}
