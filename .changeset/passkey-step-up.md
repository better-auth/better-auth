---
"@better-auth/passkey": patch
---

Signed-in users can now confirm a sensitive action with a passkey without starting a new session. Call `authClient.passkey.stepUp()` in the browser, then verify the response with `auth.api.verifyPasskeyStepUp()` in the route that performs the action.

To enable confirmations, set `stepUp.enabled` to `true` and supply `authorizeFirstPasskey`. Approve the first passkey only after an independent check, such as asking the user to re-enter their password. A user who already has a passkey must confirm with one before adding or deleting a passkey. Provide a recovery path for users who lose all their passkeys.

`authClient.passkey.addPasskey()` prompts for confirmation automatically. To delete a passkey, send the response from `authClient.passkey.stepUp({ action: "delete-passkey" })` as `stepUp`.
