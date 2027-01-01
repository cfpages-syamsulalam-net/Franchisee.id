import { sanitizeBody } from "./_sanitize.js";
import { buildProposalPdfResponse } from "./_proposal-pdf.js";
import { limitRequest } from "./_request-limits.js";

export async function onRequestPost({ request, env }) {
  const limited = await limitRequest(request, env, "proposal-download");
  if (limited) return limited;
  try {
    const input = sanitizeBody(await request.json());
    return await buildProposalPdfResponse(input, env);
  } catch (error) {
    return jsonResponse({
      success: false,
      message: error.message || "PDF brosur belum bisa dibuat. Coba lagi nanti.",
    }, { status: 500 });
  }
}

export function onRequestGet() {
  return jsonResponse({ success: false, message: "Gunakan tombol download dari halaman brosur." }, { status: 405 });
}

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}
