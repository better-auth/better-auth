---
"better-auth": patch
---

Plugins now use their defaults for options passed as `undefined`, instead of letting `undefined` replace the default. This fixes `emailOTP` (`expiresIn`, `generateOTP`, `storeOTP`), where sending a code failed with a 500; `multiSession` (`maximumSessions`), where the session limit was ignored; and `twoFactor`, where OTP codes came out empty (`otpOptions.digits`) and backup codes were stored in plain text instead of encrypted (`backupCodeOptions.storeBackupCodes`).
