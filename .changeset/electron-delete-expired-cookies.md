---
"@better-auth/electron": patch
---

The Electron client now removes a cookie when the server deletes it, instead of keeping an empty one. With the multi-session plugin, those empty cookies counted toward `maximumSessions`, so new accounts stopped being added after enough were removed.
