# PRD.md - Product Direction Pointer

Last updated: 2026-06-17 02:00 (Asia/Jakarta)

The working product direction is tracked across the canonical docs instead of duplicated here:
- `AUDIT.md` for migration phases, risks, and progress.
- `CODEBASE.md` for implemented flows and current gaps.
- `docs/architecture/TECH_STACK_DECISIONS.md` for stack choices and migration constraints.
- `FORM_SCHEMA.md` and `FORM_PRESERVATION_MANDATE.md` for registration form contracts.

Current product goal: transform the static franchise directory into an authenticated, D1-backed franchise network where franchisees can discover opportunities, franchisors can manage listings, staff/admins can moderate data, and public listing/detail pages remain static HTML for SEO.

## Publishing, labels and brand proof (owner rules, 2026-12-26)

Standing product rules. Every future change keeps them. Reasoning and sources:
`docs/legal/FRANCHISE_DIRECTORY_RULES.md`. The site is a simple directory: franchisors promote themselves and visitors
browse.

| Status | # | Rule |
|---|---|---|
| ❌ | 1 | **Publish without waiting for proof.** A complete listing publishes by itself, with no admin approval step, once the franchisor has ticked the declarations. |
| ❌ | 2 | **Say what was and was not checked.** Each listing shows one line per item: checked, stated by the franchisor, or not verified. No blanket "verified" label; the strongest is "partly verified". Brand ownership without proof reads "not verified". Whether the mark is still active and the investment and profit figures are always not verified. Older and unclaimed listings show "not yet verified". |
| ❌ | 3 | **What earns the brand-ownership check.** The signed government trademark certificate and the trademark owner's certified electronic signature authorizing this account. A matching name alone never earns it. The site checks this by itself; what it cannot check stays "not verified". |
| ❌ | 4 | **What visitors see.** The certificate's brand, registration number, class, owner name and expiry date, with a tested link to the official DJKI register. Never the certificate file or the owner's address. A number the franchisor only typed in is not shown as theirs. |
| ❌ | 5 | **Franchisor declarations.** "I own the brand or hold the owner's written authority" and "what I sent is true and I answer for it", saved with date, account and wording version. |
| ❌ | 6 | **Franchise registration (STPW).** An optional field. With a number, it is shown as stated by the franchisor. Without one, the listing is presented as "kemitraan / peluang usaha", not "waralaba". |
| ❌ | 7 | **Report and take down.** Every listing has a report link. A trademark owner who proves ownership hides a listing that uses their mark, without waiting for an admin. |
| ❌ | 8 | **Buyer tip.** Every listing tells visitors to ask for the STPW and the prospectus at least 14 days before signing. |
| ❌ | 9 | **Every label and requirement links to its justification** on `/peraturan-waralaba/`, which is brought up to date first. |
| ❌ | 10 | **Notices link to their fix.** A notice about something missing names it, links to where it is fixed, and stays until resolved. A notice without a working link does not ship. |

A mark cancelled or transferred after its certificate was issued can keep its check until someone reports it.

### Tools for proof checking and e-signature (chosen 2026-12-26)

Free, open-source parts run the site's side. No open-source project can vouch for who a person is, so the trademark
owner signs with a government-licensed e-signature provider (such as Privy or VIDA) and the site only checks the result.
The owner downloads an authorization letter from the site, signs it in their own provider app and uploads it.

| Status | Job | Tool | Licence |
|---|---|---|---|
| ❌ | Check the signatures on the trademark certificate and the signed letter | [PKI.js](https://github.com/PeculiarVentures/PKI.js) with [ASN1.js](https://github.com/PeculiarVentures/ASN1.js) | BSD-3-Clause |
| ❌ | Create the authorization letter | [pdf-lib](https://github.com/Hopding/pdf-lib) | MIT |
| ❌ | Fallback checker, only if the first cannot run within the site's free hosting limits | [pyHanko](https://github.com/MatthiasValvekens/pyHanko) (needs a separate computer) | MIT |

Before PKI.js is relied on, it must be shown on the live hosting to verify the older SHA-1 signature used on government
certificates and to stay within the free per-request processing limit (10 milliseconds).

Full signing platforms (DocuSeal, Documenso, LibreSign, OpenSign) were not chosen: they need their own server and do not
confirm the signer's identity.

## Backend review and repair (started 2026-12-26)

A full backend review found faults that are being repaired in six parts, released one at a time:
1. 🔄 Publishing and the new-brand review queue
2. ❌ Automatic publishing with honest labels, declarations, report link and rules page
3. ❌ Brand proof upload and automatic check (designed)
4. ❌ Private data handling
5. ❌ Sign-in and roles
6. ❌ Premium, payments, email, uploads and sync jobs

A part counts as done when its acceptance tests pass, including one on real data, and no blocking finding is open.
