---
"better-auth": patch
---

The phone number plugin now uses its default code length and expiry when `otpLength` or `expiresIn` is passed as `undefined`. Before, sending a code failed with a 500 error.
