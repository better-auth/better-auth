---
"better-auth": patch
---

Password reset tokens are now stored as a hash, so the token sent in the reset email no longer appears in the verification table or secondary storage. The emailed link, the `token` passed to `sendResetPassword`, and the reset endpoints are unchanged. A reset token that isn't the 24-character value Better Auth issues is rejected with `INVALID_TOKEN` without a database lookup.

Reset links sent before upgrading keep working until they expire. Upgrade all servers that share verification storage together: a server still running an earlier version cannot redeem a link issued after the upgrade, and the same applies if you roll back while such a link is still valid. If your own code reads or deletes `reset-password:` verification records, the part after the prefix is now a hash of the token. Reset records your own code creates are accepted only when the token is 24 letters and digits, the format `generateId(24)` produces.
