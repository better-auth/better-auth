---
"@better-auth/stripe": patch
---

The Stripe plugin can now bill organizations only with `organization: { enabled: true, only: true }`. In this mode, the `user` table no longer needs a `stripeCustomerId` column, subscription endpoints default to the active organization and refuse user subscriptions, and webhooks for subscriptions created in the Stripe dashboard no longer fail with `Field stripeCustomerId not found in model user`.
