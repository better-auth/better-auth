---
"better-auth": patch
"@better-auth/passkey": patch
---

Use authoritative session reads on passkey management routes (`list-user-passkeys`, `update-passkey`, `delete-passkey`) and passkey authentication option generation (`generate-authenticate-options`) so revoked browser sessions cannot manage passkeys or read `allowCredentials` from cookie cache, while preserving explicitly marked outside-store sessions.
