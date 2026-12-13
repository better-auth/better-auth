---
"better-auth": patch
---

`toNodeHandler` now returns `413 Payload Too Large` without stalling clients that are still uploading. It discards unread data for up to one second and closes the connection if the body is locked, the upload stalls, or the read fails.
