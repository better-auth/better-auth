---
"better-auth": patch
---

With the `anonymous` plugin, signing in while the browser still holds the cookie of an ended session no longer signs the browser straight back out. The plugin's check for a previous anonymous session no longer changes the sign-in's cookies.
