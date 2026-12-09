---
"better-auth": patch
---

Email OTP no longer fails with a server error when it cannot decrypt a stored code, with `storeOTP: "encrypted"` or a custom `{ encrypt, decrypt }` pair. Verifying that code now returns an invalid-code error, and requesting a new code replaces it. This can happen, for example, to a code stored before encryption was turned on.
