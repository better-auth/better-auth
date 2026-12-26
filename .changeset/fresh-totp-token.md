---
"better-auth": patch
---

Verifying the first TOTP code after enabling two-factor now returns the token of the new session and the updated user. The response had the token of the session that was just replaced, so using it signed the user out, and `twoFactorEnabled` was still `false`.
