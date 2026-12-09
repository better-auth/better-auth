---
"@better-auth/sso": patch
---

`provisionUser` and `organizationProvisioning.getRole` now always receive the provider's `oidcConfig` and `samlConfig` as objects, without the credentials of a config the sign-in did not use. Previously, `getRole` received both configs as stored JSON strings when a user joined an organization through a verified domain, and the SAML and OIDC callbacks received the other protocol's config as a string. Code that calls `JSON.parse` on these fields should read them directly.
