---
"better-auth": patch
---

Session entries in secondary storage now follow committed database changes. A rolled-back transaction no longer leaves its session in the cache, and a delayed cache write can no longer restore a session that was signed out or revoked.
