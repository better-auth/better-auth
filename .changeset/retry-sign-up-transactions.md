---
"better-auth": patch
---

Email sign-up now lets MongoDB retry transient write conflicts during user creation instead of immediately returning a 422 error.
