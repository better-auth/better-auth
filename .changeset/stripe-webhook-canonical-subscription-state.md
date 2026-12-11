---
"@better-auth/stripe": patch
---

`customer.subscription.updated` webhooks now retrieve the current subscription from Stripe before updating local state so out-of-order or replayed webhook deliveries cannot overwrite newer subscription state. The `stripeSubscription` passed to `onSubscriptionUpdate` and `onSubscriptionCancel` now reflects that fetched Stripe subscription rather than the raw event snapshot, and transient Stripe API errors during the fetch return a non-2xx webhook response so Stripe retries delivery.
