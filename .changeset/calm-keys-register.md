---
"@better-auth/passkey": minor
---

`addPasskey()` now returns the `PREVIOUSLY_REGISTERED` and `REGISTRATION_CANCELLED` error codes when the authenticator is already registered or the registration prompt is dismissed, times out, or is aborted, instead of SimpleWebAuthn's raw codes.

`error.code` changes from `ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED` to `PREVIOUSLY_REGISTERED`, from `ERROR_CEREMONY_ABORTED` to `REGISTRATION_CANCELLED`, and from `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY` (with a `NotAllowedError` cause) to `REGISTRATION_CANCELLED`. If you compare `error.code` against the old values, update the comparison. Other WebAuthn failures keep their SimpleWebAuthn codes.
