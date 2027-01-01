#!/usr/bin/env python3
"""Part 2b isolated pyHanko verifier for Franchisee.id.

Runs both stages (DJKI certificate check + Indonesian base authorization letter
generation, and signed authorization letter verification) using pyHanko 0.38.2.
Never holds R2 or D1 credentials. Logs ONLY aggregate counts — never documents,
names, IDs, URLs, provider errors, or stack traces.
"""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.request
try:
    import resource
except ImportError:  # Windows
    resource = None  # type: ignore[assignment]
from typing import Any
from zoneinfo import ZoneInfo

from asn1crypto import cms, core, x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from pyhanko.pdf_utils import generic, writer
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import SignatureCoverageLevel, validate_pdf_signature

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import brand_proof_cms  # noqa: E402
import brand_proof_djki  # noqa: E402
import brand_proof_pdf  # noqa: E402
import brand_proof_policy as policy  # noqa: E402
import brand_proof_reader  # noqa: E402
import brand_proof_revocation  # noqa: E402
from brand_proof_policy import ProofError, slice_der_prefix_zero_padded  # noqa: E402

# Verified SHA-256 fingerprint of the real DJKI signer leaf DER
# (jobs/part2-proof/real/certificate-facts.md).
PINNED_DJKI_LEAF_SHA256 = (
    "9b660792587e80492df247d84c71c743a7c442c3aca6e5486455249d8db6e557"
)

MAX_PDF_BYTES = 5 * 1024 * 1024  # 5 MiB
# Both online readers have to read the certificate's picture as the listing's brand name (owner, 2026-12-31).
BRAND_READERS = 2
# Kept back from the readers' time for writing the letter after them.
ISSUE_RESERVE_SECONDS = 20
MAX_PDF_OBJECTS = 2000
MAX_PDF_DEPTH = 32
MAX_DECODED_BYTES = 16 * 1024 * 1024  # 16 MiB
MAX_CERT_PAGES = 2
MAX_LETTER_PAGES = 1
MAX_SUBPROCESS_SECONDS = 30
# The workflow stops the whole job after 5 minutes, checkout and setup included.
JOB_DEADLINE_SECONDS = 210
ASSIGNMENT_SECONDS = 110  # of the server's 120-second lease
SETTLEMENT_RESERVE_SECONDS = 10
CALL_TIMEOUT_SECONDS = 30
# Below this much work time before the settlement reserve, nothing is claimed.
MIN_WORK_SECONDS = 10
# Kept back before a parser starts, to stop it and drain it.
PARSER_SHUTDOWN_SECONDS = 5
# Taken out of a call's own time to stop and reap the process that carries it.
TRANSPORT_SHUTDOWN_SECONDS = 1.0
TRANSPORT_HEAD_BYTES = 4096
# The site's edge refuses the HTTP library's default client name (error 1010), so every call says what it is.
WORKER_USER_AGENT = "franchisee-brand-proof-verifier/1.0"
TRANSPORT_SCRIPT = os.path.join(_SCRIPT_DIR, "brand_proof_transport.py")
# What a transport process may inherit: enough to start Python and reach the site, never a token or key.
TRANSPORT_ENV = ("PATH", "SYSTEMROOT", "LD_LIBRARY_PATH", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY",
                 "NO_PROXY", "http_proxy", "https_proxy", "no_proxy")
OIDC_TIMEOUT_SECONDS = 15
MAINTENANCE_COUNTS = ("expired_grants", "timed_out_revisions", "deleted_files", "failed_deletes", "purged_summaries",
                      "reconciled_settlements")
PREPARED_CONTENT_TYPE = "application/vnd.brand-proof.prepared"
PREPARED_METADATA_BYTES = 32 * 1024
PREPARED_MEMBERS = (
    "certificate_sha256", "fields", "challenge_hash", "base_pdf_sha256", "statement_digest",
    "signing_time_untrusted", "signer_fingerprint_sha256", "digest_alg", "holder_kind",
)
MAX_SUBPROCESS_OUTPUT_BYTES = 8 * 1024 * 1024  # 8 MiB (accommodates base64 1-page PDF + JSON for offline-json)
MAX_SUBPROCESS_MEMORY_BYTES = 512 * 1024 * 1024  # 512 MiB POSIX RLIMIT_AS
JAKARTA_TZ = ZoneInfo("Asia/Jakarta")

INFRA_ERROR_CODES = frozenset({
    "timeout",
    "verifier_subprocess_failed",
    "verifier_output_too_large",
    "verifier_error",
    "verifier_rlimit_failed",
    "verifier_malformed_output",
    "unknown_verifier_op",
    "verifier_trust_config_invalid",
    "brand_reader_unavailable",
})
FORBIDDEN_PDF_TOKENS = (
    "/Encrypt",
    "/JavaScript",
    "/JS",
    "/OpenAction",
    "/AA",
    "/Launch",
    "/URI",
    "/GoToR",
    "/SubmitForm",
    "/ImportData",
    "/EmbeddedFiles",
    "/Filespec",
    "/RichMedia",
    "/XFA",
)
# Exact 1:1 reviewed (category, subcategory) -> (nice_class, exact required service phrases).
# Phrase matching uses word/punctuation boundaries — never bare substrings!
REVIEWED_CLASS_ACTIVITY_MAP: tuple[dict[str, Any], ...] = (
    {"category": "makanan & minuman", "subcategory": "restoran", "nice_class": "43", "phrases": ("restoran", "jasa penyediaan makanan")},
    {"category": "makanan & minuman", "subcategory": "kafe", "nice_class": "43", "phrases": ("kafe", "kedai kopi", "jasa penyediaan makanan dan minuman")},
    {"category": "makanan & minuman", "subcategory": "cafe", "nice_class": "43", "phrases": ("kafe", "cafe", "kedai kopi", "jasa penyediaan makanan dan minuman")},
    {"category": "makanan & minuman", "subcategory": "minuman", "nice_class": "43", "phrases": ("kedai kopi", "kedai minuman", "jasa penyediaan minuman", "penyediaan makanan dan minuman")},
    {"category": "makanan & minuman", "subcategory": "kopi", "nice_class": "43", "phrases": ("kedai kopi", "warung kopi", "kafe", "jasa penyediaan kopi", "jasa penyediaan minuman kopi", "penyediaan makanan dan minuman")},
    {"category": "makanan & minuman", "subcategory": "katering", "nice_class": "43", "phrases": ("katering", "jasa boga")},
    {"category": "makanan & minuman", "subcategory": "warung makan", "nice_class": "43", "phrases": ("warung makan", "restoran", "jasa penyediaan makanan")},
    {"category": "makanan & minuman", "subcategory": "roti & kue", "nice_class": "30", "phrases": ("roti", "kue", "bakery")},
    {"category": "makanan & minuman", "subcategory": "makanan ringan", "nice_class": "30", "phrases": ("makanan ringan", "camilan", "snack")},
    {"category": "pendidikan & kursus", "subcategory": "kursus bahasa", "nice_class": "41", "phrases": ("kursus bahasa", "pengajaran bahasa", "pendidikan bahasa")},
    {"category": "pendidikan & kursus", "subcategory": "bimbingan belajar", "nice_class": "41", "phrases": ("bimbingan belajar", "jasa bimbingan belajar")},
    {"category": "pendidikan & kursus", "subcategory": "pelatihan", "nice_class": "41", "phrases": ("pelatihan kerja", "pelatihan bisnis", "jasa pelatihan")},
    {"category": "kesehatan & kecantikan", "subcategory": "salon", "nice_class": "44", "phrases": ("salon kecantikan", "perawatan rambut", "jasa salon")},
    {"category": "kesehatan & kecantikan", "subcategory": "barbershop", "nice_class": "44", "phrases": ("barbershop", "cukur rambut", "pangkas rambut")},
    {"category": "kesehatan & kecantikan", "subcategory": "spa", "nice_class": "44", "phrases": ("jasa spa", "perawatan spa", "spa")},
    {"category": "kesehatan & kecantikan", "subcategory": "klinik", "nice_class": "44", "phrases": ("klinik kesehatan", "layanan kesehatan", "klinik")},
    {"category": "retail & minimarket", "subcategory": "minimarket", "nice_class": "35", "phrases": ("minimarket", "toko swalayan", "jasa penjualan eceran barang kebutuhan sehari-hari")},
    {"category": "retail & minimarket", "subcategory": "toko sembako", "nice_class": "35", "phrases": ("toko sembako", "penjualan eceran sembako", "bahan pangan pokok")},
    {"category": "jasa & layanan", "subcategory": "laundry", "nice_class": "37", "phrases": ("laundry", "pencucian pakaian", "binatu")},
    {"category": "jasa & layanan", "subcategory": "cuci mobil", "nice_class": "37", "phrases": ("cuci mobil", "pencucian kendaraan", "perawatan kendaraan")},
    {"category": "jasa & layanan", "subcategory": "cleaning", "nice_class": "37", "phrases": ("jasa kebersihan", "pembersihan bangunan", "cleaning service")},
    {"category": "ekspedisi & logistik", "subcategory": "kurir", "nice_class": "39", "phrases": ("jasa kurir", "pengiriman paket", "kurir")},
    {"category": "ekspedisi & logistik", "subcategory": "logistik", "nice_class": "39", "phrases": ("jasa logistik", "jasa kargo", "pengangkutan barang")},
)

def normalize_name(value: Any) -> str:
    s = unicodedata.normalize("NFC", "" if value is None else str(value))
    return re.sub(r"\s+", " ", s.strip()).upper()


def normalize_fingerprint(value: Any) -> str:
    return re.sub(r"[^0-9a-f]", "", str(value or "").lower())


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def parse_iso_date(value: Any) -> dt.date | None:
    if not isinstance(value, str):
        return None
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", value.strip())
    if not m:
        return None
    try:
        return dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return None


def parse_iso_datetime_utc(value: Any) -> dt.datetime | None:
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    if " " in raw and "T" not in raw:
        raw = raw.replace(" ", "T", 1)
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", raw):
        raw += "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(raw)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc)
    except ValueError:
        return None


def compute_jakarta_exclusive_end_utc(date_str: str) -> dt.datetime:
    d = parse_iso_date(date_str)
    if d is None:
        raise ProofError("invalid_date")
    next_day = d + dt.timedelta(days=1)
    jakarta_midnight = dt.datetime(next_day.year, next_day.month, next_day.day, 0, 0, 0, tzinfo=JAKARTA_TZ)
    return jakarta_midnight.astimezone(dt.timezone.utc)


def _check_header_size_and_tokens(pdf_bytes: bytes, max_bytes: int = MAX_PDF_BYTES) -> str:
    if not isinstance(pdf_bytes, (bytes, bytearray)):
        raise ProofError("pdf_invalid_type")
    if len(pdf_bytes) == 0:
        raise ProofError("pdf_empty")
    if len(pdf_bytes) > max_bytes:
        raise ProofError("pdf_too_large")
    header = pdf_bytes[:8].decode("latin-1", errors="strict")
    m = re.match(r"^%PDF-(\d\.\d)", header)
    if not m:
        raise ProofError("pdf_bad_magic")
    latin1 = pdf_bytes.decode("latin-1")
    # Strip raw stream payloads before structural token/nesting checks so arbitrary
    # binary bytes inside FlateDecode streams are never misinterpreted as PDF syntax.
    structural_latin1 = re.sub(r"\bstream\r?\n.*?\r?\n?endstream\b", "stream\nendstream", latin1, flags=re.DOTALL)
    for token in FORBIDDEN_PDF_TOKENS:
        if re.search(re.escape(token) + r"(?![A-Za-z0-9_])", structural_latin1):
            raise ProofError(f"pdf_forbidden_{token[1:].lower()}")
    _check_nesting_depth(structural_latin1)
    return m.group(1)


def _check_nesting_depth(latin1: str) -> None:
    depth = 0
    in_str = False
    esc = False
    in_hex = False
    i = 0
    n = len(latin1)
    while i < n:
        ch = latin1[i]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == ")":
                in_str = False
            i += 1
            continue
        if in_hex:
            if ch == ">":
                in_hex = False
            i += 1
            continue
        if ch == "(":
            in_str = True
        elif ch == "<":
            if i + 1 < n and latin1[i + 1] == "<":
                depth += 1
                i += 1
                if depth > MAX_PDF_DEPTH:
                    raise ProofError("pdf_too_deep")
            else:
                in_hex = True
        elif ch == ">" and i + 1 < n and latin1[i + 1] == ">":
            depth -= 1
            i += 1
            if depth < 0:
                raise ProofError("pdf_malformed")
        elif ch == "[":
            depth += 1
            if depth > MAX_PDF_DEPTH:
                raise ProofError("pdf_too_deep")
        elif ch == "]":
            depth -= 1
            if depth < 0:
                raise ProofError("pdf_malformed")
        i += 1


def _count_eof_markers(pdf_bytes: bytes) -> int:
    return len(re.findall(rb"%%EOF", pdf_bytes))


def _check_duplicate_objects_single_revision(pdf_bytes: bytes) -> None:
    seen: set[int] = set()
    for m in re.finditer(rb"(?:^|[\r\n])(\d+)\s+\d+\s+obj\b", pdf_bytes):
        obj_num = int(m.group(1))
        if obj_num in seen:
            raise ProofError("pdf_duplicate_object")
        seen.add(obj_num)
        if len(seen) > MAX_PDF_OBJECTS:
            raise ProofError("pdf_too_many_objects")


def _extract_exact_contents_and_byterange(
    pdf_bytes: bytes,
    sig_dict: generic.DictionaryObject,
    sig_ref: Any = None,
) -> tuple[list[int], bytes, bytes]:
    if "/ByteRange" not in sig_dict or "/Contents" not in sig_dict:
        raise ProofError("pdf_sig_incomplete")
    br_obj = sig_dict.get_object() if hasattr(sig_dict, "get_object") else sig_dict
    br_raw = br_obj["/ByteRange"]
    if not isinstance(br_raw, generic.ArrayObject) or len(br_raw) != 4:
        raise ProofError("pdf_bad_byterange")
    br = []
    for item in br_raw:
        if not isinstance(item, generic.NumberObject) or isinstance(item, bool):
            raise ProofError("pdf_bad_byterange")
        br.append(int(item))
    off1, len1, off2, len2 = br
    total = len(pdf_bytes)
    if off1 != 0 or len1 <= 0 or off2 <= len1 or len2 <= 0 or off2 + len2 != total:
        raise ProofError("pdf_bad_byterange")

    gap = pdf_bytes[len1:off2]
    if not (gap.startswith(b"<") and gap.endswith(b">")):
        raise ProofError("pdf_contents_gap_mismatch")
    hex_inner = gap[1:-1]
    if len(hex_inner) == 0 or len(hex_inner) % 2 != 0 or not re.fullmatch(rb"[0-9a-fA-F]+", hex_inner):
        raise ProofError("pdf_contents_bad_hex")
    try:
        raw_contents = bytes.fromhex(hex_inner.decode("ascii"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ProofError("pdf_contents_bad_hex") from exc

    # Compare the excluded gap strictly against the selected signature object's /Contents value (F04)!
    contents_val = br_obj["/Contents"]
    try:
        parsed_contents_bytes = bytes(contents_val)
    except Exception as exc:
        raise ProofError("pdf_contents_gap_mismatch") from exc
    if parsed_contents_bytes != raw_contents:
        raise ProofError("pdf_contents_gap_mismatch")

    # If the selected signature is an indirect object, verify its serialized /Contents token
    # lies at the EXACT excluded byte span [len1, off2] (prevents shadow/duplicate gap tricks; F04).
    if sig_ref is not None and hasattr(sig_ref, "idnum"):
        id_pat = rb"(?:^|[\r\n])" + str(int(sig_ref.idnum)).encode("ascii") + rb"\s+" + str(int(getattr(sig_ref, "generation", 0))).encode("ascii") + rb"\s+obj\b"
        obj_matches = list(re.finditer(id_pat, pdf_bytes))
        if not obj_matches:
            raise ProofError("pdf_contents_gap_mismatch")
        last_m = obj_matches[-1]
        end_pos = pdf_bytes.find(b"endobj", last_m.end())
        if end_pos == -1 or not (last_m.end() <= len1 and off2 <= end_pos):
            raise ProofError("pdf_contents_gap_mismatch")
        obj_slice = pdf_bytes[last_m.end():end_pos]
        if len(re.findall(rb"/Contents\b", obj_slice)) != 1 or len(re.findall(rb"/ByteRange\b", obj_slice)) != 1:
            raise ProofError("pdf_contents_gap_mismatch")
        rel_gap_start = len1 - last_m.end()
        prefix_before_gap = obj_slice[:rel_gap_start]
        if not re.search(rb"/Contents\s*$", prefix_before_gap):
            raise ProofError("pdf_contents_gap_mismatch")

    # Verify DER length of CMS ContentInfo while preserving legitimate trailing 0x00 bytes inside DER!
    cms_der = slice_der_prefix_zero_padded(raw_contents)
    signed_data = pdf_bytes[off1:off1 + len1] + pdf_bytes[off2:off2 + len2]
    return br, cms_der, signed_data


def _cert_issued_by(child_cert: x509.Certificate, issuer_cert: x509.Certificate) -> bool:
    """Cryptographically verify that issuer_cert signed child_cert (not name-only; F04)."""
    if child_cert.issuer != issuer_cert.subject:
        return False
    sig_alg = child_cert["signature_algorithm"]["algorithm"].native
    hash_map = {
        "sha1_rsa": hashes.SHA1(),
        "sha256_rsa": hashes.SHA256(),
        "sha384_rsa": hashes.SHA384(),
        "sha512_rsa": hashes.SHA512(),
    }
    hash_obj = hash_map.get(sig_alg)
    if hash_obj is None:
        return False
    try:
        issuer_pub = serialization.load_der_public_key(issuer_cert.public_key.dump())
        if not isinstance(issuer_pub, rsa.RSAPublicKey):
            return False
        tbs_bytes = child_cert["tbs_certificate"].dump()
        sig_bytes = child_cert["signature_value"].native
        issuer_pub.verify(sig_bytes, tbs_bytes, padding.PKCS1v15(), hash_obj)
        return True
    except Exception:
        return False


def _extract_cms_signer_and_verify(cms_der: bytes, signed_data: bytes) -> dict[str, Any]:
    try:
        ci = cms.ContentInfo.load(cms_der)
    except Exception as exc:
        raise ProofError("cms_malformed") from exc
    if ci["content_type"].native != "signed_data":
        raise ProofError("cms_not_signed_data")
    sd = ci["content"]
    signer_infos = sd["signer_infos"]
    if len(signer_infos) != 1:
        raise ProofError("cms_multiple_signers")
    si = signer_infos[0]
    digest_alg = si["digest_algorithm"]["algorithm"].native
    if digest_alg == "sha1":
        hash_fn = hashlib.sha1
        hash_obj = hashes.SHA1()
    elif digest_alg == "sha256":
        hash_fn = hashlib.sha256
        hash_obj = hashes.SHA256()
    elif digest_alg == "sha384":
        hash_fn = hashlib.sha384
        hash_obj = hashes.SHA384()
    elif digest_alg == "sha512":
        hash_fn = hashlib.sha512
        hash_obj = hashes.SHA512()
    else:
        raise ProofError("cms_unsupported_digest")

    # Verify signed attributes (contentType, messageDigest, optional signingTime)
    signed_attrs = si["signed_attrs"]
    if signed_attrs is None or len(signed_attrs) == 0:
        raise ProofError("cms_missing_signed_attrs")
    attr_map: dict[str, Any] = {}
    for attr in signed_attrs:
        t = attr["type"].native
        if t in attr_map:
            raise ProofError("cms_duplicate_signed_attr")
        attr_map[t] = attr["values"]
    if "content_type" not in attr_map or "message_digest" not in attr_map:
        raise ProofError("cms_missing_required_attr")
    if attr_map["content_type"][0].native != "data":
        raise ProofError("cms_bad_content_type")
    expected_digest = attr_map["message_digest"][0].native
    actual_digest = hash_fn(signed_data).digest()
    if expected_digest != actual_digest:
        raise ProofError("cms_digest_mismatch")

    # Resolve single matching leaf certificate by SignerIdentifier (issuer+serial or SKI)
    certs_raw = sd["certificates"]
    parsed_certs: list[tuple[x509.Certificate, bytes]] = []
    for c_choice in certs_raw:
        if c_choice.name == "certificate":
            cert = c_choice.chosen
            parsed_certs.append((cert, cert.dump()))
    if not parsed_certs:
        raise ProofError("cms_missing_signer_cert")

    sid = si["sid"]
    matches: list[tuple[x509.Certificate, bytes]] = []
    for cert, cert_der in parsed_certs:
        if sid.name == "issuer_and_serial_number":
            if cert.issuer == sid.chosen["issuer"] and cert.serial_number == sid.chosen["serial_number"].native:
                matches.append((cert, cert_der))
        elif sid.name == "subject_key_identifier":
            if cert.key_identifier == sid.chosen.native:
                matches.append((cert, cert_der))
    if len(matches) != 1:
        raise ProofError("cms_ambiguous_signer")
    leaf_cert, leaf_der = matches[0]

    # Reject duplicate certs AND unrelated spare certificates using cryptographic issuer verification (F04)!
    if len({der for _, der in parsed_certs}) != len(parsed_certs):
        raise ProofError("cms_spare_certificate")
    if len(parsed_certs) > 1:
        allowed_ders: set[bytes] = {leaf_der}
        frontier = [leaf_cert]
        while frontier:
            cur = frontier.pop()
            if cur.issuer == cur.subject and _cert_issued_by(cur, cur):
                continue
            verified_issuers = [
                (cand_cert, cand_der)
                for cand_cert, cand_der in parsed_certs
                if cand_der not in allowed_ders and _cert_issued_by(cur, cand_cert)
            ]
            if len(verified_issuers) > 1:
                raise ProofError("cms_spare_certificate")
            for cand_cert, cand_der in verified_issuers:
                allowed_ders.add(cand_der)
                frontier.append(cand_cert)
        if len(allowed_ders) != len(parsed_certs):
            raise ProofError("cms_spare_certificate")

    # Verify RSA signature over DER-encoded SET OF signedAttrs (preserving exact original order per RFC 5652)
    signed_attrs_bytes = signed_attrs.dump()
    if signed_attrs_bytes[0] != 0x31:
        signed_attrs_bytes = b"\x31" + signed_attrs_bytes[1:]
    sig_bytes = si["signature"].native

    crypto_cert = serialization.load_der_public_key(leaf_cert.public_key.dump())
    if not isinstance(crypto_cert, rsa.RSAPublicKey):
        raise ProofError("cms_unsupported_key_type")
    try:
        crypto_cert.verify(sig_bytes, signed_attrs_bytes, padding.PKCS1v15(), hash_obj)
    except InvalidSignature as exc:
        raise ProofError("cms_invalid_signature") from exc

    crls_der: list[bytes] = []
    try:
        raw_crls = sd["crls"]
        if raw_crls is not None:
            for crl_choice in raw_crls:
                if crl_choice.name == "crl":
                    crls_der.append(crl_choice.chosen.dump())
    except Exception:
        # Malformed/placeholder CRL cannot supply valid revocation status.
        crls_der = []

    signing_time_untrusted = None
    if "signing_time" in attr_map:
        try:
            st = attr_map["signing_time"][0].native
            signing_time_untrusted = st.isoformat() if isinstance(st, dt.datetime) else str(st)
        except Exception:
            signing_time_untrusted = None

    return {
        "leaf_cert": leaf_cert,
        "leaf_der": leaf_der,
        "leaf_fingerprint_sha256": sha256_hex(leaf_der),
        "all_certs_der": [der for _, der in parsed_certs],
        "crls_der": crls_der,
        "digest_alg": digest_alg,
        "key_size_bits": crypto_cert.key_size,
        "signing_time_untrusted": signing_time_untrusted,
    }


def normalize_person_name(value: Any, code: str) -> str:
    """The one comparison form of a personal name. It never removes, reorders or approximates anything."""
    if not isinstance(value, str) or not 1 <= len(value) <= 300:
        raise ProofError(code)
    if any(unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cs", "Cn") or ch == "\ufffd" for ch in value):
        raise ProofError(code)
    text = unicodedata.normalize("NFC", value)
    text = "".join(" " if unicodedata.category(ch) == "Zs" else ch for ch in text)
    text = re.sub(" +", " ", text.strip(" "))
    if not text:
        raise ProofError(code)

    def letter(ch: str) -> bool:
        return unicodedata.category(ch).startswith("L") and unicodedata.name(ch, "").startswith("LATIN")

    def mark(ch: str) -> bool:
        return unicodedata.category(ch).startswith("M")

    for index, ch in enumerate(text):
        before = text[index - 1] if index else " "
        after = text[index + 1] if index + 1 < len(text) else " "
        if letter(ch) or ch == " ":
            continue
        if mark(ch) and (letter(before) or mark(before)):
            continue
        if ch in "'\u2019-" and (letter(before) or mark(before)) and letter(after):
            continue
        # A period only closes an initial.
        if ch == "." and letter(before) and (index < 2 or text[index - 2] in " ."):
            continue
        raise ProofError(code)
    upper = []
    for ch in text:
        raised = ch.upper()
        if len(raised) != 1:
            raise ProofError(code)
        upper.append(raised)
    return unicodedata.normalize("NFC", "".join(upper))


def require_individual_holder(name: Any, category: str | None, *, versions: "policy.Versions",
                              signer_certified_name: Any = None) -> str:
    """The holder as a sole person's name, and what may be stored about it before the signature is matched. v1 also
    needs the certificate to say the holder is a person. v2 does not (owner D3, 2026-12-30): the name stays a
    candidate, "unknown", until the certified signer's name equals it."""
    brand_proof_djki.screen_holder(name, category)
    if versions.category_required and " ".join(str(category or "").upper().split()) not in brand_proof_djki.INDIVIDUAL_CATEGORIES:
        raise ProofError("djki_holder_type_unknown")
    holder = normalize_person_name(name, "djki_holder_name_invalid")
    if signer_certified_name is not None:
        if holder != normalize_person_name(signer_certified_name, "letter_signer_name_invalid"):
            raise ProofError("letter_holder_name_mismatch")
    return versions.candidate_kind


# Closed grammar (F05), identical to describesOnlyReviewedServices in functions/_brand-proof-core.js: the whole
# goods/services text is a list of reviewed phrases of one Nice class, each optionally prefixed "jasa ", joined
# by "," ";" "dan" or "serta", with at least one phrase from the listing's own rule.
SERVICE_SEPARATOR_RE = re.compile(r"(?:\s*[,;]\s*(?:(?:dan|serta)\s+)?|\s+(?:dan|serta)\s+)")


def _describes_only_reviewed_services(goods: Any, rule: dict[str, Any]) -> bool:
    text = " ".join(unicodedata.normalize("NFC", str(goods or "")).lower().split())
    text = re.sub(r"\s*\.$", "", text)
    if not text or len(text) > 2000:
        return False
    vocabulary = {p for r in REVIEWED_CLASS_ACTIVITY_MAP if r["nice_class"] == rule["nice_class"] for p in r["phrases"]}
    failed: set[tuple[int, bool]] = set()

    def parse(start: int, matched: bool) -> bool:
        if (start, matched) in failed:
            return False
        for prefix in ("", "jasa "):
            if not text.startswith(prefix, start):
                continue
            for phrase in vocabulary:
                if not text.startswith(phrase, start + len(prefix)):
                    continue
                end = start + len(prefix) + len(phrase)
                found = matched or phrase in rule["phrases"] or prefix + phrase in rule["phrases"]
                if end == len(text):
                    if found:
                        return True
                    continue
                separator = SERVICE_SEPARATOR_RE.match(text, end)
                if separator and parse(separator.end(), found):
                    return True
        failed.add((start, matched))
        return False

    return parse(0, False)


def _certificate_fields(read: dict[str, Any], now_dt: dt.datetime) -> dict[str, Any]:
    """Checks the two printed dates and gives the fields their stored form. Protection ends at Jakarta midnight after
    the printed day."""
    start, end = read["protection_start"], read["protection_end"]
    if end <= start:
        raise ProofError("djki_invalid_dates")
    if now_dt.astimezone(JAKARTA_TZ).date() < start:
        raise ProofError("trademark_not_yet_active")
    exclusive_end_utc = compute_jakarta_exclusive_end_utc(end.isoformat())
    if now_dt >= exclusive_end_utc:
        raise ProofError("trademark_expired")
    return {
        "jurisdiction": "ID",
        "registration_number": read["registration_number"],
        "registration_canonical": read["registration_number"].upper(),
        "trademark_class": read["trademark_class"],
        "goods_services": read["goods_services"],
        "holder_display_name": read["holder_display_name"],
        "protection_start": start.isoformat(),
        "protection_end": end.isoformat(),
        "effective_end_at": exclusive_end_utc.strftime("%Y-%m-%d %H:%M:%S"),
    }


def confirmed_brand_name(listing_brand: Any, readings: Any) -> str:
    """The listing's brand name, once every reader has read exactly it in the certificate's picture. `readings` has one
    position per reader. A reading that says anything else refuses the certificate. Otherwise a missing reading leaves
    the check for a later run, and so does a list of any other shape."""
    expected = normalize_name(listing_brand)
    if not expected:
        raise ProofError("brand_name_mismatch")
    if not isinstance(readings, list) or len(readings) != BRAND_READERS:
        raise ProofError("brand_reader_unavailable")
    answered = [value for value in readings if isinstance(value, str) and value.strip()]
    if any(value.strip() == "NONE" or normalize_name(value) != expected for value in answered):
        raise ProofError("brand_name_mismatch")
    if len(answered) != BRAND_READERS:
        raise ProofError("brand_reader_unavailable")
    return " ".join(unicodedata.normalize("NFC", str(listing_brand)).split())


def match_listing_to_certificate(
    listing: dict[str, Any],
    cert_fields: dict[str, Any],
    claimed: dict[str, Any],
    purpose: str = "badge",
    *,
    brand_pending: bool = False,
) -> None:
    """`brand_pending`: the picture has not been read yet, so everything but the brand name is compared."""
    claimed_reg = str(claimed.get("registration_number") or "").strip()
    claimed_cls = str(claimed.get("trademark_class") or "").strip()
    if not claimed_reg or claimed_reg != cert_fields["registration_number"]:
        raise ProofError("claimed_registration_mismatch")
    if not claimed_cls or not re.fullmatch(r"\d{1,2}", claimed_cls):
        raise ProofError("claimed_class_mismatch")
    if claimed_cls.zfill(2) != cert_fields["trademark_class"]:
        raise ProofError("claimed_class_mismatch")

    if purpose != "takedown":
        declared_haki = str(listing.get("declared_haki_number") or "").strip()
        if declared_haki and declared_haki.upper() != cert_fields["registration_canonical"]:
            raise ProofError("declaration_conflict")

    listing_brand = normalize_name(listing.get("brand_name"))
    cert_brand = listing_brand if brand_pending else normalize_name(cert_fields.get("brand_name"))
    if not listing_brand or not cert_brand or listing_brand != cert_brand:
        raise ProofError("brand_name_mismatch")

    cat = str(listing.get("category") or "").strip().lower()
    sub = str(listing.get("subcategory") or "").strip().lower()
    nice_class = cert_fields["trademark_class"]

    rule = next(
        (r for r in REVIEWED_CLASS_ACTIVITY_MAP if r["category"] == cat and r["subcategory"] == sub and r["nice_class"] == nice_class),
        None,
    )
    if rule is None or not _describes_only_reviewed_services(cert_fields.get("goods_services"), rule):
        raise ProofError("class_activity_mismatch")


def _extract_reachable_pages_and_sig(reader: PdfFileReader) -> tuple[list[generic.DictionaryObject], generic.DictionaryObject]:
    catalog = reader.root
    if "/Pages" not in catalog:
        raise ProofError("pdf_malformed")
    pages: list[generic.DictionaryObject] = []

    def walk(node_ref: Any, depth: int = 0) -> None:
        if depth > MAX_PDF_DEPTH:
            raise ProofError("pdf_too_deep")
        node = node_ref.get_object() if hasattr(node_ref, "get_object") else node_ref
        if not isinstance(node, generic.DictionaryObject):
            raise ProofError("pdf_malformed")
        ntype = str(node.get("/Type", ""))
        if ntype == "/Pages":
            for kid in node.get("/Kids", []):
                walk(kid, depth + 1)
        elif ntype == "/Page":
            pages.append(node)
        else:
            raise ProofError("pdf_malformed")

    walk(catalog["/Pages"])
    embedded_sigs = list(reader.embedded_signatures)
    if len(embedded_sigs) != 1:
        raise ProofError("pdf_unsigned" if len(embedded_sigs) == 0 else "pdf_multiple_signatures")
    sig_obj = embedded_sigs[0].sig_object
    return pages, sig_obj


def verify_djki_certificate(
    pdf_bytes: bytes,
    *,
    now_dt: dt.datetime,
    pinned_fingerprints: list[str] | None = None,
    allow_test_pins: bool = False,
    test_pin_fingerprints: list[str] | None = None,
    holder_category_label: str | None = None,
) -> dict[str, Any]:
    """The signed, pinned certificate's facts. The brand name is not among them: the certificate shows it only as a
    picture, returned under "pictures" for brand_proof_djki.cleaned_picture."""
    version = _check_header_size_and_tokens(pdf_bytes)
    if version != "1.5":
        raise ProofError("djki_unsupported_version")
    if _count_eof_markers(pdf_bytes) != 1:
        raise ProofError("pdf_incremental_update")
    _check_duplicate_objects_single_revision(pdf_bytes)

    try:
        reader = PdfFileReader(io.BytesIO(pdf_bytes), strict=True)
    except Exception as exc:
        raise ProofError("pdf_malformed") from exc

    pages, sig_dict = _extract_reachable_pages_and_sig(reader)
    if len(pages) != MAX_CERT_PAGES:
        raise ProofError("djki_unexpected_page_count")

    # Enforce exact observed DJKI signature SubFilter (/adbe.pkcs7.detached ONLY; F04).
    sub_filter = str(sig_dict.get("/SubFilter", ""))
    if sub_filter != "/adbe.pkcs7.detached":
        raise ProofError("djki_unsupported_profile")

    emb_sig = reader.embedded_signatures[0]
    sig_ref = getattr(emb_sig, "sig_field", None)
    sig_ind_ref = sig_ref.raw_get("/V") if sig_ref is not None and hasattr(sig_ref, "raw_get") and "/V" in sig_ref else None
    br, cms_der, signed_data = _extract_exact_contents_and_byterange(pdf_bytes, sig_dict, sig_ref=sig_ind_ref)
    cms_info = _extract_cms_signer_and_verify(cms_der, signed_data)

    # Also run pyHanko's own signature validator on the EXACT same signature object and require ENTIRE_FILE!
    if emb_sig.sig_object is not sig_dict:
        raise ProofError("cms_ambiguous_signer")
    try:
        status = validate_pdf_signature(emb_sig)
    except Exception as exc:
        raise ProofError("cms_invalid_signature") from exc
    if not status.intact or not status.valid:
        raise ProofError("cms_invalid_signature")
    if status.coverage != SignatureCoverageLevel.ENTIRE_FILE:
        raise ProofError("pdf_incremental_update")
    # Bind validated signer certificate strictly to the selected CMS leaf DER (F04).
    if emb_sig.signer_cert is None:
        raise ProofError("cms_ambiguous_signer")
    try:
        if emb_sig.signer_cert.dump() != cms_info["leaf_der"]:
            raise ProofError("cms_ambiguous_signer")
    except ProofError:
        raise
    except Exception as exc:
        raise ProofError("cms_ambiguous_signer") from exc

    # Enforce RSA-2048/SHA-1 DJKI profile and pinned leaf DER SHA-256
    if cms_info["digest_alg"] != "sha1" or cms_info["key_size_bits"] != 2048:
        raise ProofError("djki_unsupported_profile")

    leaf_fp = normalize_fingerprint(cms_info["leaf_fingerprint_sha256"])
    prod_pins = {normalize_fingerprint(p) for p in (pinned_fingerprints or [PINNED_DJKI_LEAF_SHA256])}
    if allow_test_pins and test_pin_fingerprints:
        allowed_pins = prod_pins | {normalize_fingerprint(p) for p in test_pin_fingerprints}
    else:
        allowed_pins = prod_pins
    if leaf_fp not in allowed_pins:
        raise ProofError("djki_signer_not_pinned")

    # Read visible fields strictly from verified reachable page content streams (shared byte budget).
    budget = brand_proof_djki.Budget(MAX_DECODED_BYTES)
    read = brand_proof_djki.read_certificate(pages, budget, holder_category_label)
    fields = _certificate_fields(read["fields"], now_dt)

    return {
        "ok": True,
        "holder_category": read["holder_category"],
        "pictures": read["pictures"],
        "budget": budget,
        "certificate_sha256": sha256_hex(pdf_bytes),
        "byte_range": br,
        "coverage": "ENTIRE_FILE",
        "signer_fingerprint_sha256": leaf_fp,
        "signing_time_untrusted": cms_info["signing_time_untrusted"],
        "digest_alg": cms_info["digest_alg"],
        "fields": fields,
    }


def _pdf_escape_winansi(text: str) -> str:
    try:
        raw = text.encode("cp1252", errors="strict")
    except UnicodeEncodeError as exc:
        raise ProofError("letter_unsupported_char") from exc
    out: list[str] = []
    for b in raw:
        if b in (0x28, 0x29, 0x5C):
            out.append("\\" + chr(b))
        elif 0x20 <= b <= 0x7E:
            out.append(chr(b))
        else:
            out.append(f"\\{b:03o}")
    return "".join(out)


LETTER_MARGIN = 40
LETTER_TEXT_WIDTH = policy.PAGE_WIDTH - 2 * LETTER_MARGIN
LETTER_BODY_SIZE = 9


def _line_width(text: str, size: float) -> float:
    try:
        return brand_proof_pdf.helvetica_width(text.encode("cp1252", errors="strict"), size)
    except UnicodeEncodeError as exc:
        raise ProofError("letter_unsupported_char") from exc


def _wrap(text: str, size: float) -> list[str]:
    """Greedy wrap by the measured width; a word wider than the page is split, never dropped."""
    lines: list[str] = []
    current = ""
    for word in text.split():
        candidate = f"{current} {word}" if current else word
        if _line_width(candidate, size) <= LETTER_TEXT_WIDTH:
            current = candidate
            continue
        if current:
            lines.append(current)
        current = ""
        for ch in word:
            if _line_width(current + ch, size) > LETTER_TEXT_WIDTH:
                lines.append(current)
                current = ""
            current += ch
        if len(lines) > 80:
            raise ProofError("letter_content_overflow")
    if current:
        lines.append(current)
    return lines


def _place(paragraphs: list[tuple[str, int]], top: float, floor: float) -> list[tuple[float, int, str]]:
    """Positions one block top-down. Every line must stay above the block's floor."""
    placed: list[tuple[float, int, str]] = []
    y = top
    for text, size in paragraphs:
        for line in (_wrap(text, size) if text else [""]):
            if line:
                if y - policy.HELVETICA_DESCENT * size <= floor:
                    raise ProofError("letter_content_overflow")
                placed.append((y, size, line))
            y -= size + 4 if line else 7
    return placed


_MONTHS_ID = ("Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober",
              "November", "Desember")


def _wib(value: dt.datetime) -> str:
    local = value + dt.timedelta(hours=7)
    return f"{local.day} {_MONTHS_ID[local.month - 1]} pukul {local.hour:02d}.{local.minute:02d} WIB"


def _return_times(payload: dict[str, Any]) -> str:
    """The hard end and the target, six hours before it, as the server sends them (returnWindow)."""
    deadline = parse_iso_datetime_utc(payload.get("deadline_at"))
    if deadline is None:
        raise ProofError("letter_template_unsupported")
    target = deadline - dt.timedelta(hours=6)
    # A target that is sent must be that one: a bad or different value is refused, never replaced.
    # A date alone is not a time, even where its midnight would be the right one.
    if "target_at" in payload and (
        not isinstance(payload["target_at"], str)
        or not re.match(r"\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}", payload["target_at"])
        or parse_iso_datetime_utc(payload["target_at"]) != target
    ):
        raise ProofError("letter_template_unsupported")
    return ("Tanda tangani dengan akun pribadi VIDA dan langsung unggah berkas asli. "
            f"Usahakan sebelum {_wib(target)}. Batas akhir {_wib(deadline)}.")


def _stated_versions(payload: Any) -> dict[str, Any]:
    """The version members a message states, as they are; policy.require_versions judges them."""
    if not isinstance(payload, dict):
        return {}
    return {name: payload[name] for name in ("policy_version", *policy.VERSION_MEMBERS) if name in payload}


def generate_authorization_letter_pdf(payload: dict[str, Any]) -> dict[str, Any]:
    """Templates bp-letter-2.0 and 3.0 (the same page, each naming its own wording version): identifying facts above the
    empty signing band, the longer ones below it."""
    if payload.get("purpose", "badge") != "badge" or payload.get("grant_type", "owner") != "owner":
        raise ProofError("letter_template_unsupported")
    wording = policy.versions_for(payload.get("policy_version")).wording_version
    # One composed form is measured, printed and bound, so that "Jose" plus a combining accent is not another name.
    payload = {key: unicodedata.normalize("NFC", value) if isinstance(value, str) else value
               for key, value in payload.items()}

    def fact(label: str, key: str) -> tuple[str, int]:
        return (f"{label}: {payload.get(key) or ''}", LETTER_BODY_SIZE)

    body = LETTER_BODY_SIZE
    upper = [
        ("SURAT PERNYATAAN MEREK", 13),
        ("", body),
        ("Saya menyetujui penggunaan surat ini untuk mencocokkan nama saya dengan nama pemegang merek pada "
         "sertifikat yang disebutkan di bawah.", body),
        ("Pernyataan ini berlaku untuk penawaran dan akun yang tercantum dalam surat ini.", body),
        ("", body),
        fact("Merek", "brand_name"),
        fact("Nomor Registrasi", "registration_number"),
        fact("Kelas", "trademark_class"),
        fact("Pemegang Terdaftar", "holder_name"),
        fact("Penawaran", "slug"),
        (f"Akun: {payload.get('account_ref') or ''} ({payload.get('account_identity') or ''})", body),
        fact("ID Revisi", "revision_id"),
    ]
    contacts = ", ".join(str(c) for c in (payload.get("public_contacts") or []) if c) or "-"
    lower = [
        fact("Publication ID", "publication_id"),
        fact("Franchise ID", "franchise_id"),
        (f"Situs: https://franchisee.id | Versi Kebijakan: {payload.get('policy_version') or ''} | "
         f"Versi Teks: {wording}", body),
        fact("Barang/Jasa", "goods_services"),
        fact("SHA-256 Sertifikat", "certificate_sha256"),
        (f"Kontak Publik: {contacts}", body),
        fact("Masa Perlindungan Merek Sampai", "permission_end"),
        fact("Kode Tantangan", "nonce"),
        (_return_times(payload), body),
        ("", body),
        ("Letakkan tanda tangan saja di ruang kosong tengah halaman. Jangan tambah nama atau tanggal. "
         "Jangan ubah isi surat.", body),
    ]
    band_low, band_high = policy.SIGNING_BAND
    placed = _place(upper, 800.0, band_high) + _place(lower, band_low - 16, 30.0)

    canonical_obj = {k: payload.get(k) for k in sorted(payload.keys()) if k != "public_contacts"}
    canonical_obj["public_contacts"] = list(payload.get("public_contacts") or [])
    statement_digest = sha256_hex(json.dumps(canonical_obj, sort_keys=True, separators=(",", ":")).encode("utf-8"))

    ops: list[str] = ["BT"]
    for y, size, line in placed:
        ops.append(f"/F1 {size} Tf")
        ops.append(f"1 0 0 1 {LETTER_MARGIN} {round(y)} Tm ({_pdf_escape_winansi(line)}) Tj")
    ops.append("ET")
    content_bytes = ("\n".join(ops) + "\n").encode("latin-1")

    w = writer.PdfFileWriter(stream_xrefs=False)
    font_dict = generic.DictionaryObject({
        generic.pdf_name("/Type"): generic.pdf_name("/Font"),
        generic.pdf_name("/Subtype"): generic.pdf_name("/Type1"),
        generic.pdf_name("/BaseFont"): generic.pdf_name("/Helvetica"),
        generic.pdf_name("/Encoding"): generic.pdf_name("/WinAnsiEncoding"),
    })
    font_ref = w.add_object(font_dict)
    content_ref = w.add_object(generic.StreamObject(stream_data=content_bytes))
    page_dict = generic.DictionaryObject({
        generic.pdf_name("/Type"): generic.pdf_name("/Page"),
        generic.pdf_name("/MediaBox"): generic.ArrayObject([
            generic.NumberObject(0), generic.NumberObject(0),
            generic.NumberObject(policy.PAGE_WIDTH), generic.NumberObject(policy.PAGE_HEIGHT),
        ]),
        generic.pdf_name("/Resources"): generic.DictionaryObject({
            generic.pdf_name("/Font"): generic.DictionaryObject({
                generic.pdf_name("/F1"): font_ref,
            }),
        }),
        generic.pdf_name("/Contents"): content_ref,
    })
    w.insert_page(page_dict)
    buf = io.BytesIO()
    w.write(buf)
    pdf_bytes = buf.getvalue()
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise ProofError("letter_content_overflow")
    # The verifier must accept its own template before anyone is asked to sign it.
    brand_proof_pdf.check_base_template(pdf_bytes)
    return {
        "pdf_bytes": pdf_bytes,
        "base_pdf_sha256": sha256_hex(pdf_bytes),
        "statement_digest": statement_digest,
    }


def _check_upload(data: Any) -> None:
    if not isinstance(data, (bytes, bytearray)):
        raise ProofError("pdf_invalid_type")
    if len(data) == 0:
        raise ProofError("pdf_empty")
    if len(data) > MAX_PDF_BYTES:
        raise ProofError("pdf_too_large")
    if not data.startswith(b"%PDF-1."):
        raise ProofError("pdf_bad_magic")


def verify_signed_authorization_letter(
    signed_bytes: bytes,
    base_pdf_bytes: bytes,
    *,
    now_dt: dt.datetime,
    trust: "policy.TrustBundle",
    expected_holder_name: str,
    holder_kind: str,
    issued_at: dt.datetime,
    deadline_at: dt.datetime,
    versions: "policy.Versions",
) -> dict[str, Any]:
    """Profile vida-personal-v1. Proves that two written names agree, never that they are one person. The stored holder
    kind must be the one this policy stores before a match."""
    if holder_kind != versions.candidate_kind:
        raise ProofError("djki_holder_type_unknown")
    _check_upload(base_pdf_bytes)
    _check_upload(signed_bytes)
    brand_proof_pdf.check_base_template(base_pdf_bytes)
    if not signed_bytes.startswith(base_pdf_bytes):
        raise ProofError("letter_base_modified")
    if len(signed_bytes) == len(base_pdf_bytes):
        raise ProofError("pdf_unsigned")
    profile = brand_proof_pdf.inspect_signed_letter(signed_bytes, len(base_pdf_bytes), trust)
    signature = brand_proof_cms.verify_letter_signature(
        profile["cms_der"], profile["signed_data"], trust=trust, now=now_dt,
        issued_at=issued_at, deadline=deadline_at,
    )
    valid_until = brand_proof_revocation.require_unrevoked(
        signature["chain"], certs_der=profile["certs"], crls_der=profile["crls"], ocsps_der=profile["ocsps"],
        now=now_dt,
    )
    signer = normalize_person_name(signature["common_name"], "letter_signer_name_invalid")
    if signer != normalize_person_name(expected_holder_name, "djki_holder_name_invalid"):
        raise ProofError("letter_holder_name_mismatch")
    return {
        "ok": True,
        "evidence_mode": policy.EVIDENCE_MODE,
        "letter_profile": policy.LETTER_PROFILE,
        "linkage_method": policy.LINKAGE_METHOD,
        "holder_kind": "individual",
        "name_match": True,
        "coverage": policy.COVERAGE,
        "signed_letter_sha256": sha256_hex(signed_bytes),
        "base_pdf_sha256": sha256_hex(base_pdf_bytes),
        "byte_range": profile["byte_range"],
        "signer_fingerprint": signature["signer_fingerprint"],
        "hash_alg": "sha256",
        "evidence_valid_until": valid_until.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "timestamp_status": signature["timestamp_status"],
    }


def _block_network() -> None:
    """Block all outbound network egress while preserving loopback self-pipe for asyncio."""
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _is_loopback_addr(address: Any) -> bool:
        if isinstance(address, tuple) and address:
            host = str(address[0])
            return host in ("127.0.0.1", "::1")
        return False

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if self.family == getattr(socket, "AF_UNIX", -1) or _is_loopback_addr(address):
            return orig_connect(self, address)
        raise RuntimeError("network_forbidden_in_verifier")

    def _guarded_connect_ex(self: socket.socket, address: Any) -> Any:
        if self.family == getattr(socket, "AF_UNIX", -1) or _is_loopback_addr(address):
            return orig_connect_ex(self, address)
        raise RuntimeError("network_forbidden_in_verifier")

    def _deny(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("network_forbidden_in_verifier")

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]
    socket.socket.connect_ex = _guarded_connect_ex  # type: ignore[method-assign]
    socket.create_connection = _deny  # type: ignore[assignment]
    socket.getaddrinfo = _deny  # type: ignore[assignment]
    urllib.request.urlopen = _deny  # type: ignore[assignment]


RECEIPT_FIELDS = (
    "registration_number", "registration_canonical", "brand_name", "trademark_class",
    "goods_services", "holder_display_name", "protection_start", "protection_end",
)

# What a request may never carry: trust comes only from the compiled bundle.
TRUST_REQUEST_KEYS = ("test_trust", "provider_trust_anchors_b64", "trust_anchors_b64")


def certificate_receipt(certificate_sha256: str, base_pdf_sha256: str, statement_digest: str,
                        challenge_hash: str, fields: dict[str, Any], *, policy_version: str,
                        holder_kind: str) -> str:
    """Same bytes as certificateReceipt() in functions/_brand-proof-core.js."""
    versions = policy.versions_for(policy_version)
    values = [
        versions.receipt_version, policy.EVIDENCE_MODE, policy_version, versions.template_version,
        versions.wording_version, versions.field_map_version, certificate_sha256, base_pdf_sha256, statement_digest,
        challenge_hash,
    ]
    values += [fields.get(name) for name in RECEIPT_FIELDS]
    values.append(holder_kind)
    return sha256_hex(json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _handle_isolated_request(req: dict[str, Any], trust: "policy.TrustBundle | None" = None) -> dict[str, Any]:
    """`trust` is only ever passed by the offline test entry point; no mode of this script fills it from input."""
    _block_network()
    if any(key in req for key in TRUST_REQUEST_KEYS):
        raise ProofError("verifier_trust_config_invalid")
    mode = req.get("op")
    now_dt = parse_iso_datetime_utc(req.get("now_iso")) or dt.datetime.now(dt.timezone.utc)
    # "read_certificate" finishes every local check and hands back only the cleaned picture; "verify_certificate" takes
    # the readers' answers and writes the letter. Neither sends anything: this process has no network.
    if mode in ("read_certificate", "verify_certificate"):
        versions = policy.require_versions(req.get("policy"))
        # The letter is written under the same whole set as the certificate is judged.
        if "letter_payload" in req and policy.require_versions(_stated_versions(req["letter_payload"])) != versions:
            raise ProofError("verifier_trust_config_invalid")
        cert_bytes = base64.b64decode(req["certificate_b64"])
        res = verify_djki_certificate(
            cert_bytes,
            now_dt=now_dt,
            pinned_fingerprints=req.get("pinned_fingerprints"),
            allow_test_pins=bool(req.get("allow_test_pins")),
            test_pin_fingerprints=req.get("test_pin_fingerprints"),
            holder_category_label=trust.holder_category_label if trust else policy.QUALIFIED_HOLDER_CATEGORY_LABEL,
        )
        category = res.pop("holder_category")
        pictures, budget = res.pop("pictures"), res.pop("budget")
        listing, claimed = req.get("listing"), req.get("claimed")
        if mode == "read_certificate":
            if not listing or not claimed:
                raise ProofError("verifier_error")
            match_listing_to_certificate(listing, res["fields"], claimed, purpose=req.get("purpose", "badge"),
                                         brand_pending=True)
            require_individual_holder(res["fields"]["holder_display_name"], category, versions=versions)
            decoder = trust.picture_decoder if trust else policy.QUALIFIED_PICTURE_DECODER
            picture = brand_proof_djki.cleaned_picture(pictures, decoder, budget)
            return {"ok": True, "certificate_sha256": res["certificate_sha256"],
                    "picture_png_b64": base64.b64encode(picture).decode("ascii")}
        if listing and claimed:
            match_listing_to_certificate(listing, res["fields"], claimed, purpose=req.get("purpose", "badge"),
                                         brand_pending=True)
        if req.get("letter_payload") or "readings" in req:
            # The holder is judged on the certificate alone, before what the readers said is looked at.
            holder_kind = require_individual_holder(res["fields"]["holder_display_name"], category, versions=versions)
            res["fields"]["brand_name"] = confirmed_brand_name((listing or {}).get("brand_name"), req.get("readings"))
        if req.get("letter_payload"):
            lp = dict(req["letter_payload"])
            lp["brand_name"] = res["fields"]["brand_name"]
            lp["registration_number"] = res["fields"]["registration_number"]
            lp["holder_name"] = res["fields"]["holder_display_name"]
            lp["trademark_class"] = res["fields"]["trademark_class"]
            lp["goods_services"] = res["fields"]["goods_services"]
            lp["certificate_sha256"] = res["certificate_sha256"]
            lp["permission_end"] = res["fields"]["protection_end"]
            letter = generate_authorization_letter_pdf(lp)
            res["holder_kind"] = holder_kind
            res["base_pdf_b64"] = base64.b64encode(letter["pdf_bytes"]).decode("ascii")
            res["base_pdf_sha256"] = letter["base_pdf_sha256"]
            res["statement_digest"] = letter["statement_digest"]
            # Binds the facts this process read to the letter it wrote; the server compares it at issuance and decision.
            res["receipt_sha256"] = certificate_receipt(
                res["certificate_sha256"],
                letter["base_pdf_sha256"],
                letter["statement_digest"],
                sha256_hex(str(lp.get("nonce") or "").encode("utf-8")),
                res["fields"],
                policy_version=str(lp.get("policy_version") or ""),
                holder_kind=holder_kind,
            )
        return res

    if mode == "generate_letter":
        policy.require_versions(_stated_versions(req.get("letter_payload")))
        letter = generate_authorization_letter_pdf(req["letter_payload"])
        return {
            "ok": True,
            "base_pdf_b64": base64.b64encode(letter["pdf_bytes"]).decode("ascii"),
            "base_pdf_sha256": letter["base_pdf_sha256"],
            "statement_digest": letter["statement_digest"],
        }

    if mode == "verify_letter":
        versions = policy.require_versions(req.get("policy"))
        issued_at = parse_iso_datetime_utc(req.get("issued_at"))
        deadline_at = parse_iso_datetime_utc(req.get("deadline_at"))
        # These come from the server's own record; without them nothing can be decided about the applicant.
        if issued_at is None or deadline_at is None or parse_iso_datetime_utc(req.get("now_iso")) is None:
            raise ProofError("verifier_error")
        signed_bytes = base64.b64decode(req["signed_letter_b64"])
        base_bytes = base64.b64decode(req["base_pdf_b64"])
        return verify_signed_authorization_letter(
            signed_bytes,
            base_bytes,
            now_dt=now_dt,
            trust=trust or policy.load_production_trust(),
            expected_holder_name=str(req.get("expected_holder_name") or ""),
            holder_kind=str(req.get("holder_kind") or ""),
            issued_at=issued_at,
            deadline_at=deadline_at,
            versions=versions,
        )

    raise ProofError("unknown_verifier_op")


def _posix_apply_rlimits(timeout_s: int) -> None:
    """Apply hard POSIX resource limits; fail closed if any required limit cannot be installed (F01)."""
    if resource is None:
        return
    try:
        resource.setrlimit(resource.RLIMIT_AS, (MAX_SUBPROCESS_MEMORY_BYTES, MAX_SUBPROCESS_MEMORY_BYTES))
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_SUBPROCESS_OUTPUT_BYTES, MAX_SUBPROCESS_OUTPUT_BYTES))
        resource.setrlimit(resource.RLIMIT_CPU, (timeout_s, timeout_s))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    except (ValueError, OSError) as exc:
        raise RuntimeError("verifier_rlimit_failed") from exc


def refusal_result(code: str) -> dict[str, Any]:
    """The answer for a ProofError: a document refusal only for a listed reason, otherwise an infrastructure fault."""
    if code in policy.DOCUMENT_REASON_CODES:
        return {"ok": False, "error_kind": "document", "reason_code": code}
    return _infra_failure(code)


def _infra_failure(code: str) -> dict[str, Any]:
    safe = code if code in INFRA_ERROR_CODES else "verifier_subprocess_failed"
    return {"ok": False, "error_kind": "infrastructure", "reason_code": safe}


def _parser_isolation_problem(production: bool = False) -> str | None:
    """Return why the parser confinement is unavailable, or None when it is ready.

    Production worker parsing must run inside a network-less user namespace with hard POSIX
    rlimits. Production is unconditional; the environment flag can only add the same
    requirement to a non-worker run. Windows is limited to local offline tests and is never
    a production worker.
    """
    require_isolation = production or os.environ.get("BRAND_PROOF_REQUIRE_NET_ISOLATE") == "1"
    if sys.platform == "win32":
        if require_isolation:
            return "unsupported_platform"
        return None
    if resource is None:
        return "rlimit_unavailable"
    if os.environ.get("BRAND_PROOF_NET_ISOLATE") != "1":
        return "net_isolate_disabled"
    if shutil.which("unshare") is None:
        return "unshare_missing"
    return None


class ShutdownUnconfirmed(BaseException):
    """A child or a pipe thread may still be running. Nothing else may be sent, released or claimed. Not an
    Exception, so that no handler for an ordinary failure can take it: only the run's own boundary does."""


class _Timeout(float):
    """The seconds one call may take, with the absolute end of the work it belongs to."""

    def __new__(cls, seconds: float, end: float) -> "_Timeout":
        value = super().__new__(cls, seconds)
        value.end = end
        return value


def _close(stream: Any, failures: list[str]) -> None:
    try:
        stream.close()
    except Exception:
        failures.append("close")


def _feed(stream: Any, data: bytes, end: float, failures: list[str]) -> None:
    try:
        if time.monotonic() >= end:
            failures.append("expired")  # nothing is sent after the end of useful work
        else:
            stream.write(data)
    except Exception:
        failures.append("write")
    finally:
        _close(stream, failures)


def _drain(stream: Any, into: bytearray, cap: int, failures: list[str]) -> None:
    """Keeps at most one byte over the cap; a child that writes more gets a broken pipe."""
    try:
        read = getattr(stream, "read1", stream.read)
        while len(into) <= cap:
            chunk = read(min(65536, cap + 1 - len(into)))
            if not chunk:
                break
            into += chunk
    except Exception:
        failures.append("read")
    finally:
        _close(stream, failures)


def _stop(proc: subprocess.Popen, threads: list[threading.Thread], unused: list[Any], hard_end: float) -> None:
    """Ends the child and its pipe threads before the hard end. Every wait gets only the time left until then, and
    none is left after it. Raises ShutdownUnconfirmed unless both are seen to have ended."""
    def left() -> float:
        return max(0.0, hard_end - time.monotonic())

    confirmed = False
    try:
        for stream in unused:
            _close(stream, [])
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=left() / 2)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=left())
                except subprocess.TimeoutExpired:
                    pass
        for thread in threads:
            thread.join(left())
        confirmed = proc.poll() is not None and not any(thread.is_alive() for thread in threads)
    except Exception:
        confirmed = False
    if not confirmed:
        raise ShutdownUnconfirmed("child_shutdown")


def _supervise(cmd: list[str], *, end: float, hard_end: float, send: bytes = b"", cap: int = 0,
               watch: Any = None, **popen: Any) -> tuple[int, bytes]:
    """Runs one child with private pipes and a bounded reply. `end` and `hard_end` are absolute monotonic instants:
    the end of useful work, and the end of everything including cleanup. From `end` on nothing is sent and no output
    is accepted (TimeoutError). Starting a process cannot be interrupted, so a launch that returns late gets nothing
    and the overrun is left visible."""
    _check_deadline(end)
    proc = subprocess.Popen(
        cmd, stdin=subprocess.PIPE if send else subprocess.DEVNULL, stdout=subprocess.PIPE if cap else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0, **popen)
    reply = bytearray()
    failures: list[str] = []
    threads: list[threading.Thread] = []
    # Pipes no thread has taken over yet: closed here, without sending, if one never does.
    unused = [stream for stream in (proc.stdin if send else None, proc.stdout if cap else None) if stream]
    try:
        _check_deadline(end)
        for stream, target, args in (
            (send and proc.stdin, _feed, (send, end, failures)),
            (cap and proc.stdout, _drain, (reply, cap, failures)),
        ):
            if stream:
                thread = threading.Thread(target=target, args=(stream, *args), daemon=True)
                thread.start()
                threads.append(thread)
                unused.remove(stream)
        while True:
            if watch is not None:
                watch()
            if cap and len(reply) > cap:
                raise RuntimeError("reply_too_large")
            if proc.poll() is not None and not any(thread.is_alive() for thread in threads):
                break
            _check_deadline(end)
            time.sleep(min(0.01, max(0.0, end - time.monotonic())))
        _check_deadline(end)
        if failures:
            raise RuntimeError("pipe_failed")
        return proc.returncode, bytes(reply)
    finally:
        _stop(proc, threads, unused, hard_end)


class _OutputTooLarge(Exception):
    pass


def run_isolated_verification(req: dict[str, Any], timeout_s: int = MAX_SUBPROCESS_SECONDS, *,
                              end: float | None = None, hard_end: float | None = None) -> dict[str, Any]:
    """Run parsing/verification in a credential-free, network-disabled child process."""
    # The bound covers process startup as well as parsing.
    deadline = time.monotonic() + max(1, timeout_s) if end is None else end
    if hard_end is None:
        hard_end = deadline + PARSER_SHUTDOWN_SECONDS
    require_isolation = os.environ.get("BRAND_PROOF_REQUIRE_NET_ISOLATE") == "1"
    isolation_problem = _parser_isolation_problem()
    if isolation_problem is not None and (require_isolation or sys.platform != "win32"):
        return _infra_failure("verifier_subprocess_failed")
    tmp_dir = tempfile.mkdtemp(prefix="bp_iso_")
    try:
        try:
            os.chmod(tmp_dir, 0o700)
        except OSError:
            pass
        req_path = os.path.join(tmp_dir, "req.json")
        out_path = os.path.join(tmp_dir, "out.json")
        with open(req_path, "w", encoding="utf-8") as fh:
            json.dump(req, fh)

        clean_env = {
            "PATH": os.environ.get("PATH", ""),
            "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
            "PYTHONDONTWRITEBYTECODE": "1",
            "TMPDIR": tmp_dir,
            "TEMP": tmp_dir,
            "TMP": tmp_dir,
            "BRAND_PROOF_ISOLATED": "1",
        }
        cmd = [sys.executable, os.path.abspath(__file__), "--mode", "isolated-child", "--req", req_path, "--out", out_path]
        if sys.platform != "win32":
            if isolation_problem is not None:
                return _infra_failure("verifier_subprocess_failed")
            unshare_bin = shutil.which("unshare")
            if not unshare_bin:
                return _infra_failure("verifier_subprocess_failed")
            cmd = [unshare_bin, "-r", "-n", "--", *cmd]

        popen_kwargs: dict[str, Any] = {"env": clean_env, "cwd": tmp_dir}
        if resource is not None and sys.platform != "win32":
            popen_kwargs["preexec_fn"] = lambda: _posix_apply_rlimits(timeout_s)

        def watch() -> None:
            if os.path.exists(out_path) and os.path.getsize(out_path) > MAX_SUBPROCESS_OUTPUT_BYTES:
                raise _OutputTooLarge()

        try:
            returncode, _ = _supervise(cmd, end=deadline, hard_end=hard_end, watch=watch, **popen_kwargs)
        except _OutputTooLarge:
            return _infra_failure("verifier_output_too_large")
        except TimeoutError:
            return _infra_failure("timeout")
        except (OSError, subprocess.SubprocessError) as exc:
            if "rlimit" in str(exc).lower():
                return _infra_failure("verifier_rlimit_failed")
            return _infra_failure("verifier_subprocess_failed")

        if not os.path.exists(out_path):
            return _infra_failure("verifier_subprocess_failed")
        if os.path.getsize(out_path) > MAX_SUBPROCESS_OUTPUT_BYTES:
            return _infra_failure("verifier_output_too_large")
        try:
            with open(out_path, "r", encoding="utf-8") as fh:
                result = json.load(fh)
        except (ValueError, UnicodeDecodeError):
            return _infra_failure("verifier_malformed_output")
        if not isinstance(result, dict):
            return _infra_failure("verifier_malformed_output")
        if time.monotonic() >= deadline:
            return _infra_failure("timeout")

        # Strict exit-code / error_kind separation (F01):
        # rc == 0 -> verified ok True
        # rc == 2 -> genuine document refusal (error_kind == "document", non-infra reason_code)
        # anything else (killed signal, rc==1/3, mismatch) -> infrastructure failure!
        if returncode == 0 and result.get("ok") is True:
            return result
        if (
            returncode == 2
            and result.get("ok") is False
            and result.get("error_kind") == "document"
            and isinstance(result.get("reason_code"), str)
            and result["reason_code"] not in INFRA_ERROR_CODES
        ):
            return result
        rc_code = result.get("reason_code") if isinstance(result.get("reason_code"), str) else "verifier_subprocess_failed"
        return _infra_failure(rc_code)
    except Exception:
        return _infra_failure("verifier_subprocess_failed")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _exchange(request: urllib.request.Request, timeout_s: float, cap: int) -> tuple[bytes, dict[str, str]]:
    """One HTTP call in a process of its own, bounded as a whole: start, name lookup, send, reply, exit and cleanup.
    Returns the reply body, at most cap + 1 bytes. After a TimeoutError a write is uncertain: stopping the process here
    cannot undo what the server committed."""
    start = time.monotonic()
    hard_end = min(start + timeout_s, getattr(timeout_s, "end", float("inf")))
    end = hard_end - min(TRANSPORT_SHUTDOWN_SECONDS, max(0.0, hard_end - start) / 4)
    request.add_header("User-Agent", WORKER_USER_AGENT)
    head = json.dumps({
        "url": request.full_url, "method": request.get_method(), "headers": request.headers,
        "unredirected": request.unredirected_hdrs, "end": end, "cap": cap,
    }).encode("utf-8")
    code, raw = _supervise(
        [sys.executable, "-I", "-S", "-B", TRANSPORT_SCRIPT], end=end, hard_end=hard_end,
        send=len(head).to_bytes(4, "big") + head + (request.data or b""), cap=4 + TRANSPORT_HEAD_BYTES + cap + 1,
        env={name: os.environ[name] for name in TRANSPORT_ENV if name in os.environ})
    size = int.from_bytes(raw[:4], "big")
    if code != 0 or not 0 < size <= TRANSPORT_HEAD_BYTES or len(raw) < 4 + size:
        raise RuntimeError("transport_failed")
    reply = json.loads(raw[4:4 + size].decode("utf-8"))
    if reply.get("error") == "timeout":
        raise TimeoutError("call_deadline")
    status = reply.get("status")
    if type(status) is not int:
        raise RuntimeError("transport_failed")
    if status >= 300:
        raise urllib.error.HTTPError(request.full_url, status, "refused", None, None)
    _check_deadline(end)
    return raw[4 + size:], {"x-proof-sha256": str(reply.get("sha256") or "")}


def _fetch_github_oidc_token(audience: str) -> str:
    req_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    req_tok = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    if not req_url or not req_tok:
        raise RuntimeError("oidc_unavailable")
    sep = "&" if "?" in req_url else "?"
    url = f"{req_url}{sep}audience={audience}"
    r = urllib.request.Request(url, headers={"Authorization": f"Bearer {req_tok}"})
    raw, _ = _exchange(r, OIDC_TIMEOUT_SECONDS, 65536)
    if len(raw) > 65536:
        raise RuntimeError("oidc_too_large")
    tok = json.loads(raw.decode("utf-8")).get("value", "")
    if not tok:
        raise RuntimeError("oidc_empty")
    return tok


# The edge cap in front of the route keeps its last requests for scheduled cleanup, recognised by this secret (F13).
CLEANUP_KEY_ENV = "BRAND_PROOF_CLEANUP_KEY"
CLEANUP_KEY_RE = re.compile(r"[A-Za-z0-9_-]{32,128}")


def _check_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise TimeoutError("call_deadline")


def _post_worker_json(site_url: str, oidc_token: str, payload: dict[str, Any], timeout_s: float = 30) -> dict[str, Any]:
    url = site_url.rstrip("/") + "/trademark-proof"
    body = json.dumps(payload).encode("utf-8")
    r = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {oidc_token}",
            "X-Brand-Proof-Worker": "1",
            "Content-Type": "application/json",
        },
    )
    # Cleanup only: claims, inputs, uploads and results stay ordinary traffic. Never forwarded on a redirect.
    cleanup_key = os.environ.get(CLEANUP_KEY_ENV, "")
    if payload.get("action") == "maintenance_tick" and CLEANUP_KEY_RE.fullmatch(cleanup_key):
        r.add_unredirected_header("X-Brand-Proof-Lane", cleanup_key)
    end = min(time.monotonic() + timeout_s, getattr(timeout_s, "end", float("inf")))
    raw, _ = _exchange(r, timeout_s, MAX_SUBPROCESS_OUTPUT_BYTES)
    if len(raw) > MAX_SUBPROCESS_OUTPUT_BYTES:
        raise RuntimeError("worker_response_too_large")
    reply = json.loads(raw.decode("utf-8"))
    _check_deadline(end)
    return reply


def _fetch_worker_binary(
    site_url: str,
    oidc_token: str,
    proof_id: str,
    lease_token: str,
    file_role: str,
    expected_sha256: str,
    timeout_s: float = 30,
) -> bytes:
    """Stream one version-bound PDF binary from Pages and verify its SHA-256 locally (F01)."""
    url = site_url.rstrip("/") + "/trademark-proof"
    body = json.dumps({
        "action": "fetch_lease_input",
        "proof_id": proof_id,
        "lease_token": lease_token,
        "file_role": file_role,
    }).encode("utf-8")
    r = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {oidc_token}",
            "X-Brand-Proof-Worker": "1",
            "Content-Type": "application/json",
        },
    )
    data, headers = _exchange(r, timeout_s, MAX_PDF_BYTES)
    hdr_sha = headers.get("x-proof-sha256", "").strip().lower()
    if len(data) > MAX_PDF_BYTES:
        raise RuntimeError("binary_too_large")
    actual_sha = sha256_hex(data)
    if expected_sha256 and actual_sha != expected_sha256.lower():
        raise RuntimeError("binary_digest_mismatch")
    if hdr_sha and actual_sha != hdr_sha:
        raise RuntimeError("binary_header_digest_mismatch")
    return data


def _upload_worker_binary(
    site_url: str,
    oidc_token: str,
    proof_id: str,
    lease_token: str,
    pdf_bytes: bytes,
    receipt_sha256: str,
    timeout_s: float = 30,
    prepared: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Stream generated base authorization letter PDF directly to Pages (zero base64 JSON; F01). `prepared` is the
    stage-one result sent ahead of the PDF (metadata length, UTF-8 JSON, PDF), so a lost reply can be resumed."""
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise RuntimeError("binary_too_large")
    body, content_type = pdf_bytes, "application/pdf"
    if prepared is not None:
        metadata = json.dumps(prepared).encode("utf-8")
        if len(metadata) > PREPARED_METADATA_BYTES:
            raise RuntimeError("metadata_too_large")
        body, content_type = len(metadata).to_bytes(4, "big") + metadata + pdf_bytes, PREPARED_CONTENT_TYPE
    url = site_url.rstrip("/") + "/trademark-proof"
    r = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {oidc_token}",
            "X-Brand-Proof-Worker": "1",
            "X-Proof-Action": "upload_base_letter",
            "X-Proof-Id": proof_id,
            "X-Proof-Lease-Token": lease_token,
            "X-Proof-Sha256": sha256_hex(pdf_bytes),
            "X-Proof-Receipt-Sha256": receipt_sha256,
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
        },
    )
    end = time.monotonic() + timeout_s
    raw, _ = _exchange(r, timeout_s, 65536)
    if len(raw) > 65536:
        raise RuntimeError("worker_response_too_large")
    reply = json.loads(raw.decode("utf-8"))
    _check_deadline(end)
    return reply


class _Unsettled(Exception):
    """A result may already be written: the lease is left to the server, which recovers it from what was saved."""


class _Infrastructure(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _time_left(deadline: float, ceiling: float = CALL_TIMEOUT_SECONDS) -> float:
    remaining = deadline - time.monotonic()
    if remaining < 1:
        raise TimeoutError("deadline")
    return _Timeout(min(ceiling, remaining), deadline)


def _send_write(send: Any, deadline: float) -> Any:
    """Sends a write, and once more unchanged if the reply is lost: the server answers a repeat with the saved result.
    A refusal of the first send (HTTP 4xx) is raised as it is, because then nothing was written."""
    timeout_s = _time_left(deadline)
    try:
        return send(timeout_s)
    except urllib.error.HTTPError as err:
        if err.code < 500:
            raise
    except Exception:
        pass
    try:
        return send(_time_left(deadline))
    except Exception as err:
        raise _Unsettled() from err


def _release_confirmed(reply: Any, proof_id: str, reason: str) -> bool:
    count = reply.get("retry_count") if isinstance(reply, dict) else None
    if reason == "brand_reader_unavailable":
        # Put off without charging the applicant a retry: the count stays what earlier charges made it.
        return (type(count) is int and 0 <= count <= 2 and reply.get("success") is True
                and reply.get("proof_id") == proof_id and reply.get("deferred") is True
                and reply.get("exhausted") is False)
    return (type(count) is int and 1 <= count <= 3 and reply.get("success") is True
            and reply.get("proof_id") == proof_id and reply.get("exhausted") is (count == 3))


def _upload_confirmed(reply: Any, proof_id: str, digest: str) -> bool:
    """The reply names this check and the digest of the bytes that were sent."""
    return (isinstance(reply, dict) and reply.get("success") is True and reply.get("proof_id") == proof_id
            and reply.get("base_pdf_sha256") == digest
            and all(isinstance(reply.get(name), str) and reply[name] for name in ("base_file_id", "object_version")))


def _is_run_cutoff(value: Any) -> bool:
    """A scheduled tick in stored UTC: a real time at minute 19 or 49."""
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:(19|49):00", value):
        return False
    try:
        dt.datetime.strptime(value, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return False
    return True


def _maintenance_answer(reply: Any) -> dict[str, Any] | None:
    """The route's maintenance answer with every member of its exact type, otherwise None."""
    if not isinstance(reply, dict) or "reconcile_error" not in reply:
        return None
    if any(type(reply.get(name)) is not bool for name in ("success", "accounting_failed", "has_more")):
        return None
    if any(type(reply.get(name)) is not int or reply[name] < 0 for name in MAINTENANCE_COUNTS):
        return None
    if reply["success"] and not _is_run_cutoff(reply.get("run_cutoff")):
        return None
    return reply


def _release_lease(site_url: str, oidc: str, lease: dict[str, Any], reason: str, deadline: float) -> bool:
    """Gives a lease back after a failure that wrote nothing. A lost acknowledgment is asked for once more, unchanged.
    False when the release is refused or stays unconfirmed: the run then claims nothing more."""
    payload = {
        "action": "release_lease_retry",
        "proof_id": lease["proof_id"],
        "lease_token": lease["lease_token"],
        "reason_code": reason,
    }
    for _ in range(2):
        try:
            reply = _post_worker_json(site_url, oidc, payload, timeout_s=_time_left(deadline))
        except urllib.error.HTTPError as err:
            if err.code < 500:
                return False
            continue
        except Exception:
            continue
        if _release_confirmed(reply, lease["proof_id"], reason):
            return True
    return False


def _confirmed(reply: Any, proof_id: str, operation_id: Any, stage: str, outcome: str) -> bool:
    """Only an answer about this very decision counts."""
    return (isinstance(reply, dict) and reply.get("success") is True and isinstance(operation_id, str)
            and reply.get("proof_id") == proof_id and reply.get("operation_id") == operation_id
            and reply.get("stage") == stage and reply.get("outcome") == outcome
            and type(reply.get("replayed")) is bool)


def _work_lease(site_url: str, oidc: str, lease: dict[str, Any], work_deadline: float, settle_deadline: float) -> str:
    """Checks one leased item and returns the count it belongs to: "passed" or "unverified"."""
    proof_id, lease_token, stage = lease["proof_id"], lease["lease_token"], lease["stage"]

    inp = _post_worker_json(site_url, oidc, {
        "action": "fetch_lease_input",
        "proof_id": proof_id,
        "lease_token": lease_token,
    }, timeout_s=_time_left(work_deadline))
    if not isinstance(inp, dict) or inp.get("success") is not True:
        raise RuntimeError("lease_input_refused")

    def fetch(role: str, digest: Any) -> bytes:
        return _fetch_worker_binary(site_url, oidc, proof_id, lease_token, role, str(digest or ""),
                                    timeout_s=_time_left(work_deadline))

    def parse(request: dict[str, Any], default_reason: str) -> tuple[dict[str, Any], str | None]:
        """The verdict, with the reason when it refuses the document. A parser failure is never a refusal (F01)."""
        # Time to stop the parser is set aside before it starts.
        useful = int(_time_left(work_deadline - PARSER_SHUTDOWN_SECONDS, MAX_SUBPROCESS_SECONDS))
        end = min(time.monotonic() + useful, work_deadline - PARSER_SHUTDOWN_SECONDS)
        ver = run_isolated_verification(request, timeout_s=useful, end=end, hard_end=end + PARSER_SHUTDOWN_SECONDS)
        if ver.get("ok"):
            return ver, None
        reason = str(ver.get("reason_code") or default_reason)
        if ver.get("error_kind") != "document" or reason in INFRA_ERROR_CODES:
            raise _Infrastructure(reason if reason in INFRA_ERROR_CODES else "verifier_subprocess_failed")
        return ver, reason

    def submit(result: dict[str, Any]) -> None:
        payload = {
            "action": "submit_lease_result",
            "proof_id": proof_id,
            "lease_token": lease_token,
            "stage": stage,
            **result,
            "operation_id": inp.get("operation_id"),
        }
        try:
            reply = _send_write(lambda t: _post_worker_json(site_url, oidc, payload, timeout_s=t), settle_deadline)
        except Exception as err:
            raise _Unsettled() from err
        outcome = "unverified" if not result["ok"] else ("awaiting_signature" if stage == "certificate_check" else "granted")
        if not _confirmed(reply, proof_id, payload["operation_id"], stage, outcome):
            raise _Unsettled()

    # What an earlier lease already prepared is submitted as it is, or was closed by the server: no new challenge.
    if stage == "certificate_check" and inp.get("action") == "closed":
        if not _confirmed(inp, proof_id, inp.get("operation_id"), stage, "unverified"):
            raise _Unsettled()
        return "unverified"
    if stage == "certificate_check" and inp.get("action") == "resume":
        saved = inp.get("resume")
        if not isinstance(saved, dict):
            raise RuntimeError("lease_input_refused")
        submit({"ok": True, **{name: saved[name] for name in (*PREPARED_MEMBERS, "base_file_id") if name in saved}})
        return "passed"

    # Work of any other stage, evidence mode or profile is not this verifier's to decide.
    if stage != "certificate_check" and (stage != "letter_check" or inp.get("evidence_mode") != policy.EVIDENCE_MODE
                                         or inp.get("letter_profile") != policy.LETTER_PROFILE):
        raise RuntimeError("unsupported_lease")

    # New work needs the whole version set the server stored for this check, and the same one for its letter, before
    # any document is fetched or a reader is called.
    stated = _stated_versions(inp)
    try:
        versions = policy.require_versions(stated)
        if (stage == "certificate_check"
                and policy.require_versions(_stated_versions(inp.get("letter_template"))) != versions):
            raise ProofError("verifier_trust_config_invalid")
    except ProofError as err:
        raise _Infrastructure(err.code) from err

    if stage == "certificate_check":
        cert_bytes = fetch("certificate", inp.get("certificate_sha256"))
        nonce = secrets.token_hex(32)
        request = {
            "certificate_b64": base64.b64encode(cert_bytes).decode("ascii"),
            "pinned_fingerprints": inp.get("pinned_fingerprints"),
            "allow_test_pins": False,
            "listing": inp.get("listing"),
            "claimed": inp.get("claimed"),
            "purpose": inp.get("purpose", "badge"),
            "now_iso": inp.get("now_iso"),
            "policy": stated,
        }

        def ask(call: urllib.request.Request, cap: int) -> bytes:
            return _exchange(call, _time_left(work_deadline - ISSUE_RESERVE_SECONDS), cap)[0]

        # Isolated reading, then the two readers with the picture alone, then the isolated letter.
        ver, refusal = parse({"op": "read_certificate", **request}, "certificate_invalid")
        if not refusal:
            readings = brand_proof_reader.read_picture(base64.b64decode(ver["picture_png_b64"]), ask)
            ver, refusal = parse({
                "op": "verify_certificate",
                **request,
                "readings": readings,
                "letter_payload": {**inp.get("letter_template", {}), "nonce": nonce},
            }, "certificate_invalid")
        if refusal:
            submit({"ok": False, "reason_code": refusal})
            return "unverified"
        base_pdf_bytes = base64.b64decode(ver["base_pdf_b64"])
        result = {
            "certificate_sha256": ver["certificate_sha256"],
            "fields": ver["fields"],
            "challenge_hash": sha256_hex(nonce.encode("utf-8")),
            "base_pdf_sha256": ver["base_pdf_sha256"],
            "statement_digest": ver["statement_digest"],
            "signing_time_untrusted": ver.get("signing_time_untrusted"),
            "signer_fingerprint_sha256": ver.get("signer_fingerprint_sha256"),
            "digest_alg": ver.get("digest_alg"),
            "holder_kind": ver.get("holder_kind"),
        }
        prepared = {**result, "operation_id": inp.get("operation_id")}
        # The same bytes, result and receipt are sent again after a lost reply: one letter and one nonce per check.
        up = _send_write(lambda t: _upload_worker_binary(
            site_url, oidc, proof_id, lease_token, base_pdf_bytes, ver["receipt_sha256"], timeout_s=t,
            prepared=prepared), work_deadline)
        if not _upload_confirmed(up, proof_id, sha256_hex(base_pdf_bytes)):
            raise _Unsettled()
        submit({"ok": True, **result, "base_file_id": up["base_file_id"]})
        return "passed"

    base_bytes = fetch("base_letter", inp.get("base_pdf_sha256"))
    signed_bytes = fetch("signed_letter", inp.get("signed_letter_sha256"))
    ver, refusal = parse({
        "op": "verify_letter",
        "signed_letter_b64": base64.b64encode(signed_bytes).decode("ascii"),
        "base_pdf_b64": base64.b64encode(base_bytes).decode("ascii"),
        "expected_holder_name": inp.get("expected_holder_name", ""),
        "holder_kind": inp.get("holder_kind", ""),
        "issued_at": inp.get("issued_at"),
        "deadline_at": inp.get("deadline_at"),
        "now_iso": inp.get("now_iso"),
        "policy": stated,
    }, "letter_unverified")
    if refusal:
        submit({"ok": False, "reason_code": refusal})
        return "unverified"
    submit({
        "ok": True,
        "evidence_mode": ver["evidence_mode"],
        "letter_profile": ver["letter_profile"],
        "linkage_method": ver["linkage_method"],
        "holder_kind": ver["holder_kind"],
        "name_match": ver["name_match"],
        "coverage": ver["coverage"],
        "snapshot_digest": inp.get("snapshot_digest"),
        "certificate_sha256": inp.get("certificate_sha256"),
        "base_pdf_sha256": ver["base_pdf_sha256"],
        "signed_letter_sha256": ver["signed_letter_sha256"],
        "statement_digest": inp.get("statement_digest"),
        "challenge_hash": inp.get("challenge_hash"),
        "signer_fingerprint": ver["signer_fingerprint"],
        "hash_alg": ver["hash_alg"],
        "evidence_valid_until": ver["evidence_valid_until"],
        "timestamp_status": ver["timestamp_status"],
    })
    return "passed"


def run_worker_cycle(site_url: str, audience: str, max_items: int = 2) -> dict[str, int]:
    """Scheduled worker cycle. Outputs ONLY aggregate integer counts."""
    counts = {
        "claimed": 0,
        "passed": 0,
        "unverified": 0,
        "errors": 0,
        "maintenance_ran": 0,
        "expired_grants": 0,
        "deleted_files": 0,
        "purged_summaries": 0,
    }
    try:
        _run_cycle(counts, site_url, audience, max_items)
    except ShutdownUnconfirmed:
        # Outstanding work is left to the server's recovery; this run sends nothing more.
        counts["errors"] += 1
    return counts


def _run_cycle(counts: dict[str, int], site_url: str, audience: str, max_items: int) -> None:
    # One deadline for the whole run, started before the identity lookup.
    job_deadline = time.monotonic() + JOB_DEADLINE_SECONDS
    if job_deadline - time.monotonic() < 1:
        counts["errors"] += 1
        return
    oidc = _fetch_github_oidc_token(audience)
    # A malformed cleanup key is never sent; the run reports it and cleanup still runs.
    cleanup_key = os.environ.get(CLEANUP_KEY_ENV, "")
    if cleanup_key and not CLEANUP_KEY_RE.fullmatch(cleanup_key):
        counts["errors"] += 1

    # Always run bounded maintenance even when intake is disabled.
    try:
        maint = _maintenance_answer(_post_worker_json(
            site_url, oidc, {"action": "maintenance_tick"}, timeout_s=_time_left(job_deadline)))
        if maint is None:
            counts["errors"] += 1
        else:
            for name in ("expired_grants", "deleted_files", "purged_summaries"):
                counts[name] = maint[name]
            counts["errors"] += maint["failed_deletes"]
            # Cleanup that is not complete stays due for the next run; this one claims nothing.
            if (not maint["success"] or maint["failed_deletes"] or maint["accounting_failed"]
                    or maint["reconcile_error"] is not None):
                counts["errors"] = max(counts["errors"], 1)
            elif not maint["has_more"]:
                run_cutoff = maint["run_cutoff"]
                # Set last: only a complete successful run makes this one ready. A full page waits for the next run.
                counts["maintenance_ran"] = 1
    except Exception:
        counts["errors"] += 1
    # No new work after a failed or unfinished run of maintenance: crashed checks may still be unsettled.
    if counts["maintenance_ran"] != 1:
        return

    # F01: production workers never claim or retrieve documents unless parser confinement is proven.
    if _parser_isolation_problem(production=True) is not None:
        counts["errors"] += 1
        return

    needed = MIN_WORK_SECONDS
    for _ in range(max(0, min(max_items, 4))):
        # The assignment's end is fixed before the claim (the lease starts no earlier than this). Nothing is claimed
        # without useful time before the reserve that settles it, or when another check as long as the last one, with
        # its process starts, would no longer fit.
        started = time.monotonic()
        deadline = min(job_deadline, started + ASSIGNMENT_SECONDS)
        work_deadline = deadline - SETTLEMENT_RESERVE_SECONDS
        if work_deadline - started < needed:
            break
        try:
            claim = _post_worker_json(site_url, oidc, {"action": "claim_lease", "worker_id": "gh-actions-pyhanko",
                                                       "run_cutoff": run_cutoff},
                                      timeout_s=_time_left(work_deadline))
        except Exception:
            counts["errors"] += 1
            break
        if not isinstance(claim, dict) or claim.get("success") is not True:
            counts["errors"] += 1
            break
        if not claim.get("leased"):
            break
        lease = claim.get("lease")
        if not isinstance(lease, dict) or not all(isinstance(lease.get(k), str) for k in ("proof_id", "lease_token", "stage")):
            counts["errors"] += 1
            break
        counts["claimed"] += 1
        try:
            counts[_work_lease(site_url, oidc, lease, work_deadline, deadline)] += 1
        except _Unsettled:
            # An unconfirmed write: the server recovers it, and this run claims no more.
            counts["errors"] += 1
            break
        except _Infrastructure as err:
            # NEVER recorded as the applicant's failure: give the lease back for a bounded retry (F01).
            counts["errors"] += 1
            if not _release_lease(site_url, oidc, lease, err.reason, deadline):
                break
        except Exception as err:
            counts["errors"] += 1
            if not _release_lease(site_url, oidc, lease,
                                  "timeout" if isinstance(err, TimeoutError) else "verifier_error", deadline):
                break
        needed = max(MIN_WORK_SECONDS, time.monotonic() - started)


def main() -> int:
    parser = argparse.ArgumentParser(description="Franchisee.id pyHanko brand proof verifier")
    parser.add_argument("--mode", choices=["worker", "offline-json", "isolated-child"], required=True)
    parser.add_argument("--req", help="Input JSON path for offline-json/isolated-child")
    parser.add_argument("--out", help="Output JSON path for offline-json/isolated-child")
    parser.add_argument("--site-url", default="https://franchisee.id")
    parser.add_argument("--audience", default="https://franchisee.id/trademark-proof")
    parser.add_argument("--max-items", type=int, default=2)
    args = parser.parse_args()

    if args.mode == "isolated-child":
        exit_code = 3
        try:
            with open(args.req, "r", encoding="utf-8") as fh:
                req = json.load(fh)
            res = _handle_isolated_request(req)
            exit_code = 0 if res.get("ok") is True else 3
        except ProofError as err:
            res = refusal_result(err.code)
            exit_code = 2 if res["error_kind"] == "document" else 3
        except Exception:
            res = _infra_failure("verifier_error")
            exit_code = 3
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(res, fh)
        return exit_code

    if args.mode == "offline-json":
        with open(args.req, "r", encoding="utf-8") as fh:
            req = json.load(fh)
        res = run_isolated_verification(req)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as fh:
                json.dump(res, fh)
        else:
            sys.stdout.write(json.dumps(res) + "\n")
        return 0 if res.get("ok") else 1

    # worker mode: strictly emit aggregate counts only and exit nonzero on any error (F01)!
    try:
        summary = run_worker_cycle(args.site_url, args.audience, max_items=args.max_items)
        sys.stdout.write(json.dumps(summary) + "\n")
        return 0 if int(summary.get("errors", 0)) == 0 else 1
    except Exception:
        sys.stdout.write(json.dumps({"ok": False, "error": "worker_cycle_failed"}) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
