---
"better-auth": patch
---

Stop persisting client-submitted `refreshToken` values during ID-token account linking (and unproven `accessToken` values for providers that resolve user info from the ID token alone), and reject refreshed OAuth tokens whose returned ID token changes the linked account `sub`, `iss`, `oid`, or `tid`.
