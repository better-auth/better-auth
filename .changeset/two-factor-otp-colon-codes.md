---
"better-auth": patch
---

Two-factor OTP now verifies codes from a custom `storeOTP` implementation whose stored value contains a colon.
