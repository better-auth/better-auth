---
"better-auth": patch
---

`deleteUser` now returns the error when `sendDeleteAccountVerification` throws, instead of answering "Verification email sent". When `advanced.backgroundTasks.handler` is set, the request now waits for the callback.
