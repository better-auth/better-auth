---
"better-auth": patch
---

Signing in with Ethereum from an anonymous session now links the anonymous account: `onLinkAccount` is called and the anonymous user is deleted, as with the other sign-in methods.
