# `/profil`: what each role sees

The owner's rule (30 December 2026): each role sees only what helps that role, in one fixed place, with a clear next step. Read this before changing `/profil`, `/daftar` or anything shown after sign-in. `node scripts/check-profile-roles.mjs` checks the rules marked 🔒.

## The two journeys

**Franchisee (looking for a business to join)**

| Step | Where | Next step shown to them |
| --- | --- | --- |
| 1. Registers | `/login/?mode=register`, chooses franchisee | Fill in interest and budget |
| 2. Fills interest, budget, location | `/daftar/?role=franchisee` | Look at matching opportunities |
| 3. Compares and saves | `/profil` → Peluang Saya, `/peluang-usaha/` | Ask a brand for information |
| 4. Follows up | `/profil` → Peluang Saya (inquiry history) | — |

**Franchisor (offering a business)**

| Step | Where | Next step shown to them |
| --- | --- | --- |
| 1. Registers | `/login/?mode=register`, chooses franchisor | Fill in the brand, or claim one already listed |
| 2. Submits the brand or a claim | `/daftar/?role=franchisor` | Tick the two statements if still missing |
| 3. Improves the public page | `/profil` → Listing | Answer leads |
| 4. Answers interested people | `/profil` → Leads | Consider Premium |
| 5. Optional: Premium, matching the trademark holder name | `/profil` → Membership; Listing (bottom) | — |

## Tabs

| Tab | Franchisee | Franchisor | What belongs there | What does not |
| --- | --- | --- | --- | --- |
| Ringkasan | ✅ | ✅ | Status numbers for the person's own roles, what is incomplete, the offer to add the other role | Forms; anything of the other role |
| Akun | ✅ | ✅ | Name, email, password | Business data |
| Franchisee | ✅ | ❌ 🔒 | Contact, interest, budget, location plan | Brand data |
| Peluang Saya | ✅ | ❌ 🔒 | Recommendations, saved brands, inquiries sent | Listing tools |
| Franchisor | ❌ | ✅ | The franchisor's own contact data | |
| Listing | ❌ | ✅ | Public page content, media, cities, then **trademark name match and submission history** | |
| Leads | ❌ | ✅ | People who asked about the brand | |
| Analytics | ❌ | ✅ | Views and interest in the brand | |
| Membership | ❌ | ✅ | Premium orders and payment | |
| Klaim | ❌ | ✅ | Claims of existing listings | |

Staff accounts see both sets for support work, plus a link to `/dashboard/`. A person with both roles sees both sets.

## Above the tabs

Only the account name, role badges and **one** next-step card. Nothing else is placed there, because it would appear on every tab.

- 🔒 A franchisor with statements still to tick is sent to them before anything else.
- Franchisor otherwise: complete the brand → watch interest (Premium) or finish payment → try Premium.
- Franchisee: complete interest and budget → open Peluang Saya.

## Trademark name match (`#bukti-merek`)

- 🔒 It lives at the bottom of the **Listing** tab. A franchisee never sees it.
- 🔒 Old objection links (`?takedown=<brand>`) start nothing. Somebody who objects to a page uses the report link on that page.
- 🔒 An account with no franchisor role but with its own proof or submission records finds them under Ringkasan.
- 🔒 Old links ending in `#bukti-merek` open the Listing tab.

## Adding something new

1. Say which role it helps and at which journey step. If the answer is neither, it does not go on `/profil`.
2. Put it in one tab from the table. Do not add it above the tabs.
3. Scope its styles to its own class; do not change existing rules.
4. Add its row here and, if a role must not see it, a line in `scripts/check-profile-roles.mjs`.
