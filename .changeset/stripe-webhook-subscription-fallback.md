---
"@better-auth/stripe": patch
---

`customer.subscription.updated` webhooks now find and update a customer's active or trialing subscription even when the customer has more historical subscription records than `advanced.database.defaultFindManyLimit` (100 by default).
