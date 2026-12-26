---
"better-auth": patch
---

Two-factor sign-in can now be completed without cookies. Set `returnChallengeToken: true` on the `twoFactor` plugin, and send the `challengeToken` from the sign-in response with the `/two-factor/send-otp` and `/two-factor/verify-*` requests.
