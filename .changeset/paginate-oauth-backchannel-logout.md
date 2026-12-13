---
"@better-auth/oauth-provider": patch
---

Back-channel logout now revokes every OAuth access token and eligible refresh token of the ended session and notifies every matching client, rather than stopping at the default 100-row `findMany` limit. Token revocation updates are sent in bounded batches, logout-token delivery concurrency is bounded, and planning fails closed before deleting the session if an adapter fails to make pagination progress.
