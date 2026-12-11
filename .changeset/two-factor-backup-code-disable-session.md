---
"better-auth": patch
---

Verifying a two-factor backup code with `disableSession: true` during sign-in now consumes the two-factor challenge and clears its cookie instead of leaving the challenge open to OTP reuse. Previously, the backup code was removed while the challenge record and cookie remained active.
