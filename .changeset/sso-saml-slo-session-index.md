---
"@better-auth/sso": patch
---

SAML Single Logout preserves other sessions' database logout records when it revokes a session for the same `NameID`. Requests with a `SessionIndex` preserve database-backed sessions whose index is missing or does not match any requested index. An empty index preserves the session and cookie. Session deletion errors leave lookup records available for retry, and invalid stored JSON produces a warning.
