---
"@better-auth/passkey": patch
---

Pass a function as `rpID` to choose the RP ID for each options request, so one server can serve several relying parties, such as a website and a Chrome extension. The new `allowedRPIDs` option is required with the function and lists every RP ID it may return, and verification checks the RP ID stored with the challenge unless `expectedRPID` is set.

`PasskeyOptions["rpID"]`, also exposed as `options.rpID` on the plugin that `passkey()` returns, can now be a function, so code that reads it as a string must check its type first.
