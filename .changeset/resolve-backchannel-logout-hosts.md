---
"@better-auth/oauth-provider": patch
---

Resolve `backchannel_logout_uri` hostnames before delivery and skip clients whose addresses are non-public or fail lookup, while still revoking session tokens.
