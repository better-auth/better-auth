---
"@better-auth/stripe": patch
---

Canceling a subscription that Stripe still has but that is no longer active no longer deletes its stored row. The row now takes Stripe's status and trial dates, so the account stays ineligible for another free trial.
