---
"better-auth": patch
---

OAuth account linking and sign-in now re-verify any initiating session against the server store and check that the target user's email, email verification state, and last-updated timestamp did not change during awaited lookups, validation hooks, or token writes before persisting the account link or creating a session. When the initiating session is revoked or the user state changes mid-flow, the callback aborts with the standard `unable_to_link_account` error instead of persisting the link or issuing a new session.
