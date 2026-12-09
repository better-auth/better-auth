---
"@better-auth/passkey": patch
---

Apps can require a passkey confirmation before a user adds or deletes a passkey by setting `stepUp.requireForPasskeyChanges: true`. A user who already has a passkey must then confirm with one of them, so a stolen session cannot replace the passkeys that confirm sensitive actions. `authClient.passkey.addPasskey()` prompts for the confirmation itself. To delete a passkey, send the response from `authClient.passkey.stepUp({ action: "delete-passkey" })` as `stepUp`. A user who loses every passkey cannot change them while the option is on, so give them a recovery path before enabling it.
