---
"better-auth": patch
---

Set `twoFactor.otpOptions.disableWhenTOTPVerified` to stop accepting email or SMS codes once a user verifies an authenticator app. Previously issued codes are also rejected. The option defaults to false.
