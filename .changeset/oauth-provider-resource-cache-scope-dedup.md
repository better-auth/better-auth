---
"@better-auth/oauth-provider": patch
---

Scope the OAuth resource cache per provider instance with an invalidation generation counter so concurrent reads cannot write stale rows back after updates or deletes, and deduplicate scopes and resources in linear time across authorize and consent flows.
