---
"@better-auth/passkey": patch
---

Passkey verification now accepts only origins listed exactly in `trustedOrigins` whenever a wildcard in `baseURL.allowedHosts` covers the RP ID, even when the two differ in letter case or a trailing dot, so list each such origin exactly in `trustedOrigins`. Previously, such a difference skipped this check, so a page on any host matching the wildcard could complete a passkey ceremony.
