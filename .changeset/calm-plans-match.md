---
"@better-auth/stripe": patch
---

Upgrading to the plan a user is already on now returns the "already subscribed" error when the plan name has capital letters, such as `Pro`. Before, the plugin tried to open the Stripe billing portal, or scheduled a change, for the same plan.
