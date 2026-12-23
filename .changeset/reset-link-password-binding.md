---
"better-auth": patch
---

Password reset links issued before the password was reset or changed now answer `INVALID_TOKEN` instead of setting a new password. Upgrade servers that share verification storage together, because an older server cannot read links issued by this version.
