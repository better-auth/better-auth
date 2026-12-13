---
"@better-auth/sso": patch
---

`resolvePrivateKey` can now return `clientAssertion` to sign the `private_key_jwt` client assertion yourself, for identity providers that need header parameters Better Auth does not set, such as an `x5t#S256` certificate thumbprint. Returning `clientAssertion` together with `privateKeyJwk` or `privateKeyPem` fails sign-in with `invalid_provider`.
