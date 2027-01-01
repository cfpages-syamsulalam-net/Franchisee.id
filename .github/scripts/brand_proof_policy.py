"""Compiled policy, limits and trust of the personal-name letter profile.

Everything a document could try to influence is fixed here or in brand_proof_trust/. Lease input, request bodies,
policy rows and environment variables can name this policy; none of them can add trust or weaken a requirement.
"""

from __future__ import annotations

import hashlib
import io
import os
from dataclasses import dataclass
from typing import Callable

from asn1crypto import pem

VERIFIER_ROUTE = "actions_pyhanko"
EVIDENCE_MODE = "personal_name_match_v1"
LINKAGE_METHOD = "certified_name_match"
LETTER_PROFILE = "vida-personal-v1"
TRUST_BUNDLE_VERSION = "id-ds-g1-vida-v1"
COVERAGE = "ENTIRE_SIGNED_REVISION_WITH_DSS"

ROOT_SHA256 = "b5f36672fd7cfd401e01ef640b2fe61f816f32f447b280b76f536244cf42fcdf"
VIDA_CA_SHA256 = "13de120d6c663906146fd945619b0f79ae666b5b9cf83ada356532a7cb5276cc"
TRUST_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "brand_proof_trust")

PERSONAL_POLICY_OIDS = frozenset({"2.16.360.1.1.1.3.12.4.4.2", "2.16.360.1.1.1.5.1.2.2"})

# Qualification records from the private run with real documents. Neither can be supplied by a request.
# Without an approved stamp font a letter stops as "verifier not configured"; the digest below is the decoded
# FontFile2 SHA-256 observed in the sanitized real sample (public evidence). No holder-category label is qualified yet.
APPROVED_STAMP_FONT_SHA256: frozenset[str] = frozenset({
    "f7e7cebd26ac8ad800783dbc41e661dbe14ee8bc58e53c532995b13274276933",
})
QUALIFIED_HOLDER_CATEGORY_LABEL: str | None = None
# Pillow (owner approval, 2027-01-01; pinned in the workflow) opens the certificate's picture inside the isolated
# child, which holds no key and has no network. JPEG only, and the size is checked before any pixel is decoded.
MAX_DECODE_PIXELS = 4_000_000


def decode_jpeg(data: bytes) -> tuple[int, int, bytes]:
    """(width, height, RGB bytes) of one complete JPEG. Anything else raises."""
    from PIL import Image  # only the run that reads a certificate needs it

    with Image.open(io.BytesIO(data), formats=("JPEG",)) as picture:
        width, height = picture.size
        if width * height > MAX_DECODE_PIXELS:
            raise ValueError("picture_too_large")
        return width, height, picture.convert("RGB").tobytes()


QUALIFIED_PICTURE_DECODER = decode_jpeg

MAX_PDF_BYTES = 5 * 1024 * 1024
MAX_COMBINED_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_DECODED_BYTES = 16 * 1024 * 1024
MAX_PDF_DEPTH = 32
MAX_PDF_OBJECTS = 2000
LETTER_REVISIONS = 4
MAX_CERT_OBJECTS = 32
MAX_CRLS = 16
MAX_OCSPS = 32
MAX_CMS_BYTES = 64 * 1024
CLOCK_TOLERANCE_SECONDS = 300

# The band of the letter page that carries no text, and the two appearances observed inside it.
PAGE_WIDTH = 595
PAGE_HEIGHT = 842
SIGNING_BAND = (470.0, 625.0)
# D1: signing must stay inside the reserved empty band; safe hand placement may use the full band width.
RESERVED_AREA = (40.0, 480.0, 555.0, 615.0)
STAMP_RECT = (61.0, 494.0, 238.0, 529.0)
WIDGET_RECT = (54.0, 545.0, 258.0, 600.0)
RECT_TOLERANCE = 1.0
ANNOTATION_GAP_PT = 2.0

# Longest Helvetica ascent and descent per point of font size (font bounding box).
HELVETICA_ASCENT = 0.931
HELVETICA_DESCENT = 0.225


# Every reason a document can be refused. The server accepts exactly these from the worker; a code that is not
# listed is treated as a fault of the verifier, never as the applicant's failure.
DOCUMENT_REASON_CODES = frozenset("""
    brand_name_mismatch claimed_class_mismatch claimed_registration_mismatch class_activity_mismatch
    cms_algorithm_mismatch cms_ambiguous_signer cms_bad_content_type cms_digest_mismatch
    cms_duplicate_signed_attr cms_invalid_signature cms_malformed cms_missing_required_attr
    cms_missing_signed_attrs cms_missing_signer_cert cms_multiple_signers cms_not_signed_data
    cms_spare_certificate cms_unsupported_digest cms_unsupported_key_type declaration_conflict
    djki_ambiguous_field djki_figurative_mark djki_holder_ambiguous djki_holder_name_invalid
    djki_holder_type_unknown djki_invalid_class djki_invalid_dates djki_missing_brand djki_missing_goods djki_picture_ambiguous djki_picture_unreadable
    djki_missing_holder djki_multiple_holders djki_organization_holder djki_pending_application
    djki_signer_not_pinned djki_unexpected_page_count djki_unknown_heading djki_unsupported_profile
    djki_unsupported_version invalid_date letter_annotation_forbidden letter_appearance_bounds
    letter_appearance_unsupported letter_base_modified letter_cert_expired letter_cert_extension_unsupported
    letter_cert_not_yet_valid letter_cert_revoked letter_chain_invalid letter_content_overflow
    letter_crl_invalid letter_crl_issuer_invalid letter_dss_catalog_invalid letter_dss_evidence_invalid
    letter_dss_invalid letter_dss_limit letter_dss_missing letter_holder_name_mismatch
    letter_invalid_extended_usage letter_invalid_key_usage letter_missing_key_usage letter_multiple_signatures
    letter_ocsp_invalid letter_ocsp_responder_invalid letter_ocsp_target_invalid letter_parser_disagreement
    letter_pdf_profile letter_personal_profile_required letter_policy_unsupported letter_postsign_modified
    letter_resource_invalid letter_revision_profile letter_revocation_conflict letter_revocation_missing
    letter_revocation_stale letter_revocation_time_invalid letter_revocation_unknown letter_signature_profile
    letter_signed_attrs_unsupported letter_signed_revision_incomplete letter_signer_name_invalid
    letter_signing_area_occupied letter_stamp_overlap letter_stamp_profile letter_template_unsupported
    letter_timestamp_imprint_mismatch letter_timestamp_invalid letter_timestamp_missing letter_timestamp_profile
    letter_timestamp_time_invalid letter_timestamp_usage_invalid letter_unaccounted_content letter_unsigned_gap
    letter_unsigned_revision letter_unsupported_char letter_untrusted_issuer letter_unverified letter_weak_hash
    letter_widget_invalid letter_xref_conflict letter_xref_duplicate letter_xref_invalid pdf_ambiguous_transform
    pdf_bad_byterange pdf_bad_magic pdf_clipped_text pdf_contents_bad_der pdf_contents_bad_hex
    pdf_contents_bad_padding pdf_contents_gap_mismatch pdf_decoded_limit_exceeded pdf_duplicate_object pdf_empty
    pdf_forbidden_aa pdf_forbidden_embeddedfiles pdf_forbidden_encrypt pdf_forbidden_filespec
    pdf_forbidden_gotor pdf_forbidden_importdata pdf_forbidden_javascript pdf_forbidden_js pdf_forbidden_launch
    pdf_forbidden_openaction pdf_forbidden_richmedia pdf_forbidden_submitform pdf_forbidden_uri
    pdf_forbidden_xfa pdf_hidden_text pdf_incremental_update pdf_invalid_type pdf_malformed
    pdf_multiple_signatures pdf_overlapping_text pdf_sig_incomplete pdf_too_deep pdf_too_large
    pdf_too_many_objects pdf_unsigned pdf_unsupported_filter pdf_unsupported_font trademark_expired
    trademark_not_yet_active
""".split())


class ProofError(Exception):
    """Typed verification failure carrying only a bounded reason code."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(code)
        self.code = code
        self.message = message or code


@dataclass(frozen=True)
class Versions:
    """One complete set of policy versions. A request names a whole set by its exact stored policy name; no member can
    be chosen on its own. Same sets as src/lib/brand-proof-versions.mjs."""

    policy_version: str
    verifier_version: str
    template_version: str
    wording_version: str
    field_map_version: str
    receipt_version: str
    # v1 needs the certificate to state that the holder is a person; v2 leaves that to the signed name.
    category_required: bool

    @property
    def candidate_kind(self) -> str:
        """What is stored about the holder before the signed letter is matched."""
        return "individual" if self.category_required else "unknown"


V1 = Versions("bp-vida-personal-name-v1", "pyhanko-0.38.2-v2", "bp-letter-2.0", "bp-id-name-v2", "djki-jasper-2p-v2",
              "bp-receipt-v2", True)
V2 = Versions("bp-vida-personal-name-v2", "pyhanko-0.38.2-v3", "bp-letter-3.0", "bp-id-name-v3", "djki-2023-2p-v1",
              "bp-receipt-v3", False)
VERSION_MEMBERS = ("verifier_version", "template_version", "wording_version", "field_map_version", "receipt_version")


# The only policy names there are. No other name stands for one of them.
POLICIES = {versions.policy_version: versions for versions in (V1, V2)}


def versions_for(policy_version: object) -> Versions:
    """The set of a known policy name, for writing its letter or receipt. Anything else is a configuration fault."""
    chosen = POLICIES.get(policy_version) if isinstance(policy_version, str) else None
    if chosen is None:
        raise ProofError("verifier_trust_config_invalid")
    return chosen


def require_versions(stated: object) -> Versions:
    """What a message about new work has to state: a known policy name and all of VERSION_MEMBERS with that policy's own
    values. Nothing is assumed or filled in."""
    if not isinstance(stated, dict):
        raise ProofError("verifier_trust_config_invalid")
    chosen = versions_for(stated.get("policy_version"))
    if any(stated.get(name) != getattr(chosen, name) for name in VERSION_MEMBERS):
        raise ProofError("verifier_trust_config_invalid")
    return chosen


@dataclass(frozen=True)
class TrustBundle:
    root_der: bytes
    intermediate_der: bytes
    stamp_font_sha256: frozenset[str]
    holder_category_label: str | None
    test_only: bool = False
    # Turns one JPEG into (width, height, RGB bytes). See QUALIFIED_PICTURE_DECODER.
    picture_decoder: Callable[[bytes], tuple[int, int, bytes]] | None = None


def _load_pinned(path: str, expected_sha256: str) -> bytes:
    try:
        with open(path, "rb") as fh:
            data = fh.read(16 * 1024 + 1)
        if len(data) > 16 * 1024:
            raise ValueError("oversized")
        entries = list(pem.unarmor(data, multiple=True))
        if len(entries) != 1 or entries[0][0] != "CERTIFICATE":
            raise ValueError("not one certificate")
        der = entries[0][2]
    except (OSError, ValueError) as exc:
        raise ProofError("verifier_trust_config_invalid") from exc
    if hashlib.sha256(der).hexdigest() != expected_sha256:
        raise ProofError("verifier_trust_config_invalid")
    return der


def load_production_trust(trust_dir: str = TRUST_DIR) -> TrustBundle:
    return TrustBundle(
        root_der=_load_pinned(os.path.join(trust_dir, "root-indonesia-ds-g1.pem"), ROOT_SHA256),
        intermediate_der=_load_pinned(os.path.join(trust_dir, "vida-ca.pem"), VIDA_CA_SHA256),
        stamp_font_sha256=APPROVED_STAMP_FONT_SHA256,
        holder_category_label=QUALIFIED_HOLDER_CATEGORY_LABEL,
        picture_decoder=QUALIFIED_PICTURE_DECODER,
    )


def require_canonical_der(data: bytes, code: str) -> None:
    """Every length in the structure is definite and minimal. Contents are left to the typed parsers."""

    def walk(start: int, end: int, depth: int) -> None:
        if depth > 40:
            raise ProofError(code)
        position = start
        while position < end:
            tag = data[position]
            position += 1
            if tag & 0x1F == 0x1F:
                while position < end and data[position] & 0x80:
                    position += 1
                position += 1
            if position >= end:
                raise ProofError(code)
            first = data[position]
            position += 1
            if first < 0x80:
                length = first
            else:
                count = first & 0x7F
                if count == 0 or count > 4 or position + count > end or data[position] == 0:
                    raise ProofError(code)
                length = int.from_bytes(data[position:position + count], "big")
                position += count
                if length < 0x80:
                    raise ProofError(code)
            if position + length > end:
                raise ProofError(code)
            if tag & 0x20:
                walk(position, position + length, depth + 1)
            position += length

    if not data:
        raise ProofError(code)
    walk(0, len(data), 0)


def slice_der_prefix_zero_padded(raw_contents: bytes, allow_ber_indefinite: bool = False) -> bytes:
    """The one DER (or, for the letter profile only, BER indefinite-length) object at the start of a
    signature placeholder; everything after it must be zero. Whole outer object is walked with one
    bounded item/depth budget so constructed descendants cannot bypass accounting."""
    if len(raw_contents) < 2 or raw_contents[0] != 0x30:
        raise ProofError("pdf_contents_bad_der")
    b1 = raw_contents[1]
    if b1 & 0x80 == 0:
        hdr_len = 2
        content_len = b1
        der_end = hdr_len + content_len
        if der_end > len(raw_contents):
            raise ProofError("pdf_contents_bad_der")
        require_canonical_der(raw_contents[:der_end], "pdf_contents_bad_der")
    elif b1 == 0x80:
        if not allow_ber_indefinite:
            raise ProofError("pdf_contents_bad_der")
        pos = 2
        max_items = 4096
        max_depth = 40
        items = 1  # count outer SEQUENCE
        # stack of (is_indefinite, end_or_none)
        stack: list[tuple[bool, int | None]] = [(True, None)]

        def _read_len(buf: bytes, p: int) -> tuple[int | None, int]:
            if p >= len(buf):
                raise ProofError("pdf_contents_bad_der")
            fb = buf[p]
            p += 1
            if fb < 0x80:
                return fb, p
            if fb == 0x80:
                return None, p
            n = fb & 0x7F
            if n == 0 or n > 4 or p + n > len(buf) or buf[p] == 0:
                raise ProofError("pdf_contents_bad_der")
            ln = int.from_bytes(buf[p:p + n], "big")
            p += n
            if ln < 0x80:
                raise ProofError("pdf_contents_bad_der")
            return ln, p

        def _close_definite() -> None:
            while stack and not stack[-1][0]:
                end = stack[-1][1]
                if end is not None and pos == end:
                    stack.pop()
                    continue
                if end is not None and pos > end:
                    raise ProofError("pdf_contents_bad_der")
                break

        while stack:
            _close_definite()
            if not stack:
                break
            if len(stack) > max_depth:
                raise ProofError("pdf_contents_bad_der")
            # End-of-contents marker only valid for indefinite frame.
            if pos + 1 < len(raw_contents) and raw_contents[pos] == 0x00 and raw_contents[pos + 1] == 0x00:
                # Find nearest indefinite frame.
                idx = len(stack) - 1
                while idx >= 0 and not stack[idx][0]:
                    # definite frame must have ended exactly
                    if stack[idx][1] is not None and pos != stack[idx][1]:
                        raise ProofError("pdf_contents_bad_der")
                    idx -= 1
                if idx < 0:
                    raise ProofError("pdf_contents_bad_der")
                # close definite frames above it
                while len(stack) - 1 > idx:
                    top = stack.pop()
                    if top[1] is not None and pos != top[1]:
                        raise ProofError("pdf_contents_bad_der")
                stack.pop()  # close indefinite
                pos += 2
                _close_definite()
                if not stack:
                    der_end = pos
                    break
                continue

            items += 1
            if items > max_items:
                raise ProofError("pdf_contents_bad_der")
            if pos >= len(raw_contents):
                raise ProofError("pdf_contents_bad_der")
            tag = raw_contents[pos]
            pos += 1
            if tag & 0x1F == 0x1F:
                # high-tag-number form
                while pos < len(raw_contents) and raw_contents[pos] & 0x80:
                    pos += 1
                if pos >= len(raw_contents):
                    raise ProofError("pdf_contents_bad_der")
                pos += 1
            ln, pos = _read_len(raw_contents, pos)
            is_constructed = bool(tag & 0x20)
            if ln is None:
                if not is_constructed:
                    raise ProofError("pdf_contents_bad_der")
                stack.append((True, None))
                if len(stack) > max_depth:
                    raise ProofError("pdf_contents_bad_der")
                continue
            if pos + ln > len(raw_contents):
                raise ProofError("pdf_contents_bad_der")
            # For constructed definite elements, descend into children so they are counted/bounded.
            if is_constructed:
                stack.append((False, pos + ln))
                if len(stack) > max_depth:
                    raise ProofError("pdf_contents_bad_der")
                # do not advance pos; children start at pos and must end exactly at pos+ln
            else:
                pos += ln
            _close_definite()
            if not stack:
                der_end = pos
                break
        else:
            raise ProofError("pdf_contents_bad_der")
    else:
        num_len_bytes = b1 & 0x7F
        if num_len_bytes == 0 or num_len_bytes > 4 or 2 + num_len_bytes > len(raw_contents):
            raise ProofError("pdf_contents_bad_der")
        hdr_len = 2 + num_len_bytes
        content_len = int.from_bytes(raw_contents[2:hdr_len], "big")
        if content_len < 0x80:
            raise ProofError("pdf_contents_bad_der")
        der_end = hdr_len + content_len
        if der_end > len(raw_contents):
            raise ProofError("pdf_contents_bad_der")
        require_canonical_der(raw_contents[:der_end], "pdf_contents_bad_der")
    if der_end > len(raw_contents):
        raise ProofError("pdf_contents_bad_der")
    if der_end > MAX_CMS_BYTES:
        raise ProofError("pdf_contents_bad_der")
    if any(byte != 0 for byte in raw_contents[der_end:]):
        raise ProofError("pdf_contents_bad_padding")
    return raw_contents[:der_end]
