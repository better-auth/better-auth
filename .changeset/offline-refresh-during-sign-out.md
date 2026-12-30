---
"@better-auth/oauth-provider": patch
---

Fixed a refresh of an `offline_access` grant failing with a server error, and losing the grant, when the user signed out while the refresh was running. On databases that enforce foreign keys, the old refresh token was already used up and the new one could not be stored, so the client had to ask the user to authorize again. The refresh now succeeds, and its new tokens omit `sid`, the same result as signing out just before the refresh.
