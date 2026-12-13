---
"@better-auth/oauth-provider": patch
---

OAuth client and resource management endpoints now resolve a single authoritative stored session per request, strip cached session-data cookies from privilege-hook headers on stateful deployments, and reject requests whose stored session changes while the privilege hook runs. Synthetic sessions created outside the session store (such as API-key sessions) now receive 401 on these endpoints, and `/oauth2/register` falls through to initial-access-token or unauthenticated checks instead of treating them as a user session.
