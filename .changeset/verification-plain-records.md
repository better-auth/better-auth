---
"better-auth": patch
---

After you turn on hashed `verification.storeIdentifier`, using or replacing a code or link now also invalidates earlier ones stored under the plain identifier. Before, an earlier code could still be used until it expired.
