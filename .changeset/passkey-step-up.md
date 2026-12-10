---
"@better-auth/passkey": patch
---

Signed-in users can confirm a sensitive action with one of their passkeys without starting a new session. Set `stepUp.enabled: true` with an `authorizeFirstPasskey` check, call `authClient.passkey.stepUp()` in the browser, then verify the response in the route that performs the action with `auth.api.verifyPasskeyStepUp()`.

With confirmations enabled, a signed-in user's first passkey needs `authorizeFirstPasskey` to approve it, for example after the user re-enters their password, and a user who already has a passkey must confirm with one of them before adding or deleting a passkey. As long as that check refuses requests without its own proof, a stolen session cannot add a passkey of its own and confirm with it. `authClient.passkey.addPasskey()` prompts for the confirmation itself. To delete a passkey, send the response from `authClient.passkey.stepUp({ action: "delete-passkey" })` as `stepUp`. A user who loses every passkey cannot change them while confirmations are enabled, so give them a recovery path before enabling them.
