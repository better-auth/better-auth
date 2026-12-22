---
"better-auth": patch
---

The endpoint conflict check now reports only routes the HTTP router serves. It ignores endpoints a later plugin replaces under the same key and server-only endpoints, and lists only the plugins whose methods conflict.
