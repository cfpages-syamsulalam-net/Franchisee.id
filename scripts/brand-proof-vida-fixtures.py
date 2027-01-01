"""Synthetic signed letters of the vida-personal-v1 shape, and the document cases run against the verifier.

Everything is generated in memory with a test hierarchy; no real person, key or certificate is involved.

    python brand-proof-vida-fixtures.py --sign request.json out.json   sign a letter for the handler tests
    python brand-proof-vida-fixtures.py --cases out.json [name ...]    run the acceptance cases
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import importlib.util
import json
import os
import re
import sys
import zlib
from io import BytesIO

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", ".github", "scripts"))

from asn1crypto import cms, core, tsp, x509 as asn1_x509  # noqa: E402
from asn1crypto import ocsp as asn1_ocsp  # noqa: E402
from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import padding, rsa  # noqa: E402
from cryptography.x509 import ocsp  # noqa: E402
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID  # noqa: E402
from pyhanko.pdf_utils.reader import PdfFileReader  # noqa: E402

import brand_proof_policy as policy  # noqa: E402
import brand_proof_verifier as verifier  # noqa: E402

_entry = importlib.util.spec_from_file_location("offline_test", os.path.join(HERE, "brand-proof-offline-test.py"))
offline = importlib.util.module_from_spec(_entry)
_entry.loader.exec_module(offline)

HOLDER = "Budi Sintetis"
CATEGORY_LABEL = "Kategori Pemilik"  # a test-only qualified layout; production qualifies none yet
FONT_PROGRAM = b"\x00\x01\x00\x00SYNTHETIC-PLUS-JAKARTA-SANS-STAND-IN" + bytes(range(256)) * 4
FONT_SHA256 = hashlib.sha256(FONT_PROGRAM).hexdigest()
PLACEHOLDER = 20000
_KEYS: dict[str, rsa.RSAPrivateKey] = {}


def key(name: str, bits: int = 2048) -> rsa.RSAPrivateKey:
    if name not in _KEYS:
        _KEYS[name] = rsa.generate_private_key(public_exponent=65537, key_size=bits)
    return _KEYS[name]


def now_utc() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def der(certificate) -> bytes:
    return certificate.public_bytes(serialization.Encoding.DER)


def asn1(certificate) -> asn1_x509.Certificate:
    return asn1_x509.Certificate.load(der(certificate))


# ------------------------------------------------------------------------------------------- certificates

def _usage(**flags) -> x509.KeyUsage:
    names = ("digital_signature", "content_commitment", "key_encipherment", "data_encipherment", "key_agreement",
             "key_cert_sign", "crl_sign", "encipher_only", "decipher_only")
    return x509.KeyUsage(**{name: bool(flags.get(name)) for name in names})


def _name(common: str, organization: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COUNTRY_NAME, "ID"),
                      x509.NameAttribute(NameOID.ORGANIZATION_NAME, organization),
                      x509.NameAttribute(NameOID.COMMON_NAME, common)])


def issue(subject: x509.Name, public_key, issuer: x509.Name, issuer_key, now: dt.datetime, extensions,
          start_days: int = -365, end_days: int = 365):
    builder = (x509.CertificateBuilder().subject_name(subject).issuer_name(issuer).public_key(public_key)
               .serial_number(x509.random_serial_number())
               .not_valid_before(now + dt.timedelta(days=start_days))
               .not_valid_after(now + dt.timedelta(days=end_days))
               .add_extension(x509.SubjectKeyIdentifier.from_public_key(public_key), critical=False)
               .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()),
                              critical=False))
    for value, critical in extensions:
        builder = builder.add_extension(value, critical=critical)
    return builder.sign(issuer_key, hashes.SHA256())


def authority(name: x509.Name, own_key, issuer: x509.Name, issuer_key, now: dt.datetime):
    return issue(name, own_key.public_key(), issuer, issuer_key, now, [
        (x509.BasicConstraints(ca=True, path_length=None), True),
        (_usage(digital_signature=True, key_cert_sign=True, crl_sign=True), True),
    ], -700, 700)


DISTRIBUTION = x509.CRLDistributionPoints([x509.DistributionPoint(
    full_name=[x509.UniformResourceIdentifier("http://crl.example.test/vida.crl")],
    relative_name=None, reasons=None, crl_issuer=None)])


def make_pki(now: dt.datetime, o: dict) -> dict:
    root_name = _name("Test Root CA Sintetis", "Uji Sintetis")
    ca_name = _name("Test VIDA CA", "PT Identitas Sintetis")
    pki = {"root_name": root_name, "ca_name": ca_name}
    pki["root"] = authority(root_name, key("root"), root_name, key("root"), now)
    pki["ca"] = authority(ca_name, key("ca"), root_name, key("root"), now)

    signer_key = key("small", 1024) if o.get("small_key") else key("signer")
    common = o.get("common_name", HOLDER)
    attributes = [
        x509.NameAttribute(NameOID.DN_QUALIFIER, "dummy-qualifier-001"),
        x509.NameAttribute(NameOID.USER_ID, o.get("user_id", "dummy-user-001")),
        *[x509.NameAttribute(NameOID.COMMON_NAME, value) for value in ([common] if isinstance(common, str) else common)],
        x509.NameAttribute(NameOID.ORGANIZATIONAL_UNIT_NAME, "Perorangan Sintetis"),
        x509.NameAttribute(NameOID.COUNTRY_NAME, o.get("country", "ID")),
    ]
    if o.get("organization"):
        attributes.append(x509.NameAttribute(NameOID.ORGANIZATION_NAME, "PT Contoh Sintetis"))
    policies = o.get("policies", sorted(policy.PERSONAL_POLICY_OIDS))
    extensions = [
        (x509.BasicConstraints(ca=bool(o.get("signer_is_ca")), path_length=None), True),
        (_usage(**o.get("signer_usage", {"digital_signature": True, "content_commitment": True})), True),
        (x509.CertificatePolicies([x509.PolicyInformation(x509.ObjectIdentifier(p), None) for p in policies]), False),
        (DISTRIBUTION, False),
    ]
    if o.get("signer_eku"):
        extensions.append((x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]), False))
    if o.get("unknown_critical"):
        extensions.append((x509.UnrecognizedExtension(x509.ObjectIdentifier("1.3.6.1.4.1.59999.9.9"), b"\x05\x00"),
                           True))
    issuer_name, issuer_key = ca_name, key("ca")
    pki["embedded_ca"] = pki["ca"]
    if o.get("fake_hierarchy"):
        fake_root = authority(root_name, key("fake-root"), root_name, key("fake-root"), now)
        pki["embedded_ca"] = authority(ca_name, key("fake-ca"), root_name, key("fake-root"), now)
        pki["fake_root"] = fake_root
        issuer_key = key("fake-ca")
    if o.get("other_intermediate"):
        issuer_name = _name("Other Issuing CA", "PT Lain Sintetis")
        issuer_key = key("other-ca")
        pki["embedded_ca"] = authority(issuer_name, issuer_key, root_name, key("root"), now)
    start, end = o.get("signer_days", (-30, 300))
    pki["signer"] = issue(x509.Name(attributes), signer_key.public_key(), issuer_name, issuer_key, now,
                          extensions, start, end)
    pki["signer_key"] = signer_key

    responder_extensions = [(x509.BasicConstraints(ca=False, path_length=None), True),
                            (_usage(digital_signature=True), True)]
    if not o.get("responder_without_eku"):
        responder_extensions.append((x509.ExtendedKeyUsage([ExtendedKeyUsageOID.OCSP_SIGNING]), False))
    if not o.get("responder_needs_status"):
        responder_extensions.append((x509.OCSPNoCheck(), False))
    responder_issuer = (root_name, key("root")) if o.get("responder_foreign") else (ca_name, key("ca"))
    pki["responder"] = issue(_name("Test OCSP Responder", "Uji Sintetis"), key("responder").public_key(),
                             *responder_issuer, now, responder_extensions)

    tsa_extensions = [(x509.BasicConstraints(ca=False, path_length=None), True),
                      (_usage(digital_signature=True), True)]
    if not o.get("tsa_without_eku"):
        tsa_extensions.append((x509.ExtendedKeyUsage([ExtendedKeyUsageOID.TIME_STAMPING]), True))
    pki["tsa"] = issue(_name("Test Timestamp Authority", "Uji Sintetis"), key("tsa").public_key(), ca_name,
                       key("ca"), now, tsa_extensions)
    return pki


def trust_spec(pki: dict) -> dict:
    return {
        "root_b64": base64.b64encode(der(pki["root"])).decode("ascii"),
        "intermediate_b64": base64.b64encode(der(pki["ca"])).decode("ascii"),
        "stamp_font_sha256": [FONT_SHA256],
        "holder_category_label": CATEGORY_LABEL,
    }


# ----------------------------------------------------------------------------------------- evidence

def make_ocsp(pki: dict, now: dt.datetime, *, subject="signer", issuer="ca", responder="responder",
              status="good", this_hours=-1, next_hours=24, sign_with=None) -> bytes:
    certificate = pki[subject]
    state = {"good": ocsp.OCSPCertStatus.GOOD, "revoked": ocsp.OCSPCertStatus.REVOKED,
             "unknown": ocsp.OCSPCertStatus.UNKNOWN}[status]
    builder = ocsp.OCSPResponseBuilder().add_response(
        cert=certificate, issuer=pki[issuer], algorithm=hashes.SHA1(), cert_status=state,
        this_update=now + dt.timedelta(hours=this_hours),
        next_update=None if next_hours is None else now + dt.timedelta(hours=next_hours),
        revocation_time=now - dt.timedelta(days=2) if status == "revoked" else None, revocation_reason=None,
    )
    signer_cert = pki[responder]
    builder = builder.responder_id(ocsp.OCSPResponderEncoding.HASH, signer_cert)
    if responder == "responder":
        builder = builder.certificates([signer_cert])
    signing_key = key({"responder": "responder", "ca": "ca", "root": "root"}[responder])
    response = builder.sign(signing_key, hashes.SHA256()).public_bytes(serialization.Encoding.DER)
    # The builder stamps producedAt from the system clock and refuses a mismatched key, so both are set afterwards: a
    # test may sign at a time of its own.
    basic = asn1_ocsp.BasicOCSPResponse.load(
        asn1_ocsp.OCSPResponse.load(response)["response_bytes"]["response"].contents)
    basic["tbs_response_data"]["produced_at"] = now
    basic["signature"] = (key(sign_with) if sign_with else signing_key).sign(
        basic["tbs_response_data"].dump(force=True), padding.PKCS1v15(), hashes.SHA256())
    return asn1_ocsp.OCSPResponse({"response_status": "successful", "response_bytes": {
        "response_type": "basic_ocsp_response", "response": basic}}).dump()


def make_crl(pki: dict, now: dt.datetime, *, issuer="root", revoked=(), this_days=-1, next_days=20, sign_with=None,
             delta=False, users_only=False) -> bytes:
    name = pki["root_name"] if issuer == "root" else pki["ca_name"]
    signing_key = key(sign_with or issuer)
    builder = (x509.CertificateRevocationListBuilder().issuer_name(name)
               .last_update(now + dt.timedelta(days=this_days))
               .next_update(now + dt.timedelta(days=next_days))
               .add_extension(x509.CRLNumber(7), critical=False)
               .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(signing_key.public_key()),
                              critical=False))
    if delta:
        builder = builder.add_extension(x509.DeltaCRLIndicator(3), critical=True)
    if users_only:
        builder = builder.add_extension(x509.IssuingDistributionPoint(
            full_name=None, relative_name=None, only_contains_user_certs=True, only_contains_ca_certs=False,
            only_some_reasons=None, indirect_crl=False, only_contains_attribute_certs=False), critical=True)
    for subject in revoked:
        builder = builder.add_revoked_certificate(
            x509.RevokedCertificateBuilder().serial_number(pki[subject].serial_number)
            .revocation_date(now - dt.timedelta(days=2)).build())
    return builder.sign(signing_key, hashes.SHA256()).public_bytes(serialization.Encoding.DER)


def evidence(pki: dict, now: dt.datetime, o: dict) -> tuple[list[bytes], list[bytes]]:
    ocsps = [make_ocsp(pki, now), make_ocsp(pki, now, subject="tsa")]
    crls = [make_crl(pki, now)]
    if "ocsps" in o:
        ocsps = [make_ocsp(pki, now, **spec) for spec in o["ocsps"]]
    if "crls" in o:
        crls = [make_crl(pki, now, **spec) for spec in o["crls"]]
    return ocsps, crls


# ----------------------------------------------------------------------------------- timestamp and CMS

def make_token(pki: dict, now: dt.datetime, signature: bytes, o: dict) -> cms.ContentInfo:
    stamped = hashlib.sha256(b"other" if o.get("wrong_imprint") else signature).digest()
    info = tsp.TSTInfo({
        "version": "v1", "policy": "1.3.6.1.4.1.59999.3.1",
        "message_imprint": {"hash_algorithm": {"algorithm": "sha256"}, "hashed_message": stamped},
        "serial_number": 7, "gen_time": now + dt.timedelta(seconds=o.get("stamp_offset", -30)),
    })
    body = info.dump()
    attributes = cms.CMSAttributes([
        {"type": "content_type", "values": ["tst_info"]},
        {"type": "message_digest", "values": [hashlib.sha256(body).digest()]},
    ])
    signed = key("tsa").sign(attributes.dump(), padding.PKCS1v15(), hashes.SHA256())
    if o.get("bad_stamp_signature"):
        signed = bytes([signed[0] ^ 1]) + signed[1:]
    certificate = asn1(pki["tsa"])
    return cms.ContentInfo({"content_type": "signed_data", "content": cms.SignedData({
        "version": "v3",
        "digest_algorithms": [{"algorithm": "sha256"}],
        "encap_content_info": {"content_type": "tst_info", "content": info},
        "certificates": [certificate],
        "signer_infos": [{
            "version": "v1",
            "sid": cms.SignerIdentifier({"issuer_and_serial_number": {
                "issuer": certificate.issuer, "serial_number": certificate.serial_number}}),
            "digest_algorithm": {"algorithm": "sha256"},
            "signed_attrs": attributes,
            "signature_algorithm": {"algorithm": "sha256_rsa"},
            "signature": signed,
        }],
    })})


def make_cms(pki: dict, now: dt.datetime, signed_data: bytes, o: dict) -> bytes:
    signer_key = pki["signer_key"]
    message = b"other bytes" if o.get("sign_other_bytes") else signed_data
    signature = signer_key.sign(message, padding.PKCS1v15(), hashes.SHA256())
    leaf = asn1(pki["signer"])
    signer_info = {
        "version": "v1",
        "sid": cms.SignerIdentifier({"issuer_and_serial_number": {
            "issuer": leaf.issuer, "serial_number": leaf.serial_number}}),
        "digest_algorithm": {"algorithm": o.get("digest", "sha256")},
        "signature_algorithm": {"algorithm": "sha256_rsa"},
        "signature": signature,
    }
    if "signed_attrs" in o:
        signer_info["signed_attrs"] = cms.CMSAttributes(
            [] if o["signed_attrs"] == "empty" else [{"type": "content_type", "values": ["data"]}])
    if not o.get("no_timestamp"):
        unsigned = [{"type": "signature_time_stamp_token", "values": [make_token(pki, now, signature, o)]}]
        if o.get("extra_unsigned"):
            unsigned.append({"type": "content_type", "values": ["data"]})
        signer_info["unsigned_attrs"] = unsigned
    certificates = [leaf, asn1(pki["embedded_ca"])]
    if o.get("no_signer_cert"):
        certificates = [asn1(pki["embedded_ca"])]
    if o.get("spare_cert"):
        certificates.append(asn1(pki["tsa"]))
    encapsulated = {"content_type": "data"}
    if o.get("attached"):
        encapsulated["content"] = b"attached"
    infos = [signer_info, signer_info] if o.get("two_signers") else [signer_info]
    return cms.ContentInfo({"content_type": "signed_data", "content": cms.SignedData({
        "version": "v1",
        "digest_algorithms": [{"algorithm": o.get("declared_digest", o.get("digest", "sha256"))}],
        "encap_content_info": encapsulated,
        "certificates": certificates,
        "signer_infos": infos,
    })}).dump()


# ------------------------------------------------------------------------------------------------ PDF

def stream(entries: str, data: bytes) -> bytes:
    return f"<< {entries} /Length {len(data)} >>\nstream\n".encode("latin-1") + data + b"\nendstream"


class Pdf:
    """Appends incremental revisions with real offsets."""

    def __init__(self, base: bytes) -> None:
        self.data = bytearray(base)
        reader = PdfFileReader(BytesIO(base), strict=True)
        trailer = reader.trailer_view
        self.root = trailer.raw_get("/Root").idnum
        self.info = trailer.raw_get("/Info").idnum
        self.size = int(trailer["/Size"])
        catalog = reader.root
        self.pages = catalog.raw_get("/Pages").idnum
        self.page = catalog["/Pages"]["/Kids"].raw_get(0).idnum
        self.prev = int(re.findall(rb"startxref\s+(\d+)\s+%%EOF\s*$", base)[0])
        self.bodies = {num: self._inner(base, num) for num in (self.root, self.pages, self.page)}

    @staticmethod
    def _inner(base: bytes, num: int) -> bytes:
        return re.search(rb"(?:^|\n)%d 0 obj\n<<(.*?)>>\nendobj" % num, base, re.S).group(1).strip()

    def revision(self, objects: list, *, duplicate: int | None = None, omit=(), prev=None, shift=None,
                 trailer_extra: str = "", ending: bytes = b"\n") -> int:
        """objects: (number, body bytes). A repeated number gets its own one-entry subsection per definition."""
        offsets: dict[int, list[int]] = {}
        for num, body in objects:
            offsets.setdefault(num, []).append(len(self.data))
            self.data += b"%d 0 obj\n" % num + body + b"\nendobj\n"
        entries = [(0, None)]
        for num in sorted(offsets):
            if num in omit:
                continue
            definitions = offsets[num] if num == duplicate else offsets[num][:1]
            entries += [(num, at) for at in definitions]
        sections: list[list] = []
        for num, at in entries:
            if sections and sections[-1][-1][0] + 1 == num and num != duplicate and sections[-1][-1][0] != duplicate:
                sections[-1].append((num, at))
            else:
                sections.append([(num, at)])
        table = len(self.data)
        self.data += b"xref\n"
        for section in sections:
            self.data += b"%d %d\n" % (section[0][0], len(section))
            for num, at in section:
                if num == 0:
                    self.data += b"0000000000 65535 f \n"
                else:
                    self.data += b"%010d 00000 n \n" % (at + (1 if shift == num else 0))
        self.size = max([self.size] + [num + 1 for num in offsets])
        self.data += (f"trailer\n<< /Root {self.root} 0 R /Info {self.info} 0 R /Size {self.size} "
                      f"/Prev {self.prev if prev is None else prev} {trailer_extra}>>\n"
                      f"startxref\n{table}\n%%EOF").encode("latin-1") + ending
        self.prev = table
        return table


def cmap() -> bytes:
    return (b"/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) "
            b"/Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n"
            b"1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0001> <0041>\n"
            b"<0002> <0042>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n")


def stamp_objects(pdf: Pdf, o: dict) -> tuple[list, dict]:
    first = pdf.size
    ids = dict(zip(("stamp", "ap", "form", "resources", "fonts", "font", "cid", "unicode", "system",
                    "descriptor", "program"), range(first, first + 11)))
    r = {name: f"{num} 0 R" for name, num in ids.items()}
    rect = o.get("stamp_rect", "[61.0 494.0 238.0 529.0]")
    annots = f"[{r['stamp']}]"
    if o.get("extra_annot"):
        annots = f"[{r['stamp']} {r['stamp']}]"
    page = b"<< " + pdf.bodies[pdf.page] + f" /Annots {annots} >>".encode()
    if o.get("page_rotated"):
        page = page.replace(b"/Annots", b"/Rotate 180 /Annots")
    if o.get("page_resized"):
        page = page.replace(b"595 842", b"595 900")
    second = page
    if o.get("page_definitions_differ"):
        second = page.replace(b"/Annots", b"/Annots ").replace(b"595 842", b"595 843")
    content = o.get("stamp_content", (
        "/F1 8 Tf\n"
        "BT\n"
        "/DeviceRGB cs\n"
        "0 0 0 sc\n"
        "61.0 515.0 Td\n"
        "<0001000200010002000100020001000200010002> Tj\n"
        "ET\n"
    ))
    program = o.get("font_program", FONT_PROGRAM)
    font_name = "PlusJakartaSans-Regular"
    catalog = b"<< " + pdf.bodies[pdf.root] + b" >>"
    extra = o.get("stamp_extra", "")
    objects = [
        (pdf.page, page),
        (pdf.root, catalog),
        (pdf.pages, b"<< " + pdf.bodies[pdf.pages] + b" >>"),
        (ids["stamp"], (f"<< /Type /Annot /Subtype /Stamp /F {o.get('stamp_flags', 708)} /AP {r['ap']} "
                        f"/IT /{o.get('stamp_intent', '3f2a9c10-1b2c-4d5e-8f90-a1b2c3d4e5f60')} /Rect {rect} "
                        f"{extra}>>").encode()),
        (pdf.page, second),
        (ids["ap"], f"<< /N {r['form']} >>".encode()),
        (ids["form"], stream(f"/Type /XObject /Subtype /Form /BBox {o.get('stamp_box', rect)} "
                             f"/Resources {r['resources']}", content.encode("latin-1"))),
        (ids["resources"], f"<< /Font {r['fonts']} >>".encode()),
        (ids["fonts"], f"<< /F1 {o.get('font_target', r['font'])} >>".encode()),
        (ids["font"], (f"<< /Type /Font /BaseFont /{font_name} /Subtype /Type0 /Encoding /Identity-H "
                       f"/DescendantFonts [{r['cid']}] /ToUnicode {r['unicode']} >>").encode()),
        (ids["cid"], (f"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /{font_name} /CIDSystemInfo {r['system']} "
                      f"/FontDescriptor {r['descriptor']} /W [0 [640] {o.get('stamp_widths', '1 25 652')} 26 27 985 28 [693 700]] >>").encode()),
        (ids["unicode"], stream("/Filter /FlateDecode", zlib.compress(o.get("cmap", cmap())))),
        (ids["system"], b"<< /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>"),
        (ids["descriptor"], (f"<< /Type /FontDescriptor /FontName /{font_name} /Flags 4 /FontWeight 400.0 "
                             f"/ItalicAngle 0.0 /FontBBox [-157.0 -240.0 1360.0 1189.0] /Ascent 1038.0 "
                             f"/Descent -222.0 /CapHeight 745.0 /XHeight 536.0 /StemV 197.20999 "
                             f"/FontFile2 {r['program']} >>").encode()),
        (ids["program"], stream(f"/Filter /FlateDecode /Length1 {len(program)}", zlib.compress(program))),
    ]
    if o.get("no_duplicate_page"):
        del objects[4]
    return objects, ids


def image_bytes(width: int, height: int, colors: int, predictor: bool, marker: bytes = b"") -> bytes:
    rows = bytearray()
    for y in range(height):
        row = bytearray((x * 7 + y) % 251 for x in range(width * colors))
        if y == 0 and marker:
            row[:len(marker)] = marker
        rows += (b"\x00" if predictor else b"") + bytes(row)
    return bytes(rows)


def signature_objects(pdf: Pdf, stamp: dict, o: dict) -> tuple[list, dict]:
    first = pdf.size
    ids = dict(zip(("widget", "sig", "form", "image", "parms", "mask"), range(first, first + 6)))
    r = {name: f"{num} 0 R" for name, num in ids.items()}
    width, height = o.get("image_size", (1000, 269))
    marker = b"\n%%EOF\nstartxref\n9\n%%EOF\n1 0 obj\n" if o.get("markers_in_image") else b""
    # Keep marker-bearing fixtures small to avoid huge test payloads; dimensions remain valid.
    raw_w, raw_h = (min(width, 200), min(height, 60)) if marker else (width, height)
    raw = image_bytes(raw_w, raw_h, 3, True, marker)
    mask = image_bytes(raw_w, raw_h, 1, False)
    acroform = o.get("acroform", f"<< /Fields [{r['widget']}] /SigFlags 3 >>")
    catalog = b"<< " + pdf.bodies[pdf.root] + f" /AcroForm {acroform} {o.get('catalog_extra', '')}>>".encode()
    if stamp.get('stamp') is None:
        annots = f"[{r['widget']}]"
    else:
        annots = f"[{stamp['stamp']} 0 R {r['widget']}]"
    page = b"<< " + pdf.bodies[pdf.page] + f" /Annots {annots} >>".encode()
    placeholder = "<" + "0" * (PLACEHOLDER * 2) + ">"
    signature = (f"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /M (D:20300101000000+07'00') "
                 f"/Contents {placeholder} /ByteRange [0 0000000000 0000000000 0000000000] "
                 f"{o.get('signature_extra', '')}>>")
    content = o.get("signature_content", "0 0 204 55 re q q 204 0 0 55 0 0 cm /Im1 Do Q Q")
    predictor = o.get("predictor", 15)
    objects = [
        (pdf.root, catalog),
        (ids["widget"], (f"<< /FT /Sig /Type /Annot /Subtype /Widget /F 132 /T (Signature1) /V {r['sig']} "
                         f"/P {o.get('widget_page', pdf.page)} 0 R "
                         f"/Rect {o.get('widget_rect', '[54.0 545.0 258.0 600.0]')} "
                         f"/AP << /N {r['form']} >> >>").encode()),
        (ids["sig"], signature.encode()),
        (pdf.page, page),
        (ids["form"], stream(f"/Type /XObject /Subtype /Form /Resources << /XObject << /Im1 {r['image']} >> >> "
                             f"/FormType 1 /BBox [0.0 0.0 204.0 55.0]", content.encode("latin-1"))),
        (ids["image"], stream(f"/Type /XObject /Subtype /Image /Filter /FlateDecode /BitsPerComponent 8 "
                              f"/Width {width} /Height {height} /ColorSpace /DeviceRGB /DecodeParms {r['parms']} "
                              f"/SMask {r['mask']}", zlib.compress(raw, 0 if marker else 6))),
        (ids["parms"], f"<< /BitsPerComponent 8 /Predictor {predictor} /Columns {width} /Colors 3 >>".encode()),
        (ids["mask"], stream(f"/Type /XObject /Subtype /Image /Filter /FlateDecode /BitsPerComponent 8 "
                             f"/Width {width} /Height {height} /ColorSpace /DeviceGray", zlib.compress(mask))),
    ]
    if o.get("modify_stamp_in_signing"):
        objects.append((stamp["stamp"], (f"<< /Type /Annot /Subtype /Stamp /F 708 /AP {stamp['ap']} 0 R "
                                         f"/IT /3f2a9c10-1b2c-4d5e-8f90-a1b2c3d4e5f6 "
                                         f"/Rect [61.0 494.0 238.0 529.5] >>").encode()))
    return objects, ids


def dss_objects(pdf: Pdf, pki: dict, now: dt.datetime, signing: dict, o: dict) -> list:
    ocsps, crls = evidence(pki, now, o)
    certificates = [der(pki[name]) for name in ("signer", "ca", "root", "responder", "tsa")]
    number = pdf.size
    dss, vri = number, number + 1
    number += 2
    objects = []

    def add(body: bytes) -> str:
        nonlocal number
        objects.append((number, body))
        number += 1
        return f"{number - 1} 0 R"

    def blob(data: bytes) -> str:
        return add(stream("/Filter /FlateDecode", zlib.compress(data)))

    ocsp_refs = [blob(item) for item in ocsps]
    crl_refs = [blob(item) for item in crls]
    cert_refs = [blob(item) for item in certificates]
    if o.get("garbage_evidence"):
        ocsp_refs.append(blob(b"not evidence"))
    if o.get("too_many_crls"):
        for days in range(2, 20):
            crl_refs.append(blob(make_crl(pki, now, this_days=-1, next_days=days)))
    duplicate_a, duplicate_b = len(certificates) - 1, 1
    cert_list = " ".join(cert_refs)
    if o.get("dss_protected_reference"):
        cert_list += f" {signing['image']} 0 R"
    first_vri = add(f"<< /OCSP [{ocsp_refs[0] if ocsp_refs else ''}] /CRL [{crl_refs[0] if crl_refs else ''}] "
                    f"/Cert [{cert_refs[4]} {cert_refs[0]} {cert_refs[3]}] /TU (D:20300101000000Z) >>".encode())
    others = []
    extra_streams = []
    for index in (duplicate_a, duplicate_b):
        extra_streams.append((number + 3, certificates[index]))
    second_vri = add(f"<< /Cert [{number + 3} 0 R] /TU (D:20300101000000Z) >>".encode())
    third_vri = add(f"<< /Cert [{number + 3} 0 R] /TU (D:20300101000000Z) >>".encode())
    others = [second_vri, third_vri]
    others.append(add(f"<< /Cert [{cert_refs[2]}] /TU (D:20300101000000Z) >>".encode()))
    # the two certificate streams the validation entries point at
    start = number
    objects[-3] = (objects[-3][0], f"<< /Cert [{start} 0 R] /TU (D:20300101000000Z) >>".encode())
    objects[-2] = (objects[-2][0], f"<< /Cert [{start + 1} 0 R] /TU (D:20300101000000Z) >>".encode())
    blob(certificates[duplicate_a])
    blob(certificates[duplicate_b])
    if o.get("unrelated_object"):
        add(b"<< /Unrelated true >>")
    names = [hashlib.sha1(bytes([i])).hexdigest().upper() for i in range(4)]
    mapping = " ".join(f"/{name} {ref}" for name, ref in zip(names, [first_vri, *others]))
    dictionary = (f"<< /VRI {vri} 0 R /OCSPs [{' '.join(ocsp_refs)}] /CRLs [{' '.join(crl_refs)}] "
                  f"/Certs [{cert_list}] >>")
    catalog = (b"<< " + pdf.bodies[pdf.root]
               + f" /AcroForm << /Fields [{signing['widget']} 0 R] /SigFlags 3 >> /DSS {dss} 0 R "
                 f"/Extensions << /ADBE << /BaseVersion /1.7 /ExtensionLevel {o.get('extension_level', 5)} >> >> "
                 f"/Version /1.7 >>".encode())
    if o.get("dss_changes_form"):
        catalog = catalog.replace(b"/SigFlags 3", b"/SigFlags 1")
    result = [(pdf.root, catalog), (dss, dictionary.encode()), (vri, f"<< {mapping} >>".encode()), *objects]
    if o.get("dss_changes_widget"):
        result.append((signing["widget"], b"<< /FT /Sig /Type /Annot /Subtype /Widget /F 2 >>"))
    if o.get("dss_changes_signature"):
        result.append((signing["sig"], b"<< /Type /Sig /Filter /Adobe.PPKLite >>"))
    if o.get("dss_changes_page"):
        result.append((pdf.page, b"<< " + pdf.bodies[pdf.page]
                       + f" /Annots [{signing['widget']} 0 R] >>".encode()))
    return result


def build_letter(base: bytes, pki: dict, now: dt.datetime, o: dict | None = None) -> bytes:
    o = o or {}
    pdf = Pdf(base)
    if o.get("no_stamp"):
        # Signature directly over base (no stamp revision)
        stamp = {"stamp": None, "ap": None}
    else:
        objects, stamp = stamp_objects(pdf, o)
        if o.get("comment_between_objects"):
            pdf.data += b"% hidden\n"
        if o.get("deep_nesting"):
            objects.append((pdf.size + 20, b"[" * 40 + b"]" * 40))
        if o.get("too_many_objects"):
            objects += [(pdf.size + 11 + i, b"null") for i in range(2100)]
        pdf.revision(
            objects,
            duplicate=o.get("duplicate", pdf.page),
            omit=o.get("omit", ()),
            prev=o.get("stamp_prev"),
            shift=o.get("shift_entry"),
            trailer_extra=o.get("trailer_extra", ""),
        )
        if o.get("stamp_only"):
            return bytes(pdf.data)

    signed_objects, signing = signature_objects(pdf, stamp, o)
    revision_start = len(pdf.data)
    pdf.revision(signed_objects, duplicate=None, ending=b"")
    end_of_revision = len(pdf.data)
    pdf.data += o.get("signing_ending", b"\r\n")

    text = bytes(pdf.data)
    open_at = text.index(b"/Contents <", revision_start) + len(b"/Contents ")
    close_at = open_at + PLACEHOLDER * 2 + 2
    covered = end_of_revision + o.get("cover_delta", 0)
    ranges = [0, open_at + o.get("range_start_delta", 0), close_at, covered - close_at]
    ranges = o.get("ranges", ranges)
    field = f"[{ranges[0]} {ranges[1]:<10d} {ranges[2]:<10d} {ranges[3]:<10d}]".encode()
    if "range_text" in o:
        field = o["range_text"]
    marker = b"[0 0000000000 0000000000 0000000000]"
    at = text.index(marker, revision_start)
    pdf.data[at:at + len(marker)] = field.ljust(len(marker))
    signed_data = bytes(pdf.data[:open_at]) + bytes(pdf.data[close_at:covered])
    container = make_cms(pki, now, signed_data, o)
    if o.get("zero_tail"):
        # A container whose own last byte is zero: only the DER length may decide where it ends.
        for offset in range(31, 2000):
            if container.endswith(b"\x00"):
                break
            container = make_cms(pki, now, signed_data, {**o, "stamp_offset": -offset})
        assert container.endswith(b"\x00")
    der = bytes(container)
    if der[0] != 0x30:
        raise RuntimeError("expected CMS SEQUENCE")
    b1 = der[1]
    hdr_len = 2 if b1 < 0x80 else 2 + (b1 & 0x7F)
    if o.get("ber_nested"):
        # Nested BER: wrap the original explicit [0] certs payload in indefinite [0]
        # and the whole ContentInfo payload in indefinite SEQUENCE, each with its own end marker.
        payload = der[hdr_len:]
        pos = 0
        certs_start = certs_end = None
        while pos < len(payload):
            tag_start = pos
            tag = payload[pos]
            pos += 1
            if tag & 0x1F == 0x1F:
                while pos < len(payload) and payload[pos] & 0x80:
                    pos += 1
                pos += 1
            if pos >= len(payload):
                raise RuntimeError("truncated CMS payload")
            fb = payload[pos]
            pos += 1
            if fb < 0x80:
                ln = fb
            elif fb == 0x80:
                raise RuntimeError("unexpected indefinite length in DER payload")
            else:
                n = fb & 0x7F
                ln = int.from_bytes(payload[pos:pos + n], "big")
                pos += n
            end = pos + ln
            if tag == 0xA0 and certs_start is None:
                certs_start, certs_end = tag_start, end
            pos = end
        if certs_start is None:
            raise RuntimeError("missing certs [0] in CMS payload")
        inner_hdr = 2 if payload[certs_start + 1] < 0x80 else 2 + (payload[certs_start + 1] & 0x7F)
        inner = payload[certs_start + inner_hdr:certs_end]
        indefinite_certs = b"\xA0\x80" + inner + b"\x00\x00"
        new_payload = payload[:certs_start] + indefinite_certs + payload[certs_end:]
        wrapped = b"\x30\x80" + new_payload + b"\x00\x00"
    elif o.get("ber_indefinite"):
        # Real BER CMS: keep the CMS top-level SEQUENCE tag but make its length indefinite and append EOC.
        # Nested SEQUENCEs remain definite-length (valid BER form observed in the wild).
        wrapped = b"\x30\x80" + der[hdr_len:] + b"\x00\x00"
    else:
        wrapped = der
    encoded = wrapped.hex().encode()
    assert len(encoded) <= PLACEHOLDER * 2, len(encoded)
    padded = encoded.ljust(PLACEHOLDER * 2, b"0")
    # Apply one requested error last so it cannot be erased by encoding choices.
    err_flags = [k for k in ("bad_hex", "bad_der", "bad_padding") if o.get(k)]
    if len(err_flags) > 1:
        raise RuntimeError("mutually exclusive error flags: " + ",".join(err_flags))
    if o.get("bad_hex"):
        padded = padded[:-1] + b"g"
    if o.get("bad_der"):
        # Replace the two leading octets with an invalid length header (not a no-op).
        padded = b"3085" + padded[4:]
    if o.get("bad_padding"):
        padded = padded[:-1] + b"1"
    pdf.data[open_at + 1:close_at - 1] = padded
    if o.get("no_evidence_revision"):
        return bytes(pdf.data)

    pdf.revision(dss_objects(pdf, pki, now, signing, o), duplicate=None)
    if o.get("extra_revision"):
        pdf.revision([(pdf.root, b"<< " + pdf.bodies[pdf.root] + b" >>")], duplicate=None)
    pdf.data += o.get("trailing", b"")
    return bytes(pdf.data)


# ------------------------------------------------------------------------------- independent fixture checks

def _ber_end(data: bytes, at: int, indefinite: list) -> int:
    """Where the value that starts at `at` ends, noting every indefinite length."""
    tag, at = data[at], at + 1
    assert tag & 0x1F != 0x1F, "no long tags in this shape"
    first, at = data[at], at + 1
    if first == 0x80:
        indefinite.append(tag)
        while data[at:at + 2] != b"\x00\x00":
            at = _ber_end(data, at, indefinite)
        return at + 2
    if first < 0x80:
        return at + first
    size = first & 0x7F
    return at + size + int.from_bytes(data[at:at + size], "big")


def assert_shape(base: bytes, signed: bytes, pki: dict, o: dict) -> None:
    """Looks at the fixture without the code under test, so a broken builder cannot pass quietly. The measured file is
    real/signed-shape.txt: base, stamp (absent when signed directly), signature, evidence."""
    stamped = not o.get("no_stamp")
    assert signed.startswith(base)
    assert len(re.findall(rb"\nstartxref\n", signed)) == (4 if stamped else 3)
    reader = PdfFileReader(BytesIO(base), strict=True)
    page = reader.root["/Pages"]["/Kids"].raw_get(0).idnum
    tables = [part.split(b"trailer")[0] for part in signed[len(base):].split(b"\nxref\n")[1:]]
    repeats = [len(re.findall(rb"(?:^|\n)%d 1\n" % page, table)) for table in tables]
    if stamped:
        assert repeats[0] == 2 and all(count <= 1 for count in repeats[1:]), repeats
    else:
        assert all(count <= 1 for count in repeats), repeats
    ranges = [int(v) for v in re.search(rb"/ByteRange \[0 (\d+) +(\d+) +(\d+)", signed).groups()]
    start, after, length = ranges
    assert signed[start:start + 1] == b"<" and signed[after - 1:after] == b">"
    assert after - start == PLACEHOLDER * 2 + 2, "a placeholder of 20,000 bytes"
    assert signed[after + length - 5:after + length] == b"%%EOF"
    assert signed[after + length:after + length + 2] == b"\r\n", "two bytes between the covered end and the evidence"
    assert signed[after + length + 2:after + length + 3].isdigit(), "and nothing more"
    raw = bytes.fromhex(signed[start + 1:after - 1].decode())
    content = cms.ContentInfo.load(raw, strict=False)
    signer = content["content"]["signer_infos"][0]
    assert isinstance(signer["signed_attrs"], core.Void), "signed attributes must be absent"
    token = signer["unsigned_attrs"][0]["values"][0]
    info = tsp.TSTInfo.load(bytes(token["content"]["encap_content_info"]["content"]))
    assert info["message_imprint"]["hashed_message"].native == hashlib.sha256(signer["signature"].native).digest()
    pki["signer_key"].public_key().verify(signer["signature"].native, signed[:start] + signed[after:after + length],
                                          padding.PKCS1v15(), hashes.SHA256())
    dss = re.search(rb"<< /VRI \d+ 0 R /OCSPs \[(.*?)\] /CRLs \[(.*?)\] /Certs \[(.*?)\] >>", signed)
    assert [item.count(b" R") for item in dss.groups()] == [2, 1, 5]
    assert len(re.findall(rb"/[0-9A-F]{40} \d+ 0 R", signed)) == 4
    if not o.get("ber_nested"):
        return

    # The measured features, each read back from the bytes.
    indefinite: list = []
    end = _ber_end(raw, 0, indefinite)
    assert indefinite == [0x30, 0xA0], "the container and its certificates have indefinite lengths"
    assert len(raw) == PLACEHOLDER and end < len(raw) and not raw[end:].strip(b"\x00"), "zeros fill the rest"
    if stamped:
        drawn = b"/F1 24 Tf BT /DeviceRGB cs 0 0 0 sc 61 502 Td <" + b"0001" * 11 + b"0002> Tj ET"
        assert drawn in signed, "the stamp's own operators: 24 pt at (61, 502)"
        first, other = (int(v) for v in re.search(rb"/W \[0 \[640\] 1 \[(\d+) (\d+)\]", signed).groups())
        right = 61 + (11 * first + other) * 24 / 1000
        assert b"/BBox [61.0 494.0 238.0 529.0]" in signed and 238 < right < 241, f"clipped at the box: {right}"
    assert b"stream\n0 0 204 55 re q q 204 0 0 55 0 0 cm /Im1 Do Q Q\nendstream" in signed, "an unpainted box, then the image"
    assert re.search(rb"/Subtype /Image [^\n]*/ColorSpace /DeviceRGB [^\n]*/SMask \d+ 0 R", signed)
    assert re.search(rb"/Subtype /Image [^\n]*/ColorSpace /DeviceGray", signed)

    def stored(reference: bytes) -> bytes:
        number = int(reference.split()[0])
        body = re.search(rb"\n%d 0 obj\n<< /Filter /FlateDecode /Length (\d+) >>\nstream\n" % number, signed)
        return zlib.decompress(signed[body.end():body.end() + int(body.group(1))])

    ocsps, crls = (re.findall(rb"\d+ 0 R", item) for item in dss.groups()[:2])
    for reference in ocsps:
        single = ocsp.load_der_ocsp_response(stored(reference))
        assert single.next_update_utc is None, "neither status answer states an end"
    crl = x509.load_der_x509_crl(stored(crls[0]))
    assert (crl.next_update_utc - crl.last_update_utc).days == 182, "the long list of the root"


# ------------------------------------------------------------------------------------------------- cases

def base_letter(holder: str = HOLDER, **extra) -> bytes:
    payload = {
        "revision_id": "bp_dummy_revision", "account_ref": "user_dummy", "account_identity": "ident_dummy",
        "publication_id": "pub_dummy", "franchise_id": "fr_dummy", "slug": "kopi-sintetis",
        "brand_name": "Kopi Sintetis", "registration_number": "IDM000123456", "trademark_class": "43",
        "goods_services": "Jasa penyediaan makanan dan minuman, kafe dan restoran", "holder_name": holder,
        "certificate_sha256": "c" * 64, "policy_version": policy.V1.policy_version,
        "public_contacts": ["08000000000"], "permission_end": "2035-01-01", "nonce": "d" * 64,
        "deadline_at": "2035-01-01 00:00:00", **extra,
    }
    return verifier.generate_authorization_letter_pdf(payload)["pdf_bytes"]


def request_for(base: bytes, signed: bytes, pki: dict, now: dt.datetime, holder: str = HOLDER, **extra) -> dict:
    return {
        "op": "verify_letter",
        "policy": {name: getattr(policy.V1, name) for name in ("policy_version", *policy.VERSION_MEMBERS)},
        "signed_letter_b64": base64.b64encode(signed).decode(),
        "base_pdf_b64": base64.b64encode(base).decode(),
        "expected_holder_name": holder, "holder_kind": "individual",
        "issued_at": (now - dt.timedelta(hours=1)).isoformat(),
        "deadline_at": (now + dt.timedelta(hours=23)).isoformat(),
        "now_iso": now.isoformat(), "test_trust": trust_spec(pki), **extra,
    }


OCSP_TSA = {"subject": "tsa"}
ROOT_CRL = {}


# The signed shape measured on a real letter (review 16), every feature at once: a 24 pt clipped run with two glyph
# widths, an unpainted rectangle before the image, the full image and mask, nested BER and the long status lists.
REAL_SHAPE = {
    "stamp_content": "/F1 24 Tf BT /DeviceRGB cs 0 0 0 sc 61 502 Td <" + "0001" * 11 + "0002> Tj ET",
    "stamp_widths": "1 [623 622] 3 25 652",
    "ber_nested": True,
    "ocsps": [{"next_hours": None}, {"subject": "tsa", "next_hours": None}],
    "crls": [{"this_days": -105, "next_days": 77}],
}


def cases() -> list[tuple[str, str, dict]]:
    """name, expected result ("ok" or the reason code), builder and request options."""
    ca_crl = {"issuer": "ca", "next_days": 5}
    out = "ok"
    return [
        # A. structure and permitted changes
        ("01 four revisions accepted", out, {}),
        ("02 single page definition accepted", out, {"no_duplicate_page": True, "shape": False}),
        ("01r real signed shape, stamp then signature", out, dict(REAL_SHAPE)),
        ("02r real signed shape, direct signing", out, {**REAL_SHAPE, "no_stamp": True}),
        ("35j bad hex in the real signed shape", "pdf_contents_bad_hex", {**REAL_SHAPE, "bad_hex": True}),
        ("05 changed original byte", "letter_base_modified", {"patch": (30, b"\x00")}),
        ("06 another proof's letter", "letter_base_modified", {"other_base": True}),
        ("07 truncated file", "pdf_malformed", {"truncate": 40}),
        ("08 extra revision", "letter_unsigned_revision", {"extra_revision": True}),
        ("09 wrong predecessor", "letter_xref_invalid", {"stamp_prev": 9}),
        ("10 other object repeated", "letter_xref_duplicate", {"duplicate_object": "pages"}),
        ("11 page definitions differ", "letter_xref_conflict", {"page_definitions_differ": True}),
        ("12 wrong object location", "letter_xref_invalid", {"shift_entry": 1}),
        ("13a object missing from the table", "letter_unaccounted_content", {"omit": (10,)}),
        ("13b comment between objects", "letter_unaccounted_content", {"comment_between_objects": True}),
        ("14 readers disagree", "letter_parser_disagreement", {"stamp_extra": "/NM (a\\qb) "}),
        ("15a encryption entry", "letter_pdf_profile", {"trailer_extra": "/Encrypt 2 0 R "}),
        ("15b hybrid table", "letter_pdf_profile", {"trailer_extra": "/XRefStm 9 "}),
        ("16 markers inside a stream", out, {"markers_in_image": True, "image_size": (100, 27)}),
        ("17a page rotated", "letter_base_modified", {"page_rotated": True}),
        ("17b page resized", "letter_base_modified", {"page_resized": True}),
        ("18 font aimed at the letter's own", "letter_resource_invalid", {"font_target": "3 0 R"}),
        ("19 stamp outside its place", "letter_stamp_overlap", {"stamp_rect": "[61.0 440.0 238.0 475.0]"}),
        ("20 stamp over the statement", "letter_stamp_overlap", {"stamp_rect": "[61.0 740.0 238.0 775.0]"}),
        ("21a external operator", "letter_appearance_unsupported", {"stamp_content": "q /X Do Q\n"}),
        ("21b unapproved font program", "letter_appearance_unsupported", {"font_program": b"other program"}),
        ("21c no approved font at all", "verifier_trust_config_invalid", {"no_fonts": True}),
        ("21d executable character map", "letter_appearance_unsupported", {"cmap": b"/X usecmap\n"}),
        ("22 text painted outside", "letter_appearance_bounds",
         {"stamp_content": "BT /F1 9 Tf 1 0 0 1 230 505 Tm <00010002> Tj ET\n"}),
        ("23 second stamp", "letter_annotation_forbidden", {"extra_annot": True}),
        ("24 action on the stamp", "letter_annotation_forbidden", {"stamp_extra": "/A << /S /URI >> "}),
        ("24b embedded files added", "letter_base_modified", {"catalog_extra": "/Names << /EmbeddedFiles 2 0 R >> "}),
        ("25a widget on another page", "letter_widget_invalid", {"widget_page": 2}),
        ("25b second field", "letter_multiple_signatures", {"acroform": "<< /Fields [18 0 R 18 0 R] /SigFlags 3 >>"}),
        ("25c widget over the statement", "letter_stamp_overlap", {"widget_rect": "[54.0 640.0 258.0 695.0]"}),
        ("25d open action added", "letter_base_modified", {"catalog_extra": "/OpenAction 2 0 R "}),
        ("25e modification permissions", "letter_signature_profile", {"catalog_extra": "/Perms << >> "}),
        ("25f certification transform", "letter_signature_profile", {"signature_extra": "/Reference [] "}),
        ("26 stamp changed while signing", "letter_base_modified", {"modify_stamp_in_signing": True}),
        ("27a unsupported predictor", "letter_appearance_unsupported", {"predictor": 2}),
        ("27b oversized image", "letter_appearance_unsupported", {"image_size": (5000, 27)}),
        ("27c image drawn outside", "letter_appearance_bounds", {"signature_content": "q 204 0 0 90 0 0 cm /Im1 Do Q"}),
        ("27d extra drawing", "letter_appearance_unsupported",
         {"signature_content": "q 204 0 0 55 0 0 cm /Im1 Do 0 0 10 10 re f Q"}),
        ("28a nesting", "pdf_too_deep", {"deep_nesting": True}),
        ("28b objects", "pdf_too_many_objects", {"too_many_objects": True}),
        ("28c decoded size", "pdf_decoded_limit_exceeded", {"font_program": b"\x00" * (17 * 1024 * 1024)}),
        ("unsigned original", "pdf_unsigned", {"upload_base": True}),
        ("stamped but unsigned", "pdf_unsigned", {"stamp_only": True}),
        # B. signature bytes and container
        ("30 signature over other bytes", "cms_invalid_signature", {"sign_other_bytes": True}),
        ("31a empty last range", "pdf_bad_byterange", {"ranges": [0, 100, 200, 0]}),
        ("31b three values", "pdf_bad_byterange", {"range_text": b"[0 10 20]"}),
        ("31c does not start at zero", "pdf_bad_byterange", {"ranges": [1, 100, 200, 10]}),
        ("31d past the end", "pdf_bad_byterange", {"ranges": [0, 100, 200, 999999999]}),
        ("32 gap moved", "pdf_contents_gap_mismatch", {"range_start_delta": -1}),
        ("33 range ends early", "letter_signed_revision_incomplete", {"cover_delta": -7}),
        ("34 uncovered bytes before evidence", "letter_unsigned_gap", {"signing_ending": b"\r\n \r\n"}),
        ("35a bad hexadecimal", "pdf_contents_bad_hex", {"bad_hex": True}),
        ("35b malformed length header", "pdf_contents_bad_der", {"bad_der": True}),
        ("35c ber indefinite length accepted", out, {"ber_indefinite": True}),
        ("35d bad hex in ber_indefinite", "pdf_contents_bad_hex", {"ber_indefinite": True, "bad_hex": True}),
        ("35e bad padding in ber_indefinite", "pdf_contents_bad_padding", {"ber_indefinite": True, "bad_padding": True}),
        ("35f bad der in ber_indefinite", "pdf_contents_bad_der", {"ber_indefinite": True, "bad_der": True}),
        ("35g bad hex in ber_nested", "pdf_contents_bad_hex", {"ber_nested": True, "bad_hex": True}),
        ("35h bad padding in ber_nested", "pdf_contents_bad_padding", {"ber_nested": True, "bad_padding": True}),
        ("35i bad der in ber_nested", "pdf_contents_bad_der", {"ber_nested": True, "bad_der": True}),
        ("36 data in the padding", "pdf_contents_bad_padding", {"bad_padding": True}),
        ("36b nonzero after ber", "pdf_contents_bad_padding", {"ber_indefinite": True, "bad_padding": True}),
        ("37 zero byte ends the container", out, {"zero_tail": True}),
        ("38 two signers", "cms_multiple_signers", {"two_signers": True}),
        ("39 attached content", "cms_bad_content_type", {"attached": True}),
        ("40a signer certificate absent", "cms_missing_signer_cert", {"no_signer_cert": True}),
        ("40b unrelated certificate", "cms_spare_certificate", {"spare_cert": True}),
        ("41a signed attributes", "letter_signed_attrs_unsupported", {"signed_attrs": "one"}),
        ("41b empty signed attributes", "letter_signed_attrs_unsupported", {"signed_attrs": "empty"}),
        ("42a SHA-1", "letter_weak_hash", {"digest": "sha1"}),
        ("42b digest mismatch", "cms_algorithm_mismatch", {"declared_digest": "sha384"}),
        ("42c small key", "cms_unsupported_key_type", {"small_key": True}),
        # C. evidence revision
        ("45 no evidence revision", "letter_dss_missing", {"no_evidence_revision": True}),
        ("47a form changed after signing", "letter_postsign_modified", {"dss_changes_form": True}),
        ("47b widget changed after signing", "letter_postsign_modified", {"dss_changes_widget": True}),
        ("47c signature changed after signing", "letter_postsign_modified", {"dss_changes_signature": True}),
        ("48 page changed after signing", "letter_postsign_modified", {"dss_changes_page": True}),
        ("49 evidence points at the signature image", "letter_dss_invalid", {"dss_protected_reference": True}),
        ("50 unrelated object", "letter_dss_invalid", {"unrelated_object": True}),
        ("51 other extension level", "letter_dss_catalog_invalid", {"extension_level": 8}),
        ("52a invalid evidence", "letter_dss_evidence_invalid", {"garbage_evidence": True}),
        ("52b too many lists", "letter_dss_limit", {"too_many_crls": True}),
        ("55 trailing bytes", "letter_unaccounted_content", {"trailing": b"trailing data\n"}),
        # D. certificates and timestamp
        ("57 look-alike hierarchy", "letter_untrusted_issuer", {"fake_hierarchy": True}),
        ("58 another issuing authority", "letter_untrusted_issuer", {"other_intermediate": True}),
        ("59 broken certificate signature", "letter_chain_invalid", {"corrupt_certificate": True}),
        ("60a expired", "letter_cert_expired", {"signer_days": (-300, -1)}),
        ("60b not yet valid", "letter_cert_not_yet_valid", {"signer_days": (1, 300)}),
        ("61a no non-repudiation", "letter_missing_key_usage", {"signer_usage": {"digital_signature": True}}),
        ("61b certificate signing usage", "letter_invalid_key_usage",
         {"signer_usage": {"digital_signature": True, "content_commitment": True, "key_cert_sign": True},
          "signer_is_ca": False}),
        ("61c extended usage", "letter_invalid_extended_usage", {"signer_eku": True}),
        ("62 other policy", "letter_policy_unsupported", {"policies": ["2.16.360.1.1.1.3.12.4.4.2", "1.2.3"]}),
        ("63a organisation certificate", "letter_personal_profile_required", {"organization": True}),
        ("63b authority as signer", "letter_personal_profile_required", {"signer_is_ca": True}),
        ("63c other country", "letter_personal_profile_required", {"country": "SG"}),
        ("64 two common names", "letter_signer_name_invalid", {"common_name": [HOLDER, "Orang Lain"]}),
        ("65 unknown critical extension", "letter_cert_extension_unsupported", {"unknown_critical": True}),
        ("66 no timestamp", "letter_timestamp_missing", {"no_timestamp": True}),
        ("67 extra unsigned attribute", "letter_timestamp_profile", {"extra_unsigned": True}),
        ("68 stamp of other signature", "letter_timestamp_imprint_mismatch", {"wrong_imprint": True}),
        ("69 stamper without the usage", "letter_timestamp_usage_invalid", {"tsa_without_eku": True}),
        ("70a stamp from the future", "letter_timestamp_time_invalid", {"stamp_offset": 3600}),
        ("70b stamp before the letter", "letter_timestamp_time_invalid", {"stamp_offset": -7200}),
        ("70c bad stamp signature", "letter_timestamp_invalid", {"bad_stamp_signature": True}),
        ("72 request brings its own anchor", "verifier_trust_config_invalid", {"request_anchor": True}),
        # E. revocation
        ("74 list covers the signer", out, {"ocsps": [OCSP_TSA], "crls": [ROOT_CRL, ca_crl], "shape": False}),
        ("75 issuer signs the response", out, {"ocsps": [{"responder": "ca"}, OCSP_TSA]}),
        ("77 responder without the usage", "letter_ocsp_responder_invalid", {"responder_without_eku": True}),
        ("78 responder of another issuer", "letter_ocsp_responder_invalid", {"responder_foreign": True}),
        ("79a responder status unknown to us", "letter_revocation_missing", {"responder_needs_status": True}),
        ("79b responder status supplied", out, {"responder_needs_status": True, "crls": [ROOT_CRL, ca_crl], "shape": False}),
        ("80a response signed by another key", "letter_ocsp_invalid", {"ocsps": [{"sign_with": "tsa"}, OCSP_TSA]}),
        ("80b response for another serial", "letter_revocation_missing", {"ocsps": [OCSP_TSA, OCSP_TSA]}),
        ("80c wrong issuer key", "letter_ocsp_target_invalid", {"ocsps": [{"issuer": "other_ca_same_name"}, OCSP_TSA]}),
        ("81 no signer evidence", "letter_revocation_missing", {"ocsps": [OCSP_TSA, OCSP_TSA]}),
        ("82 no authority evidence", "letter_revocation_missing", {"crls": [ca_crl]}),
        ("83a expired response", "letter_revocation_stale", {"ocsps": [{"this_hours": -10, "next_hours": -1}, OCSP_TSA]}),
        ("83b old response", "letter_revocation_stale", {"ocsps": [{"this_hours": -25, "next_hours": 24}, OCSP_TSA]}),
        ("83c no next update", out, {"ocsps": [{"next_hours": None}, {"subject": "tsa", "next_hours": None}], "shape": False}),
        ("83d old authority list", out, {"crls": [{"this_days": -105, "next_days": 77}]}),
        ("84 response from the future", "letter_revocation_time_invalid",
         {"ocsps": [{"this_hours": 2, "next_hours": 24}, OCSP_TSA]}),
        ("85 revoked despite a good answer", "letter_cert_revoked", {"ocsps": [{}, {"status": "revoked"}]}),
        ("86 revoked authority", "letter_cert_revoked", {"crls": [{"revoked": ("ca",)}]}),
        ("87 good and unknown", "letter_revocation_conflict", {"ocsps": [{}, {"status": "unknown"}]}),
        ("88 unknown", "letter_revocation_unknown", {"ocsps": [{"status": "unknown"}, OCSP_TSA]}),
        ("89 list signed by another key", "letter_crl_issuer_invalid", {"crls": [{"sign_with": "other-ca"}]}),
        ("90a delta list", "letter_crl_invalid", {"crls": [{"delta": True}]}),
        ("90b list scoped to users", "letter_crl_invalid", {"crls": [{"users_only": True}]}),
        ("91 bad evidence beside good", "letter_ocsp_invalid", {"ocsps": [{"sign_with": "tsa"}, {}, OCSP_TSA]}),
        # F. names
        ("96 single word name", out, {"common_name": "Suharto", "expected_holder": "SUHARTO"}),
        ("105 provider user id is not a name", "letter_holder_name_mismatch",
         {"common_name": "Orang Lain", "user_id": HOLDER}),
        ("94 upper case signer", out, {"common_name": "BUDI SINTETIS"}),
        ("95 double space holder", out, {"expected_holder": "Budi  Sintetis"}),
        ("99 reordered name", "letter_holder_name_mismatch", {"common_name": "Sintetis Budi"}),
        ("102 extra name", "letter_holder_name_mismatch", {"common_name": "Budi Sintetis Putra"}),
        ("104 invisible character", "letter_signer_name_invalid", {"common_name": "Budi\u200b Sintetis"}),
        ("106 company holder kind", "djki_holder_type_unknown", {"request": {"holder_kind": "unknown"}}),
    ]


NORMALIZE_CASES = [
    ("Budi Santoso", "BUDI SANTOSO", "match"), ("Budi  Santoso", "Budi Santoso", "match"),
    ("Suharto", "SUHARTO", "match"), ("A. Rahman", "A Rahman", "differ"), ("Muhammad Ali", "M. Ali", "differ"),
    ("Siti Aminah", "Aminah Siti", "differ"), ("Jos\u00e9", "Jose", "differ"), ("Jos\u00e9", "Jose\u0301", "match"),
    ("Dr. Budi Santoso", "Budi Santoso", "refused"), ("Budi Santoso", "Budi Santoso Putra", "differ"),
    ("Budi Santoso", "Budi\u200bSantoso", "refused"), ("Budi Santoso", "Budi Santoso 2", "refused"),
    ("Budi Santoso", "\u0411udi Santoso", "refused"), ("Stra\u00dfe Budi", "Strasse Budi", "refused"),
    ("Nur'aini", "NUR'AINI", "match"), ("Anne-Marie", "Anne Marie", "differ"), ("Budi\tSantoso", "Budi Santoso", "refused"),
    ("A.B. Nasution", "A.B. NASUTION", "match"), ("", "Budi", "refused"), ("x" * 301, "x" * 301, "refused"),
]

# What v1 answers. v2 answers the same, except where it says otherwise below.
HOLDER_CASES = [
    ("Budi Santoso", "Perorangan", "individual"), ("Budi Santoso", "Orang Pribadi", "individual"),
    ("Budi Santoso", None, "djki_holder_type_unknown"), ("Budi Santoso", "Lainnya", "djki_holder_type_unknown"),
    ("PT Budi Santoso", None, "djki_organization_holder"), ("P.T. Maju Bersama", None, "djki_organization_holder"),
    ("P T Maju", None, "djki_organization_holder"), ("CV. Maju", None, "djki_organization_holder"),
    ("Maju Jaya Tbk", None, "djki_organization_holder"), ("Maju Sdn. Bhd.", None, "djki_organization_holder"),
    ("Yayasan Maju", None, "djki_organization_holder"), ("Maju Jaya", "Badan Hukum", "djki_organization_holder"),
    ("PT Maju", "Perorangan", "djki_holder_ambiguous"), ("Budi dan Siti", "Perorangan", "djki_multiple_holders"),
    ("Budi & Siti", "Perorangan", "djki_multiple_holders"), ("Budi, Siti", "Perorangan", "djki_multiple_holders"),
    ("Budi qq Siti", "Perorangan", "djki_holder_ambiguous"),
    ("UD Maju", None, "djki_organization_holder"), ("Koperasi Maju", None, "djki_organization_holder"),
    ("Perkumpulan Maju", None, "djki_organization_holder"),
    ("Budi Co", None, "djki_organization_holder"), ("Budi CO", None, "djki_organization_holder"),
    ("Dr. Budi", "Perorangan", "djki_holder_name_invalid"),
]


def run_case(name: str, o: dict, base: bytes, other: bytes) -> str:
    now = now_utc()
    o = dict(o)
    pki = make_pki(now, o)
    if o.get("duplicate_object") == "pages":
        o["duplicate"] = Pdf(base).pages
        o["extra_pages_definition"] = True
    ocsp_specs = o.get("ocsps")
    if ocsp_specs and any(spec.get("issuer") == "other_ca_same_name" for spec in ocsp_specs):
        pki["other_ca_same_name"] = authority(pki["ca_name"], key("other-ca"), pki["root_name"], key("root"), now)
    if o.get("corrupt_certificate"):
        raw = bytearray(der(pki["signer"]))
        raw[-1] ^= 1
        pki["signer"] = x509.load_der_x509_certificate(bytes(raw))
    signed_base = other if o.get("other_base") else base
    if o.get("duplicate_object") == "pages":
        signed = build_with_repeated_pages(signed_base, pki, now, o)
    else:
        signed = build_letter(signed_base, pki, now, o)
    # The accepted files of the measured shape are looked at first, on their own.
    if o.get("shape", True) and name.startswith(("01", "02r")):
        assert_shape(base, signed, pki, o)
    if "patch" in o:
        at, value = o["patch"]
        signed = signed[:at] + value + signed[at + len(value):]
    if "truncate" in o:
        signed = signed[:-o["truncate"]]
    if o.get("upload_base"):
        signed = base
    request = request_for(base, signed, pki, now, o.get("expected_holder", HOLDER), **o.get("request", {}))
    if o.get("no_fonts"):
        request["test_trust"]["stamp_font_sha256"] = []
    if o.get("request_anchor"):
        request["provider_trust_anchors_b64"] = [request["test_trust"]["root_b64"]]
    result = offline.run(request)
    return "ok" if result.get("ok") else result["reason_code"]


def build_with_repeated_pages(base: bytes, pki: dict, now: dt.datetime, o: dict) -> bytes:
    """The page-tree object written twice with the same repeated-subsection trick the page is allowed."""
    pdf = Pdf(base)
    objects, _ = stamp_objects(pdf, {})
    pages = next(item for item in objects if item[0] == pdf.pages)
    objects.append(pages)
    offsets_before = len(pdf.data)
    assert offsets_before == len(base)
    pdf.revision(objects, duplicate=pdf.pages)
    return bytes(pdf.data)


def run_cases(selected: list[str]) -> dict:
    base = base_letter()
    other = base_letter(nonce="e" * 64)
    results = []
    for name, expected, options in cases():
        if selected and not any(name.startswith(prefix) for prefix in selected):
            continue
        try:
            got = run_case(name, options, base, other)
        except Exception as exc:  # a broken fixture is a failed case, never a silent skip
            got = f"fixture error: {type(exc).__name__}: {exc}"
        results.append({"name": name, "expected": expected, "got": got})
    if not selected:
        for left, right, expected in NORMALIZE_CASES:
            try:
                got = "match" if verifier.normalize_person_name(left, "bad") \
                    == verifier.normalize_person_name(right, "bad") else "differ"
            except verifier.ProofError:
                got = "refused"
            results.append({"name": f"name {left[:20]!r} / {right[:20]!r}", "expected": expected, "got": got})
        for holder, category, expected in HOLDER_CASES:
            # D3 (owner 2026-12-30): v2 asks for no individual field; a sole name without a company word is a
            # candidate, "unknown", until the signer's certified name equals it.
            sole = expected in ("individual", "djki_holder_type_unknown")
            for versions, want in ((policy.V1, expected), (policy.V2, "unknown" if sole else expected)):
                try:
                    got = verifier.require_individual_holder(holder, category, versions=versions)
                except verifier.ProofError as err:
                    got = err.code
                results.append({"name": f"{versions.policy_version} holder {holder[:30]!r} as {category!r}",
                                "expected": want, "got": got})
    return {"results": results}


def sign(request: dict) -> dict:
    now = dt.datetime.fromisoformat(request["now_iso"]) if request.get("now_iso") else now_utc()
    options = request.get("options") or {}
    pki = make_pki(now, options)
    signed = build_letter(base64.b64decode(request["base_b64"]), pki, now, options)
    return {"signed_b64": base64.b64encode(signed).decode(), "test_trust": trust_spec(pki)}


def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--cases":
        output = run_cases(sys.argv[3:])
        with open(sys.argv[2], "w", encoding="utf-8") as fh:
            json.dump(output, fh)
        return 0
    if len(sys.argv) == 4 and sys.argv[1] == "--sign":
        with open(sys.argv[2], "r", encoding="utf-8") as fh:
            request = json.load(fh)
        with open(sys.argv[3], "w", encoding="utf-8") as fh:
            json.dump(sign(request), fh)
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
