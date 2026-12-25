---
"better-auth": patch
---

Signing in through SSO from an anonymous session now links the anonymous account: `onLinkAccount` is called and the anonymous user is deleted, as with the other sign-in methods. For SAML, this needs a session cookie that the browser sends on cross-site requests (`SameSite=None`).
