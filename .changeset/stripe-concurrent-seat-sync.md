---
"@better-auth/stripe": patch
---

Seat-based subscriptions no longer end up with a Stripe seat quantity below the organization's member count when members join or leave at the same time. A seat sync that finishes after a newer one now re-checks the member count and corrects the quantity.
