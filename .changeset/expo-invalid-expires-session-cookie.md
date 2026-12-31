---
"@better-auth/expo": patch
"better-auth": patch
---

Fix `getSetCookie` throwing `RangeError` on unparseable `Expires` or `Max-Age` attributes; invalid attributes are now ignored and the cookie is retained as a session cookie per RFC 6265.

Reject malformed Max-Age values in the shared cookie parser rather than accepting a numeric prefix.
