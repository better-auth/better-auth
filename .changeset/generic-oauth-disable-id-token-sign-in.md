---
"better-auth": patch
---

Generic OAuth providers now accept `disableIdTokenSignIn` to reject client-submitted ID tokens on `/sign-in/social` and `/link-social` with `ID_TOKEN_NOT_SUPPORTED` while keeping redirect sign-in and account linking working.
