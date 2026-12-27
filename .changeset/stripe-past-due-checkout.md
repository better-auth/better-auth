---
"@better-auth/stripe": patch
---

`upgradeSubscription` now returns a `SUBSCRIPTION_PAST_DUE` error instead of starting a new checkout while the subscription has a failed payment. Before, a `past_due` subscription counted as no subscription, so the customer could pay for a second one, and both billed once Stripe's retry of the first invoice succeeded.
