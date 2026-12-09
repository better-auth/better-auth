---
"@better-auth/sso": patch
---

OIDC client secrets can now be encrypted at rest with the new `storeClientSecret` option. Set it to `"encrypted"` to use a key derived from your Better Auth secret, or pass `encrypt` and `decrypt` functions to use your own key management. Plain-text secrets that are already stored keep working and are encrypted when the provider's OIDC config is next updated. The default stays `"plain"`.
