---
"@better-auth/passkey": patch
---

Use `addPasskey({ label: "Work laptop" })` to name a passkey in your app without changing the account name in the user's password manager.

Existing calls to `addPasskey({ name })` still set both names. When you pass both options, `name` sets the account name and `label` sets the stored passkey name.
