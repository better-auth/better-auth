---
"better-auth": patch
"@better-auth/sso": patch
---

OAuth and OIDC SSO callbacks now preserve the provider's sign-in error and description instead of redirecting with `state_not_found` when the provider has `allowIdpInitiated` enabled and sends an error without state.
