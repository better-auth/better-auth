---
"@better-auth/passkey": patch
---

Signed-in users can confirm a sensitive action with one of their passkeys without starting a new session. Call `authClient.passkey.stepUp()` in the browser, then verify the response in the route that performs the action with `auth.api.verifyPasskeyStepUp()`.
