"""Offline test entry point: the only way synthetic trust reaches the verifier.

    python brand-proof-offline-test.py --req requests.json --out results.json

`requests.json` is a list of verifier requests. A request may carry "test_trust". The worker workflow runs
brand_proof_verifier.py only, and that script has no way to read trust from a request.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
import traceback

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".github", "scripts"))

import brand_proof_djki  # noqa: E402
import brand_proof_policy as policy  # noqa: E402
import brand_proof_verifier as verifier  # noqa: E402


def decode_test_picture(data: bytes) -> tuple[int, int, bytes]:
    """Opens only the made-up pictures of brand-proof-fixtures.ts: the text in their comment becomes the first
    pixels, the rest is white. It is not a JPEG decoder and never runs outside a test."""
    width, height, _ = brand_proof_djki.jpeg_frame(data)
    at = data.index(b"\xff\xfe")
    text = data[at + 4:at + 2 + int.from_bytes(data[at + 2:at + 4], "big")] + b"\x00"
    return width, height, text + b"\xff" * (width * height * 3 - len(text))


def decoded_elsewhere(table: dict) -> "brand_proof_djki.Decoder":
    """Real JPEGs, opened by the test with an image library it already has: the pixels of each file by its SHA-256. A
    file that was not decoded has none."""
    def decode(data: bytes) -> tuple[int, int, bytes]:
        width, height, pixels = table[hashlib.sha256(data).hexdigest()]
        return width, height, base64.b64decode(pixels)
    return decode


def bundle(spec: dict) -> policy.TrustBundle:
    return policy.TrustBundle(
        root_der=base64.b64decode(spec.get("root_b64") or ""),
        intermediate_der=base64.b64decode(spec.get("intermediate_b64") or ""),
        stamp_font_sha256=frozenset(spec.get("stamp_font_sha256") or []),
        holder_category_label=spec.get("holder_category_label"),
        picture_decoder=(decoded_elsewhere(spec["decoded_pictures"]) if spec.get("decoded_pictures")
                         else decode_test_picture if spec.get("test_decoder") else None),
        test_only=True,
    )


def run(request: dict) -> dict:
    request = dict(request)
    spec = request.pop("test_trust", None)
    try:
        return verifier._handle_isolated_request(request, trust=bundle(spec) if spec else None)
    except verifier.ProofError as err:
        return verifier.refusal_result(err.code)
    except Exception:  # an unexpected error is never a decision about a document
        traceback.print_exc()
        return {"ok": False, "error_kind": "infrastructure", "reason_code": "verifier_error"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--req", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    with open(args.req, "r", encoding="utf-8") as fh:
        requests = json.load(fh)
    results = [run(request) for request in requests]
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(results, fh)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
