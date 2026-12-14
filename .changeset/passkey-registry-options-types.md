---
"@better-auth/passkey": patch
---

`getPlugin("passkey")` now preserves the configured type of `rpID`. Apps that use a fixed RP ID or the default can read it as `string | undefined` again. Apps that choose an RP ID per request keep the resolver function type.
