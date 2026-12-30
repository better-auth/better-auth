---
"@better-auth/oauth-provider": minor
---

A new `refreshTokenAbsoluteExpiresIn` option limits how long a refresh token and its rotations can stay valid, counted from when the user authenticated. After the limit, a refresh fails with `invalid_grant`, however often the client refreshed before. A grant that starts from a session older than the limit gets an access token but no refresh token. There is no limit by default, so nothing changes unless you set it.
