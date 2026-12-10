---
"@better-auth/passkey": patch
---

Passkey lists and WebAuthn registration, authentication, and step-up options now include every passkey belonging to the user rather than stopping after the default query limit of 100. Passkey lists now come back in passkey ID order every time, not only past the limit.
