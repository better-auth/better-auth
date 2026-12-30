---
"@better-auth/sso": patch
---

Importing `@better-auth/sso` no longer loads the public suffix list from `tldts`, which reduces the size of server bundles. Provider domains are parsed the same way as before.
