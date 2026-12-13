---
"@better-auth/passkey": patch
---

Passkey sign-in and step-up verification now reject assertions with `AUTHENTICATION_FAILED` when multiple stored passkey records share the same `credentialID` instead of picking the first row.
