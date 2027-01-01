"""The two online readers of a certificate's brand picture (owner, 2026-12-31: both must agree).

Only the cleaned picture and the fixed prompt are sent: never the certificate, its text, a name, an address, a
number or the listing. Keys come from the job's secrets and go in a header that is not forwarded on a redirect. Each
reader is asked once per run. Nothing here is logged or compared: the isolated verifier decides what a reading means.
"""

from __future__ import annotations

import base64
import json
import os
import re
import urllib.request
from typing import Any, Callable

PROMPT = ("Copy every piece of text in this picture exactly as written, letter for letter, without correcting "
          "spelling. Reply with the text only. If there is no text, reply NONE.")
MAX_REPLY_BYTES = 4096
MAX_REPLY_TOKENS = 512
# Gemma spends the whole reply allowance thinking and never states the text unless this is off (measured on real
# certificate pictures, 2027-01-01).
MODEL_SETTINGS = {"@cf/google/gemma-4-26b-a4b-it": {"chat_template_kwargs": {"enable_thinking": False}}}
CF_ACCOUNT_ENV = "BRAND_OCR_CF_ACCOUNT_ID"
CF_TOKEN_ENV = "BRAND_OCR_CF_TOKEN"
ZAI_KEY_ENV = "BRAND_OCR_ZAI_KEY"
CF_ACCOUNT_RE = re.compile(r"[0-9a-f]{32}")
KEY_RE = re.compile(r"[\x21-\x7e]{16,512}")


def services() -> list[tuple[str, str, str] | None]:
    """(address, model, key) of each reader, or None for one that is not configured."""
    account = os.environ.get(CF_ACCOUNT_ENV, "")
    token = os.environ.get(CF_TOKEN_ENV, "")
    zai = os.environ.get(ZAI_KEY_ENV, "")
    cloudflare = None
    if CF_ACCOUNT_RE.fullmatch(account) and KEY_RE.fullmatch(token):
        cloudflare = (f"https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions",
                      "@cf/google/gemma-4-26b-a4b-it", token)
    return [cloudflare,
            ("https://api.z.ai/api/paas/v4/chat/completions", "glm-4.6v-flash", zai) if KEY_RE.fullmatch(zai) else None]


def request_for(url: str, model: str, key: str, picture_png: bytes) -> urllib.request.Request:
    body = json.dumps({
        "model": model,
        "temperature": 0,
        "max_tokens": MAX_REPLY_TOKENS,
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": PROMPT},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(picture_png).decode("ascii")}},
        ]}],
        **MODEL_SETTINGS.get(model, {}),
    }).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
    request.add_unredirected_header("Authorization", f"Bearer {key}")
    return request


def _unrepeated(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    members = dict(pairs)
    if len(members) != len(pairs):
        raise ValueError("duplicate_key")
    return members


def _no_constant(name: str) -> None:
    raise ValueError("nonstandard_constant")


def _reports_failure(part: dict[str, Any]) -> bool:
    """Whether a reply, a choice or a message says that something went wrong, in the forms these services use."""
    return (any(part.get(name) is not None for name in ("error", "failure", "refusal", "function_call"))
            or part.get("errors") not in (None, [])
            or part.get("tool_calls") not in (None, [])
            or part.get("success", True) is not True
            or part.get("object") == "error"
            or part.get("status") not in (None, 200, "ok", "success", "succeeded", "completed"))


def reading_of(raw: bytes) -> str | None:
    """The complete text of one reply, otherwise None: not an answer. Strict JSON, no reported failure, exactly one
    finished choice with a text. Other members a service adds are left alone. The body is never logged."""
    if len(raw) > MAX_REPLY_BYTES:
        return None
    try:
        reply = json.loads(raw.decode("utf-8"), object_pairs_hook=_unrepeated, parse_constant=_no_constant)
    except (ValueError, RecursionError):
        return None
    if not isinstance(reply, dict) or _reports_failure(reply):
        return None
    choices = reply.get("choices")
    if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
        return None
    choice = choices[0]
    message = choice.get("message")
    # A cut-off reply is not a complete reading: it must neither match nor count against the applicant.
    if choice.get("finish_reason") != "stop" or not isinstance(message, dict):
        return None
    if _reports_failure(choice) or _reports_failure(message) or message.get("role", "assistant") != "assistant":
        return None
    content = message.get("content")
    return content if isinstance(content, str) and content.strip() else None


def read_picture(picture_png: bytes, exchange: Callable[[urllib.request.Request, int], Any]) -> list[str | None]:
    """One reading from each reader. `exchange(request, cap)` returns the reply body and raises on a refusal, an
    error status or the deadline; any of those leaves that reader without an answer. Unless every reader is
    configured nothing is sent: one reading alone can never confirm a name."""
    configured = services()
    if None in configured:
        return [None] * len(configured)
    readings: list[str | None] = []
    for service in configured:
        try:
            readings.append(reading_of(exchange(request_for(*service, picture_png), MAX_REPLY_BYTES)))
        except Exception:
            readings.append(None)
    return readings
