---
"better-auth": minor
"@better-auth/core": minor
"@better-auth/oauth-provider": minor
---

Plugin authors can now decide whether a resolved session may authenticate the current request with the new `validateSession` plugin option. Better Auth calls it whenever `getSession` resolves a session, including cookie-cache hits and endpoints that require a session. The cookie-only helpers `getSessionCookie` and `getCookieCache` do not call it. The multi-session, admin, one-time-token, and OAuth provider plugins also check it before they reuse a stored session. A rejected session counts as signed out: it is not refreshed, its cookies are not re-issued, and signing out with it clears that browser's cookies without deleting the session. If a plugin's check throws, or the session cannot be read while such a plugin is installed, sign-out responds with a server error and leaves the session and cookies in place.

A plugin that turns a session token from the request into the request's session itself can call `findSessionForRequest(ctx, token)` from `better-auth/api`. Its `status` is `"accepted"` with the session and user when every plugin accepts it, `"rejected"` when a plugin rejects a valid session, `"expired"` with the stored session and user when the session has expired, and `"missing"` when no session exists for the token.

Apps without a plugin that sets `validateSession` are unaffected.
