---
"better-auth": patch
---

Align pre-proof verification attempt and expired-code error behavior across existing and missing accounts in `emailOTP` and shared verification checks (`verifyVerificationValue`), and move `emailOTP` `sendVerificationOnSignUp` delivery to `databaseHooks.user.create.after` so duplicate generic sign-ups do not send OTP emails. Note that custom `storeOTP` encodings starting with `$` are prefixed internally with `$real$:` when stored.
