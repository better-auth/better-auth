---
"@better-auth/passkey": patch
---

Passkey verification failures now carry a sanitized failure category on the server-side error cause, so challenge, origin, and RP ID mismatches can be told apart in logs and error hooks while the public error response stays generic.
