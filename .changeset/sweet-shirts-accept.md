---
"@better-auth/passkey": patch
---

Return Better Auth passkey error codes from `signIn.passkey()` and `addPasskey()` when the browser reports a duplicate or cancelled passkey ceremony, instead of SimpleWebAuthn's internal codes.

`addPasskey()` now returns `PREVIOUSLY_REGISTERED` (was `ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED`) and `REGISTRATION_CANCELLED` (was `ERROR_CEREMONY_ABORTED`), including when the browser raises `InvalidStateError`, `NotAllowedError`, or `AbortError`. `signIn.passkey()` now returns `AUTH_CANCELLED` for a cancelled ceremony (was `ERROR_CEREMONY_ABORTED` or `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY`). Other SimpleWebAuthn codes are still returned unchanged. If you compare `error.code` against the old values, update the comparison.
