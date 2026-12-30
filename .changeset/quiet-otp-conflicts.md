---
"better-auth": patch
---

Avoid server errors when a concurrent email or phone OTP is removed before it can be read back. Send requests skip delivery when there is no stored code, and verification rejects superseded codes.
