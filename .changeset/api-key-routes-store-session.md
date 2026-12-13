---
"@better-auth/api-key": patch
---

Creating, updating, and deleting API keys now require a session read from the database or secondary storage, even when a hook read the session from the cookie cache first. A revoked session, or a session built from another API key, gets a 401.
