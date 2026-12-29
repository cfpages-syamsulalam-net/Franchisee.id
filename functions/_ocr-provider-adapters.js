import { credentialAad, decryptCredentialValue } from "./_ocr-credential-crypto.js";

const OCR_PROMPT = [
  "Extract every readable text from this franchise brochure page.",
  "Return plain text only. Preserve line breaks when useful.",
  "Do not summarize and do not add facts that are not visible.",
].join(" ");

const DEFAULTS = {
  ocr_space: {
    endpoint: "https://api.ocr.space/parse/image",
  },
  azure_vision: {
    apiVersion: "2024-02-01",
  },
  cloudflare_workers_ai: {
    model: "@cf/llava-hf/llava-1.5-7b-hf",
  },
  google_vision: {
    endpoint: "https://vision.googleapis.com/v1/images:annotate",
  },
  groq_vision: {
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
    model: "meta-llama/llama-4-scout-17b-16e-instruct",
  },
  aws_textract: {
    service: "textract",
  },
  veryfi: {
    endpoint: "https://api.veryfi.com/api/v8/partner/documents",
  },
  mindee: {
    endpoint: "https://api.mindee.net/v1/products/mindee/expense_receipts/v5/predict",
  },
  pdf_co: {
    endpoint: "https://api.pdf.co/v1/pdf/convert/to/text",
  },
  api4ai: {
    endpoint: "https://ocr43.p.rapidapi.com/v1/results",
  },
};

/** Fewer characters than this is a complete answer with nothing to store. */
export const MIN_OCR_TEXT_CHARS = 20;

/**
 * Per-provider proof that a reply means the request was not taken up and no work was done:
 * `provider_key -> (httpStatus, body) => boolean`. None is confirmed, so this is empty, and every reply that is not
 * plainly a complete answer stays unknown.
 */
export const refusalContracts = {};

/** What one reply may hold. A proposed ceiling, not measured against real providers: over it, the job is held. */
const REPLY_LIMITS = { bytes: 1024 * 1024, depth: 32, tokens: 50_000 };

/**
 * One answer per call: `text`, `short` (complete, too little to use), `refused` (confirmed contract) or `unknown`.
 * A throw before the request left is a local failure; a throw after it is unknown.
 */
export async function callOcrProvider(provider, image, env, options = {}) {
  const credentials = await decryptProviderCredentials(provider, env);
  const fetchImpl = options.fetchImpl || fetch;
  const key = provider.provider_key;

  if (key === "ocr_space") return callOcrSpace(provider, credentials, image, fetchImpl);
  if (key === "azure_vision") return callAzureVision(provider, credentials, image, fetchImpl);
  if (key === "cloudflare_workers_ai") return callCloudflareWorkersAi(provider, credentials, image, fetchImpl);
  if (key === "google_vision") return callGoogleVision(provider, credentials, image, fetchImpl);
  if (key === "groq_vision") return callGroqVision(provider, credentials, image, fetchImpl);
  if (key === "aws_textract") return callAwsTextract(provider, credentials, image, fetchImpl);
  if (key === "veryfi") return callVeryfi(provider, credentials, image, fetchImpl);
  if (key === "mindee") return callMindee(provider, credentials, image, fetchImpl);
  if (key === "pdf_co") return callPdfCo(provider, credentials, image, fetchImpl);
  if (key === "api4ai") return callApi4ai(provider, credentials, image, fetchImpl);

  throw adapterError("OCR_PROVIDER_UNSUPPORTED", `Provider OCR tidak didukung: ${key}`);
}

export function normalizeOcrText(value) {
  if (Array.isArray(value)) return normalizeOcrText(value.filter(Boolean).join("\n"));
  return String(value || "")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function decryptProviderCredentials(provider, env) {
  return {
    apiKey: await decryptCredentialValue(env.OCR_KEY, provider.api_key, credentialAad(provider.provider_key, "api_key")),
    apiSecret: await decryptCredentialValue(env.OCR_KEY, provider.api_secret, credentialAad(provider.provider_key, "api_secret")),
  };
}

async function callOcrSpace(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "OCR_SPACE_API_KEY_REQUIRED");
  const form = new FormData();
  form.set("apikey", credentials.apiKey);
  form.set("base64Image", dataUri(image));
  form.set("isOverlayRequired", "false");
  form.set("OCREngine", "2");
  form.set("scale", "true");
  form.set("language", "auto");

  return ask("ocr_space", fetchImpl, endpoint(provider, "ocr_space"), { method: "POST", body: form }, (body) => {
    if (body.IsErroredOnProcessing !== undefined && body.IsErroredOnProcessing !== false) return null;
    if (body.OCRExitCode !== undefined && body.OCRExitCode !== 1) return null;
    return texts(body.ParsedResults, (item) => (
      item.FileParseExitCode === undefined || item.FileParseExitCode === 1 ? string(item.ParsedText) : null
    ));
  });
}

async function callAzureVision(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "AZURE_VISION_KEY_REQUIRED");
  const base = String(provider.endpoint_url || "").replace(/\/+$/, "");
  requireValue(base, "AZURE_VISION_ENDPOINT_REQUIRED");
  const url = `${base}/computervision/imageanalysis:analyze?features=read&api-version=${DEFAULTS.azure_vision.apiVersion}`;
  return ask("azure_vision", fetchImpl, url, {
    method: "POST",
    headers: {
      "Content-Type": image.mimeType || "application/octet-stream",
      "Ocp-Apim-Subscription-Key": credentials.apiKey,
    },
    body: image.bytes,
  }, (body) => (clean(body.readResult)
    ? texts(body.readResult.blocks, (block) => texts(block.lines, (line) => string(line.text)))
    : null));
}

async function callCloudflareWorkersAi(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "CLOUDFLARE_AI_TOKEN_REQUIRED");
  requireValue(provider.account_id, "CLOUDFLARE_ACCOUNT_ID_REQUIRED");
  const model = encodeURIComponent(provider.model || DEFAULTS.cloudflare_workers_ai.model);
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(provider.account_id)}/ai/run/${model}`;
  return ask("cloudflare_workers_ai", fetchImpl, url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${credentials.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: OCR_PROMPT,
      image: Array.from(new Uint8Array(image.bytes)),
    }),
  }, (body) => {
    if (body.result !== undefined && !clean(body.result)) return null;
    return agreed([body.result?.response, body.result?.description, body.response]);
  }, { success: (value) => value === true });
}

async function callGoogleVision(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "GOOGLE_VISION_KEY_REQUIRED");
  const url = `${DEFAULTS.google_vision.endpoint}?key=${encodeURIComponent(credentials.apiKey)}`;
  return ask("google_vision", fetchImpl, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      requests: [{
        image: { content: image.base64 },
        features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
        imageContext: { languageHints: ["id", "en"] },
      }],
    }),
  }, (body) => {
    // One request was sent, so exactly one element answers it.
    const answers = body.responses;
    if (!Array.isArray(answers) || answers.length !== 1 || !clean(answers[0])) return null;
    const { fullTextAnnotation: full, textAnnotations: parts } = answers[0];
    // Every supplied annotation must be well formed, and the first one repeats the whole text.
    if (parts !== undefined && texts(parts, (part) => string(part.description)) === null) return null;
    const first = parts === undefined ? null : parts[0].description;
    if (full === undefined) return first;
    if (!clean(full) || typeof full.text !== "string") return null;
    return first === null || normalizeOcrText(first) === normalizeOcrText(full.text) ? full.text : null;
  });
}

async function callGroqVision(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "GROQ_API_KEY_REQUIRED");
  return ask("groq_vision", fetchImpl, DEFAULTS.groq_vision.endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${credentials.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: provider.model || DEFAULTS.groq_vision.model,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: OCR_PROMPT },
          { type: "image_url", image_url: { url: dataUri(image) } },
        ],
      }],
      temperature: 0,
      max_tokens: 4096,
    }),
  }, (body) => {
    const choices = body.choices;
    // In a choice, `message` is the answer itself and not an error member.
    if (!Array.isArray(choices) || choices.length !== 1 || !clean(choices[0], { message: () => true })) return null;
    const { finish_reason: reason, message } = choices[0];
    if (reason !== undefined && reason !== "stop") return null;
    return clean(message) && blank(message.refusal) ? string(message.content) : null;
  });
}

async function callAwsTextract(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "AWS_ACCESS_KEY_ID_REQUIRED");
  requireValue(credentials.apiSecret, "AWS_SECRET_ACCESS_KEY_REQUIRED");
  requireValue(provider.region, "AWS_REGION_REQUIRED");
  const region = provider.region;
  const host = `textract.${region}.amazonaws.com`;
  const body = JSON.stringify({ Document: { Bytes: image.base64 } });
  const headers = await awsSigV4Headers({
    accessKeyId: credentials.apiKey,
    secretAccessKey: credentials.apiSecret,
    region,
    service: DEFAULTS.aws_textract.service,
    host,
    target: "Textract.DetectDocumentText",
    body,
  });
  return ask("aws_textract", fetchImpl, `https://${host}/`, {
    method: "POST",
    headers,
    body,
  }, (reply) => {
    const found = texts(reply.Blocks, (block) => {
      if (block.BlockType === "LINE") return string(block.Text);
      return block.BlockType === "PAGE" || block.BlockType === "WORD" ? "" : null;
    });
    // Words alone are no page: a page or a line says the document was read.
    return found !== null && reply.Blocks.some((block) => block.BlockType !== "WORD") ? found : null;
  });
}

async function callVeryfi(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "VERYFI_API_KEY_REQUIRED");
  requireValue(credentials.apiSecret, "VERYFI_USERNAME_REQUIRED");
  requireValue(provider.account_id, "VERYFI_CLIENT_ID_REQUIRED");
  return ask("veryfi", fetchImpl, endpoint(provider, "veryfi"), {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "CLIENT-ID": provider.account_id,
      "AUTHORIZATION": `apikey ${credentials.apiSecret}:${credentials.apiKey}`,
    },
    body: JSON.stringify({
      file_data: dataUri(image),
      file_name: filenameFromUrl(image.sourceUrl),
      auto_delete: true,
      max_pages_to_process: 1,
    }),
  }, (body) => agreed([body.ocr_text, body.text]));
}

async function callMindee(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "MINDEE_API_KEY_REQUIRED");
  const form = new FormData();
  form.set("document", new Blob([image.bytes], { type: image.mimeType || "application/octet-stream" }), filenameFromUrl(image.sourceUrl));
  return ask("mindee", fetchImpl, endpoint(provider, "mindee"), {
    method: "POST",
    headers: { "Authorization": `Token ${credentials.apiKey}` },
    body: form,
  }, (body) => {
    const request = body.api_request;
    const succeeded = { status: (value) => value === "success", status_code: (value) => value === 200 || value === 201 };
    if (!clean(request, succeeded) || request.status !== "success") return null;
    if (!clean(body.document) || !clean(body.document.inference) || !clean(body.document.inference.prediction)) return null;
    // Only these named predictions are text of the document. At least one must be there, and each well formed.
    const { prediction } = body.document.inference;
    const fields = MINDEE_TEXT_FIELDS.map((name) => prediction[name]).filter((field) => field !== undefined);
    return texts(fields, (field) => string(field.value));
  });
}

async function callPdfCo(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "PDF_CO_API_KEY_REQUIRED");
  return ask("pdf_co", fetchImpl, endpoint(provider, "pdf_co"), {
    method: "POST",
    headers: {
      "x-api-key": credentials.apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: image.sourceUrl,
      inline: true,
      async: false,
      ocr: true,
      lang: "ind+eng",
    }),
  }, (body) => agreed([body.body, body.text]), { status: (value) => value === 200 });
}

async function callApi4ai(provider, credentials, image, fetchImpl) {
  requireValue(credentials.apiKey, "API4AI_KEY_REQUIRED");
  const form = new FormData();
  form.set("image", new Blob([image.bytes], { type: image.mimeType || "application/octet-stream" }), filenameFromUrl(image.sourceUrl));
  return ask("api4ai", fetchImpl, endpoint(provider, "api4ai"), {
    method: "POST",
    headers: {
      "X-RapidAPI-Key": credentials.apiKey,
      "X-RapidAPI-Host": hostname(endpoint(provider, "api4ai")),
    },
    body: form,
  }, (body) => texts(body.results, (result) => (result.status?.code !== "ok" ? null : texts(result.entities, (entity) => (
    entity.kind !== "objects" ? null : texts(entity.objects, (object) => (
      texts(object.entities, (leaf) => (leaf.kind === "text" ? string(leaf.text) : null))
    ))
  ))), { status: (status) => clean(status, { message: () => true }) }));
}

/**
 * One request and its answer. `read` returns the text of a plainly complete reply at this provider's own path, or
 * null. It sees only a whole 200 or 201 object that reports no error and no status outside `known`.
 */
async function ask(providerKey, fetchImpl, url, init, read, known = {}) {
  const response = await fetchImpl(url, init);
  const httpStatus = response.status;
  const body = await readOcrReply(response);
  // 202 is work still pending, and 206 or a content range is part of an answer: neither is whole or a refusal.
  const partial = httpStatus === 202 || httpStatus === 206 || response.headers.has("content-range");
  const final = !partial && (httpStatus === 200 || httpStatus === 201);
  const found = final && clean(body, known) ? read(body) : null;
  if (typeof found === "string") {
    const text = normalizeOcrText(found);
    return { outcome: text.length < MIN_OCR_TEXT_CHARS ? "short" : "text", providerKey, httpStatus, text, textLength: text.length };
  }
  const refused = !partial && refusalContracts[providerKey]?.(httpStatus, body) === true;
  return { outcome: refused ? "refused" : "unknown", providerKey, httpStatus, textLength: 0 };
}

/**
 * The one JSON object a reply holds, or null. Read once up to the byte ceiling, decoded as strict UTF-8, and walked
 * once before parsing, because parsing keeps only the last of a repeated name.
 */
async function readOcrReply(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > REPLY_LIMITS.bytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!unambiguous(text)) return null;
    const body = JSON.parse(text);
    return isObject(body) ? body : null;
  } catch (_error) {
    return null;
  }
}

const SEPARATORS = new Set([" ", "\t", "\n", "\r", ",", ":"]);
const SPACES = new Set([" ", "\t", "\n", "\r"]);
const TOKEN_ENDS = new Set([...SEPARATORS, "{", "}", "[", "]", "\""]);

/**
 * False for a repeated member name (escapes decoded) in any object, a number too large to hold, or more depth or
 * tokens (names, values and containers) than the ceiling. Syntax is left to JSON.parse, which runs next.
 */
function unambiguous(text) {
  const open = []; // the names seen in each open object, null for an array
  let tokens = 0;
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (SEPARATORS.has(char)) {
      at += 1;
    } else if (char === "}" || char === "]") {
      open.pop();
      at += 1;
    } else if ((tokens += 1) > REPLY_LIMITS.tokens) {
      return false;
    } else if (char === "{" || char === "[") {
      if (open.push(char === "{" ? new Set() : null) > REPLY_LIMITS.depth) return false;
      at += 1;
    } else if (char === "\"") {
      const from = at;
      for (at += 1; at < text.length && text[at] !== "\""; at += 1) if (text[at] === "\\") at += 1;
      at += 1;
      let next = at;
      while (SPACES.has(text[next])) next += 1;
      if (text[next] === ":") {
        const names = open[open.length - 1];
        const name = JSON.parse(text.slice(from, at));
        if (!names || names.has(name)) return false;
        names.add(name);
      }
    } else {
      const from = at;
      while (at < text.length && !TOKEN_ENDS.has(text[at])) at += 1;
      const value = Number(text.slice(from, at));
      if (value === Infinity || value === -Infinity) return false;
    }
  }
  return true;
}

const ERROR_FIELDS = ["error", "errors", "message", "Message", "ErrorMessage", "ErrorDetails", "__type"];
const STATUS_FIELDS = ["status", "status_code", "success", "ok"];
const MINDEE_TEXT_FIELDS = ["supplier", "supplier_name", "supplier_address", "supplier_phone_number"];
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const blank = (value) => value === undefined || value === null || value === false || value === ""
  || (typeof value === "object" && Object.keys(value).length === 0);
const string = (value) => (typeof value === "string" ? value : null);

/**
 * An object on a result path that reports no error and no status. `known` names the members this adapter
 * understands there, each with the test its value must pass.
 */
function clean(value, known = {}) {
  return isObject(value) && [...ERROR_FIELDS, ...STATUS_FIELDS].every((field) => {
    if (value[field] === undefined) return true;
    if (Object.hasOwn(known, field)) return known[field](value[field]);
    return ERROR_FIELDS.includes(field) && blank(value[field]);
  });
}

/**
 * The joined strings of a non-empty list of clean objects, or null when the list or any item is not that. `known`
 * applies to each item.
 */
function texts(list, pick, known) {
  if (!Array.isArray(list) || !list.length) return null;
  const found = [];
  for (const item of list) {
    const text = clean(item, known) ? pick(item) : null;
    if (typeof text !== "string") return null;
    if (text) found.push(text);
  }
  return found.join("\n");
}

/** The one text of the fields that are present: every present one a string, and all the same. */
function agreed(values) {
  const found = values.filter((value) => value !== undefined);
  return found.every((value) => typeof value === "string" && value === found[0]) ? found[0] ?? null : null;
}

function endpoint(provider, key) {
  return provider.endpoint_url || DEFAULTS[key]?.endpoint;
}

function requireValue(value, code) {
  if (!String(value || "").trim()) throw adapterError(code, code);
}

function adapterError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function dataUri(image) {
  return `data:${image.mimeType || "application/octet-stream"};base64,${image.base64}`;
}

function filenameFromUrl(value) {
  try {
    return decodeURIComponent(new URL(value).pathname.split("/").pop() || "proposal-page.jpg").replace(/[^\w.\-]+/g, "-");
  } catch (_error) {
    return "proposal-page.jpg";
  }
}

function hostname(value) {
  try {
    return new URL(value).hostname;
  } catch (_error) {
    return "ocr43.p.rapidapi.com";
  }
}

async function awsSigV4Headers(input) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const bodyHash = await sha256Hex(input.body);
  const canonicalHeaders = [
    `content-type:application/x-amz-json-1.1`,
    `host:${input.host}`,
    `x-amz-date:${amzDate}`,
    `x-amz-target:${input.target}`,
  ].join("\n") + "\n";
  const signedHeaders = "content-type;host;x-amz-date;x-amz-target";
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = await awsSigningKey(input.secretAccessKey, dateStamp, input.region, input.service);
  const signature = await hmacHex(signingKey, stringToSign);
  return {
    "Content-Type": "application/x-amz-json-1.1",
    "X-Amz-Date": amzDate,
    "X-Amz-Target": input.target,
    "Authorization": `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function awsSigningKey(secretAccessKey, dateStamp, region, service) {
  const kDate = await hmacBytes(textEncoder().encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacBytes(kDate, region);
  const kService = await hmacBytes(kRegion, service);
  return hmacBytes(kService, "aws4_request");
}

async function hmacBytes(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder().encode(message)));
}

async function hmacHex(keyBytes, message) {
  return hex(await hmacBytes(keyBytes, message));
}

async function sha256Hex(value) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder().encode(value))));
}

function hex(bytes) {
  return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function textEncoder() {
  return new TextEncoder();
}
