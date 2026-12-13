---
"@better-auth/passkey": patch
---

Registering a passkey with a `credentialID` that is already stored now fails with `PREVIOUSLY_REGISTERED`, including when two registrations race for the same credential.
