---
"@better-auth/passkey": patch
---

Restore `AUTH_CANCELLED` as the `error.code` that `signIn.passkey()` returns when the passkey prompt is dismissed, times out, or is aborted, since these had been returned as SimpleWebAuthn's raw `ERROR_CEREMONY_ABORTED` and `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY` codes since 1.6.10.

If your app compared the sign-in `error.code` against `ERROR_CEREMONY_ABORTED` or `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY` to detect a cancelled prompt, compare it against `AUTH_CANCELLED` instead.

Other WebAuthn failures keep their SimpleWebAuthn `error.code`, and `error.message` is now the library's message instead of "Auth cancelled".
