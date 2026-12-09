---
"@better-auth/oauth-provider": patch
---

Preserve literal resource identifiers and client IDs in server-side resource admin calls. Pass the exact stored strings to `auth.api` and remove any pre-encoding workaround. Custom HTTP wrappers should decode raw path segments once before calling these methods.
