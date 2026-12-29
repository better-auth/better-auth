---
"better-auth": patch
---

Plugins now use their defaults for options passed as `undefined`, instead of letting `undefined` replace the default:

- `emailOTP`: `generateOTP: undefined` made sending a code fail with a 500, `expiresIn: undefined` gave the code an invalid expiry, and `storeOTP: undefined` now resolves to `"plain"` explicitly.
- `multiSession`: `maximumSessions: undefined` removed the session limit.
- `twoFactor`: `otpOptions.digits: undefined` sent an empty code, and `backupCodeOptions.storeBackupCodes: undefined` stored backup codes in plain text instead of encrypted.
