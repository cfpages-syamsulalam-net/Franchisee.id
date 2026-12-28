#!/usr/bin/env python3
"""Part 2b isolated pyHanko verifier for Franchisee.id.

Runs both stages (DJKI certificate check + Indonesian base authorization letter
generation, and signed authorization letter verification) using pyHanko 0.38.2.
Never holds R2 or D1 credentials. Logs ONLY aggregate counts — never documents,
names, IDs, URLs, provider errors, or stack traces.
"""

from __future__ import annotations

import argparse
import asyncio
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
import time
import unicodedata
import urllib.error
import urllib.request
import zlib
try:
    import resource
except ImportError:  # Windows
    resource = None  # type: ignore[assignment]
from dataclasses import dataclass
from typing import Any
from zoneinfo import ZoneInfo

from asn1crypto import cms, core, crl as asn1_crl, x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from pyhanko.pdf_utils import generic, writer
from pyhanko.pdf_utils.content import RawContent
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import SignatureCoverageLevel, validate_pdf_signature
from pyhanko_certvalidator import CertificateValidator, ValidationContext

VERIFIER_VERSION = "pyhanko-0.38.2-v1"
TEMPLATE_VERSION = "bp-letter-1.0"
WORDING_VERSION = "bp-id-2026-12-27-v1"
FIELD_MAP_VERSION = "djki-jasper-2p-v1"

# Verified SHA-256 fingerprint of the real DJKI signer leaf DER
# (jobs/part2-proof/real/certificate-facts.md).
PINNED_DJKI_LEAF_SHA256 = (
    "9b660792587e80492df247d84c71c743a7c442c3aca6e5486455249d8db6e557"
)

# Private OIDs used for independently attested holder/company assertions (synthetic / O2).
OID_HOLDER_ID_ASSERTION = "1.3.6.1.4.1.59999.1.1"
OID_COMPANY_AUTH_ASSERTION = "1.3.6.1.4.1.59999.1.2"
OID_PROVIDER_ROLE_ASSERTION = "1.3.6.1.4.1.59999.1.3"

MAX_PDF_BYTES = 5 * 1024 * 1024  # 5 MiB
MAX_PDF_OBJECTS = 2000
MAX_PDF_DEPTH = 32
MAX_DECODED_BYTES = 16 * 1024 * 1024  # 16 MiB
MAX_CERT_PAGES = 2
MAX_LETTER_PAGES = 1
MAX_SUBPROCESS_SECONDS = 30
MAX_SUBPROCESS_OUTPUT_BYTES = 8 * 1024 * 1024  # 8 MiB (accommodates base64 1-page PDF + JSON for offline-json)
MAX_SUBPROCESS_MEMORY_BYTES = 512 * 1024 * 1024  # 512 MiB POSIX RLIMIT_AS
MAX_LETTER_LINE_LEN = 92
MAX_LETTER_LINES = 52
JAKARTA_TZ = ZoneInfo("Asia/Jakarta")

ALLOWED_STRONG_HASHES = frozenset({"sha256", "sha384", "sha512"})
INFRA_ERROR_CODES = frozenset({
    "timeout",
    "verifier_subprocess_failed",
    "verifier_output_too_large",
    "verifier_error",
    "verifier_rlimit_failed",
    "verifier_malformed_output",
    "unknown_verifier_op",
})
ALLOWED_LICENSE_TERRITORIES = frozenset({
    "indonesia",
    "seluruh indonesia",
    "republik indonesia",
    "id",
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
COMPANY_PREFIX_RE = re.compile(
    r"^(PT|CV|UD|FIRMA|YAYASAN|KOPERASI|PERUM|PERSERO)\b|\b(TBK|PT|CV)\.?$",
    re.IGNORECASE,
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

class ProofError(Exception):
    """Typed verification failure carrying only a bounded reason code."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(code)
        self.code = code
        self.message = message or code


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
    cms_der = _slice_strict_der_prefix_zero_padded(raw_contents)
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


def _slice_strict_der_prefix_zero_padded(raw_contents: bytes) -> bytes:
    if len(raw_contents) < 2 or raw_contents[0] != 0x30:
        raise ProofError("pdf_contents_bad_der")
    b1 = raw_contents[1]
    if b1 & 0x80 == 0:
        hdr_len = 2
        content_len = b1
    else:
        num_len_bytes = b1 & 0x7F
        if num_len_bytes == 0 or num_len_bytes > 4 or 2 + num_len_bytes > len(raw_contents):
            raise ProofError("pdf_contents_bad_der")
        hdr_len = 2 + num_len_bytes
        content_len = int.from_bytes(raw_contents[2:hdr_len], "big")
    der_end = hdr_len + content_len
    if der_end > len(raw_contents):
        raise ProofError("pdf_contents_bad_der")
    trailing = raw_contents[der_end:]
    if any(byte != 0 for byte in trailing):
        raise ProofError("pdf_contents_bad_padding")
    return raw_contents[:der_end]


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


def _decode_pdf_stream_bounded(stream_obj: generic.StreamObject, remaining_budget: int) -> bytes:
    """Decode a supported PDF stream at most once, enforcing a cumulative byte limit."""
    if remaining_budget <= 0:
        raise ProofError("pdf_decoded_limit_exceeded")
    filt = stream_obj.get("/Filter")
    if isinstance(filt, generic.ArrayObject):
        raise ProofError("pdf_unsupported_filter")
    if filt is not None and str(filt) != "/FlateDecode":
        raise ProofError("pdf_unsupported_filter")
    if stream_obj.get("/DecodeParms") is not None:
        raise ProofError("pdf_unsupported_filter")
    # pyHanko exposes already-decoded bytes via `_data` when a StreamObject was compressed
    # in memory via `.compress()`, while reader-loaded streams keep `_data = None` and
    # raw compressed bytes in `encoded_data`. Never double-inflate!
    if getattr(stream_obj, "_data", None) is not None:
        decoded = bytes(stream_obj._data)
        if len(decoded) > remaining_budget:
            raise ProofError("pdf_decoded_limit_exceeded")
        return decoded
    raw_enc = bytes(stream_obj.encoded_data)
    if filt is None:
        if len(raw_enc) > remaining_budget:
            raise ProofError("pdf_decoded_limit_exceeded")
        return raw_enc
    try:
        decomp = zlib.decompressobj()
        out = decomp.decompress(raw_enc, remaining_budget + 1)
        if len(out) > remaining_budget or decomp.unconsumed_tail:
            raise ProofError("pdf_decoded_limit_exceeded")
        tail = decomp.flush(max(0, remaining_budget + 1 - len(out)))
        if len(out) + len(tail) > remaining_budget or not decomp.eof:
            raise ProofError("pdf_decoded_limit_exceeded")
        return out + tail
    except zlib.error as exc:
        raise ProofError("pdf_malformed") from exc


def _unescape_pdf_string(raw: str) -> str:
    out: list[str] = []
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            mapping = {"n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f", "(": "(", ")": ")", "\\": "\\"}
            if nxt in mapping:
                out.append(mapping[nxt])
                i += 2
                continue
            if nxt in "01234567":
                oct_digits = nxt
                j = i + 2
                while j < n and len(oct_digits) < 3 and raw[j] in "01234567":
                    oct_digits += raw[j]
                    j += 1
                out.append(chr(int(oct_digits, 8)))
                i = j
                continue
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


@dataclass
class PositionedText:
    page: int
    x: float
    y: float
    text: str
    font_size: float
    render_mode: int


def _validate_page_fonts(page_obj: generic.DictionaryObject) -> dict[str, str]:
    resources = page_obj.get("/Resources")
    if resources is None:
        return {}
    resources = resources.get_object() if hasattr(resources, "get_object") else resources
    if not isinstance(resources, generic.DictionaryObject):
        raise ProofError("pdf_malformed")
    fonts_raw = resources.get("/Font")
    if fonts_raw is None:
        return {}
    fonts = fonts_raw.get_object() if hasattr(fonts_raw, "get_object") else fonts_raw
    if not isinstance(fonts, generic.DictionaryObject):
        raise ProofError("pdf_malformed")
    allowed_fonts: dict[str, str] = {}
    for fname, fref in fonts.items():
        fdict = fref.get_object() if hasattr(fref, "get_object") else fref
        if not isinstance(fdict, generic.DictionaryObject):
            raise ProofError("pdf_unsupported_font")
        subtype = str(fdict.get("/Subtype", ""))
        if subtype not in ("/Type1", "/TrueType"):
            raise ProofError("pdf_unsupported_font")
        if fdict.get("/BaseFont") is None:
            raise ProofError("pdf_unsupported_font")
        if fdict.get("/ToUnicode") is not None:
            raise ProofError("pdf_unsupported_font")
        enc = fdict.get("/Encoding")
        if enc is not None:
            if isinstance(enc, generic.NameObject):
                if str(enc) not in ("/WinAnsiEncoding", "/StandardEncoding", "/MacRomanEncoding"):
                    raise ProofError("pdf_unsupported_font")
            else:
                # Reject custom /Encoding dicts with /Differences glyph remapping (F05).
                raise ProofError("pdf_unsupported_font")
        allowed_fonts[str(fname)] = subtype
    return allowed_fonts


def _mat_mul(m1: tuple[float, float, float, float, float, float], m2: tuple[float, float, float, float, float, float]) -> tuple[float, float, float, float, float, float]:
    """Multiply two PDF 2D affine matrices [a b c d e f] (row-vector convention: p' = p * m1 * m2)."""
    a1, b1, c1, d1, e1, f1 = m1
    a2, b2, c2, d2, e2, f2 = m2
    return (
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        e1 * a2 + f1 * c2 + e2,
        e1 * b2 + f1 * d2 + f2,
    )


def _extract_positioned_text_from_page(
    page_obj: generic.DictionaryObject,
    page_num: int,
    remaining_budget: list[int] | None = None,
) -> list[PositionedText]:
    rotate = page_obj.get("/Rotate")
    if rotate is not None:
        try:
            if int(rotate) % 360 != 0:
                raise ProofError("pdf_ambiguous_transform")
        except (TypeError, ValueError) as exc:
            raise ProofError("pdf_ambiguous_transform") from exc
    media_box = page_obj.get("/CropBox") or page_obj.get("/MediaBox") or [0, 0, 595, 842]
    mb = [float(v) for v in media_box]
    min_x, min_y, max_x, max_y = min(mb[0], mb[2]), min(mb[1], mb[3]), max(mb[0], mb[2]), max(mb[1], mb[3])
    allowed_fonts = _validate_page_fonts(page_obj)
    if remaining_budget is None:
        remaining_budget = [MAX_DECODED_BYTES]

    contents = page_obj.get("/Contents")
    if contents is None:
        return []
    contents = contents.get_object() if hasattr(contents, "get_object") else contents
    streams: list[bytes] = []
    if isinstance(contents, generic.StreamObject):
        chunk = _decode_pdf_stream_bounded(contents, remaining_budget[0])
        remaining_budget[0] -= len(chunk)
        streams.append(chunk)
    elif isinstance(contents, generic.ArrayObject):
        for item in contents:
            so = item.get_object() if hasattr(item, "get_object") else item
            if isinstance(so, generic.StreamObject):
                chunk = _decode_pdf_stream_bounded(so, remaining_budget[0])
                remaining_budget[0] -= len(chunk)
                streams.append(chunk)
    else:
        raise ProofError("pdf_malformed")

    content_text = b"\n".join(streams).decode("latin-1")
    results: list[PositionedText] = []
    in_bt = False
    ctm: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    gstate_stack: list[tuple[tuple[float, float, float, float, float, float], float, int, float]] = []
    tm: tuple[float, float, float, float, float, float] = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    font_size = 10.0
    render_mode = 0
    leading = 12.0
    active_font = ""

    def _rendered_pos() -> tuple[float, float, float]:
        trm = _mat_mul(tm, ctm)
        if abs(trm[1]) > 1e-4 or abs(trm[2]) > 1e-4 or trm[0] <= 0 or trm[3] <= 0:
            raise ProofError("pdf_ambiguous_transform")
        return trm[4], trm[5], font_size * trm[3]

    # Parse graphics/text operators deterministically line-by-line / token-aware
    token_re = re.compile(
        r"\((?:\\.|[^\\)])*\)|\[(?:[^\[\]]|\((?:\\.|[^\\)])*\))*\]|[-+]?\d*\.?\d+|/[A-Za-z0-9_+#.-]+|[A-Za-z*'\"]+"
    )
    stack: list[str] = []
    for m in token_re.finditer(content_text):
        tok = m.group(0)
        if tok == "q":
            if len(gstate_stack) >= MAX_PDF_DEPTH:
                raise ProofError("pdf_too_deep")
            gstate_stack.append((ctm, font_size, render_mode, leading))
            stack.clear()
        elif tok == "Q":
            if not gstate_stack:
                raise ProofError("pdf_malformed")
            ctm, font_size, render_mode, leading = gstate_stack.pop()
            stack.clear()
        elif tok == "BT":
            in_bt = True
            tm = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
            stack.clear()
        elif tok == "ET":
            in_bt = False
            stack.clear()
        elif tok == "cm" and len(stack) >= 6:
            try:
                cm_mat = (
                    float(stack[-6]), float(stack[-5]), float(stack[-4]),
                    float(stack[-3]), float(stack[-2]), float(stack[-1]),
                )
                if abs(cm_mat[1]) > 1e-4 or abs(cm_mat[2]) > 1e-4 or cm_mat[0] <= 0 or cm_mat[3] <= 0:
                    raise ProofError("pdf_ambiguous_transform")
                # Apply transform into active CTM instead of discarding it (F05)!
                ctm = _mat_mul(cm_mat, ctm)
            except ValueError:
                raise ProofError("pdf_malformed")
            stack.clear()
        elif tok == "Tf" and in_bt and len(stack) >= 2:
            active_font = stack[-2]
            if allowed_fonts and active_font not in allowed_fonts:
                raise ProofError("pdf_unsupported_font")
            try:
                font_size = float(stack[-1])
            except ValueError:
                pass
            stack.clear()
        elif tok == "Tr" and in_bt and len(stack) >= 1:
            try:
                render_mode = int(float(stack[-1]))
            except ValueError:
                pass
            stack.clear()
        elif tok == "TL" and in_bt and len(stack) >= 1:
            try:
                leading = float(stack[-1])
            except ValueError:
                pass
            stack.clear()
        elif tok == "Tm" and in_bt and len(stack) >= 6:
            try:
                tm_mat = (
                    float(stack[-6]), float(stack[-5]), float(stack[-4]),
                    float(stack[-3]), float(stack[-2]), float(stack[-1]),
                )
                if abs(tm_mat[1]) > 1e-4 or abs(tm_mat[2]) > 1e-4 or tm_mat[0] <= 0 or tm_mat[3] <= 0:
                    raise ProofError("pdf_ambiguous_transform")
                tm = tm_mat
            except ValueError:
                raise ProofError("pdf_malformed")
            stack.clear()
        elif tok == "Td" and in_bt and len(stack) >= 2:
            try:
                dx, dy = float(stack[-2]), float(stack[-1])
                tm = _mat_mul((1.0, 0.0, 0.0, 1.0, dx, dy), tm)
            except ValueError:
                pass
            stack.clear()
        elif tok == "TD" and in_bt and len(stack) >= 2:
            try:
                dx, dy = float(stack[-2]), float(stack[-1])
                leading = -dy
                tm = _mat_mul((1.0, 0.0, 0.0, 1.0, dx, dy), tm)
            except ValueError:
                pass
            stack.clear()
        elif tok == "T*" and in_bt:
            tm = _mat_mul((1.0, 0.0, 0.0, 1.0, 0.0, -leading), tm)
            stack.clear()
        elif tok == "Tj" and in_bt and stack:
            raw = stack[-1]
            if raw.startswith("(") and raw.endswith(")"):
                txt = _unescape_pdf_string(raw[1:-1]).strip()
                if txt:
                    px, py, eff_size = _rendered_pos()
                    if render_mode == 3 or eff_size <= 0:
                        raise ProofError("pdf_hidden_text")
                    if px < min_x - 2 or px > max_x + 2 or py < min_y - 2 or py > max_y + 2:
                        raise ProofError("pdf_clipped_text")
                    results.append(PositionedText(page_num, px, py, txt, eff_size, render_mode))
            stack.clear()
        elif tok == "TJ" and in_bt and stack:
            arr_raw = stack[-1]
            if arr_raw.startswith("[") and arr_raw.endswith("]"):
                parts = [_unescape_pdf_string(s.group(0)[1:-1]) for s in re.finditer(r"\((?:\\.|[^\\)])*\)", arr_raw)]
                txt = "".join(parts).strip()
                if txt:
                    px, py, eff_size = _rendered_pos()
                    if render_mode == 3 or eff_size <= 0:
                        raise ProofError("pdf_hidden_text")
                    if px < min_x - 2 or px > max_x + 2 or py < min_y - 2 or py > max_y + 2:
                        raise ProofError("pdf_clipped_text")
                    results.append(PositionedText(page_num, px, py, txt, eff_size, render_mode))
            stack.clear()
        else:
            stack.append(tok)
            if len(stack) > 64:
                stack = stack[-64:]
    if gstate_stack:
        raise ProofError("pdf_malformed")
    return results


def _reject_overlapping_text(items: list[PositionedText]) -> None:
    seen: list[PositionedText] = []
    for item in items:
        for prev in seen:
            if prev.page == item.page and abs(prev.x - item.x) < 12 and abs(prev.y - item.y) < 4:
                raise ProofError("pdf_overlapping_text")
        seen.append(item)


def _extract_djki_fields(items: list[PositionedText], now_dt: dt.datetime) -> dict[str, Any]:
    _reject_overlapping_text(items)
    p1 = [it for it in items if it.page == 1]
    p2 = [it for it in items if it.page == 2]

    # Check heading strictly in top band of page 1
    heading_texts = [it.text for it in p1 if it.y >= 755]
    if not any("KEMENTERIAN HUKUM DAN HAK ASASI MANUSIA" in t.upper() for t in heading_texts):
        raise ProofError("djki_unknown_heading")

    def find_prefixed(rows: list[PositionedText], prefix: str, max_x: float = 380.0) -> str | None:
        matches = [
            it.text[len(prefix):].strip()
            for it in rows
            if it.x < max_x and it.text.lower().startswith(prefix.lower())
        ]
        if len(matches) > 1:
            raise ProofError("djki_ambiguous_field")
        return matches[0] if matches else None

    reg = find_prefixed(p1, "Nomor Registrasi:")
    brand = find_prefixed(p1, "Merek:")
    mark_type = find_prefixed(p1, "Jenis Merek:")
    status = find_prefixed(p1, "Status:")
    start_str = find_prefixed(p1, "Tanggal Dimulai:")
    end_str = find_prefixed(p1, "Tanggal Berakhir:")
    cls_raw = find_prefixed(p2, "Kelas:")
    goods = find_prefixed(p2, "Barang/Jasa:")

    if not reg or not re.fullmatch(r"IDM\d{6,12}", reg, re.IGNORECASE):
        raise ProofError("djki_pending_application")
    if not brand:
        raise ProofError("djki_missing_brand")
    if not mark_type or "kata" not in mark_type.lower() or "logo" in mark_type.lower() or "figur" in mark_type.lower() or "lukis" in mark_type.lower():
        raise ProofError("djki_figurative_mark")
    if not status or status.strip().lower() != "terdaftar":
        raise ProofError("djki_pending_application")
    if not cls_raw or not re.fullmatch(r"\d{1,2}", cls_raw.strip()):
        raise ProofError("djki_invalid_class")
    cls_num = int(cls_raw.strip())
    if cls_num < 1 or cls_num > 45:
        raise ProofError("djki_invalid_class")
    cls_padded = str(cls_num).zfill(2)
    if not goods or not goods.strip():
        raise ProofError("djki_missing_goods")

    # Separate private address column (x >= 380) BEFORE joining wrapped numbered holder rows (180 <= x < 380)
    holder_rows = sorted(
        [it for it in p1 if 180 <= it.x < 380 and 300 <= it.y <= 560],
        key=lambda it: -it.y,
    )
    if not holder_rows:
        raise ProofError("djki_missing_holder")
    # Reject multiple numbered holders (e.g. "2. ...")
    numbered_markers = [it for it in holder_rows if re.match(r"^\d+\.\s*", it.text)]
    if len(numbered_markers) != 1 or not re.match(r"^1\.\s*", holder_rows[0].text):
        raise ProofError("djki_multiple_holders")
    joined_holder = " ".join(re.sub(r"^\d+\.\s*", "", it.text).strip() for it in holder_rows).strip()
    if not joined_holder:
        raise ProofError("djki_missing_holder")

    start_date = parse_iso_date(start_str)
    end_date = parse_iso_date(end_str)
    if start_date is None or end_date is None or end_date <= start_date:
        raise ProofError("djki_invalid_dates")

    jakarta_today = now_dt.astimezone(JAKARTA_TZ).date()
    if jakarta_today < start_date:
        raise ProofError("trademark_not_yet_active")
    exclusive_end_utc = compute_jakarta_exclusive_end_utc(end_str)
    if now_dt >= exclusive_end_utc:
        raise ProofError("trademark_expired")

    return {
        "jurisdiction": "ID",
        "registration_number": reg,
        "registration_canonical": reg.upper(),
        "brand_name": brand.strip(),
        "mark_type": "kata",
        "trademark_class": cls_padded,
        "goods_services": goods.strip(),
        "holder_display_name": joined_holder,
        "protection_start": start_str.strip(),
        "protection_end": end_str.strip(),
        "effective_end_at": exclusive_end_utc.strftime("%Y-%m-%d %H:%M:%S"),
    }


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


def match_listing_to_certificate(
    listing: dict[str, Any],
    cert_fields: dict[str, Any],
    claimed: dict[str, Any],
    purpose: str = "badge",
) -> None:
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
    cert_brand = normalize_name(cert_fields.get("brand_name"))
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
) -> dict[str, Any]:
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
    positioned: list[PositionedText] = []
    remaining_budget = [MAX_DECODED_BYTES]
    for idx, page_obj in enumerate(pages, start=1):
        positioned.extend(_extract_positioned_text_from_page(page_obj, idx, remaining_budget))
    fields = _extract_djki_fields(positioned, now_dt)

    return {
        "ok": True,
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


def _wrap_line(label: str, value: str) -> list[str]:
    full = f"{label}: {value}"
    lines: list[str] = []
    indent_prefix = "  "
    while len(full) > MAX_LETTER_LINE_LEN:
        min_cut = len(indent_prefix) if lines else 1
        cut = full.rfind(" ", min_cut, MAX_LETTER_LINE_LEN)
        if cut < min_cut:
            raise ProofError("letter_content_overflow")
        lines.append(full[:cut])
        if len(lines) > MAX_LETTER_LINES:
            raise ProofError("letter_content_overflow")
        full = indent_prefix + full[cut + 1:]
    lines.append(full)
    return lines


def generate_authorization_letter_pdf(payload: dict[str, Any]) -> dict[str, Any]:
    purpose = payload.get("purpose", "badge")
    grant_type = payload.get("grant_type", "owner")
    lines: list[str] = []
    lines.append("SURAT OTORISASI PENGGUNAAN MEREK - FRANCHISEE.ID")
    lines.append(f"Versi Teks: {payload.get('wording_version', WORDING_VERSION)} | Versi Kebijakan: {payload.get('policy_version', 'unqualified')}")
    lines.append(f"Tujuan: {'Keberatan & Permintaan Penyembunyian' if purpose == 'takedown' else 'Verifikasi Kepemilikan Merek'}")
    lines.append("Domain: https://franchisee.id")
    lines.append("")
    if purpose == "takedown":
        lines.append("Saya selaku pemegang merek terdaftar menyatakan penawaran berikut MENGGUNAKAN")
        lines.append("MEREK TANPA IZIN dan meminta penyembunyian penawaran ini dari Franchisee.id:")
    elif grant_type == "licensee":
        terr = str(payload.get("territory") or "").strip().lower()
        terr = re.sub(r"\s+", " ", terr)
        if terr not in ALLOWED_LICENSE_TERRITORIES:
            raise ProofError("territory_not_covered")
        lines.append("Saya selaku pemegang merek terdaftar memberi izin penggunaan merek kepada:")
        lines.extend(_wrap_line("Penerima Lisensi", str(payload.get("licensee_name") or "")))
        lines.extend(_wrap_line("Operasi Diizinkan", str(payload.get("permitted_operation") or "")))
        lines.extend(_wrap_line("Wilayah", "Indonesia"))
    else:
        lines.append("Saya selaku pemegang merek terdaftar menyatakan menguasai penawaran berikut:")

    contacts = ", ".join(str(c) for c in (payload.get("public_contacts") or []) if c) or "-"
    lines.extend(_wrap_line("ID Revisi", str(payload.get("revision_id") or "")))
    lines.extend(_wrap_line("Akun", f"{payload.get('account_ref') or ''} ({payload.get('account_identity') or ''})"))
    lines.extend(_wrap_line("Publication ID", str(payload.get("publication_id") or "")))
    lines.extend(_wrap_line("Franchise ID", str(payload.get("franchise_id") or "")))
    lines.extend(_wrap_line("Slug", str(payload.get("slug") or "")))
    lines.extend(_wrap_line("Merek", str(payload.get("brand_name") or "")))
    lines.extend(_wrap_line("Nomor Registrasi", str(payload.get("registration_number") or "")))
    lines.extend(_wrap_line("Pemegang Terdaftar", str(payload.get("holder_name") or "")))
    lines.extend(_wrap_line("Kelas", str(payload.get("trademark_class") or "")))
    lines.extend(_wrap_line("Barang/Jasa", str(payload.get("goods_services") or "")))
    lines.extend(_wrap_line("SHA-256 Sertifikat", str(payload.get("certificate_sha256") or "")))
    lines.extend(_wrap_line("Kontak Publik", contacts))
    lines.extend(_wrap_line("Masa Izin", f"{payload.get('permission_start') or ''} s/d {payload.get('permission_end') or ''}"))
    lines.extend(_wrap_line("Nonce", str(payload.get("nonce") or "")))
    lines.extend(_wrap_line("Batas Unggah", str(payload.get("deadline_at") or "")))

    if len(lines) > MAX_LETTER_LINES:
        raise ProofError("letter_content_overflow")

    # Build canonical statement digest over structured fields
    canonical_obj = {k: payload.get(k) for k in sorted(payload.keys()) if k != "public_contacts"}
    canonical_obj["public_contacts"] = list(payload.get("public_contacts") or [])
    statement_digest = sha256_hex(json.dumps(canonical_obj, sort_keys=True, separators=(",", ":")).encode("utf-8"))

    # Emit deterministic 1-page PDF 1.5 using pyHanko's PdfFileWriter
    ops = ["BT", "/F1 9 Tf"]
    y = 795
    for line in lines:
        ops.append(f"1 0 0 1 40 {y} Tm ({_pdf_escape_winansi(line)}) Tj")
        y -= 13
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
            generic.NumberObject(595), generic.NumberObject(842),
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
    return {
        "pdf_bytes": pdf_bytes,
        "base_pdf_sha256": sha256_hex(pdf_bytes),
        "statement_digest": statement_digest,
    }


def _verify_embedded_crl_for_chain(
    leaf_cert: x509.Certificate,
    issuer_cert: x509.Certificate,
    crls_der: list[bytes],
    now_dt: dt.datetime,
) -> None:
    if not crls_der:
        raise ProofError("letter_revocation_unknown")
    issuer_pub = serialization.load_der_public_key(issuer_cert.public_key.dump())
    if not isinstance(issuer_pub, rsa.RSAPublicKey):
        raise ProofError("letter_revocation_unknown")
    for raw in crls_der:
        try:
            crl_obj = asn1_crl.CertificateList.load(raw)
            tbs = crl_obj["tbs_cert_list"]
            if tbs["issuer"] != issuer_cert.subject:
                continue
            sig_alg = crl_obj["signature_algorithm"]["algorithm"].native
        except Exception:
            continue
        if sig_alg == "sha256_rsa":
            hash_obj = hashes.SHA256()
        elif sig_alg == "sha384_rsa":
            hash_obj = hashes.SHA384()
        elif sig_alg == "sha512_rsa":
            hash_obj = hashes.SHA512()
        else:
            continue
        try:
            issuer_pub.verify(crl_obj["signature"].native, tbs.dump(), padding.PKCS1v15(), hash_obj)
        except InvalidSignature:
            continue
        this_upd = tbs["this_update"].native
        next_upd = tbs["next_update"].native
        if not this_upd or not next_upd:
            continue
        if this_upd.tzinfo is None:
            this_upd = this_upd.replace(tzinfo=dt.timezone.utc)
        if next_upd.tzinfo is None:
            next_upd = next_upd.replace(tzinfo=dt.timezone.utc)
        if now_dt < this_upd or now_dt > next_upd:
            raise ProofError("letter_revocation_unknown")
        revoked = tbs["revoked_certificates"]
        if revoked is not None:
            for entry in revoked:
                if entry["user_certificate"].native == leaf_cert.serial_number:
                    raise ProofError("letter_cert_revoked")
        return
    raise ProofError("letter_revocation_unknown")


def _extract_custom_ext_text(cert: x509.Certificate, oid_str: str) -> str | None:
    exts = cert["tbs_certificate"]["extensions"]
    if exts is None:
        return None
    for ext in exts:
        if ext["extn_id"].dotted == oid_str:
            raw = ext["extn_value"].native
            if isinstance(raw, bytes):
                return raw.decode("utf-8", errors="strict").strip()
            return str(raw).strip()
    return None


def _extract_subject_cn(cert: x509.Certificate) -> str:
    cn = cert.subject.native.get("common_name")
    if isinstance(cn, list):
        return str(cn[0]).strip()
    return str(cn or "").strip()


def _pdf_obj_equal(a: Any, b: Any, depth: int = 0, _seen: set[tuple[int, int]] | None = None) -> bool:
    """Recursively compare parsed PDF objects (resolving indirect references) with cycle guard (F06)."""
    if depth > MAX_PDF_DEPTH:
        return False
    if _seen is None:
        _seen = set()
    if hasattr(a, "idnum") and hasattr(b, "idnum"):
        pair = (int(a.idnum), int(b.idnum))
        if pair in _seen:
            return True
        _seen.add(pair)
    if hasattr(a, "get_object"):
        a = a.get_object()
    if hasattr(b, "get_object"):
        b = b.get_object()
    if isinstance(a, generic.DictionaryObject) and isinstance(b, generic.DictionaryObject):
        if set(a.keys()) != set(b.keys()):
            return False
        for k in a.keys():
            if k in ("/Parent", "/P"):
                continue
            if not _pdf_obj_equal(a[k], b[k], depth + 1, _seen):
                return False
        return True
    if isinstance(a, generic.ArrayObject) and isinstance(b, generic.ArrayObject):
        if len(a) != len(b):
            return False
        return all(_pdf_obj_equal(x, y, depth + 1, _seen) for x, y in zip(a, b))
    if isinstance(a, generic.StreamObject) and isinstance(b, generic.StreamObject):
        return _decode_pdf_stream_bounded(a, MAX_DECODED_BYTES) == _decode_pdf_stream_bounded(b, MAX_DECODED_BYTES)
    return a == b


def _verify_incremental_update_allowlist(base_pdf_bytes: bytes, signed_bytes: bytes) -> None:
    """Parsed-object allowlist check on the signed incremental update (F06).

    Permits strictly: updated /Catalog (adding /AcroForm only), single signature /Widget
    annotation (no /AP appearance stream), single /Sig dictionary (no /Reference tampering),
    and optionally an updated /Page dictionary whose /Contents, /Resources, /MediaBox,
    /CropBox, and /Rotate match the base PDF identically.
    """
    tail = signed_bytes[len(base_pdf_bytes):]
    # Never allow raw stream objects in an incremental signing update.
    if re.search(rb"\bstream\b", tail):
        raise ProofError("letter_base_modified")

    obj_headers = list(re.finditer(rb"(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b", tail))
    if not obj_headers:
        raise ProofError("letter_base_modified")

    base_reader = PdfFileReader(io.BytesIO(base_pdf_bytes), strict=True)
    signed_reader = PdfFileReader(io.BytesIO(signed_bytes), strict=True)
    base_root_ref = base_reader.trailer.raw_get("/Root")
    base_root_num = getattr(base_root_ref, "idnum", None)
    base_pages, _ = _extract_reachable_pages_only(base_reader)
    signed_pages, _ = _extract_reachable_pages_only(signed_reader)
    if len(base_pages) != len(signed_pages):
        raise ProofError("letter_base_modified")

    # Verify parsed page /Contents, /Resources, /MediaBox, /CropBox, and /Rotate match base identically!
    for bp, sp in zip(base_pages, signed_pages):
        if not _pdf_obj_equal(bp.get("/MediaBox"), sp.get("/MediaBox")):
            raise ProofError("letter_base_modified")
        if not _pdf_obj_equal(bp.get("/CropBox"), sp.get("/CropBox")):
            raise ProofError("letter_base_modified")
        if not _pdf_obj_equal(bp.get("/Rotate"), sp.get("/Rotate")):
            raise ProofError("letter_base_modified")
        if not _pdf_obj_equal(bp.get("/Resources"), sp.get("/Resources")):
            raise ProofError("letter_base_modified")
        bc = bp.get("/Contents")
        sc = sp.get("/Contents")
        if bc is None or sc is None:
            if bc != sc:
                raise ProofError("letter_base_modified")
        else:
            bco = bc.get_object() if hasattr(bc, "get_object") else bc
            sco = sc.get_object() if hasattr(sc, "get_object") else sc
            if isinstance(bco, generic.StreamObject) and isinstance(sco, generic.StreamObject):
                if _decode_pdf_stream_bounded(bco, MAX_DECODED_BYTES) != _decode_pdf_stream_bounded(sco, MAX_DECODED_BYTES):
                    raise ProofError("letter_base_modified")
            else:
                raise ProofError("letter_base_modified")

    # Verify parsed /Catalog only added /AcroForm (all other keys equal to base; /Pages checked explicitly above).
    base_catalog = base_reader.root
    signed_catalog = signed_reader.root
    extra_cat_keys = set(signed_catalog.keys()) - set(base_catalog.keys())
    if not extra_cat_keys.issubset({"/AcroForm"}):
        raise ProofError("letter_base_modified")
    for k in base_catalog.keys():
        if k in ("/AcroForm", "/Pages"):
            continue
        if not _pdf_obj_equal(base_catalog.get(k), signed_catalog.get(k)):
            raise ProofError("letter_base_modified")

    # Collect base page object numbers so /Page updates must target an existing base page.
    base_page_nums: set[int] = set()
    def _collect_page_nums(node_ref: Any, depth: int = 0) -> None:
        if depth > MAX_PDF_DEPTH:
            return
        node = node_ref.get_object() if hasattr(node_ref, "get_object") else node_ref
        if isinstance(node, generic.DictionaryObject):
            if str(node.get("/Type", "")) == "/Pages":
                for kid in node.get("/Kids", []):
                    _collect_page_nums(kid, depth + 1)
            elif str(node.get("/Type", "")) == "/Page" and hasattr(node_ref, "idnum"):
                base_page_nums.add(int(node_ref.idnum))
    _collect_page_nums(base_catalog["/Pages"])

    allowed_sig_keys = frozenset({
        "/Type", "/Filter", "/SubFilter", "/ByteRange", "/Contents",
        "/M", "/Reason", "/Location", "/Name", "/ContactInfo", "/Prop_Build",
    })
    allowed_widget_keys = frozenset({
        "/Type", "/Subtype", "/FT", "/T", "/V", "/Rect", "/P", "/F",
    })

    saw_sig = 0
    saw_widget = 0
    seen_nums: set[int] = set()
    for m in obj_headers:
        obj_num = int(m.group(1))
        gen_num = int(m.group(2))
        if obj_num in seen_nums:
            raise ProofError("letter_base_modified")
        seen_nums.add(obj_num)
        try:
            parsed = signed_reader.get_object(generic.Reference(obj_num, gen_num))
        except Exception as exc:
            raise ProofError("letter_base_modified") from exc
        if not isinstance(parsed, generic.DictionaryObject) or isinstance(parsed, generic.StreamObject):
            raise ProofError("letter_base_modified")
        otype = str(parsed.get("/Type", ""))
        subtype = str(parsed.get("/Subtype", ""))
        if otype == "/Catalog":
            if base_root_num is not None and obj_num != base_root_num:
                raise ProofError("letter_base_modified")
        elif otype == "/Sig":
            saw_sig += 1
            if not set(parsed.keys()).issubset(allowed_sig_keys):
                raise ProofError("letter_base_modified")
            if str(parsed.get("/SubFilter", "")) not in ("/ETSI.CAdES.detached", "/adbe.pkcs7.detached"):
                raise ProofError("letter_base_modified")
        elif subtype == "/Widget" and str(parsed.get("/FT", "")) == "/Sig":
            saw_widget += 1
            # Reject custom appearance streams (/AP) or unexpected keys (F06)!
            if not set(parsed.keys()).issubset(allowed_widget_keys):
                raise ProofError("letter_base_modified")
        elif otype == "/Page":
            if base_page_nums and obj_num not in base_page_nums:
                raise ProofError("letter_base_modified")
        else:
            raise ProofError("letter_base_modified")

    if saw_sig != 1 or saw_widget != 1:
        raise ProofError("letter_base_modified")


def _extract_reachable_pages_only(reader: PdfFileReader) -> tuple[list[generic.DictionaryObject], int]:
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

    walk(reader.root["/Pages"])
    return pages, len(pages)


def verify_signed_authorization_letter(
    signed_bytes: bytes,
    base_pdf_bytes: bytes,
    *,
    now_dt: dt.datetime,
    provider_trust_anchors_der: list[bytes],
    expected_holder_name: str,
    expected_holder_id: str,
    registration_canonical: str = "",
) -> dict[str, Any]:
    _check_header_size_and_tokens(signed_bytes)
    _check_header_size_and_tokens(base_pdf_bytes)

    if len(signed_bytes) <= len(base_pdf_bytes) or not signed_bytes.startswith(base_pdf_bytes):
        raise ProofError("letter_base_modified")
    if _count_eof_markers(signed_bytes) != _count_eof_markers(base_pdf_bytes) + 1:
        raise ProofError("letter_base_modified")
    _verify_incremental_update_allowlist(base_pdf_bytes, signed_bytes)

    try:
        reader = PdfFileReader(io.BytesIO(signed_bytes), strict=True)
    except Exception as exc:
        raise ProofError("pdf_malformed") from exc
    pages, sig_dict = _extract_reachable_pages_and_sig(reader)
    if len(pages) != MAX_LETTER_PAGES:
        raise ProofError("letter_base_modified")

    emb_sig = reader.embedded_signatures[0]
    sig_ref = getattr(emb_sig, "sig_field", None)
    sig_ind_ref = sig_ref.raw_get("/V") if sig_ref is not None and hasattr(sig_ref, "raw_get") and "/V" in sig_ref else None
    br, cms_der, signed_data = _extract_exact_contents_and_byterange(signed_bytes, sig_dict, sig_ref=sig_ind_ref)
    cms_info = _extract_cms_signer_and_verify(cms_der, signed_data)

    # No DJKI legacy exception here: require strong hash algorithm!
    if cms_info["digest_alg"] not in ALLOWED_STRONG_HASHES:
        raise ProofError("letter_weak_hash")

    if emb_sig.sig_object is not sig_dict:
        raise ProofError("cms_ambiguous_signer")
    try:
        status = validate_pdf_signature(emb_sig)
    except Exception as exc:
        raise ProofError("cms_invalid_signature") from exc
    if not status.intact or not status.valid:
        raise ProofError("cms_invalid_signature")
    if status.coverage != SignatureCoverageLevel.ENTIRE_FILE:
        raise ProofError("letter_base_modified")
    if emb_sig.signer_cert is None or emb_sig.signer_cert.dump() != cms_info["leaf_der"]:
        raise ProofError("cms_ambiguous_signer")

    leaf_cert: x509.Certificate = cms_info["leaf_cert"]
    # Require explicit digital_signature or non_repudiation key usage!
    ku = leaf_cert.key_usage_value
    if ku is None:
        raise ProofError("letter_missing_key_usage")
    ku_native = set(ku.native)
    if "digital_signature" not in ku_native and "non_repudiation" not in ku_native:
        raise ProofError("letter_invalid_key_usage")

    # Enforce leaf validity at decision time
    not_before = leaf_cert["tbs_certificate"]["validity"]["not_before"].native
    not_after = leaf_cert["tbs_certificate"]["validity"]["not_after"].native
    if not_before.tzinfo is None:
        not_before = not_before.replace(tzinfo=dt.timezone.utc)
    if not_after.tzinfo is None:
        not_after = not_after.replace(tzinfo=dt.timezone.utc)
    if now_dt < not_before or now_dt > not_after:
        raise ProofError("letter_cert_expired")

    if not provider_trust_anchors_der:
        raise ProofError("letter_untrusted_issuer")

    anchors = [x509.Certificate.load(der) for der in provider_trust_anchors_der]
    intermediates = [
        x509.Certificate.load(der)
        for der in cms_info["all_certs_der"]
        if der != cms_info["leaf_der"]
    ]
    # Validate path offline with strict hard-fail revocation using ONLY embedded CRLs.
    parsed_crls: list[asn1_crl.CertificateList] = []
    for raw_crl in cms_info["crls_der"]:
        try:
            crl_obj = asn1_crl.CertificateList.load(raw_crl)
            _ = crl_obj["tbs_cert_list"]
            parsed_crls.append(crl_obj)
        except Exception:
            continue
    if not parsed_crls:
        raise ProofError("letter_revocation_unknown")
    vc = ValidationContext(
        trust_roots=anchors,
        crls=parsed_crls,
        allow_fetching=False,
        moment=now_dt,
        revocation_mode="hard-fail",
    )
    try:
        validator = CertificateValidator(leaf_cert, intermediate_certs=intermediates, validation_context=vc)
        path = asyncio.run(validator.async_validate_usage({"digital_signature"}))
    except Exception as exc:
        msg = str(exc).lower()
        if "revok" in msg:
            raise ProofError("letter_cert_revoked") from exc
        if "revocation" in msg or "crl" in msg:
            raise ProofError("letter_revocation_unknown") from exc
        raise ProofError("letter_untrusted_issuer") from exc

    issuer_auth = path.find_issuing_authority(leaf_cert)
    if issuer_auth is None:
        raise ProofError("letter_untrusted_issuer")
    issuer_cert = getattr(issuer_auth, "certificate", None) or issuer_auth
    if not hasattr(issuer_cert, "subject"):
        raise ProofError("letter_untrusted_issuer")

    # Strict embedded RFC 5280 CRL verification
    _verify_embedded_crl_for_chain(leaf_cert, issuer_cert, cms_info["crls_der"], now_dt)

    # Exact normalized legal name check
    cn = _extract_subject_cn(leaf_cert)
    if normalize_name(cn) != normalize_name(expected_holder_name):
        raise ProofError("letter_holder_name_mismatch")

    # Independently attested stable holder ID link (NEVER fall back to registration_canonical!)
    if not expected_holder_id or not expected_holder_id.strip():
        raise ProofError("letter_holder_link_missing")
    cert_holder_id = _extract_custom_ext_text(leaf_cert, OID_HOLDER_ID_ASSERTION)
    if not cert_holder_id or cert_holder_id != expected_holder_id.strip():
        raise ProofError("letter_holder_link_missing")

    # Company authority assertion required for corporate holders
    is_company = bool(COMPANY_PREFIX_RE.search(expected_holder_name or ""))
    if is_company:
        comp_auth = _extract_custom_ext_text(leaf_cert, OID_COMPANY_AUTH_ASSERTION)
        if not comp_auth or normalize_name(comp_auth) != normalize_name(expected_holder_name):
            raise ProofError("letter_company_authority_missing")
        linkage_method = "certified_company_authority"
    else:
        linkage_method = "attested_holder_id"

    return {
        "ok": True,
        "signed_letter_sha256": sha256_hex(signed_bytes),
        "base_pdf_sha256": sha256_hex(base_pdf_bytes),
        "byte_range": br,
        "coverage": "ENTIRE_FILE",
        "signer_fingerprint": cms_info["leaf_fingerprint_sha256"],
        "hash_alg": cms_info["digest_alg"],
        "linkage_method": linkage_method,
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


def certificate_receipt(certificate_sha256: str, base_pdf_sha256: str, statement_digest: str,
                        challenge_hash: str, fields: dict[str, Any]) -> str:
    """Same bytes as certificateReceipt() in functions/_brand-proof-core.js."""
    values = ["bp-receipt-v1", certificate_sha256, base_pdf_sha256, statement_digest, challenge_hash]
    values += [fields.get(name) for name in RECEIPT_FIELDS]
    return sha256_hex(json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _handle_isolated_request(req: dict[str, Any]) -> dict[str, Any]:
    _block_network()
    mode = req.get("op")
    now_dt = parse_iso_datetime_utc(req.get("now_iso")) or dt.datetime.now(dt.timezone.utc)
    if mode == "verify_certificate":
        cert_bytes = base64.b64decode(req["certificate_b64"])
        res = verify_djki_certificate(
            cert_bytes,
            now_dt=now_dt,
            pinned_fingerprints=req.get("pinned_fingerprints"),
            allow_test_pins=bool(req.get("allow_test_pins")),
            test_pin_fingerprints=req.get("test_pin_fingerprints"),
        )
        if req.get("listing") and req.get("claimed"):
            match_listing_to_certificate(
                req["listing"],
                res["fields"],
                req["claimed"],
                purpose=req.get("purpose", "badge"),
            )
        if req.get("letter_payload"):
            lp = dict(req["letter_payload"])
            lp["brand_name"] = res["fields"]["brand_name"]
            lp["registration_number"] = res["fields"]["registration_number"]
            lp["holder_name"] = res["fields"]["holder_display_name"]
            lp["trademark_class"] = res["fields"]["trademark_class"]
            lp["goods_services"] = res["fields"]["goods_services"]
            lp["certificate_sha256"] = res["certificate_sha256"]
            lp["permission_end"] = lp.get("permission_end") or res["fields"]["protection_end"]
            letter = generate_authorization_letter_pdf(lp)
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
            )
        return res

    if mode == "generate_letter":
        letter = generate_authorization_letter_pdf(req["letter_payload"])
        return {
            "ok": True,
            "base_pdf_b64": base64.b64encode(letter["pdf_bytes"]).decode("ascii"),
            "base_pdf_sha256": letter["base_pdf_sha256"],
            "statement_digest": letter["statement_digest"],
        }

    if mode == "verify_letter":
        signed_bytes = base64.b64decode(req["signed_letter_b64"])
        base_bytes = base64.b64decode(req["base_pdf_b64"])
        anchors = [base64.b64decode(a) for a in (req.get("provider_trust_anchors_b64") or [])]
        return verify_signed_authorization_letter(
            signed_bytes,
            base_bytes,
            now_dt=now_dt,
            provider_trust_anchors_der=anchors,
            expected_holder_name=str(req.get("expected_holder_name") or ""),
            expected_holder_id=str(req.get("expected_holder_id") or ""),
            registration_canonical=str(req.get("registration_canonical") or ""),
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


def run_isolated_verification(req: dict[str, Any], timeout_s: int = MAX_SUBPROCESS_SECONDS) -> dict[str, Any]:
    """Run parsing/verification in a credential-free, network-disabled child process."""
    require_isolation = os.environ.get("BRAND_PROOF_REQUIRE_NET_ISOLATE") == "1"
    isolation_problem = _parser_isolation_problem()
    if isolation_problem is not None and (require_isolation or sys.platform != "win32"):
        return _infra_failure("verifier_subprocess_failed")
    tmp_dir = tempfile.mkdtemp(prefix="bp_iso_")
    proc: subprocess.Popen[bytes] | None = None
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

        creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        popen_kwargs: dict[str, Any] = {
            "env": clean_env,
            "cwd": tmp_dir,
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "creationflags": creationflags,
        }
        if resource is not None and sys.platform != "win32":
            popen_kwargs["preexec_fn"] = lambda: _posix_apply_rlimits(timeout_s)

        try:
            proc = subprocess.Popen(cmd, **popen_kwargs)
        except (OSError, subprocess.SubprocessError) as exc:
            if "rlimit" in str(exc).lower():
                return _infra_failure("verifier_rlimit_failed")
            return _infra_failure("verifier_subprocess_failed")

        deadline = time.monotonic() + max(1, timeout_s)
        while True:
            rc = proc.poll()
            if os.path.exists(out_path) and os.path.getsize(out_path) > MAX_SUBPROCESS_OUTPUT_BYTES:
                proc.kill()
                proc.wait(timeout=5)
                return _infra_failure("verifier_output_too_large")
            if rc is not None:
                break
            if time.monotonic() >= deadline:
                proc.kill()
                proc.wait(timeout=5)
                return _infra_failure("timeout")
            time.sleep(0.05)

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

        # Strict exit-code / error_kind separation (F01):
        # rc == 0 -> verified ok True
        # rc == 2 -> genuine document refusal (error_kind == "document", non-infra reason_code)
        # anything else (killed signal, rc==1/3, mismatch) -> infrastructure failure!
        if proc.returncode == 0 and result.get("ok") is True:
            return result
        if (
            proc.returncode == 2
            and result.get("ok") is False
            and result.get("error_kind") == "document"
            and isinstance(result.get("reason_code"), str)
            and result["reason_code"] not in INFRA_ERROR_CODES
        ):
            return result
        rc_code = result.get("reason_code") if isinstance(result.get("reason_code"), str) else "verifier_subprocess_failed"
        return _infra_failure(rc_code)
    except subprocess.TimeoutExpired:
        if proc is not None:
            proc.kill()
            proc.wait(timeout=5)
        return _infra_failure("timeout")
    except Exception:
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=5)
            except Exception:
                pass
        return _infra_failure("verifier_subprocess_failed")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _fetch_github_oidc_token(audience: str) -> str:
    req_url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
    req_tok = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
    if not req_url or not req_tok:
        raise RuntimeError("oidc_unavailable")
    sep = "&" if "?" in req_url else "?"
    url = f"{req_url}{sep}audience={audience}"
    r = urllib.request.Request(url, headers={"Authorization": f"Bearer {req_tok}"})
    with urllib.request.urlopen(r, timeout=15) as resp:
        data = json.loads(resp.read(65536).decode("utf-8"))
    tok = data.get("value", "")
    if not tok:
        raise RuntimeError("oidc_empty")
    return tok


# The edge cap in front of the route keeps its last requests for scheduled cleanup, recognised by this secret (F13).
CLEANUP_KEY_ENV = "BRAND_PROOF_CLEANUP_KEY"
CLEANUP_KEY_RE = re.compile(r"[A-Za-z0-9_-]{32,128}")


def _post_worker_json(site_url: str, oidc_token: str, payload: dict[str, Any], timeout_s: int = 30) -> dict[str, Any]:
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
    with urllib.request.urlopen(r, timeout=timeout_s) as resp:
        raw = resp.read(MAX_SUBPROCESS_OUTPUT_BYTES + 1)
        if len(raw) > MAX_SUBPROCESS_OUTPUT_BYTES:
            raise RuntimeError("worker_response_too_large")
        return json.loads(raw.decode("utf-8"))


def _fetch_worker_binary(
    site_url: str,
    oidc_token: str,
    proof_id: str,
    lease_token: str,
    file_role: str,
    expected_sha256: str,
    timeout_s: int = 30,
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
    with urllib.request.urlopen(r, timeout=timeout_s) as resp:
        data = resp.read(MAX_PDF_BYTES + 1)
        if len(data) > MAX_PDF_BYTES:
            raise RuntimeError("binary_too_large")
        hdr_sha = (resp.headers.get("X-Proof-Sha256") or "").strip().lower()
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
    timeout_s: int = 30,
) -> dict[str, Any]:
    """Stream generated base authorization letter PDF directly to Pages (zero base64 JSON; F01)."""
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise RuntimeError("binary_too_large")
    url = site_url.rstrip("/") + "/trademark-proof"
    r = urllib.request.Request(
        url,
        data=pdf_bytes,
        method="POST",
        headers={
            "Authorization": f"Bearer {oidc_token}",
            "X-Brand-Proof-Worker": "1",
            "X-Proof-Action": "upload_base_letter",
            "X-Proof-Id": proof_id,
            "X-Proof-Lease-Token": lease_token,
            "X-Proof-Sha256": sha256_hex(pdf_bytes),
            "X-Proof-Receipt-Sha256": receipt_sha256,
            "Content-Type": "application/pdf",
            "Content-Length": str(len(pdf_bytes)),
        },
    )
    with urllib.request.urlopen(r, timeout=timeout_s) as resp:
        raw = resp.read(65536)
        return json.loads(raw.decode("utf-8"))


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
    oidc = _fetch_github_oidc_token(audience)
    # A malformed cleanup key is never sent; the run reports it and cleanup still runs.
    cleanup_key = os.environ.get(CLEANUP_KEY_ENV, "")
    if cleanup_key and not CLEANUP_KEY_RE.fullmatch(cleanup_key):
        counts["errors"] += 1

    # Always run bounded maintenance even when intake is disabled.
    try:
        maint = _post_worker_json(site_url, oidc, {"action": "maintenance_tick"})
        if isinstance(maint, dict) and maint.get("success") is True:
            counts["maintenance_ran"] = 1
            counts["expired_grants"] = int(maint.get("expired_grants", 0))
            counts["deleted_files"] = int(maint.get("deleted_files", 0))
            counts["purged_summaries"] = int(maint.get("purged_summaries", 0))
            if int(maint.get("failed_deletes", 0)) > 0:
                counts["errors"] += int(maint.get("failed_deletes", 0))
        else:
            counts["errors"] += 1
    except Exception:
        counts["errors"] += 1

    # F01: production workers never claim or retrieve documents unless parser confinement is proven.
    if _parser_isolation_problem(production=True) is not None:
        counts["errors"] += 1
        return counts

    for _ in range(max(0, min(max_items, 4))):
        try:
            claim = _post_worker_json(site_url, oidc, {"action": "claim_lease", "worker_id": "gh-actions-pyhanko"})
        except Exception:
            counts["errors"] += 1
            break
        if not isinstance(claim, dict) or claim.get("success") is not True:
            counts["errors"] += 1
            break
        if not claim.get("leased"):
            break
        counts["claimed"] += 1
        lease = claim["lease"]
        proof_id = lease["proof_id"]
        lease_token = lease["lease_token"]
        stage = lease["stage"]
        try:
            inp = _post_worker_json(site_url, oidc, {
                "action": "fetch_lease_input",
                "proof_id": proof_id,
                "lease_token": lease_token,
            })
            if not isinstance(inp, dict) or inp.get("success") is not True:
                counts["errors"] += 1
                continue
            if stage == "certificate_check":
                cert_bytes = _fetch_worker_binary(
                    site_url, oidc, proof_id, lease_token, "certificate",
                    str(inp.get("certificate_sha256") or ""),
                )
                nonce = secrets.token_hex(32)
                iso_req = {
                    "op": "verify_certificate",
                    "certificate_b64": base64.b64encode(cert_bytes).decode("ascii"),
                    "pinned_fingerprints": inp.get("pinned_fingerprints"),
                    "allow_test_pins": False,
                    "listing": inp.get("listing"),
                    "claimed": inp.get("claimed"),
                    "purpose": inp.get("purpose", "badge"),
                    "now_iso": inp.get("now_iso"),
                    "letter_payload": {**inp.get("letter_template", {}), "nonce": nonce},
                }
                ver = run_isolated_verification(iso_req)
                if not ver.get("ok"):
                    reason = str(ver.get("reason_code") or "certificate_invalid")
                    is_doc_refusal = ver.get("error_kind") == "document" and reason not in INFRA_ERROR_CODES
                    if not is_doc_refusal:
                        # Infrastructure/parser failure (F01): NEVER record as applicant failure;
                        # count error, reconcile lease for bounded retry, and exit nonzero!
                        counts["errors"] += 1
                        try:
                            _post_worker_json(site_url, oidc, {
                                "action": "release_lease_retry",
                                "proof_id": proof_id,
                                "lease_token": lease_token,
                                "reason_code": reason if reason in INFRA_ERROR_CODES else "verifier_subprocess_failed",
                            })
                        except Exception:
                            pass
                        continue
                    rej = _post_worker_json(site_url, oidc, {
                        "action": "submit_lease_result",
                        "proof_id": proof_id,
                        "lease_token": lease_token,
                        "stage": stage,
                        "ok": False,
                        "reason_code": reason,
                        "operation_id": inp.get("operation_id"),
                    })
                    if isinstance(rej, dict) and rej.get("success") is True:
                        counts["unverified"] += 1
                    else:
                        counts["errors"] += 1
                else:
                    base_pdf_bytes = base64.b64decode(ver["base_pdf_b64"])
                    up = _upload_worker_binary(site_url, oidc, proof_id, lease_token, base_pdf_bytes, ver["receipt_sha256"])
                    if not isinstance(up, dict) or up.get("success") is not True or not up.get("base_file_id"):
                        counts["errors"] += 1
                        continue
                    res = _post_worker_json(site_url, oidc, {
                        "action": "submit_lease_result",
                        "proof_id": proof_id,
                        "lease_token": lease_token,
                        "stage": stage,
                        "ok": True,
                        "certificate_sha256": ver["certificate_sha256"],
                        "fields": ver["fields"],
                        "challenge_hash": sha256_hex(nonce.encode("utf-8")),
                        "base_file_id": up["base_file_id"],
                        "base_pdf_sha256": ver["base_pdf_sha256"],
                        "statement_digest": ver["statement_digest"],
                        "signing_time_untrusted": ver.get("signing_time_untrusted"),
                        "signer_fingerprint_sha256": ver.get("signer_fingerprint_sha256"),
                        "digest_alg": ver.get("digest_alg"),
                        "operation_id": inp.get("operation_id"),
                    })
                    if isinstance(res, dict) and res.get("success") is True:
                        counts["passed"] += 1
                    else:
                        counts["errors"] += 1
            elif stage == "letter_check":
                base_bytes = _fetch_worker_binary(
                    site_url, oidc, proof_id, lease_token, "base_letter",
                    str(inp.get("base_pdf_sha256") or ""),
                )
                signed_bytes = _fetch_worker_binary(
                    site_url, oidc, proof_id, lease_token, "signed_letter",
                    str(inp.get("signed_letter_sha256") or ""),
                )
                ver = run_isolated_verification({
                    "op": "verify_letter",
                    "signed_letter_b64": base64.b64encode(signed_bytes).decode("ascii"),
                    "base_pdf_b64": base64.b64encode(base_bytes).decode("ascii"),
                    "provider_trust_anchors_b64": inp.get("provider_trust_anchors_b64", []),
                    "expected_holder_name": inp.get("expected_holder_name", ""),
                    "expected_holder_id": inp.get("expected_holder_id", ""),
                    "registration_canonical": inp.get("registration_canonical", ""),
                    "now_iso": inp.get("now_iso"),
                })
                if not ver.get("ok"):
                    reason = str(ver.get("reason_code") or "letter_unverified")
                    is_doc_refusal = ver.get("error_kind") == "document" and reason not in INFRA_ERROR_CODES
                    if not is_doc_refusal:
                        counts["errors"] += 1
                        try:
                            _post_worker_json(site_url, oidc, {
                                "action": "release_lease_retry",
                                "proof_id": proof_id,
                                "lease_token": lease_token,
                                "reason_code": reason if reason in INFRA_ERROR_CODES else "verifier_subprocess_failed",
                            })
                        except Exception:
                            pass
                        continue
                    rej = _post_worker_json(site_url, oidc, {
                        "action": "submit_lease_result",
                        "proof_id": proof_id,
                        "lease_token": lease_token,
                        "stage": stage,
                        "ok": False,
                        "reason_code": reason,
                        "operation_id": inp.get("operation_id"),
                    })
                    if isinstance(rej, dict) and rej.get("success") is True:
                        counts["unverified"] += 1
                    else:
                        counts["errors"] += 1
                else:
                    res = _post_worker_json(site_url, oidc, {
                        "action": "submit_lease_result",
                        "proof_id": proof_id,
                        "lease_token": lease_token,
                        "stage": stage,
                        "ok": True,
                        "snapshot_digest": inp.get("snapshot_digest"),
                        "certificate_sha256": inp["certificate_sha256"],
                        "statement_digest": inp.get("statement_digest"),
                        "signed_letter_sha256": ver["signed_letter_sha256"],
                        "base_pdf_sha256": ver["base_pdf_sha256"],
                        "attestation_id": inp.get("attestation_id"),
                        "attestation_version": inp.get("attestation_version"),
                        "signer_fingerprint": ver["signer_fingerprint"],
                        "hash_alg": ver["hash_alg"],
                        "linkage_method": ver["linkage_method"],
                        "operation_id": inp.get("operation_id"),
                    })
                    if isinstance(res, dict) and res.get("success") is True:
                        counts["passed"] += 1
                    else:
                        counts["errors"] += 1
        except Exception:
            counts["errors"] += 1
    return counts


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
            if err.code in INFRA_ERROR_CODES:
                res = _infra_failure(err.code)
                exit_code = 3
            else:
                res = {"ok": False, "error_kind": "document", "reason_code": err.code}
                exit_code = 2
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
