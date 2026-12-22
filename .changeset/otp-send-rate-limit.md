---
"better-auth": minor
---

The email OTP and phone number plugins accept a `sendRateLimit` option that limits how many codes can be requested for one email address or phone number, whatever IP address the requests come from.
