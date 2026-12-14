---
"@better-auth/passkey": patch
---

You can now choose an RP ID per request to serve several relying parties, such as a website and a Chrome extension, from one server. Pass an `rpID` function and list every value it can return in `allowedRPIDs`. Verification uses the RP ID stored with the challenge unless you set `expectedRPID`.

For a fixed RP ID, keep using `PasskeyOptions` and omit `allowedRPIDs`. If you declare options with an `rpID` function separately, use `DynamicPasskeyOptions`.

If you read `getPlugin("passkey")?.options?.rpID` from an `AuthContext` without your app's plugin types, check `typeof rpID === "string"` before using it as a string.
