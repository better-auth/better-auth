---
"better-auth": patch
---

Password reset endpoints now answer `INVALID_TOKEN` without a database lookup when the token isn't the 24 letters and digits Better Auth issues. Links sent by `sendResetPassword` are unaffected. If your own code creates `reset-password:` verification records, generate the token with `generateId(24)`.
