---
"better-auth": minor
---

Better Auth now fails to start when `verification.storeIdentifier` holds an unrecognized value. Earlier versions could store the identifiers it applies to in plain text. Set each value to `"plain"`, `"hashed"`, or an object with a `hash` function.
