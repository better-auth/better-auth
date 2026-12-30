# Better Auth XAA Plugin

Cross-App Access (XAA / Identity Assertion JWT Authorization Grant, ID-JAG) plugin for [Better Auth](https://www.better-auth.com), implementing [draft-ietf-oauth-identity-assertion-authz-grant-06](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-06).

Extends `@better-auth/oauth-provider` with:

- **IdP Authorization Server role**: RFC 8693 Token Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`) issuing signed `oauth-id-jag+jwt` grants.
- **Resource Authorization Server role**: RFC 7523 JWT Bearer (`urn:ietf:params:oauth:grant-type:jwt-bearer`) and JWT-DPoP (`urn:ietf:params:oauth:grant-type:jwt-dpop`) grants validating ID-JAGs and minting audience-bound access tokens.
- **Client helpers** (`@better-auth/xaa/client`): Metadata discovery, Token Exchange, and ID-JAG redemption helpers.

## Installation

```bash
npm install @better-auth/xaa
```

## Documentation

For full documentation, visit [better-auth.com/docs/plugins/xaa](https://www.better-auth.com/docs/plugins/xaa).

## License

MIT
