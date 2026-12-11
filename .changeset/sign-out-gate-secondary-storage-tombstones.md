---
"better-auth": patch
---

Sign-out and multi-session logout now skip secondary-storage revocation writes for unknown session tokens.

When secondary storage is the only session store, each instance tracks its own pending session updates. Sign-out on another instance can miss an update if the session has expired or been evicted and the new write is not yet visible in shared storage.

If one instance has updates pending for 10,000 distinct sessions, an update for another session on that instance returns HTTP 503 until a slot opens.
