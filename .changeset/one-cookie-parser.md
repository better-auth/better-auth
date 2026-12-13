---
"better-auth": patch
---

`parseCookies` from `better-auth/cookies` now reads a `Cookie` header exactly as the session endpoints do. Before, when a header repeated a cookie name, `getSessionCookie` and `getCookieCache` used the last value while `getSession` used the first, so middleware could check a different session than the route handler read. Every reader now keeps the first valid value.

Values containing a double quote, a backslash, or a non-ASCII character are now returned instead of being dropped, matching the session read. Pairs with an invalid name or a control character are still skipped.
