---
"better-auth": patch
---

Reject unsafe numeric and unsupported (non-string, non-safe-integer) OAuth account subjects with `OAUTH_ACCOUNT_SUBJECT_INVALID`, and log operator guidance when an invalid numeric subject is returned. Providers that return numeric IDs outside JavaScript's safe integer range must configure `accountSubject` to return the identifier as a string.
