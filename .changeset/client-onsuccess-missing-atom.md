---
"better-auth": patch
---

Client plugins no longer stop other plugins from refreshing their state after an auth call when one plugin listens for a signal it never registered.
