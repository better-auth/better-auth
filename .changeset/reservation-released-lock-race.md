---
"better-auth": patch
---

Verifying a magic link or email OTP no longer fails with a server error when another verification for the same unverified user finishes at the same moment. Verification reservations now treat a database unique violation as a lost race, even if the winner has already released its marker. When an insert fails for another reason, the original database error is reported instead of an error from the follow-up check.
