---
"better-auth": patch
---

Invoke `user.validateUserInfo` during `POST /link-social` with `idToken` so ID-token account linking enforces the same validation gate as redirect-based social linking.
