---
"@better-auth/sso": minor
---

`provisionUser` and `organizationProvisioning.getRole` now receive the provider's `oidcConfig` and `samlConfig` as objects, or `undefined` when the provider has no config for that protocol, without the OIDC client secret, the SAML private keys, or a `defaultSSO` provider's `privateKey`. Previously, `getRole` received both configs as stored JSON strings when a user joined an organization through a verified domain, the SAML and OIDC callbacks received the other protocol's config as a string, and the callbacks passed these credentials to hooks.

If your hooks call `JSON.parse` on `provider.oidcConfig` or `provider.samlConfig`, remove that call and read the fields directly. `JSON.parse` on an object throws.

If your hooks read `oidcConfig.clientSecret`, the SAML private keys, or `provider.privateKey`, load them from your own configuration instead.
