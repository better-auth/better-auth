---
"better-auth": patch
---

Bearer token normalization now runs before user `hooks.before` and other plugins, and rejects requests carrying active cookie and bearer credentials for different sessions with HTTP 400 (`CONFLICTING_SESSION_CREDENTIALS`) when a server session store is configured. Requests with a single credential or matching credentials for the same session continue to work as before, and an active session cookie is preserved when paired with an expired or revoked bearer token.
