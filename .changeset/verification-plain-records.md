---
"better-auth": patch
---

After you turn on hashed `verification.storeIdentifier`, a one-time code stored earlier under the plain identifier stops working once a newer code for the same identifier is used or deleted. Before, the earlier code could still be used until it expired.
