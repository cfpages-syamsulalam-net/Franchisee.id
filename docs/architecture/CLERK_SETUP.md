# Clerk Setup For Franchisee.id

Last updated: 2026-07-13 17:43 (Asia/Jakarta)

## Purpose
Clerk is the identity/session provider. D1 remains the authorization source of truth through `users` and `user_roles`.

## One Clerk application per site — 2026-09-27

This site and `franchisor.id` each have their **own** Clerk application. Clerk's supported way to share a session
across different apex domains is satellite domains, which require a paid plan for production; instead **D1 owns
the identity link** through `user_identities`, so one `users` row is reachable from either application and brand
ownership, roles and premium stay attached to one person.

What that changes here:

- Publishable keys, secret keys and the `/clerk-webhook` signing secret are **per site**. Webhook signing
  secrets are issued per endpoint, so they cannot be shared even when the code looks the same.
- Step 5 below (account linking for verified email addresses) still applies and is about linking a password and
  a Google account **within one Clerk application**. It is *not* what joins the two sites; `user_identities`
  does that, matched on the incoming Clerk user's verified email.
- Set `CLERK_APP_KEY` to this site's own value. It is stamped on every link so an operator can see which
  application an identity arrived from.
- `functions/_clerk-auth.js` is a hand-maintained copy of the sibling repository's file, and the two have
  already drifted once in a way that let a suspended account reinstate itself. Change both in the same commit:
  `pnpm run resolver:parity:check` compares the `upsertD1User` body and the exported surface, and
  `pnpm run auth:status:check` asserts the identity rules against the real migration chain. Both run inside
  `build:astro`.

## Email sender DNS — `clkmail2`, added 2026-09-28

Clerk's transactional email sends through a dedicated subdomain, and the dashboard asks for three **CNAME** records.
They were added to the `franchisee.id` zone on 2026-09-28, all `proxied: false` to match the existing Clerk records
— an orange-cloud CNAME answers with Cloudflare addresses, so Clerk's verification cannot see its target and fails.

| Name | Type | Target | Cloudflare record id |
| --- | --- | --- | --- |
| `clkmail2` | CNAME | `mail2.kjqeve8dxzp1.clerk.services` | `ab407c93a3cfa1d064620346bd9a0731` |
| `pdk1._domainkey.clkmail2` | CNAME | `dkim3.kjqeve8dxzp1.clerk.services` | `9fec53325d7e0a4722e2188e1bca9bfd` |
| `pdk2._domainkey.clkmail2` | CNAME | `dkim4.kjqeve8dxzp1.clerk.services` | `cb140dfc355e4362d7f151fab135b495` |

The ids are recorded deliberately: they are the rollback handle if the records ever need removing.

The `2` suffix is because `clkmail` → `mail.kjqeve8dxzp1.clerk.services` and `clk`/`clk2._domainkey` already exist in
this zone — so this is a **second** email domain on the same Clerk instance, not a replacement for the first. The
instance identifier `kjqeve8dxzp1` appearing in all three targets is what confirms they belong to this zone rather
than to a sibling site's Clerk instance.

**Verified:** the API accepted all three (`200`), and both the authoritative nameservers and `1.1.1.1` resolve
`clkmail2.franchisee.id → mail2.kjqeve8dxzp1.clerk.services` plus both DKIM names. ⬜ **Not verified:** Clerk's
dashboard showing the domain as verified, and a real email delivered through it — those need the dashboard and an
actual send. A green DNS row is not the same claim as "email works".

**Interaction with the email already on this zone:** the apex keeps Cloudflare Email Routing's MX records
(`route1..3.mx.cloudflare.net`) and `billing.` keeps its SES/Resend records. A CNAME on a `clkmail*` subdomain does
not conflict with routing, which claims only the names it serves — do not "resolve" a suspected clash by deleting
either side.

## Inbound email routing — verified 2026-09-28

Recorded because it was **already in place** when it was asked for, and adding it again would have been the wrong
action: a second rule with the same literal matcher means the same message is forwarded **twice**.

| What | Value |
| --- | --- |
| Rule id | `006bfc7c68bd4bfba1f3ae705d928e29` — enabled, `priority: 0` |
| Matcher | `literal` / `to` = `email@franchisee.id` |
| Action | `forward` → `admin@alampintar.org` |
| Created | 2025-10-13 (dashboard-made — Cloudflare auto-names those rules `Rule created at <timestamp>`) |
| Zone DNS | MX `route1.mx.cloudflare.net` (17), `route2` (35), `route3` (83) · SPF `v=spf1 include:_spf.mx.cloudflare.net ~all` · DMARC `v=DMARC1; p=none` |

**Every other address at this apex is silently dropped.** The catch-all is **disabled**, and it appears in the rules
list as a second rule — `feec7040c2134fcd82c5ecb003a793ee`, `matchers: [all]` → `actions: [drop]`,
`priority: 2147483647`. That is how a disabled catch-all is represented, not a stray rule to delete. Practical
consequence: `email@franchisee.id` forwards, while something like `info@franchisee.id` is accepted and then
discarded **with no bounce to the sender**, so a person writing to it cannot tell it failed. Enable or redirect the
catch-all if other addresses are ever expected to receive mail.

⬜ **Not verified: an actual delivery.** The rule is enabled and the DNS is complete, but the forwarding
**destination's** verification state could not be read — addresses live at the account scope
(`/accounts/{account_id}/email/routing/addresses`), which this token cannot read, so the confirmed statement stops
at "the rule and the DNS are in place". Prove it by sending a real message from an external address and checking
arrival at `admin@alampintar.org` — a green rule is not the claim "mail arrives".

## `USER_BLOCK_SALT` — set once, never rotated

The blocked-address hash is `SHA-256(salt + ":" + normalised email)`, so **every stored hash derives from the salt**:
rotating it while `user_blocks` has rows silently unblocks everyone, because no stored hash can be reproduced any
more. It must be **identical on both sites**, since a block created on one has to be recognised on the other. If it
is missing while blocks exist, sign-in is **refused** rather than permitted (E4 made that fail closed), and the
hash is stored against the person as well as the address so changing an email in Clerk does not escape it.

## Required Clerk Dashboard Settings
1. Create or open **this site's own** Clerk application — the sibling site has a separate one, per the section above.
2. Enable email/password authentication.
3. Enable Google SSO as a social connection.
4. Enable email verification by code for sign-up.
5. Enable account linking for verified email addresses so a user who first registers with email/password can later use Google with the same email on the same Clerk account.
6. For dashboard outreach contact saving, use the separate dashboard-only Google Contacts OAuth flow described in `DASHBOARD_INTEGRATION_GUIDE.md`; do not add the Contacts scope to the main Clerk Google login. Enable Google People API in the Google Cloud project used for that client, then have staff connect Contacts from `/dashboard/#outreach`.
7. Add allowed application URLs:
   - `https://franchisee.id`
   - `https://franchisee.id/login/`
   - `https://franchisee.id/sso-callback/`
   - Any Cloudflare Pages preview domain you use for testing.
   - Local dev URL when testing with Wrangler or Astro locally.

## Required Cloudflare Pages Environment Variables
Set these in Cloudflare Pages project settings for Production and Preview:

```text
PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
CLERK_SECRET_KEY=sk_...
CLERK_WEBHOOK_SIGNING_SECRET=whsec_...
```

Optional hardening:

```text
CLERK_AUTHORIZED_PARTIES=https://franchisee.id,https://<preview-domain>
```

Do not commit Clerk secret keys to this repository. `PUBLIC_CLERK_PUBLISHABLE_KEY` is public by design, but it is still loaded from the `/auth-config` Function so the static HTML does not need per-environment rewrites. `/auth-config` also accepts `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_PUBLISHABLE_KEY` as compatibility fallbacks.

## Current Implementation
- `/login/` keeps the legacy page shell and replaces the old WPForms block at runtime with a custom Clerk `Masuk` / `Buat Akun` / account recovery email/password and Google UI.
- `/register/` redirects to `/login?mode=register`; do not add a second public registration surface.
- Public registration requires selecting `Daftar sebagai` (`franchisee` or `franchisor`) before email/password or Google SSO starts.
- New public accounts redirect to `/daftar/?role=franchisee&continue=1` or `/daftar/?role=franchisor&continue=1` for profile/listing completion after Clerk identity creation.
- `/daftar/` requires a Clerk session before completion, opens the requested role tab from `?role=`, and locks email/name/PIC fields from Clerk/D1 identity. Anonymous visitors are redirected to `/login?next=<current-daftar-url>`, where the auth UI explains that login is required before continuing. Users whose selected role is already complete are redirected to `/profil/`.
- `/profil/` is the protected account center. It reads `/profile-data`, keeps account name/email read-only until the edit icon unlocks them, writes account changes to Clerk first and D1 second, lets owners edit role-specific D1 profile rows plus owned listing fields, and lets public users add the missing `franchisee` or `franchisor` role before continuing to the matching `/daftar` form.
- Owner listing edits from `/profil/` for an unpublished listing apply directly to D1 and are limited to one edit per listing per 6 hours; edits for a published listing create a pending admin review proposal, and approved public changes enqueue static rebuild requests instead of publishing immediately.
- `js/auth-navbar.js` normalizes logged-out nav links to `Masuk` and `Daftar Mitra`; `Daftar Mitra` points to protected `/daftar/`, not `/login?mode=register`, so the completion form remains the canonical CTA. Logged-in public users see their name, D1 role badge, `/profil` account link, and immediate red icon-only logout with Font Awesome icons.
- `/dashboard/` uses the same custom auth runtime but mounts a login-only admin/staff Google/email surface on the same URL. It does not show public registration or franchisee/franchisor role choices.
- `/dashboard/` outreach can save unclaimed outreach contacts into the staff member's linked Google Contacts through the separate dashboard Google Contacts OAuth connection (tokens stored in `staff_google_connections`), not the main Clerk login token. This only works after Google People API is enabled and the dashboard connection grants `https://www.googleapis.com/auth/contacts`; otherwise the dashboard shows setup guidance.
- Admin/staff sessions can still inspect `/login` auth forms while logged in; public logged-in users see the compact already-logged-in continue state.
- `/sso-callback/` is a hidden technical callback route for Google OAuth. It must be allowed in Clerk but is not a user-facing login page.
- `/auth-config` returns the publishable Clerk key to the browser and prefers the Astro-style `PUBLIC_CLERK_PUBLISHABLE_KEY` variable.
- `js/auth-clerk.js` writes the resolved publishable key to `window.__clerk_publishable_key` and the Clerk script tag before loading `clerk.browser.js`; Clerk's browser bundle needs the key available while the script evaluates, not only later during `clerk.load()`.
- `js/auth-clerk.js` supports Google sign-in/sign-up through ClerkJS. It stores the post-login destination, strips stale Clerk callback params before starting OAuth, and calls Clerk's redirect callback handler before any token/dashboard checks after Google returns. The handler runs on `/sso-callback/` even when Clerk returns without visible `__clerk_*` URL parameters.
- `js/auth-clerk.js` supports password reset in the same `/login` surface: `mode=forgot-password` sends a reset code, then the in-page reset panel verifies the code and saves the new password.
- `mode=forgot-email` stays on `/login` and offers Google sign-in plus plain recovery guidance; unknown email recovery cannot be completed by Clerk without a remembered identifier.
- `/dashboard/` includes a masked Auth Debug panel while locked. Use it to diagnose Google SSO by checking `clerk.hasUser`, `clerk.hasSession`, `clerk.clientSessionCount`, redirect callback state, and recent `FranchiseAuth` events without exposing raw tokens.
- Public Google registration stores the selected self-assignable role across the OAuth redirect, then syncs that role to D1 as soon as `Auth.syncUser()` or a protected token request runs after the Clerk session is active.
- `/auth-sync` verifies the active Clerk session, upserts D1 `users`, and self-assigns only `franchisee` or `franchisor` during account entry. `/profile-data` also allows an already-logged-in public user to add the missing public role from `/profil`.
- `email_role_grants` lets admins pre-authorize an email for `admin` or `staff` before a real Clerk user id exists. When that email first logs in through Clerk/Google, `_clerk-auth.js` upserts the real D1 user and applies the pending role grant.
- `/clerk-webhook` verifies Clerk webhooks and syncs Clerk `user.created`, `user.updated`, and `user.deleted` events into D1.
- `/user-role` lets an authenticated `admin` assign/remove D1 roles and immediately pushes the updated D1 role snapshot to Clerk metadata.
- `/sync-clerk-metadata` lets an authenticated `admin` resync one or all D1 users into Clerk metadata after manual D1 changes.
- `/form-submit` requires a Clerk bearer token and checks D1 roles before D1 writes.
- `admin` and `staff` roles must be assigned server-side or manually in D1. They cannot be self-assigned from browser registration.

## Runtime Flow
1. Browser loads `/js/auth-clerk.js`.
2. The script fetches `/auth-config`, resolves the publishable key, sets Clerk's script-load key globals/attributes, loads the locally copied ClerkJS asset from `/clerk/clerk.browser.js` with CDN fallbacks, and initializes Clerk.
3. Email/password login uses `clerk.client.signIn.create()`.
4. Email/password register uses `clerk.client.signUp.create()` and email-code verification when Clerk requires it; public registration must include the selected role.
5. Forgot-password uses `clerk.client.signIn.create({ strategy: "reset_password_email_code" })`, then verifies the email code and saves the new password through the same sign-in attempt.
6. Google sign-in/sign-up uses Clerk OAuth redirect methods from the custom UI; public sign-up stores selected role and role-specific `/daftar` completion URL before redirect.
7. Google redirects back to `/sso-callback/`, where `js/auth-clerk.js` calls `clerk.handleRedirectCallback()` before reading `clerk.session`; the route itself is treated as the callback signal even if no Clerk query/hash parameters are visible.
8. After callback completion, Clerk redirects to the saved destination such as `/dashboard` or `/daftar/?role=franchisor&continue=1`.
9. Public Google registration stores the selected `franchisee` or `franchisor` role in `sessionStorage`; after OAuth completes, `Auth.syncUser()` or the next authenticated token request syncs that role through `/auth-sync`.
10. After a session is active, the browser calls `/auth-sync` with the selected role for new public registrations.
11. `/auth-sync` maps the Clerk user into D1 by Clerk user id or the same verified primary email, applies active `email_role_grants`, and inserts the allowed D1 role.
12. `/daftar` initializes Clerk, redirects anonymous users to `/login?next=<current-url>`, opens the requested role tab, locks known identity fields, and redirects completed users to `/profil/`. `/login` shows a login-required message when `/daftar` or `/profil` redirects happen.
13. `/daftar` submissions attach `Authorization: Bearer <session-token>` to `/form-submit`.
14. `/form-submit` verifies the token with `@clerk/backend`, maps the Clerk user to D1, checks role authorization, and writes ownership fields.
15. `/profil` calls `/profile-data` with the same bearer token; the API reads D1 profile/listing ownership, handles audited profile/listing mutations, and supports adding the missing public role before redirecting the user to the relevant `/daftar` tab.

## Dashboard SSO Troubleshooting
When Google says it is returning to `franchisee.id` but `/dashboard/` still shows `Belum login`, inspect the `Auth Debug` panel and browser console entry `[DashboardAuthDebug]`.

Key readings:
- `hasWindowClerk=false`: ClerkJS did not load.
- `clerk.loaded=false`: Clerk script loaded but initialization did not finish.
- `clerk.hasUser=false` and `clerk.clientSessionCount=0`: Clerk has no browser session after the Google redirect.
- `clerk.clientSessionCount>0` but `clerk.hasSession=false`: Clerk sees a session candidate but it is not active.
- `clerk.hasSession=true` but `hasAuthorization=false` in the `boot:after_headers` stage: token creation failed.
- `dashboard_data:response` status `401` or `403`: Clerk token exists, but server-side D1 role authorization failed.
- If `/sso-callback/` stays on screen, copy its debug output directly; the callback route now stops there when Clerk returns without creating an active session.

The panel masks token/session values by design, so screenshots of it are safe for debugging.

## Bidirectional Sync Contract

### Clerk To D1
Clerk is the identity source, so Clerk user lifecycle changes flow into D1 through `/clerk-webhook`.

Configure this Clerk webhook endpoint:

```text
https://franchisee.id/clerk-webhook
```

Subscribe to:
- `user.created`
- `user.updated`
- `user.deleted`

Behavior:
- `user.created` and `user.updated` upsert D1 `users` by `clerk_user_id`.
- Active `email_role_grants` matching the normalized primary email are applied during upsert, then marked with `applied_user_id` / `applied_at`.
- `user.deleted` marks the D1 user as `deleted`.
- Webhooks are inbound only; the current D1 role snapshot is pushed to Clerk metadata through `/user-role` or `/sync-clerk-metadata`, not from the webhook.

### D1 To Clerk
D1 is the authorization source, so role changes must be reflected back into Clerk as metadata for UI/routing hints.

App-driven role changes must use:

```text
POST /user-role
```

That endpoint requires D1 `admin`, mutates D1 `user_roles`, and updates Clerk `publicMetadata.franchiseNetwork` plus `privateMetadata.franchiseNetwork`.

For manual SQL changes, D1 cannot automatically notify Clerk. Run the repair sync:

```text
POST /sync-clerk-metadata
```

Body examples:

```json
{ "user_id": "user_..." }
```

```json
{ "clerk_user_id": "user_..." }
```

```json
{ "all": true, "limit": 500 }
```

Clerk metadata remains non-authoritative. Server permissions must still query D1 roles.

## Role Rules
- `franchisee` can write franchisee profile submissions.
- `franchisor` can write franchisor listing and claim submissions.
- `admin` is the global elevated role.
- `staff` is limited to staff-level operational actions and does not satisfy admin/franchisee/franchisor checks.
- Dev test-data create/clear actions require `staff` or `admin`.

## Pre-Authorizing Admin/Staff Before First Google Login
Use `email_role_grants` when the user does not exist in D1 yet because Clerk has not created the Google SSO user.

```sql
INSERT OR IGNORE INTO email_role_grants (
  id, email, email_normalized, role, scope_type, scope_id, site_id, note, is_active
) VALUES
  (
    'grant_admin_alampintar_org',
    'admin@alampintar.org',
    lower('admin@alampintar.org'),
    'admin',
    'network',
    'network',
    'site_franchisee_id',
    'Bootstrap admin grant for admin@alampintar.org Google/email login.',
    1
  ),
  (
    'grant_admin_email_franchisor_id',
    'email@franchisor.id',
    lower('email@franchisor.id'),
    'admin',
    'network',
    'network',
    'site_franchisee_id',
    'Bootstrap admin grant for email@franchisor.id Google/email login.',
    1
  );
```

Do not create fake rows in `users`; `users.clerk_user_id` must come from Clerk. After the first Google/email login, `/auth-sync` or `/dashboard-data` will create the real D1 user and attach the pending role.

## Manual Role Assignment Example
Use this only after confirming the target D1 user id:

```sql
INSERT OR IGNORE INTO user_roles (id, user_id, role, scope_type, scope_id, site_id)
VALUES ('role_manual_admin_001', '<d1-user-id>', 'admin', 'network', 'network', 'site_franchisee_id');
```

After any manual role SQL, call `/sync-clerk-metadata` as an admin so Clerk metadata reflects D1. Prefer `/user-role` for normal role changes because it updates both systems in one operation.
