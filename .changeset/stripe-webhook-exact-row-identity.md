---
"@better-auth/stripe": patch
---

`customer.subscription.updated` and `customer.subscription.deleted` webhooks now match only the subscription row bound to `stripeSubscriptionId`, or the row named in `metadata.subscriptionId` when the customer matches and the row is not bound to another Stripe subscription. Unmatched `customer.subscription.updated` webhooks fail closed instead of falling back to another subscription row on the same customer, and `customer.subscription.created` now checks `stripeSubscriptionId` first and validates customer ownership before skipping creation on a `metadata.subscriptionId` match.
