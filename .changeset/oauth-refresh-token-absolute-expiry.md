---
"@better-auth/oauth-provider": minor
---

Refresh token grants can now enforce an absolute maximum lifetime measured from the user's original authentication `authTime` alongside the sliding `refreshTokenExpiresIn` window. Set `refreshTokenAbsoluteExpiresIn` on `oauthProvider()` or `refreshTokenAbsoluteTtl` on a resource, both in seconds. When multiple caps apply, the shortest lifetime wins. Issued and rotated refresh tokens clamp their expiry to `authTime` plus the absolute limit, and `refresh_token` requests at or past that deadline fail with `invalid_grant`. Leaving both options unset keeps the existing sliding behavior, and legacy refresh token rows without `authTime` fall back to the sliding window.

This adds an optional `refreshTokenAbsoluteTtl` column to `oauthResource`. For SQL-backed deployments, run `npx auth@latest migrate`, or generate and apply the schema, before deploying. MongoDB needs no migration.
