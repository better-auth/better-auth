---
"@better-auth/passkey": patch
---

Added an opt-in `allowCredentials` option to `authClient.signIn.passkey()` that narrows the browser's credential picker to the listed credential IDs. The server does not enforce the list, so any passkey registered for your app can still complete the sign-in.
