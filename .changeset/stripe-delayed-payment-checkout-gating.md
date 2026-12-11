---
"@better-auth/stripe": patch
---

Checkout completion webhooks now leave subscriptions pending when `payment_status` is `"unpaid"` for delayed-notification payment methods, and `onSubscriptionComplete` now runs only after payment settles. The webhook endpoint now handles `checkout.session.async_payment_succeeded` (needed for `onSubscriptionComplete` with delayed payment methods) and `checkout.session.async_payment_failed`.
