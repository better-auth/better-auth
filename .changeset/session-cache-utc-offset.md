---
"better-auth": patch
---

Cached session timestamps written with a UTC offset, such as `+00:00`, instead of a trailing `Z` are now restored correctly when a session is read or updated.
