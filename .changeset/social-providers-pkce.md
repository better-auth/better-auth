---
"@better-auth/core": patch
---

Forward PKCE `codeVerifier` for Discord, Linear, and Twitch OAuth flows, and omit `code_verifier` from Zoom token requests when `pkce` is disabled.
