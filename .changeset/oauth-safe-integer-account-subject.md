---
"better-auth": patch
---

Reject unsafe numeric and unsupported (non-string, non-safe-integer) OAuth account subjects with `OAUTH_ACCOUNT_SUBJECT_INVALID`, and log operator guidance to configure a string subject field when an invalid numeric subject is returned.
