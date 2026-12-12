---
"@better-auth/oauth-provider": patch
---

Clients linked to more resources than `defaultFindManyLimit` no longer get `invalid_target` from the token endpoint for a linked resource, and refreshing such a Client ID Metadata Document client no longer fails on a duplicate resource link.
