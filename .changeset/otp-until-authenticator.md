---
"better-auth": patch
---

Set `twoFactor.otpOptions.disableWhenTOTPVerified` to stop offering, sending, and accepting email or SMS codes for users with a verified authenticator app. This includes codes sent before enrollment was confirmed. The option defaults to false and requires TOTP to be enabled.
