---
"@better-auth/stripe": patch
---

Run Stripe `user.create.after` customer creation through `runInBackgroundOrAwait`, link `stripeCustomerId` conditionally so background creation and subscription upgrades do not overwrite each other, and avoid redundant `customers.retrieve` calls during initial customer linking on sign-up.
