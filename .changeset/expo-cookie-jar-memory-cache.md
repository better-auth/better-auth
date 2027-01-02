---
"@better-auth/expo": patch
---

Cache the Expo client cookie jar in memory after the initial storage load to avoid repeated SecureStore reads on `getCookie()` and native requests.
