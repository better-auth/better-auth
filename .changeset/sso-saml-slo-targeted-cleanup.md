---
"@better-auth/sso": patch
---

SAML Single Logout now preserves other browsers' sessions and logout records when a request targets a specific session. A targeted request still ends a lone session with no stored `SessionIndex`.

If the identity provider omits `SessionIndex`, logout ends all stored sessions for that provider and `NameID`. An explicitly empty index ends none.
