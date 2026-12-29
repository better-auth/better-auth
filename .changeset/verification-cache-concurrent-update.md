---
"better-auth": patch
---

With secondary storage and `verification.storeInDatabase`, updating a verification value no longer overwrites a value another request stored meanwhile, so lookups no longer return a replaced code.
