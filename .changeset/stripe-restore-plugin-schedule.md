---
"@better-auth/stripe": patch
---

Restoring a subscription no longer releases a subscription schedule that was created outside the plugin. It now returns `SUBSCRIPTION_NOT_PENDING_CHANGE` and leaves the schedule in place.
