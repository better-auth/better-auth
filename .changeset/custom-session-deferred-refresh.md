---
"better-auth": patch
---

Sessions now refresh when `customSession` is used with `session.deferSessionRefresh`. Previously, the client was never told that a refresh was due, and the refresh request returned a 404.
