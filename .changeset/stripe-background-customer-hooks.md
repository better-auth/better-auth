---
"@better-auth/stripe": patch
---

Run Stripe `user.create.after` and `user.update.after` network hooks through `runInBackgroundOrAwait`, skip overwriting an already-linked `stripeCustomerId`, and avoid redundant `customers.retrieve` calls during initial customer linking on sign-up.
