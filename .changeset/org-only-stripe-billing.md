---
"@better-auth/stripe": patch
---

Set `user: { enabled: false }` in the Stripe plugin to bill only organizations. The `user` table then needs no `stripeCustomerId` column, and subscription endpoints use the organization customer type by default.
