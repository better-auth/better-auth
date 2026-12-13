---
"@better-auth/passkey": patch
---

Set `registration.userVerification` and `authentication.userVerification` to choose user verification for each ceremony, for example to require a biometric or PIN when someone adds a passkey but not at sign-in. Each defaults to `authenticatorSelection.userVerification`, so existing configurations behave the same.
