---
"@better-auth/passkey": patch
---

Passkey origin validation now detects partial-label wildcards in `baseURL.allowedHosts` (such as `*ample.com` or `ex*ample.com`) that overlap a configured RP ID, while keeping label-boundary wildcards like `*.ample.com` distinct from `example.com`.
