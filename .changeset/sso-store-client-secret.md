---
"@better-auth/sso": patch
---

OIDC client secrets can now be encrypted at rest with the new `storeClientSecret` option. Set it to `"encrypted"` to use a key derived from your Better Auth secret, or pass `encrypt` and `decrypt` functions to use your own key management. Secrets that are already stored keep working, and updating a provider's OIDC config stores its secret the way `storeClientSecret` is currently set. With encryption on, `provisionUser` and `organizationProvisioning.getRole` no longer receive the client secret. The default stays `"plain"`.
