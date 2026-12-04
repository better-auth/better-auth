---
"better-auth": patch
---

Social sign-in now returns the `Unable to create verification` error when the verification record cannot be written, instead of throwing the raw database error.
