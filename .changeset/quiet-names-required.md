---
"better-auth": minor
---

The username plugin has a new `requireUsername` option that rejects email sign-ups without a username and stops `updateUser` from clearing it. Pass it to `usernameClient` too, so `signUp.email` requires `username` in TypeScript.
