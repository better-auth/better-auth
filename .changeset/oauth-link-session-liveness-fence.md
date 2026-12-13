---
"better-auth": patch
---

OAuth account linking and sign-in now re-verify any live initiating session against the server store and check that the target user's email, email verification state, and last-updated timestamp did not change externally during awaited lookups, validation hooks, database `before` hooks, or token writes before persisting the account link or creating a session. Intentional in-flow user updates and non-identity `after`-hook updates are preserved, while unexpected external changes, identity changes, or initiating-session revocation abort with the standard `unable_to_link_account` error and defer emitting the account cookie until session creation succeeds.
