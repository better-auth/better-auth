---
"@better-auth/sso": patch
---

`provisionUser` and `organizationProvisioning.getRole` now receive the provider's `oidcConfig` and `samlConfig` as objects, or `undefined` when the provider has no config for that protocol, and only the config of the protocol the user signed in with keeps its credentials. Previously, `getRole` received both configs as stored JSON strings when a user joined an organization through a verified domain, the SAML and OIDC callbacks received the other protocol's config as a string, and `defaultSSO` providers passed the other protocol's credentials.

If your hooks call `JSON.parse` on `provider.oidcConfig` or `provider.samlConfig`, remove that call and read the fields directly. `JSON.parse` on an object throws.
