// The two complete sets of brand proof policy versions, shared by the proof routes and both public projections. Same
// sets as .github/scripts/brand_proof_policy.py. A stored policy selects a whole set by its exact name. Any other name
// selects nothing: it is not qualified, and no operation or receipt is derived for it. A row under a known name that
// carries any other value for that set is not qualified either.

export const BRAND_PROOF_POLICY_V1 = "bp-vida-personal-name-v1";
export const BRAND_PROOF_POLICY_V2 = "bp-vida-personal-name-v2";
export const VERIFIER_ROUTE = "actions_pyhanko";
export const LETTER_PROFILE = "vida-personal-v1";

// candidate_kind: what is stored about the holder before the signed letter is matched. v1 needs the certificate to
// say the holder is a person; v2 does not, so the name stays "unknown" until the certified signer's name equals it.
const V1 = Object.freeze({
  verifier_route: VERIFIER_ROUTE,
  verifier_version: "pyhanko-0.38.2-v2",
  template_version: "bp-letter-2.0",
  wording_version: "bp-id-name-v2",
  field_map_version: "djki-jasper-2p-v2",
  receipt_version: "bp-receipt-v2",
  candidate_kind: "individual",
});
const V2 = Object.freeze({
  verifier_route: VERIFIER_ROUTE,
  verifier_version: "pyhanko-0.38.2-v3",
  template_version: "bp-letter-3.0",
  wording_version: "bp-id-name-v3",
  field_map_version: "djki-2023-2p-v1",
  receipt_version: "bp-receipt-v3",
  candidate_kind: "unknown",
});

const POLICIES = Object.freeze({ [BRAND_PROOF_POLICY_V1]: V1, [BRAND_PROOF_POLICY_V2]: V2 });

// The version set of a known policy name, otherwise null.
export const policyVersions = (policyVersion) => (
  typeof policyVersion === "string" && Object.hasOwn(POLICIES, policyVersion) ? POLICIES[policyVersion] : null);

const ROW_MEMBERS = ["verifier_route", "verifier_version", "template_version", "wording_version", "field_map_version"];

// `row` is a brand_proof_policies row with `letter_profile` read out of its provider policy.
export function isQualifiedPolicyRow(row) {
  if (!row || row.letter_profile !== LETTER_PROFILE) return false;
  const expected = policyVersions(row.policy_version);
  if (!expected) return false;
  return ROW_MEMBERS.every((member) => row[member] === expected[member]);
}

// The same test in SQL, over one brand_proof_policies row already found by its key. Constants only.
export function qualifiedVersionsSql(alias) {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new Error("invalid policy alias");
  const set = ([name, versions]) => `(${alias}.policy_version = '${name}' AND `
    + `${ROW_MEMBERS.map((member) => `${alias}.${member} = '${versions[member]}'`).join(" AND ")})`;
  return `(${Object.entries(POLICIES).map(set).join(" OR ")})`
    + ` AND CASE WHEN json_valid(${alias}.provider_policy_json)`
    + ` THEN json_extract(${alias}.provider_policy_json, '$.letter_profile') END = '${LETTER_PROFILE}'`;
}
