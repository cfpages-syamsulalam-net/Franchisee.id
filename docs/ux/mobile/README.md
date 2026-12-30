# Phone view plans

Phones are designed page by page, not shrunk. Read the page's file before changing it and update its state in the same change.

## Principles

1. Menu or tabs and content are separate, and switching is one tap without scrolling back.
2. Long material is closed until touched; warnings, prices and the next step stay visible.
3. Anything that floats is small, can be opened and can be closed again, and never covers the last line.
4. Nobody leaves a form to read terms.
5. Wording names the role and says whose thing is meant.
6. Larger screens do not change.

Code: `js/phone-ui.js`, `css/phone-ui.css` (on every page through `src/lib/phone-account-links.mjs`).

## Progress

⬜ planned · 🔄 being built · 🟡 built, checked on a local build · ✅ live and checked at phone width · ➖ no change needed

| Page | State |
|---|---|
| [shared parts](shared.md) | ✅ |
| [home](home.md) | ✅ |
| [directory, category and city pages](direktori.md) | ✅ |
| [brand page](detail.md) | ✅ |
| [compare](bandingkan.md) | ➖ |
| [budget and break-even tools](alat-franchise.md) | ✅ |
| [premium](premium.md) | ✅ |
| [rules and labels](peraturan.md) | ✅ |
| [privacy and terms](legal.md) | ✅ |
| [sign-up](daftar.md) | ✅ |
| [sign-in](login.md) | ➖ |
| [account](profil.md) | ✅ |
| [report a listing](laporkan.md) | ✅ |
| [outlet list](daftar-outlet.md) | ➖ |
| [account deletion](hapus-akun.md) | ➖ |
| [page not found](404.md) | ➖ |

The staff dashboard (`/dashboard/`) is a desktop work tool and has no phone plan; its fields do use the sanitizer.
