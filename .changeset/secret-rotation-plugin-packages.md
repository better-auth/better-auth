---
"@better-auth/passkey": patch
"@better-auth/electron": patch
"@better-auth/oauth-provider": patch
---

Passkey challenges, Electron sign-in transfers, and OAuth provider consent and logout requests signed before a `secrets` rotation are now accepted while the earlier secret stays configured.
