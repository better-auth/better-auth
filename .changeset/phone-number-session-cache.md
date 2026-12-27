---
"better-auth": patch
---

Changing a phone number with `updatePhoneNumber: true` now updates the current session right away when `session.cookieCache` is on. Before, `getSession` returned the old number until the cache expired.
