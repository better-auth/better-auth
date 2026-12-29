---
"@better-auth/oauth-provider": patch
---

Refreshing an OAuth token now waits on fewer sequential database queries, which shortens refreshes on remote databases. If a refresh fails while storing or signing the new tokens, the presented refresh token stays valid, so the client can retry instead of starting a new authorization.
