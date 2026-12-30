# Phone view: shared parts

Routes: every page

Rules for all pages: [README](README.md). Shared parts: [shared](shared.md).

**Before (live, 390 px wide phone, 2026-12-30):** two wide contact bars covered content; footer and side menus were long open lists.

| State | What | How it behaves on a phone |
|---|---|---|
| 🟡 | WhatsApp and telephone | Two small round buttons. First tap opens a label with the number, second tap chats or calls, ✕ or a tap elsewhere closes it. |
| 🟡 | Claim bar on a brand page | Starts as one short line; tap to open, tap again to make it small. |
| 🟡 | Footer and side menu groups | Each heading with a list of links opens and closes by touch. |
| 🟡 | Rows of tabs | One row that scrolls sideways and stays just below the header. |
| 🟡 | Terms, rules and privacy links beside a form | Open in a window on the same page; typed data stays (`js/info-window.js`). |
| 🟡 | Form fields | Right keyboard, tidied while typing, message under the field (`js/form-sanitizer.js`). |
| ➖ | Top bar and header menu | Already fold into the menu button. |
