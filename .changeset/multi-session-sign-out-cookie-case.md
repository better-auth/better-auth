---
"better-auth": patch
---

Signing out with the multi-session plugin now clears the device session cookies when their names contain uppercase letters, such as with `cookiePrefix: "MyApp"` or a `__Host-` session cookie. The leftover cookies used to count toward `maximumSessions` and could stop new sessions from being added.
