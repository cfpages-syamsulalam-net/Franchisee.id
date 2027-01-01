"""Offline revocation decision from the evidence a signed letter carries.

The evidence is untrusted input: only what the right issuer signed, for the right certificate, in date, counts. An
authenticated revocation always wins. There is no live lookup and no soft-fail.
"""

from __future__ import annotations

import datetime as dt
import hashlib
from typing import Any

from asn1crypto import core, crl as asn1_crl, ocsp as asn1_ocsp, x509

import brand_proof_policy as policy
from brand_proof_cms import RSA_SIGNATURES, aware, issued_by, key_usage, rsa_verifies
from brand_proof_policy import ProofError

OCSP_MAX_AGE = dt.timedelta(hours=24)
LEAF_CRL_MAX_AGE = dt.timedelta(days=7)
AUTHORITY_CRL_MAX_AGE = dt.timedelta(days=31)
AUTHORITY_CRL_MAX_INTERVAL = dt.timedelta(days=190)
TOLERANCE = dt.timedelta(seconds=policy.CLOCK_TOLERANCE_SECONDS)
NO_CHECK_OID = "1.3.6.1.5.5.7.48.1.5"
MAX_RESPONDER_DEPTH = 2
UNDERSTOOD_CRL_EXTENSIONS = frozenset({"authority_key_identifier", "crl_number", "issuing_distribution_point",
                                       "freshest_crl", "authority_information_access"})

Finding = tuple[str, bool, "dt.datetime | None"]  # status, fresh, usable until


def _is_ca(certificate: x509.Certificate) -> bool:
    constraints = certificate.basic_constraints_value
    return bool(constraints is not None and constraints["ca"].native)


def _check_dates(this_update: Any, next_update: Any, now: dt.datetime, *, require_next: bool = True) -> tuple[dt.datetime, dt.datetime | None]:
    if this_update is None or (require_next and next_update is None):
        raise ProofError("letter_revocation_time_invalid")
    this_update = aware(this_update)
    next_update = aware(next_update) if next_update is not None else None
    if this_update > now + TOLERANCE:
        raise ProofError("letter_revocation_time_invalid")
    if next_update is not None and next_update <= this_update:
        raise ProofError("letter_revocation_time_invalid")
    return this_update, next_update


def _optional(value: Any) -> Any:
    return None if isinstance(value, core.Void) else value


def _crl_finding(der: bytes, target: x509.Certificate, issuer: x509.Certificate, max_age: dt.timedelta,
                 now: dt.datetime) -> Finding | None:
    invalid = "letter_crl_invalid"
    try:
        revocations = asn1_crl.CertificateList.load(der, strict=True)
        body = revocations["tbs_cert_list"]
        if body["issuer"] != issuer.subject:
            return None
        extensions = _optional(body["crl_extensions"]) or []
        names: set[str] = set()
        authority = None
        scope = None
        for extension in extensions:
            name = extension["extn_id"].native
            if name in names or name == "delta_crl_indicator" \
                    or (extension["critical"].native and name not in UNDERSTOOD_CRL_EXTENSIONS):
                raise ProofError(invalid)
            names.add(name)
            if name == "authority_key_identifier":
                authority = extension["extn_value"].parsed["key_identifier"].native
            elif name == "issuing_distribution_point":
                scope = extension["extn_value"].parsed
        if scope is not None:
            flags = scope.native
            if flags.get("indirect_crl") or flags.get("only_some_reasons") or flags.get("only_contains_attribute_certs") \
                    or (flags.get("only_contains_user_certs") and _is_ca(target)) \
                    or (flags.get("only_contains_ca_certs") and not _is_ca(target)):
                raise ProofError(invalid)
            point = _optional(scope["distribution_point"])
            if point is not None:
                wanted = {name.dump() for entry in (target.crl_distribution_points_value or [])
                          if _optional(entry["distribution_point"]) is not None
                          and entry["distribution_point"].name == "full_name"
                          for name in entry["distribution_point"].chosen}
                if point.name != "full_name" or not wanted & {name.dump() for name in point.chosen}:
                    raise ProofError(invalid)
        revoked = False
        for entry in _optional(body["revoked_certificates"]) or []:
            for extension in _optional(entry["crl_entry_extensions"]) or []:
                if extension["extn_id"].native == "certificate_issuer":
                    raise ProofError(invalid)
            if entry["user_certificate"].native == target.serial_number:
                revoked = True
        hash_name = RSA_SIGNATURES.get(revocations["signature_algorithm"]["algorithm"].native)
        signature = revocations["signature"].native
        signed = body.dump()
        this_raw = body["this_update"].native
        next_raw = body["next_update"].native if _optional(body["next_update"]) is not None else None
    except ProofError:
        raise
    except Exception as exc:
        raise ProofError(invalid) from exc

    if authority is not None and issuer.key_identifier is not None and authority != issuer.key_identifier:
        raise ProofError("letter_crl_issuer_invalid")
    if hash_name is None or not rsa_verifies(issuer, signature, signed, hash_name):
        raise ProofError(invalid)
    if "crl_sign" not in key_usage(issuer):
        raise ProofError("letter_crl_issuer_invalid")
    this_update, next_update = _check_dates(this_raw, next_raw, now, require_next=True)
    assert next_update is not None
    if revoked:
        return ("revoked", True, None)
    interval = next_update - this_update
    if max_age > LEAF_CRL_MAX_AGE:
        # Authority/root CRL (pinned pair): allow longer-lived list up to conservative cap; deadline is nextUpdate.
        if interval > AUTHORITY_CRL_MAX_INTERVAL:
            raise ProofError("letter_revocation_stale")
        until = next_update
    else:
        until = min(next_update, this_update + max_age)
    return ("good", until > now, until)


def _identifier_matches(identifier: Any, issuer: x509.Certificate) -> tuple[bool, bool]:
    name = identifier["hash_algorithm"]["algorithm"].native
    if name not in ("sha1", "sha256"):
        raise ProofError("letter_ocsp_target_invalid")
    public_key = issuer["tbs_certificate"]["subject_public_key_info"]["public_key"].contents[1:]
    return (identifier["issuer_name_hash"].native == hashlib.new(name, issuer.subject.dump()).digest(),
            identifier["issuer_key_hash"].native == hashlib.new(name, public_key).digest())


class _Evidence:
    def __init__(self, certs_der: list[bytes], crls_der: list[bytes], ocsps_der: list[bytes], now: dt.datetime) -> None:
        self.certificates = [x509.Certificate.load(der) for der in certs_der]
        self.crls = crls_der
        self.ocsps = ocsps_der
        self.now = now

    def _responder(self, basic: Any, issuer: x509.Certificate) -> x509.Certificate:
        body = basic["tbs_response_data"]
        identity = body["responder_id"]
        candidates: dict[bytes, x509.Certificate] = {}
        attached = _optional(basic["certs"]) or []
        for certificate in [issuer, *attached, *self.certificates]:
            matched = certificate.subject == identity.chosen if identity.name == "by_name" \
                else certificate.public_key.sha1 == identity.chosen.native
            if matched:
                candidates[certificate.dump()] = certificate
        if not candidates:
            raise ProofError("letter_ocsp_responder_invalid")
        hash_name = RSA_SIGNATURES.get(basic["signature_algorithm"]["algorithm"].native)
        if hash_name is None:
            raise ProofError("letter_ocsp_invalid")
        for certificate in candidates.values():
            if rsa_verifies(certificate, basic["signature"].native, body.dump(), hash_name):
                return certificate
        raise ProofError("letter_ocsp_invalid")

    def _delegated_until(self, responder: x509.Certificate, issuer: x509.Certificate, produced: dt.datetime,
                         depth: int, seen: frozenset[bytes]) -> dt.datetime:
        refused = "letter_ocsp_responder_invalid"
        der = responder.dump()
        if depth >= MAX_RESPONDER_DEPTH or der in seen or not issued_by(responder, issuer):
            raise ProofError(refused)
        usage = responder.extended_key_usage_value
        if _is_ca(responder) or "digital_signature" not in key_usage(responder) \
                or usage is None or "ocsp_signing" not in usage.native:
            raise ProofError(refused)
        validity = responder["tbs_certificate"]["validity"]
        not_before, not_after = aware(validity["not_before"].native), aware(validity["not_after"].native)
        if not (not_before <= self.now <= not_after and not_before <= produced <= not_after):
            raise ProofError(refused)
        no_check = False
        for extension in responder["tbs_certificate"]["extensions"]:
            if extension["extn_id"].dotted == NO_CHECK_OID:
                no_check = True
            elif extension["critical"].native and extension["extn_id"].native not in (
                    "basic_constraints", "key_usage", "extended_key_usage"):
                raise ProofError(refused)
        if no_check:
            return not_after
        # Without the exemption the responder needs its own good status from the same authority.
        return min(not_after, self.status(responder, issuer, LEAF_CRL_MAX_AGE, depth + 1, seen | {der}))

    def _ocsp_finding(self, der: bytes, target: x509.Certificate, issuer: x509.Certificate, depth: int,
                      seen: frozenset[bytes]) -> Finding | None:
        invalid = "letter_ocsp_invalid"
        try:
            response = asn1_ocsp.OCSPResponse.load(der, strict=True)
            if response["response_status"].native != "successful" \
                    or response["response_bytes"]["response_type"].native != "basic_ocsp_response":
                raise ProofError(invalid)
            basic = response["response_bytes"]["response"].parsed
            body = basic["tbs_response_data"]
            matches = []
            for single in body["responses"]:
                identifier = single["cert_id"]
                if identifier["serial_number"].native != target.serial_number:
                    continue
                name_match, key_match = _identifier_matches(identifier, issuer)
                if name_match != key_match:
                    raise ProofError("letter_ocsp_target_invalid")
                if name_match:
                    matches.append(single)
            if not matches:
                return None
            if len(matches) != 1:
                raise ProofError(invalid)
            single = matches[0]
            for extension in [*(_optional(body["response_extensions"]) or []),
                              *(_optional(single["single_extensions"]) or [])]:
                if extension["critical"].native:
                    raise ProofError(invalid)
            responder = self._responder(basic, issuer)
            produced = aware(body["produced_at"].native)
            this_raw = single["this_update"].native
            next_raw = single["next_update"].native if _optional(single["next_update"]) is not None else None
            status = single["cert_status"].name
        except ProofError:
            raise
        except Exception as exc:
            raise ProofError(invalid) from exc

        limit = None
        if responder.dump() != issuer.dump():
            limit = self._delegated_until(responder, issuer, produced, depth, seen)
        this_update, next_update = _check_dates(this_raw, next_raw, self.now, require_next=False)
        if produced < this_update - TOLERANCE or produced > self.now + TOLERANCE:
            raise ProofError("letter_revocation_time_invalid")
        if status == "revoked":
            return ("revoked", True, None)
        if status != "good":
            return ("unknown", True, None)
        bounds = [this_update + OCSP_MAX_AGE]
        if next_update is not None:
            bounds.append(next_update)
        if limit is not None:
            bounds.append(limit)
        until = min(bounds)
        return ("good", until > self.now, until)

    def status(self, target: x509.Certificate, issuer: x509.Certificate, crl_age: dt.timedelta, depth: int = 0,
               seen: frozenset[bytes] = frozenset()) -> dt.datetime:
        """Until when the certificate is known good, or the refusal that its evidence calls for."""
        findings = [_crl_finding(der, target, issuer, crl_age, self.now) for der in self.crls]
        findings += [self._ocsp_finding(der, target, issuer, depth, seen) for der in self.ocsps]
        found = [finding for finding in findings if finding is not None]
        if any(state == "revoked" for state, _, _ in found):
            raise ProofError("letter_cert_revoked")
        good = [until for state, fresh, until in found if state == "good" and fresh]
        if any(state == "unknown" for state, _, _ in found):
            raise ProofError("letter_revocation_conflict" if good else "letter_revocation_unknown")
        if not good:
            stale = any(state == "good" for state, _, _ in found)
            raise ProofError("letter_revocation_stale" if stale else "letter_revocation_missing")
        return max(good)


def require_unrevoked(chain: tuple[x509.Certificate, x509.Certificate, x509.Certificate], *,
                      certs_der: list[bytes], crls_der: list[bytes], ocsps_der: list[bytes],
                      now: dt.datetime) -> dt.datetime:
    """Signer and issuing authority both need good, fresh evidence. Returns the earliest expiry relied upon."""
    leaf, intermediate, root = chain
    evidence = _Evidence(certs_der, crls_der, ocsps_der, now)
    until = [
        evidence.status(leaf, intermediate, LEAF_CRL_MAX_AGE),
        evidence.status(intermediate, root, AUTHORITY_CRL_MAX_AGE),
    ]
    until += [aware(c["tbs_certificate"]["validity"]["not_after"].native) for c in chain]
    return min(until)
