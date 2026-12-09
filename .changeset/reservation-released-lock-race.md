---
"better-auth": patch
---

Verifying a magic link or email OTP no longer fails with a server error when another verification for the same unverified user finishes at the same moment. A verification reservation whose holder has already released it is now taken over instead of reported as a failure. When an insert fails for another reason, the original database error is reported instead of an error from the follow-up check.
