---
"@better-auth/passkey": minor
---

The passkey plugin now uses SimpleWebAuthn 14, which requires Node.js 22 or newer (Deno 2.4 or newer) and offers ML-DSA-44 first when the runtime supports it. Configuring an ML-DSA algorithm on an unsupported runtime throws when you create the plugin.

New registrations using ES384, ES512, PS256, PS384, PS512, RS384, RS512, or RS1 now require an explicit `registration.supportedAlgorithmIDs` list that includes the credential's algorithm. Existing passkeys can still sign in.

For credential transports, replace `AuthenticatorTransportFuture` imports from `@better-auth/passkey/client` with `AuthenticatorTransport` or use `string[]` for transport lists.
