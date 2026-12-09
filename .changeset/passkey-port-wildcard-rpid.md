---
"@better-auth/passkey": patch
---

Passkey origin validation now treats port wildcards in `baseURL.allowedHosts` (such as `example.com:*`, `app.example.com:*`, or `e?ample.com:*`) as overlapping matching RP IDs, requiring exact `trustedOrigins` matches instead of deriving the expected origin from the request.
