---
"better-auth": patch
---

Admin `banUser` now honors `banExpiresIn: 0` and `defaultBanExpiresIn: 0` as an immediate expiry instead of treating zero as a permanent ban.
