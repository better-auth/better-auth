---
"better-auth": patch
---

The phone number plugin accepts a `storeOTP` option, so verification and password reset codes no longer have to be stored in plain text. It takes the same values as email OTP: `"plain"` (the default), `"encrypted"`, `"hashed"`, or your own `hash` or `encrypt` and `decrypt` functions.
