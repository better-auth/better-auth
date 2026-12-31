---
"better-auth": patch
---

Better Auth now logs a warning at startup when `verification.storeIdentifier` holds an unrecognized value, because identifiers it applies to are stored in plain text, or fail to store if `hash` is not a function.
