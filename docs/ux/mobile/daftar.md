# Phone view: sign-up

Routes: `/daftar/`

Rules for all pages: [README](README.md). Shared parts: [shared](shared.md).

**Before (live, 390 px wide phone, 2026-12-30):** logged out it shows the sign-in box (3.2 screens).

| State | What | How it behaves on a phone |
|---|---|---|
| 🟡 | Terms and statement links | Window on the same page, so nobody leaves the form. |
| 🟡 | Money, phone, names | Tidied while typing and on leaving the field; money grouping (lost in an earlier rebuild) is back. |
| ➖ | Steps and tabs | The form already shows one step at a time. |

The signed-in form was not opened on a phone for this pass; its fields are covered by the shared rules.
