---
"@better-auth/stripe": patch
---

A subscription created outside checkout now stays canceled when its `customer.subscription.deleted` webhook arrives before `customer.subscription.created`. Before, the late `created` saved it as active.
