---
"@better-auth/sso": patch
---

SAML Single Logout now preserves the session, cookie, and stored SLO lookup records on a mismatched or empty `SessionIndex`, matches single and multiple `<SessionIndex>` elements consistently (including when logging out an older browser session for the same `NameID`), returns an error instead of deleting SLO lookup records if session deletion fails, and logs a warning instead of failing with HTTP 500 when a stored SLO record contains invalid JSON.
