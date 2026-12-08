---
"@better-auth/passkey": patch
---

Fix `addPasskey({ name })` setting the password manager's account name. The `name` option now only labels the passkey, and the account name is the user's email (or user ID). Passing `name` directly to the registration options endpoint still overrides the WebAuthn user name, but is deprecated.

The docs previously described `name` as the authenticator account name. If your app relied on that, set the account name through the user's email or `registration.resolveUser`, or pass `name` directly to the registration options endpoint (deprecated).
