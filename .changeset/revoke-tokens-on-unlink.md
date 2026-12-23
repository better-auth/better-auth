---
"@better-auth/core": minor
"better-auth": minor
---

Set `account.revokeTokensOnUnlink` to revoke a user's stored access and refresh tokens at the provider when they unlink an account or their user is deleted. It is off by default and works with Google and with generic OAuth providers that set the new `revocationUrl` option. A failed revocation is logged and does not stop the deletion.
