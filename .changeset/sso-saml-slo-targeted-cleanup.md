---
"@better-auth/sso": patch
---

Signing out of one SAML session now preserves the logout records for other browsers sharing the same `NameID`. Local sign-out still completes if SAML cleanup fails.

A request with a `SessionIndex` ends matching sessions. It also works when the only stored session has no index. An explicitly empty index ends no sessions.

When the identity provider omits `SessionIndex`, Better Auth ends the most recent stored session by default. It also signs out the current browser if it belongs to the same provider and `NameID`. When `saml.wantLogoutRequestSigned` is enabled, a verified HTTP-POST logout request without an index ends all stored sessions for that provider and `NameID`.
