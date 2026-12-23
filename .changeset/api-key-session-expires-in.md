---
"@better-auth/api-key": patch
---

API-key sessions for keys without an expiry now last for `session.expiresIn` seconds. Previously the mocked session treated that value as milliseconds, so a one-hour session expired after about four seconds.
