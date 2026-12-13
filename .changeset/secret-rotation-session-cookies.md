---
"better-auth": patch
"@better-auth/oauth-provider": patch
---

Rotating `secrets` no longer signs users out. The session cookie, the "don't remember me" marker, and the cookie cache are now accepted when any configured secret signed them, and Better Auth re-signs them with the current secret the next time it reads the session. Signing out, including multi-session sign-out and OAuth provider logout, also revokes sessions whose cookies an earlier secret signed. Plugins can read signed cookies the same way with `getSignedCookie` from `better-auth/cookies`.
