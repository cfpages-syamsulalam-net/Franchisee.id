"""The letter's detached signature without signed attributes, its certificate chain and its timestamp.

Keys, hashes and signatures are handled by `cryptography`; path rules by `pyhanko-certvalidator`. Nothing here
fetches anything, and only the two pinned certificates of the trust bundle can anchor a chain.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
from typing import Any

from asn1crypto import cms, core, tsp, x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa, utils
from pyhanko_certvalidator import CertificateValidator, ValidationContext

import brand_proof_policy as policy
from brand_proof_policy import ProofError

STRONG_HASHES = {"sha256": hashes.SHA256, "sha384": hashes.SHA384, "sha512": hashes.SHA512}
RSA_SIGNATURES = {"sha256_rsa": "sha256", "sha384_rsa": "sha384", "sha512_rsa": "sha512"}
UNDERSTOOD_CRITICAL = frozenset({"basic_constraints", "key_usage", "certificate_policies"})
# dnQualifier, userId, commonName, organizationalUnitName, countryName
PERSONAL_SUBJECT = frozenset({"2.5.4.46", "0.9.2342.19200300.100.1.1", "2.5.4.3", "2.5.4.11", "2.5.4.6"})
TIMESTAMP_STATUS = "present_untrusted_time"


def aware(value: dt.datetime) -> dt.datetime:
    return value.replace(tzinfo=dt.timezone.utc) if value.tzinfo is None else value.astimezone(dt.timezone.utc)


def rsa_key(certificate: x509.Certificate) -> rsa.RSAPublicKey | None:
    try:
        key = serialization.load_der_public_key(certificate.public_key.dump())
    except (ValueError, TypeError):
        return None
    return key if isinstance(key, rsa.RSAPublicKey) else None


def rsa_verifies(certificate: x509.Certificate, signature: bytes, data: bytes, hash_name: str) -> bool:
    key = rsa_key(certificate)
    if key is None or hash_name not in STRONG_HASHES:
        return False
    try:
        key.verify(signature, data, padding.PKCS1v15(), STRONG_HASHES[hash_name]())
    except InvalidSignature:
        return False
    return True


def issued_by(child: x509.Certificate, issuer: x509.Certificate) -> bool:
    if child.issuer != issuer.subject:
        return False
    hash_name = RSA_SIGNATURES.get(child["signature_algorithm"]["algorithm"].native)
    if hash_name is None:
        return False
    return rsa_verifies(issuer, child["signature_value"].native, child["tbs_certificate"].dump(), hash_name)


def load_certificate(der: bytes, code: str) -> x509.Certificate:
    try:
        certificate = x509.Certificate.load(der, strict=True)
        certificate.native  # noqa: B018 - full parse is the check
    except Exception as exc:
        raise ProofError(code) from exc
    return certificate


def extension_names(certificate: x509.Certificate) -> dict[str, bool]:
    """Extension identifier to critical flag; a repeated extension is refused."""
    found: dict[str, bool] = {}
    for extension in certificate["tbs_certificate"]["extensions"] or []:
        name = extension["extn_id"].native
        if name in found:
            raise ProofError("letter_cert_extension_unsupported")
        found[name] = bool(extension["critical"].native)
    return found


def key_usage(certificate: x509.Certificate) -> set[str]:
    value = certificate.key_usage_value
    return set(value.native) if value is not None else set()


def check_validity(certificate: x509.Certificate, now: dt.datetime) -> None:
    validity = certificate["tbs_certificate"]["validity"]
    if now < aware(validity["not_before"].native):
        raise ProofError("letter_cert_not_yet_valid")
    if now > aware(validity["not_after"].native):
        raise ProofError("letter_cert_expired")


def _check_common(certificate: x509.Certificate, now: dt.datetime) -> None:
    for name, critical in extension_names(certificate).items():
        if critical and name not in UNDERSTOOD_CRITICAL:
            raise ProofError("letter_cert_extension_unsupported")
    check_validity(certificate, now)


def _check_ca(certificate: x509.Certificate) -> None:
    constraints = certificate.basic_constraints_value
    if constraints is None or not constraints["ca"].native or "key_cert_sign" not in key_usage(certificate):
        raise ProofError("letter_chain_invalid")


def _check_identifiers(child: x509.Certificate, issuer: x509.Certificate) -> None:
    authority = child.authority_key_identifier
    subject = issuer.key_identifier
    if authority is not None and subject is not None and authority != subject:
        raise ProofError("letter_chain_invalid")


def build_chain(leaf: x509.Certificate, embedded: list[x509.Certificate], trust: policy.TrustBundle,
                now: dt.datetime) -> tuple[x509.Certificate, x509.Certificate, x509.Certificate]:
    """Exactly signer, approved issuing authority, pinned root."""
    root = load_certificate(trust.root_der, "verifier_trust_config_invalid")
    intermediate = load_certificate(trust.intermediate_der, "verifier_trust_config_invalid")
    if not issued_by(root, root) or not issued_by(intermediate, root):
        raise ProofError("verifier_trust_config_invalid")
    leaf_der = leaf.dump()
    if not issued_by(leaf, intermediate):
        # A different certificate signed this leaf, or nobody in reach did.
        if any(c.dump() != leaf_der and issued_by(leaf, c) for c in embedded) or leaf.issuer != intermediate.subject:
            raise ProofError("letter_untrusted_issuer")
        raise ProofError("letter_chain_invalid")
    known = {leaf_der, trust.intermediate_der, trust.root_der}
    if any(c.dump() not in known for c in embedded):
        raise ProofError("cms_spare_certificate")

    for certificate in (leaf, intermediate, root):
        _check_common(certificate, now)
    for authority in (intermediate, root):
        _check_ca(authority)
    _check_identifiers(leaf, intermediate)
    _check_identifiers(intermediate, root)
    limit = root.max_path_length
    if limit is not None and limit < 1:
        raise ProofError("letter_chain_invalid")
    if leaf["signature_algorithm"]["algorithm"].native != "sha256_rsa":
        raise ProofError("letter_weak_hash")

    try:
        context = ValidationContext(trust_roots=[root], allow_fetching=False, moment=now)
        validator = CertificateValidator(leaf, intermediate_certs=[intermediate], validation_context=context)
        asyncio.run(validator.async_validate_path())
    except Exception as exc:
        raise ProofError("letter_chain_invalid") from exc
    return leaf, intermediate, root


def personal_common_name(leaf: x509.Certificate) -> str:
    """Checks the personal certificate profile and returns its one common name."""
    constraints = leaf.basic_constraints_value
    if constraints is None or constraints["ca"].native:
        raise ProofError("letter_personal_profile_required")
    usage = key_usage(leaf)
    if not {"digital_signature", "non_repudiation"} <= usage:
        raise ProofError("letter_missing_key_usage")
    if usage & {"key_cert_sign", "crl_sign"}:
        raise ProofError("letter_invalid_key_usage")
    if leaf.extended_key_usage_value is not None:
        raise ProofError("letter_invalid_extended_usage")
    policies = leaf.certificate_policies_value
    identifiers = [item["policy_identifier"].dotted for item in policies] if policies is not None else []
    if len(identifiers) != len(policy.PERSONAL_POLICY_OIDS) or set(identifiers) != policy.PERSONAL_POLICY_OIDS:
        raise ProofError("letter_policy_unsupported")

    values: dict[str, list[Any]] = {}
    for relative in leaf.subject.chosen:
        for attribute in relative:
            values.setdefault(attribute["type"].dotted, []).append(attribute["value"].native)
    if set(values) - PERSONAL_SUBJECT or [str(v) for v in values.get("2.5.4.6", [])] != ["ID"]:
        raise ProofError("letter_personal_profile_required")
    names = values.get("2.5.4.3", [])
    if len(names) != 1 or not isinstance(names[0], str) or not names[0].strip():
        raise ProofError("letter_signer_name_invalid")
    return names[0]


def _check_timestamp(signer_info: cms.SignerInfo, now: dt.datetime, issued_at: dt.datetime,
                     deadline: dt.datetime) -> None:
    attributes = signer_info["unsigned_attrs"]
    if isinstance(attributes, core.Void) or len(attributes) == 0 \
            or not any(a["type"].native == "signature_time_stamp_token" for a in attributes):
        raise ProofError("letter_timestamp_missing")
    if len(attributes) != 1 or len(attributes[0]["values"]) != 1:
        raise ProofError("letter_timestamp_profile")

    invalid = "letter_timestamp_invalid"
    try:
        token = attributes[0]["values"][0]
        if token["content_type"].native != "signed_data":
            raise ProofError(invalid)
        data = token["content"]
        encapsulated = data["encap_content_info"]
        if encapsulated["content_type"].native != "tst_info":
            raise ProofError(invalid)
        body = bytes(encapsulated["content"])
        info = tsp.TSTInfo.load(body, strict=True)
        imprint = info["message_imprint"]
        imprint_hash = imprint["hash_algorithm"]["algorithm"].native
        stamped = bytes(imprint["hashed_message"].native)
        generated = aware(info["gen_time"].native)

        signers = data["signer_infos"]
        if len(signers) != 1:
            raise ProofError(invalid)
        signer = signers[0]
        digest_name = signer["digest_algorithm"]["algorithm"].native
        algorithm = signer["signature_algorithm"]["algorithm"].native
        hash_name = digest_name if algorithm == "rsassa_pkcs1v15" else RSA_SIGNATURES.get(algorithm)
        if imprint_hash not in STRONG_HASHES or digest_name not in STRONG_HASHES or hash_name != digest_name:
            raise ProofError(invalid)

        sid = signer["sid"]
        matches = []
        for choice in data["certificates"]:
            if choice.name != "certificate":
                continue
            certificate = choice.chosen
            if sid.name == "issuer_and_serial_number":
                if certificate.issuer == sid.chosen["issuer"] \
                        and certificate.serial_number == sid.chosen["serial_number"].native:
                    matches.append(certificate)
            elif certificate.key_identifier == sid.chosen.native:
                matches.append(certificate)
        if len(matches) != 1:
            raise ProofError(invalid)
        authority = matches[0]

        signed = signer["signed_attrs"]
        if isinstance(signed, core.Void):
            raise ProofError(invalid)
        values: dict[str, Any] = {}
        for attribute in signed:
            name = attribute["type"].native
            if name in values or len(attribute["values"]) != 1:
                raise ProofError(invalid)
            values[name] = attribute["values"][0]
        if "content_type" not in values or values["content_type"].native != "tst_info" \
                or "message_digest" not in values \
                or values["message_digest"].native != hashlib.new(digest_name, body).digest():
            raise ProofError(invalid)
        covered = signed.dump()
        covered = b"\x31" + covered[1:]
        if not rsa_verifies(authority, signer["signature"].native, covered, hash_name):
            raise ProofError(invalid)
        usage = authority.extended_key_usage_value
        authority_validity = authority["tbs_certificate"]["validity"]
        not_before = aware(authority_validity["not_before"].native)
        not_after = aware(authority_validity["not_after"].native)
    except ProofError:
        raise
    except Exception as exc:
        raise ProofError(invalid) from exc

    if stamped != hashlib.new(imprint_hash, signer_info["signature"].native).digest():
        raise ProofError("letter_timestamp_imprint_mismatch")
    if usage is None or "time_stamping" not in usage.native:
        raise ProofError("letter_timestamp_usage_invalid")
    tolerance = dt.timedelta(seconds=policy.CLOCK_TOLERANCE_SECONDS)
    if generated > now + tolerance or generated < issued_at - tolerance or generated > deadline + tolerance \
            or not not_before <= generated <= not_after:
        raise ProofError("letter_timestamp_time_invalid")


def verify_letter_signature(cms_der: bytes, signed_data: bytes, *, trust: policy.TrustBundle, now: dt.datetime,
                            issued_at: dt.datetime, deadline: dt.datetime) -> dict[str, Any]:
    try:
        content = cms.ContentInfo.load(cms_der, strict=True)
        if content["content_type"].native != "signed_data":
            raise ProofError("cms_bad_content_type")
        data = content["content"]
        encapsulated = data["encap_content_info"]
        if encapsulated["content_type"].native != "data" or not isinstance(encapsulated["content"], core.Void):
            raise ProofError("cms_bad_content_type")
        signers = data["signer_infos"]
        if len(signers) != 1:
            raise ProofError("cms_multiple_signers")
        signer = signers[0]
        digest = signer["digest_algorithm"]["algorithm"].native
        declared = [item["algorithm"].native for item in data["digest_algorithms"]]
        sid = signer["sid"]
        certificates = [] if isinstance(data["certificates"], core.Void) else list(data["certificates"])
        algorithm = signer["signature_algorithm"]["algorithm"].native
        signature = signer["signature"].native
        attributes = signer["signed_attrs"]
    except ProofError:
        raise
    except Exception as exc:
        raise ProofError("cms_malformed") from exc

    if digest in ("sha1", "md5", "sha224", "md2"):
        raise ProofError("letter_weak_hash")
    if digest != "sha256" or declared != ["sha256"]:
        raise ProofError("cms_algorithm_mismatch")
    if sid.name != "issuer_and_serial_number":
        raise ProofError("cms_ambiguous_signer")
    if any(choice.name != "certificate" for choice in certificates):
        raise ProofError("cms_spare_certificate")
    embedded = [load_certificate(choice.chosen.dump(), "cms_malformed") for choice in certificates]
    if len({c.dump() for c in embedded}) != len(embedded):
        raise ProofError("cms_spare_certificate")
    matches = [c for c in embedded
               if c.issuer == sid.chosen["issuer"] and c.serial_number == sid.chosen["serial_number"].native]
    if not matches:
        raise ProofError("cms_missing_signer_cert")
    if len(matches) != 1:
        raise ProofError("cms_ambiguous_signer")
    leaf = matches[0]
    if algorithm not in ("sha256_rsa", "rsassa_pkcs1v15"):
        raise ProofError("cms_algorithm_mismatch")
    key = rsa_key(leaf)
    if key is None or key.key_size < 2048:
        raise ProofError("cms_unsupported_key_type")
    # Present, even if empty, is a different signed message from absent.
    if not isinstance(attributes, core.Void):
        raise ProofError("letter_signed_attrs_unsupported")
    try:
        key.verify(signature, hashlib.sha256(signed_data).digest(), padding.PKCS1v15(),
                   utils.Prehashed(hashes.SHA256()))
    except InvalidSignature as exc:
        raise ProofError("cms_invalid_signature") from exc

    chain = build_chain(leaf, embedded, trust, now)
    common_name = personal_common_name(leaf)
    _check_timestamp(signer, now, issued_at, deadline)
    return {
        "chain": chain,
        "common_name": common_name,
        "signer_fingerprint": hashlib.sha256(leaf.dump()).hexdigest(),
        "timestamp_status": TIMESTAMP_STATUS,
    }
