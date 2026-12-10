---
"better-auth": patch
---

Two-factor OTP no longer fails with a server error when it cannot decrypt a stored code under `storeOTP: "encrypted"`. Verifying that code now returns an invalid-code error. This can happen, for example, to a code stored before encryption was turned on.
