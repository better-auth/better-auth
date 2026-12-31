---
"@better-auth/oauth-provider": patch
---

Use `shouldRotateRefreshToken` to keep the original refresh token and its expiration for selected confidential clients that cannot store replacements. Public clients still rotate.
