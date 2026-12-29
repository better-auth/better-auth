---
"@better-auth/oauth-provider": patch
---

You can now decide what a reused refresh token revokes with the new `onRefreshTokenReuse` option. Return `true` after revoking the compromised grant yourself, and the provider keeps the user's other grants for that client. Without the option, reuse still revokes all of them.
