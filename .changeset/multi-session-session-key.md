---
"better-auth": minor
---

The multi-session plugin accepts a `sessionKey` function that decides which held sessions count as the same one. A new sign-in replaces only the held sessions with the same key, and `listDeviceSessions` returns one session per key, so a browser can hold several sessions of the same user, for example one per organization. Without it, the key is the user ID, as before.
