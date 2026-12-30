/**
 * Server side of the form sanitizer: the browser can be bypassed, so every saved value is cleaned
 * again by field name, using js/form-rules.js. Call this on the parsed body before validating it.
 */
import { cleanRecord } from "../js/form-rules.js";

export function sanitizeBody(body) {
  return cleanRecord(body);
}
