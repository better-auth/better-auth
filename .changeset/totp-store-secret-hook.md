---
"better-auth": patch
---

Added `totpOptions.storeSecret` to the two-factor plugin, so the TOTP secret can be encrypted with your own `encrypt` and `decrypt` functions, for example to use a KMS or a FIPS 140-3 validated module. The built-in cipher stays the default. Secrets stored earlier are not re-encrypted, so `decrypt` must also read values the built-in cipher wrote.
