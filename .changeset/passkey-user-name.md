---
"@better-auth/passkey": patch
---

Fix `addPasskey({ name })` setting the password manager's account name. The `name` option now only labels the passkey, and the account name comes from the user's name. Passing `name` directly to the registration options endpoint still overrides the WebAuthn user name, but is deprecated.
