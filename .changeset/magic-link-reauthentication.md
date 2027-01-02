---
"better-auth": patch
---

Signed-in users can confirm their identity with a magic link before a sensitive action, without starting a new session. Set `reauthentication` on `magicLink()`: `getContext` picks the requests that confirm the current session, and `onVerified` runs when the user opens the link in the same browser.
