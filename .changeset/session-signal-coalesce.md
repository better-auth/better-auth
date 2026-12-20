---
"better-auth": patch
---

A burst of session updates now keeps the request in flight and runs one trailing refetch after the last update, instead of aborting and restarting the session request for every update.
