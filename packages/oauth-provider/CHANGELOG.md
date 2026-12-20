# @better-auth/oauth-provider

## 1.8.0-beta.14

### Patch Changes

- [#13462](https://github.com/better-auth/better-auth/pull/13462) [`d0e3a4e`](https://github.com/better-auth/better-auth/commit/d0e3a4e181aab6e265acbc39291c822feca8c380) Thanks [@bytaesu](https://github.com/bytaesu)! - The ML-DSA and ES384 JWT signing keys added in 1.8.0-beta.13 are removed for now and will be reworked. If you use one, switch `keyPairConfig.alg` or the resource `signingAlgorithm` to a supported algorithm such as EdDSA, ES256, or RS256, and rotate any stored ML-DSA or ES384 key, because tokens keep being signed with it until it is replaced.

## 1.8.0-beta.13

### Minor Changes

- [#13128](https://github.com/better-auth/better-auth/pull/13128) [`bb6468d`](https://github.com/better-auth/better-auth/commit/bb6468dfca2df2c459afa80be2f9fba0be9d7c01) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OpenID Connect clients can choose the algorithm that signs their ID tokens and back-channel logout tokens with `id_token_signed_response_alg`. The value must be one of the algorithms in `id_token_signing_alg_values_supported`: the JWT plugin's primary algorithm or one listed in `jwks.keyPairConfigs`. Clients that omit it keep the primary signing key. Run `npx auth@latest migrate`, or `npx auth@latest generate` for an ORM, to add the optional `idTokenSignedResponseAlg` column to `oauthClient`.

## 1.8.0-beta.12

### Patch Changes

- [#12948](https://github.com/better-auth/better-auth/pull/12948) [`ca1a3bd`](https://github.com/better-auth/better-auth/commit/ca1a3bd4a59efe55f63ae3f9c19ac80077682fa2) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Approving a device code through the consent page no longer fails with a server error on databases that reject `null` in list columns, such as Prisma with PostgreSQL or MongoDB, when no authentication methods are recorded.

- [#12948](https://github.com/better-auth/better-auth/pull/12948) [`e13743b`](https://github.com/better-auth/better-auth/commit/e13743bf0454b6b74753b240092b2d1a735b6cfd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - ID tokens leave out the `amr` claim when no authentication methods are recorded, instead of sending an empty list on databases that store list columns as empty arrays.

- [#12867](https://github.com/better-auth/better-auth/pull/12867) [`19e30f1`](https://github.com/better-auth/better-auth/commit/19e30f1a7ca042737b4d82fb95b08afda8417d15) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A token request that races with grant revocation now returns `invalid_grant` when a retry clears a database deadlock during token cleanup. Previously, the first failed delete returned HTTP 500.

- [#12976](https://github.com/better-auth/better-auth/pull/12976) [`42ca3f2`](https://github.com/better-auth/better-auth/commit/42ca3f251ece8df34e16a94d178b13fd0c8d0f23) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A token revocation that a `verification.create.before` hook keeps from being recorded now fails with `server_error`, and `onTokenRevoked` is no longer called for it. Before, `/oauth2/revoke` answered 200 while the token kept working, and every revocation reported the event. This covers revoking a JWT access token with `revocableJwtAccessTokens`, and every grant revocation: revoking a refresh token, replaying a refresh token or an authorization code, deleting a consent, and revoking a user's tokens on password reset, which happens when `emailAndPassword.revokeSessionsOnPasswordReset` is on and `revokeGrantsOnPasswordReset` is not `false`. A refresh token or consent whose revocation fails stays in place, so the request can be retried. A replay, or a password reset that revokes tokens, still deletes the grant's stored tokens before it fails. An authorization code whose reuse record a hook vetoes is now logged, because a replay of that code cannot revoke its grant.

- A pushed authorization request that a `verification.create.before` hook keeps from being stored now fails with `server_error` instead of returning a `request_uri` that cannot be used. If storing it on its first visit fails, the authorization request now fails with `invalid_request_uri` right away, instead of after login and consent.

## 1.8.0-beta.11

### Minor Changes

- [#12697](https://github.com/better-auth/better-auth/pull/12697) [`e8bec54`](https://github.com/better-auth/better-auth/commit/e8bec545ba5c45ed7954299c0eec22f1dd9bb291) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Back-channel logout no longer sends a Logout Token to a `backchannel_logout_uri` whose host name resolves to a loopback, private, link-local, cloud-metadata, or other non-public address. Registration only checked the host name as written, so a public-looking name with an internal DNS record passed. Before each delivery, the provider resolves the host name, and if the lookup fails or any address is not public, it skips that client, logs `back-channel logout to client <id> skipped: backchannel_logout_uri ...`, and still revokes the session's access tokens and its refresh tokens that were not issued with `offline_access`. The DNS check runs only on runtimes where `node:dns` resolves names. Elsewhere, only the host name check applies.

  If a relying party sits on an internal network and its public-looking name resolves to a private address, list its origin in `trustedOrigins` to keep delivering to it. Search your logs for the warning above to find the clients that stopped receiving tokens. An origin in `trustedOrigins` skips only the DNS check, and a loopback or private IP literal or a name such as `localhost` is still rejected. Delivery reads the origins configured at initialization, so an origin that only a request-dependent `trustedOrigins` callback or the request's Host header supplies does not count.

  Clients choose their own `backchannel_logout_uri`. A pattern such as `https://*.example.com` in `trustedOrigins`, which other features may already use, skips the DNS check for every client whose URI matches it. List exact origins.

- [#12690](https://github.com/better-auth/better-auth/pull/12690) [`ef8cf42`](https://github.com/better-auth/better-auth/commit/ef8cf42641499e7524e01f1a129970b4bcfd7744) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A session that was revoked in the session store can no longer approve or deny an interaction request, such as a CIBA request or an OAuth device code, while `session.cookieCache` still serves it. The user is sent to the request's error page and the request stays pending. The provider now confirms the session in the store before it calls an interaction request handler's `approve` or `deny`, so handlers don't need their own check. Requests from active sessions are unchanged.

- [#12667](https://github.com/better-auth/better-auth/pull/12667) [`77d3d68`](https://github.com/better-auth/better-auth/commit/77d3d681f09249909dc6f81c6a0d168529af0921) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OAuth provider now accepts a JWT as an access token only when its header has `typ: at+jwt` (RFC 9068 §4). Introspection, revocation, UserInfo, token exchange, and `verifyResourceRequest` apply the check. Previously, the provider could accept another JWT it signed if that token had `azp` and met the other access token checks. `requireMcpAuth` rejects such a JWT as well when it checks tokens through the provider in the same process, which is the default when `jwksUrl` is not set.

  **Breaking for custom signers:** a custom `jwt.sign` in the JWT plugin must apply its `header` argument, which carries `typ: at+jwt`. The provider rejects access tokens from a signer that drops it. The provider logs a warning at startup when `jwt.sign` is set.

- [#12742](https://github.com/better-auth/better-auth/pull/12742) [`5c0d511`](https://github.com/better-auth/better-auth/commit/5c0d511d3894b584ea46dc52dfe002f7b51023d5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - When an authorization request omits `scope`, its default scopes now come from the intersection of the client's registered scopes and `clientRegistrationDefaultScopes`. Scopes listed only in `clientRegistrationAllowedScopes` must be requested explicitly. If you leave the default scopes unset, the client keeps its previous defaults.

  With `requireOpenId: true`, omitting `scope` still returns `invalid_scope` before the provider applies defaults. Otherwise, a default list without `openid` makes the request plain OAuth, and an empty list grants no scopes. A request that also sends `claims` needs `openid` and fails with `invalid_request` if the defaults leave it out.

- [#12663](https://github.com/better-auth/better-auth/pull/12663) [`08dba6c`](https://github.com/better-auth/better-auth/commit/08dba6c5eed1118a0aa6770c3aab1f3df5e27704) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The new `beforeTokenIssuance` option lets you refuse tokens for any grant after the grant is validated and before any token is stored.

  It runs once per token issuance for the authorization code, refresh token, and client credentials grants, and for every extension grant that calls `issueTokens`, including device code, CIBA, and token exchange. A refresh replayed within `refreshTokenReuseInterval` and a reused authorization code return before it runs. It receives the client, user, scopes, resources, `acr`, `amr`, `act`, authorization details, the DPoP `confirmation` the tokens will be bound to, the `grantId`, and the grant's stored request: `verificationValue` for an authorization code, or the `grantRequest` an extension grant passes to `issueTokens`. Throw an `APIError` with an OAuth error, usually `invalid_grant`, to refuse; the token endpoint returns it unchanged. A refused refresh does not rotate the refresh token, and a refused device code or CIBA request stays approved for another poll. An authorization code is already used up when the hook runs. A provider extension can set its own `beforeTokenIssuance`, which runs before the option's.

  A grant with a one-time credential passes `consumeCredential` to `issueTokens`, and the provider consumes the credential only after `beforeTokenIssuance` accepts, so a refusal leaves it for another attempt.

- [#12737](https://github.com/better-auth/better-auth/pull/12737) [`3474817`](https://github.com/better-auth/better-auth/commit/347481710d191ee0633efd481cdf42f54d5d6dd5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Redeeming an authorization code now needs a stored consent that still covers the code's scopes, resources, and UserInfo claims. Before, a code stayed valid for its lifetime after the user deleted or narrowed the consent it was issued under. A redemption after that fails with `invalid_grant`. A consent given again for the same client, consent reference, and access makes the code valid again. Codes of a client with `skip_consent` are not checked.

- [#12798](https://github.com/better-auth/better-auth/pull/12798) [`5a70b57`](https://github.com/better-auth/better-auth/commit/5a70b5750e25aa7a08eb89b0b8d34797c3ab4446) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Accepting the consent page now adds to the user's stored consent for the client and consent reference instead of replacing it. Before, a later approval for fewer scopes, another resource, or other UserInfo claims dropped what the user had approved earlier. Only a scope or claim that the consent page offered and the user declined is removed, and `updateOAuthConsent` still narrows a consent. Existing consents need no migration and grow from their next approval.

  **Breaking:** the consent page shows less often, `prompt=none` gets a code instead of `consent_required` for access the user approved earlier, and `getOAuthConsent` and `getOAuthConsents` return everything the user approved and did not take back, not only the last approval. An acceptance or `updateOAuthConsent` that keeps losing to other writes of the same consent fails with `503 temporarily_unavailable`, and can be retried.

- [#12736](https://github.com/better-auth/better-auth/pull/12736) [`7db5d57`](https://github.com/better-auth/better-auth/commit/7db5d578a983982f6b9e4a3d6d95841d959e3f08) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Deleting a consent now revokes the access and refresh tokens issued under it. Before, a client kept its tokens after the user removed the consent, and a refresh token renewed itself indefinitely. The revocation covers the consent's user, client, and reference, so the same user's tokens for the client under another reference stay valid, and it stops a refresh that is still issuing tokens, for a refresh token issued or refreshed since 1.8. JWT access tokens are revoked only with `revocableJwtAccessTokens`, and only when the grant has a refresh token. If the revocation fails, the consent stays so the user can delete it again.

- [#12790](https://github.com/better-auth/better-auth/pull/12790) [`d400387`](https://github.com/better-auth/better-auth/commit/d40038721d385b5245e9d3964c44ea387f472145) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Redeeming an approved device code now needs a stored consent that still covers the scopes and resources the user approved. Before, a device approved before the user deleted or narrowed that consent could still get tokens until the code expired; it now gets `invalid_grant`. If the user approves the same access again for the client and consent reference, the code is valid again. Device codes of a client with `skip_consent` are not checked.

- [#12664](https://github.com/better-auth/better-auth/pull/12664) [`8c353a9`](https://github.com/better-auth/better-auth/commit/8c353a91c84d7dc878d537c3d72679fe636f0e23) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Provider extensions can add fields to the token response with `tokenResponseFields`, without the app wiring `customTokenResponseFields`.

  A companion plugin can now return its own field with the tokens, such as a session handle for a later request. The callback receives the same input as `beforeTokenIssuance` and runs after it, for every grant, before any token is stored. The nine fields the provider owns, including `access_token`, `scope`, `issued_token_type`, and `authorization_details`, are left out with a warning. When two extensions add the same field, the first one registered keeps it, and the `customTokenResponseFields` option overrides both.

- [#12662](https://github.com/better-auth/better-auth/pull/12662) [`728ca38`](https://github.com/better-auth/better-auth/commit/728ca386e05bcf1542e38f99d80e6567b38316a5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Claim callbacks and `customTokenResponseFields` now receive `grantId`, which identifies one authorization and stays the same across refresh-token rotation.

  Two sign-ins under one stored consent share a `referenceId`, so apps that keep per-authorization state, such as data released once, could not tell them apart. `customAccessTokenClaims`, `customIdTokenClaims`, `customTokenResponseFields`, and the `extensions[].claims` contributors receive the same `grantId` at issuance, and opaque-token introspection passes it again when it re-derives access-token claims. `customUserInfoClaims` and the UserInfo contributor receive the presented access token's `grantId`; a JWT access token carries one only when `revocableJwtAccessTokens` is on. Issuances with no authorization code and no refresh token, such as client credentials, receive `undefined`.

- [#12665](https://github.com/better-auth/better-auth/pull/12665) [`f1f3756`](https://github.com/better-auth/better-auth/commit/f1f3756f20f69c7420c68600fa581a2b4698a1dd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Extension grants can now pass `idToken: false` to `issueTokens` to skip the ID token while keeping the `openid` scope.

  Before, `issueTokens` always signed an ID token when the scopes included `openid`, which blocked grants that keep `openid` for UserInfo but have no sign-in for an ID token to describe. With `idToken: false`, the response has no `id_token` and no ID token claim callback runs. It also has no refresh token, even with `offline_access`, because a refresh would issue an ID token. Passing `idTokenClaims` or `refreshToken` with `idToken: false` throws. The authorization code, refresh token, and CIBA grants still issue an ID token for `openid`.

- [#12803](https://github.com/better-auth/better-auth/pull/12803) [`0ec5476`](https://github.com/better-auth/better-auth/commit/0ec5476221cdbd43e6c895734097cf766cb5d2de) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - By default, UserInfo now leaves out the `name` and `picture` claims when the user's name or image is an empty string, instead of returning `""`. OpenID Connect Core §5.3.2 says a claim that is not returned should be omitted, so a client that reads `name: ""` now sees the key absent. Whitespace-only values and the `email` claims are unchanged. A `customUserInfoClaims` callback can still supply either claim, including an empty string.

- [#12738](https://github.com/better-auth/better-auth/pull/12738) [`4dcff54`](https://github.com/better-auth/better-auth/commit/4dcff5447c470b7531310b41326295da6b4e9aae) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A password reset now revokes the access and refresh tokens stored for the user, including `offline_access` grants that no session holds. Before, an offline grant created during a compromise kept working after the reset. It applies when `emailAndPassword.revokeSessionsOnPasswordReset` is on, to `/reset-password` and the email OTP and phone number reset endpoints, and for a user with no live session. A client that refreshes afterwards gets `invalid_grant`. With `revocableJwtAccessTokens`, the JWT access tokens of grants that have a stored refresh token or opaque access token are revoked too. A JWT issued without a refresh token stays valid until it expires, and a resource server that verifies JWTs locally does not see the revocation. Signing out and revoking all sessions still keep `offline_access` grants. Set `revokeGrantsOnPasswordReset: false` to keep a user's tokens across a reset.

- [#12657](https://github.com/better-auth/better-auth/pull/12657) [`597cb4e`](https://github.com/better-auth/better-auth/commit/597cb4e455225a3d102887298639d8c5eb2ea89b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A new `beforeAuthorization` option runs your policy on each authorization request after validation, including pushed requests, before the provider sends the user to sign in or consent at `/oauth2/authorize`. Return `{ prompt: "login" }` to require a new sign-in even with a live session, or throw an `APIError` with an OAuth `error` to refuse the request. The client receives the error at its `redirect_uri` with `iss` and any `state` it sent. The provider issues no code and does not consume a request it loaded from `/oauth2/par`. Provider extensions can set the same hook. `issueAuthorizationCode()` runs it too, and returns a refusal to its caller directly. A policy result of `{ prompt: "login" }` fails there with `login_required`. This lets a deployment enforce `acr_values`, which the provider still treats as voluntary by default.

- [#12739](https://github.com/better-auth/better-auth/pull/12739) [`78a6840`](https://github.com/better-auth/better-auth/commit/78a6840b73524292fdfc2400c4c9f1d64b8ee6ce) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Matching refresh requests that overlap on the same refresh token now get the same rotated response when `refreshTokenReuseInterval` is set, instead of `invalid_grant`. The duplicate waits for the first request to store its response, for at most five seconds whatever the interval, and fails with `invalid_grant` if the response does not appear in that time. A duplicate also stops waiting as soon as the first request fails, but if the failure cannot be recorded, it waits out the five seconds. A DPoP-bound duplicate reuses the proof the first check accepted. The default interval, `0`, is unchanged, and `mcp()` sets the interval to 30 seconds, so its clients get the new behavior.

- [#12654](https://github.com/better-auth/better-auth/pull/12654) [`2b50aa7`](https://github.com/better-auth/better-auth/commit/2b50aa7100aeaee8a4d2e0f686e36953ff893cd4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.issueAuthorizationCode()` accepts `amr`, so a plugin endpoint can report the authentication methods it verified, such as `["pwd", "otp"]`. `authenticationContext.resolve` receives them as `amr` and decides the code's `acr` and `amr`. Without a resolver, the ID token carries the reported `amr`, as with `issueTokens()` and `completeCibaRequest()`. `auth_time` still comes from the session.

- [#12757](https://github.com/better-auth/better-auth/pull/12757) [`558f5b4`](https://github.com/better-auth/better-auth/commit/558f5b48895136025a177d07459e2128ea1d7324) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.issueAuthorizationCode()` accepts `serverContext`, so a plugin endpoint can store its own values with the code and read them back when the client redeems it, as `verificationValue.serverContext` in `customTokenResponseFields`. The values are kept apart from the code's user, session, scopes, and bindings, so they cannot change the tokens, and a code from `/oauth2/authorize` never carries any.

- [#12759](https://github.com/better-auth/better-auth/pull/12759) [`21a4a27`](https://github.com/better-auth/better-auth/commit/21a4a27138464d83c10456dc33c6f71ed0e9be34) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.issueAuthorizationCode()` reuses the results of `authenticateClient()` and `verifyDpopProof()` from the same request, so a plugin endpoint can check the client and its DPoP key before the user's credentials and then issue the code. Before, the second check rejected a `private_key_jwt` assertion or a DPoP proof as replayed. A `client_id` or `dpop_jkt` in the query must match what those calls proved, and without a `dpop_jkt` the verified proof's key binds the code, and only results the provider produced on that request are reused.

- [#12700](https://github.com/better-auth/better-auth/pull/12700) [`9bf21d1`](https://github.com/better-auth/better-auth/commit/9bf21d13347b3c20606a6a8284d51ab868847671) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The provider now refetches a client's `jwks_uri` for an unknown key at most once every 60 seconds per cached key set for that URI. Before, every `private_key_jwt` assertion naming a key missing from the cached key set made the provider call the client's endpoint, so anyone who knew a `client_id` could trigger those calls repeatedly. An assertion signed with a key missing from the cached key set now fails with `invalid_client` if another unknown-key refetch of that `jwks_uri` started in the last 60 seconds, even when that refetch failed, unless a request has already cached a set that holds the key. To rotate keys without failures, keep the `jwks_uri` reachable, publish the new key and wait 5 minutes before signing with it.

- [#12714](https://github.com/better-auth/better-auth/pull/12714) [`59ac3db`](https://github.com/better-auth/better-auth/commit/59ac3db5a4d4c9061a1a71f225dd56e1a47dfcd5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - ID tokens, JWT access tokens, introspection responses, and back-channel logout tokens now carry the same `iss` as the discovery `issuer`. Before, they carried `jwt.issuer` or the base URL as configured, so a trailing slash, an uppercase host, or a default port gave them an `iss` that clients checking against discovery rejected, and the end-session endpoint rejected the provider's own ID tokens as `id_token_hint`. The resource client's default `authorization_servers` entry is now the discovery issuer too. Better Auth's own checks in the same process accept both values, so tokens issued before the upgrade keep working. The resource client expects the discovery issuer alone when it checks a signature against keys fetched from a URL (`jwksUrl`, or the JWT plugin's `jwks.remoteUrl`) and you pass no `verifyOptions.issuer`, as RFC 9068 requires an exact match. A verifier outside Better Auth that pins the configured value must switch to the discovery `issuer`, and accept both values until JWT access tokens issued before the upgrade expire, as the 1.8 upgrade guide describes.

- [#12743](https://github.com/better-auth/better-auth/pull/12743) [`638524c`](https://github.com/better-auth/better-auth/commit/638524ceb1b1558f686b7ebce6b5f24c584f6463) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `allowedScopes` now has one storable contract across adapters:

  - In plugin configuration, omit `allowedScopes` (or pass `null`) to allow every requested scope. An empty array (`[]`) in config is rejected at startup with guidance to use `disabled: true` to prevent ambiguity with blocking access.
  - In `adminCreateOAuthResource`, omitting `allowedScopes` allows every requested scope (unrestricted). Passing explicit `null` to either admin endpoint resets to unrestricted, while omitting `allowedScopes` on `adminUpdateOAuthResource` leaves the stored allowlist unchanged. Passing `[]` to either endpoint is rejected, mirroring the config validation. Use `disabled: true` to stop issuing tokens for a resource.
  - A non-empty array is an allowlist; scopes outside it are removed and an empty intersection is rejected with `invalid_scope`.
  - Newly created or seeded unrestricted resources are stored as `allowedScopes: []` instead of `null`, enabling consistent storability across adapters (such as Prisma on PostgreSQL where list columns cannot store `null`). Admin responses serialize an unrestricted allowlist as `null`, which echoes back cleanly.
  - Rows created before this change remain as stored (which may hold `allowedScopes: null` in SQL databases); both `null` and `[]` are treated as unrestricted at token issuance and both serialize as `null` on the wire. Passing an explicit `[]` to the admin endpoints is rejected. Omit the field or pass `null` instead. Updating a row with `null` normalizes the stored value to `[]`.

  **Migration:** resources whose stored `allowedScopes` is empty currently refuse every token. This includes Prisma rows where SQL `NULL` was read back as `[]`. After upgrading, those resources allow every requested scope, so the change fails open. Before the first 1.8 process starts, find the stored resources with an empty `allowedScopes` and set `disabled: true` on each one that relied on denying every scope, or give it real scopes. 1.8 admin responses return `null` for a stored `[]`, so list these rows with the 1.7 `adminListOAuthResources` endpoint or a direct database query. Once 1.8 writes `[]` for unrestricted resources, even a database query cannot tell those rows from legacy deny-all rows. A token request that names a disabled resource fails with `invalid_target` and issues no new tokens for it. Access tokens already issued keep verifying until they expire, and refresh tokens for the resource fail with `invalid_target`. A deployment that runs 1.7 and 1.8 together reads a stored `[]` differently: 1.7 denies every scope and 1.8 allows every scope. Existing rows are not rewritten and no schema migration is required. Configured `resources` entries with `allowedScopes: []` fail validation at startup, and the `mcp()` resource no longer needs the explicit workaround.

- [#12654](https://github.com/better-auth/better-auth/pull/12654) [`2b50aa7`](https://github.com/better-auth/better-auth/commit/2b50aa7100aeaee8a4d2e0f686e36953ff893cd4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.validateAuthorizationRequest()` checks an authorization request before the user signs in, so a plugin endpoint that signs users in over several requests can reject an invalid request on the first one. It applies the same request validation as `/oauth2/authorize` and leaves the `beforeAuthorization` hook to `issueAuthorizationCode()`. It throws the same OAuth errors as 400 responses without redirecting, issues no code, stores no pushed request, and returns the validated query with a public view of the client. The result is advisory: the endpoint still authenticates confidential clients, and `issueAuthorizationCode()` checks the request again.

- [#12754](https://github.com/better-auth/better-auth/pull/12754) [`dcc9d6f`](https://github.com/better-auth/better-auth/commit/dcc9d6fd9aa0d73e9723e3732aa0ad1eb37e95c6) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Replaying a rotated refresh token now revokes only that token's grant, not every refresh token the client holds for the user. It deletes the grant's refresh tokens and the opaque access tokens linked to them, and JWT access tokens stay valid until they expire unless `revocableJwtAccessTokens` revokes them. The user's other grants with the same client, including those a device code or a CIBA request started, keep working. A refresh token with no grant ID, such as one rotated before you upgrade, names no grant, so its replay still deletes every refresh token the client holds for the user, and a refresh still issuing tokens under it isn't stopped.

- [#12656](https://github.com/better-auth/better-auth/pull/12656) [`4b52db2`](https://github.com/better-auth/better-auth/commit/4b52db215295247803cda8da693c77acfc3b2dd3) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A protected resource can now receive opaque access tokens instead of JWTs, by setting `accessTokenFormat: "opaque"` on it, or on `resourceDefaults` for every resource that does not set its own. The token keeps the resource as its audience, so introspection reports it in `aud` and `verifyResourceRequest({ audience })` accepts it only for that resource. Resources without the setting keep receiving JWTs when the request names them and the JWT plugin is enabled. A request for several resources whose formats differ fails with `invalid_target`.

  This adds an `accessTokenFormat` column to `oauthResource`. Run `npx auth@latest migrate`, or generate and apply the schema, before deploying, because the schema check fails every request until the column exists.

- [#12741](https://github.com/better-auth/better-auth/pull/12741) [`d2ce298`](https://github.com/better-auth/better-auth/commit/d2ce298ab36ea1136e510329202bd0834e097683) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The token endpoint now exchanges an authorization code that carries no scopes for an access token with no scopes. Before, a request with an empty `scope` parameter, such as `scope=`, from a client that has registered scopes got a code that `/oauth2/token` then rejected with `400 invalid_scope` and the description "client does not allow scope ". The endpoint now ignores empty entries in a code's scope list. A code for a scope the client no longer has is still rejected.

- [#12663](https://github.com/better-auth/better-auth/pull/12663) [`08dba6c`](https://github.com/better-auth/better-auth/commit/08dba6c5eed1118a0aa6770c3aab1f3df5e27704) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `customTokenResponseFields` and `extensions[].claims.idToken` contributors now run after the DPoP check and after `beforeTokenIssuance`.

  A token request with a rejected DPoP proof no longer reaches either callback. An error thrown from either now comes after the request's DPoP proof is used. For authorization code, device code, and CIBA requests, it also comes after the one-time credential is consumed, so a retry needs a new code or request. Refresh and client credentials requests need only a new proof. If you throw from one of them to refuse tokens, move that check to `beforeTokenIssuance`, which runs before a device code or CIBA request is consumed.

- [#12678](https://github.com/better-auth/better-auth/pull/12678) [`f9339b6`](https://github.com/better-auth/better-auth/commit/f9339b63099de2d10a3ee4ee47083141ee1a554c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The new `onTokenRevoked` option reports a grant or an access token the provider revokes, one event per revocation request, so you can tell resource servers that verify JWT access tokens locally, or keep an audit log, without matching verification-store identifiers.

  It reports a client's revocation at `/oauth2/revoke` and the grant revocation that follows reuse of a refresh token or an authorization code. Each event identifies the revoked grant when a `grantId` exists, or the access token's `jti` when present, along with the client and why it happened. Keep your revocation record until the affected tokens expire; lowering the configured access-token lifetime or its per-grant ceiling can require retaining it longer. It does not report an ended session, a disabled or deleted client, a deleted resource, a deleted consent, or grant revocation on password reset. Delivery is best effort: an error the callback throws is logged without changing the response.

- [#12855](https://github.com/better-auth/better-auth/pull/12855) [`4df74f1`](https://github.com/better-auth/better-auth/commit/4df74f13b9d1e84fb6b46df69179ca79c7a132ac) Thanks [@better-release](https://github.com/apps/better-release)! - `accessTokenExpiresIn` can now be a function that decides the access token lifetime per user grant. It receives the user, the client, the scopes, and the grant type, never anything from the request, and it runs again at each refresh. A throw fails the request, and an unusable result falls back to one hour, or to `accessTokenMaxExpiresIn` when that is lower. A result above the new `accessTokenMaxExpiresIn`, which defaults to one hour, is lowered to it. The grant revocation entry lasts that long plus one second, and the record of a redeemed authorization code lasts the longer of that and `refreshTokenExpiresIn`, so raise it to let the function return more. A number behaves as before, and `client_credentials` tokens still use `m2mAccessTokenExpiresIn`. Code that reads `accessTokenExpiresIn` from your options now sees a number or a function.

## 1.8.0-beta.10

### Minor Changes

- [#12584](https://github.com/better-auth/better-auth/pull/12584) [`20176ed`](https://github.com/better-auth/better-auth/commit/20176ed728daca51a15c7a44dff3c4a4d32f5220) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Each actor in a delegated token's `act` now carries `sub_profile`: `"service"` for a client and `"user"` for a user. A pairwise client sees a service's client ID in `act`, even after that client is deleted. `may_act` can require an actor's kind with `sub_profile`, and `actorClaims` can no longer set it. A grant extension that passes `act` to `issueTokens` must set `sub_profile: "service"` on client actors, or pairwise clients see those client IDs as pairwise values. Tokens delegated before this release have no `sub_profile`, so pairwise clients see their service actors as pairwise values.

- [#12588](https://github.com/better-auth/better-auth/pull/12588) [`4913d04`](https://github.com/better-auth/better-auth/commit/4913d04fda4fa5ee08fb55a6bb4029cda910490f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `adminUpdateOAuthClient` can now grant or take back RP-initiated logout on any client by sending only `enable_end_session`, including anonymous registrations and Client ID Metadata Document clients, which have no owner. Before, changing it required owning the client, so the only way to revoke logout from those clients was a direct database write. Such a call, like a cross-owner `client_credentials_scopes` change, leaves the client's other metadata as stored and no longer re-validates it, so it works on metadata document clients whose redirect URIs only their own registration rules allow. A grant still checks the client's stored `post_logout_redirect_uris` against its `redirect_uris`, and its `client_id` origin for a metadata document client, and fails with `invalid_client_metadata` if one is on another origin. When `clientPrivileges` is set, it must return `true` for `update`; `false` or `undefined` denies the call. A call that also sets `client_credentials_scopes` needs it to return `true` for `configure-client-credentials-scopes`, and without `clientPrivileges` that action is always denied. A call that also changes other fields on a client you do not own still fails with 401, and its `error_description` now names the fields you can change.

- [#12599](https://github.com/better-auth/better-auth/pull/12599) [`f3e2877`](https://github.com/better-auth/better-auth/commit/f3e28778c84151015e33ecae6695b87a3cf2651e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A `clientAuthentication` strategy now receives `acceptedAudiences`, the client assertion audiences the provider accepts under `assertionAudience`. Pass it to `consumeClientAssertion`, which now takes `acceptedAudiences` and applies the same audience rule as the built-in `private_key_jwt` method.

  The `expectedAudience` strategy input and the `expectedAudience` parameter of `consumeClientAssertion` are deprecated. `consumeClientAssertion` treats an `expectedAudience` as the endpoint it names and applies `assertionAudience`, so under the default it accepts only the issuer. A strategy that compares `aud` with `expectedAudience` itself still accepts the endpoint URL, so move it to `acceptedAudiences`.

- [#12599](https://github.com/better-auth/better-auth/pull/12599) [`f3e2877`](https://github.com/better-auth/better-auth/commit/f3e28778c84151015e33ecae6695b87a3cf2651e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client assertions, such as `private_key_jwt` assertions, must now name the provider's issuer as their only `aud` value, as RFC 10070 §4 and §5 require. This applies at the token, introspection, revocation, PAR, and plugin endpoints that authenticate a client. A client that signs for the token endpoint URL, the PAR endpoint URL, or another endpoint URL now gets `invalid_client`. So does an `aud` list that names the issuer and another value. Before, the URL of the endpoint called, the issuer, or at PAR the token endpoint URL was accepted, which left clients open to audience injection.

  To keep accepting clients that still sign for an endpoint URL while you update them, set `assertionAudience: "issuer-or-endpoint"`. This transitional setting restores the previous behavior and its weaker protection. `POST /oauth2/client/rotate-keys` still accepts only its own URL.

- [#12579](https://github.com/better-auth/better-auth/pull/12579) [`be51a39`](https://github.com/better-auth/better-auth/commit/be51a3916f9bd8f646d44954a310ec09176a3358) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `DPoP` challenges from `createResourceServerChallenge`, `verifyResourceRequest`, and the MCP handlers now carry `resource_metadata`, the URL of the protected resource metadata, as `Bearer` challenges already do (RFC 9728 §5.1). As with `Bearer` challenges, `createResourceServerChallenge` needs a `resourceMetadataMappings` entry for a resource identifier that is not a URL, such as a `urn:`. `verifyResourceRequest` leaves `resource_metadata` out when it has no `audience`, or when `audience` is not a URL.

  A request without a token, or with an unsupported `Authorization` scheme, now gets a `Bearer` and a `DPoP` challenge from `createResourceServerChallenge`, as `verifyResourceRequest` already sends. Before, it got only `Bearer`.

- [#12600](https://github.com/better-auth/better-auth/pull/12600) [`7219b6b`](https://github.com/better-auth/better-auth/commit/7219b6bf45414f01fc2b15f19737ec5554b7ea1c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A token request that sends an unused authorization code or device code with an already-used DPoP proof no longer uses up the code. The request still fails with `invalid_dpop_proof`, and the client can retry with a fresh proof. When two requests redeem the same authorization code with the same proof at once, the one that does not get tokens now fails with `invalid_dpop_proof` instead of `invalid_grant`.

- [#12522](https://github.com/better-auth/better-auth/pull/12522) [`2124c93`](https://github.com/better-auth/better-auth/commit/2124c93bef985136654d869cfecce47c5ea4882a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin endpoints and before hooks on the auth server can send the token endpoint's DPoP nonce challenge before they stage state. Call `challengeDpopNonce()` on `getOAuthProviderApi(ctx, opts)`. It checks only the proof's nonce, so the request must still verify the proof. Custom `OAuthProviderApi` implementations must add the method.

- [#12516](https://github.com/better-auth/better-auth/pull/12516) [`1bdad2f`](https://github.com/better-auth/better-auth/commit/1bdad2f5ed8b064f82aaf803bc105ddd0e827fee) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin endpoints served by the auth server can now verify an access token request in-process with `verifyResourceRequest` on the provider API. It accepts JWT and opaque access tokens, rejects revoked opaque tokens and tokens whose session has ended, enforces DPoP binding and nonces, and checks the `audience` and `scopes` you pass. When it rejects the token or request, it throws a ready-to-send 401 or 403 with the matching `WWW-Authenticate` challenge. Other errors, such as a storage failure, are rethrown unchanged.

  ```ts
  const provider = getOAuthProviderApi(
    ctx,
    ctx.context.getPlugin("oauth-provider")!.options,
  );
  const claims = await provider.verifyResourceRequest({
    audience: "https://auth.example.com/api/auth/reports",
    scopes: ["read:reports"],
  });
  ```

  `requireActiveAccessToken` only checks that a token is active and does not verify a DPoP proof, so prefer `verifyResourceRequest` for protected endpoints.

- [#12584](https://github.com/better-auth/better-auth/pull/12584) [`20176ed`](https://github.com/better-auth/better-auth/commit/20176ed728daca51a15c7a44dff3c4a4d32f5220) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Token exchange now denies a subject token whose `may_act` has neither `sub` nor `client_id`, with `invalid_request` and the description "the subject token's may_act names no actor". Such a `may_act` used to allow any actor. Examples are `{ iss }` alone, or `{ sub, iss }` signed while `sub` was undefined.

- [#12526](https://github.com/better-auth/better-auth/pull/12526) [`5833a83`](https://github.com/better-auth/better-auth/commit/5833a83c54f7d0f995595720f4b56f9714a70152) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Reusing an authorization code now revokes the refresh tokens and opaque access tokens issued from it only when the reuse comes from the client the code was issued to: the request must carry that client's `client_id` (with its credentials, for a confidential client) and, for a code issued with PKCE, the matching `code_verifier`. Public clients always use PKCE, so their codes always need the `code_verifier`. JWT access tokens stay valid until they expire. Before, any second request with the code revoked those tokens, so someone holding a leaked public-client code could revoke the client's tokens without its `code_verifier`. Every reuse is still rejected. A confidential client that reuses a PKCE code with its secret but without the `code_verifier` no longer revokes its tokens.

  The provider remembers a redeemed code for the longer of `accessTokenExpiresIn` and `refreshTokenExpiresIn` after redemption (30 days by default), and each refresh-token rotation extends that record. A reuse during that time revokes the tokens even after the code itself has expired.

- [#12581](https://github.com/better-auth/better-auth/pull/12581) [`53d1bce`](https://github.com/better-auth/better-auth/commit/53d1bce0d4decf4a579ce0329c1b38cfbde79207) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking a grant now also stops a token request for that grant that is still issuing tokens. This covers reusing an authorization code while its first redemption is in progress, and reusing or revoking a refresh token while the grant is being refreshed. The in-flight request fails with `invalid_grant` and deletes the tokens it stored, where before its refresh token could survive the revocation.

  When the client a code was issued to sends two overlapping redemptions of it, and both pass the client, PKCE, and DPoP proof checks, the second is a reuse and revokes the grant. The first now fails too, unless it finished issuing before the revocation started. In that case, the revocation revokes its tokens as for any reuse: its refresh tokens and opaque access tokens are deleted, and its JWT access tokens stay valid until they expire unless `revocableJwtAccessTokens` is on.

  Every setup now writes one verification row for each revoked grant, which `databaseHooks.verification` sees, and each code redemption and refresh reads it. Before, these rows were written only with `revocableJwtAccessTokens`. The check needs a verification store that reads its own writes, so a lagging read replica can let an in-flight request keep its tokens.

- [#12529](https://github.com/better-auth/better-auth/pull/12529) [`0a0101b`](https://github.com/better-auth/better-auth/commit/0a0101b8f149603dba2755e7d16e78877f59b028) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.authenticateClient()` accepts a `clientId` option for plugin endpoints whose follow-up requests can leave out `client_id`, because state the endpoint stored already names the client. Such a request is authenticated as that client, and a request that names another client fails with `invalid_client`. `issueAuthorizationCode()` reads the `client_id` in its `query` the same way, so a later request that issues the code can leave `client_id` out too.

- [#12591](https://github.com/better-auth/better-auth/pull/12591) [`9cb5cd0`](https://github.com/better-auth/better-auth/commit/9cb5cd0e38ace8c1652bc91f0b3c6e01c21787ec) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/authorize` and `/oauth2/par` now reject a request that carries `authorization_details` with `invalid_authorization_details` when discovery advertises `authorization_details_types_supported`, instead of ignoring the details.

  Only extension grants, such as CIBA, issue authorization details. A server that advertises no types still ignores the parameter.

- [#12574](https://github.com/better-auth/better-auth/pull/12574) [`c0be1c1`](https://github.com/better-auth/better-auth/commit/c0be1c1b7c816209cb05f398114c3f1fa84e534c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Discovery now logs a warning when it ignores a metadata contribution: an OAuth provider extension or client discovery that sets a key the provider owns, such as `issuer`, or an extension that sets a key a client discovery already sets. Previously these contributions were dropped silently. The published values are unchanged, except that metadata keys named after `Object.prototype` members, such as `toString` or `__proto__`, were dropped before and are now published.

- [#12574](https://github.com/better-auth/better-auth/pull/12574) [`c0be1c1`](https://github.com/better-auth/better-auth/commit/c0be1c1b7c816209cb05f398114c3f1fa84e534c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Discovery metadata warnings are now logged once per server instead of on every request to `/.well-known/openid-configuration` or `/.well-known/oauth-authorization-server`.

- [#12509](https://github.com/better-auth/better-auth/pull/12509) [`dd55cd5`](https://github.com/better-auth/better-auth/commit/dd55cd57f48e6cebaa750bc6b7ae562daeded1e3) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Token exchange now rejects a subject token that carries `authorization_details` with `invalid_request`, because the exchanged token would not carry the details the user approved.

- [#12564](https://github.com/better-auth/better-auth/pull/12564) [`e65ee9e`](https://github.com/better-auth/better-auth/commit/e65ee9ed7e41e3f37ba8eb413560f6c4a63e8f70) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - When two OAuth provider extensions advertise the same list in discovery, such as `authorization_details_types_supported`, discovery now publishes both lists combined, in registration order and without duplicates. Previously only the first-registered extension's list appeared, so clients could not discover the values the other extension supports.

  This changes the documented rule that a metadata key two extensions contribute resolves to the first one registered. That rule now applies only when the values are not both lists, and those collisions still log a warning. Keys the provider owns are still never changed by extensions.

- [#12646](https://github.com/better-auth/better-auth/pull/12646) [`e1aa7a4`](https://github.com/better-auth/better-auth/commit/e1aa7a40c36e09f4188b9b1bdfa4f8347474bb56) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Setup errors and warnings about conflicting OAuth provider extensions now say which extensions are involved. For example, a duplicate grant type fails with `OAuth Provider extension "ext-a" and extension "ext-b" both register grant type "…"`. Before, the message named only the grant type.

  Extensions accept an optional `name` for these messages. Plugin authors can pass their plugin's id to `extendOAuthProvider()`:

  ```ts
  extendOAuthProvider(ctx, { name: "my-plugin", grants: {/* ... */} });
  ```

  An extension without a `name` is described by its position in registration order and, when it registers one, a grant type or similar, such as `unnamed extension [#2](https://github.com/better-auth/better-auth/issues/2) (grant type "…")`. The CIBA, CIMD, device authorization, and token exchange extensions are named after their plugins.

- [#12565](https://github.com/better-auth/better-auth/pull/12565) [`b6e1383`](https://github.com/better-auth/better-auth/commit/b6e1383afa020911a7d75dfa6ab000402e5018ad) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin endpoints can now issue authorization codes without a redirect: `issueAuthorizationCode({ query, session })` on the provider API (`getOAuthProviderApi`) returns a code for a signed-in user. Your endpoint authenticates the user; the code is issued for the session you pass, without account selection.

  The request is checked as `/oauth2/authorize` checks it, including the client, the `redirect_uri` when present, scopes, claims, resources, and PKCE. The user's stored consent or the client's `skip_consent` is required. A step that needs a page fails with `consent_required`, `login_required`, or `interaction_required` instead of redirecting, and an unmet essential `acr` fails with `access_denied`. `prompt=login` and `max_age=0` are accepted when your endpoint signs the user in during the same request and passes that new session. Without `redirect_uri`, the code is only returned, and the token request omits `redirect_uri`.

  The method authenticates the client from the request as `/oauth2/par` does, binds the code to the key of a DPoP proof on the request, and leaves client credentials out of the stored request. A `client_id` that names another client fails with `invalid_client`, and a `dpop_jkt` that names a key other than the proof's fails with `invalid_dpop_proof`. A required PAR policy applies only to `/oauth2/authorize` and does not block the method, which rejects a `request_uri`.

- [#12591](https://github.com/better-auth/better-auth/pull/12591) [`9cb5cd0`](https://github.com/better-auth/better-auth/commit/9cb5cd0e38ace8c1652bc91f0b3c6e01c21787ec) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Extension grants can now pass RFC 9396 `authorizationDetails` to `issueTokens`, and the provider issues them as `authorization_details` in the token response, in a JWT access token, and at introspection of an opaque access token.

  A detail with `locations` goes only to a token for one of those resources. `customAccessTokenClaims` and a resource's `customClaims` cannot replace the details or add any. An issuance with details gets no refresh token, because refreshed tokens would not carry them. The new `OAuthAuthorizationDetail` type describes one detail.

- [#12518](https://github.com/better-auth/better-auth/pull/12518) [`aa33128`](https://github.com/better-auth/better-auth/commit/aa331287973a0c18e1c8ad64b3aff27f3387ef95) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OAuth provider can now serve pushed authorization requests (RFC 9126). Set `pushedAuthorizationRequests: { enabled: true }` on `oauthProvider()`, and clients can send their authorization parameters to `POST /oauth2/par` with their usual client authentication. The endpoint validates them as `/oauth2/authorize` would and returns a `request_uri` for that client alone. The client has 60 seconds by default to send the user to `/oauth2/authorize` with it. The user can then reload the authorization URL and take as long as `codeExpiresIn` to sign in, and the `request_uri` issues one authorization code. Discovery advertises `pushed_authorization_request_endpoint`. A DPoP proof sent with the push binds the authorization code to that key (RFC 9449 §10.1), and a pushed `dpop_jkt` that names another key fails with `invalid_dpop_proof`.

  To require pushed requests from every client, also set `required: true` in `pushedAuthorizationRequests`. To require them from one client, register it with `require_pushed_authorization_requests: true`. That registration fails with `invalid_client_metadata` unless the server serves `/oauth2/par` (PAR enabled and `grantTypes` includes `authorization_code`) or you set `requestUriResolver`. A plain authorization request then fails with `invalid_request`, while login, consent, and other screens keep working. When you also use `requestUriResolver`, the authorize endpoint looks up values that `/oauth2/par` issued first and calls your resolver for any other value, including one that expired or already issued its code.

  The per-client policy adds a `requirePushedAuthorizationRequests` column to the `oauthClient` table, even if you leave PAR off. Apply it before deploying, because requests fail until the column exists: run `npx auth@latest migrate` with the built-in Kysely adapter, or run `npx auth@latest generate` and apply the schema with your ORM.

- [#12577](https://github.com/better-auth/better-auth/pull/12577) [`d268e42`](https://github.com/better-auth/better-auth/commit/d268e42683214f1655c051236cb4d6f11ee5489e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The provider now owns the `ba_sub` access token claim, so a value for it from `customAccessTokenClaims`, an extension, or a resource's `customClaims` is dropped with a warning. A JWT access token issued before the upgrade that carries your own `ba_sub` is inactive until the client refreshes it. Rename your claim if you set `ba_sub`.

- [#12505](https://github.com/better-auth/better-auth/pull/12505) [`d703d4f`](https://github.com/better-auth/better-auth/commit/d703d4fa4b27e27b5ffd1b49081c527fc4866da5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Grant extensions and companion plugins can call `resolveSubject({ userId, client })` on the provider API to get the `sub` a client sees for a user.

- [#12529](https://github.com/better-auth/better-auth/pull/12529) [`0a0101b`](https://github.com/better-auth/better-auth/commit/0a0101b8f149603dba2755e7d16e78877f59b028) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.verifyDpopProof()` accepts an `expectedJkt` option, so a plugin endpoint can require a later request to carry a DPoP proof signed with the key an earlier request proved. A missing proof, or a proof signed with another key, fails with `invalid_dpop_proof`. On the request that issues the code, set `dpop_jkt` in the `issueAuthorizationCode()` query instead, which checks the proof the same way.

- [#12508](https://github.com/better-auth/better-auth/pull/12508) [`23ad504`](https://github.com/better-auth/better-auth/commit/23ad50454291209898a56c9b7671afd1a21fbcba) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspecting an opaque access token now returns the `accessTokenClaims` a grant passed to `issueTokens`. Before, only JWT access tokens carried them, and opaque-token introspection dropped them. The provider stores them on the token row with its own claim names, such as `sub` and `client_id`, removed, and merges them back with the same precedence a JWT uses. Only clients allowed to introspect the token receive them.

  **Behavior change:** a custom grant that passed `accessTokenClaims` while issuing opaque tokens will now see those claims at introspection, at `provider.validateAccessToken`, and in token exchange subject-token checks such as `may_act`. The stored claims stay in the database until the token row is deleted, so keep personal data out of them when the resource server can look it up instead.

  **Migration required:** opaque access tokens store these claims in a new optional `accessTokenClaims` column on `oauthAccessToken`. Before upgrading, run `npx auth@latest migrate`, or run `npx auth@latest generate` and apply the generated schema with your ORM's migration tool. With the Kysely, Prisma, or Drizzle adapter, the default schema check fails every request until the migration runs.

- [#12505](https://github.com/better-auth/better-auth/pull/12505) [`d703d4f`](https://github.com/better-auth/better-auth/commit/d703d4fa4b27e27b5ffd1b49081c527fc4866da5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Pairwise clients can now receive their pairwise `sub` in JWT access tokens, so decoding one no longer reveals the user ID in `sub`. Set `accessTokenSubject: "pairwise"` with `pairwiseSecret` to opt in. These tokens also carry the user ID encrypted in a `ba_sub` claim, which UserInfo, introspection, and token exchange use to find the user. The same claim carries the token's real `act` and `may_act`, with user IDs where clients see pairwise values.

  Resource servers that read `sub` from these tokens see a different value for the same user under each sector. The default, `"user"`, keeps the user ID in `sub`. In delegated tokens from token exchange, each user in `act` is named by the `sub` that client sees for that user, and a service keeps its client ID.

- [#12523](https://github.com/better-auth/better-auth/pull/12523) [`d3a3624`](https://github.com/better-auth/better-auth/commit/d3a362468f8ccaf9ef86ace4a7946f62e08b5812) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspection of a delegated access token no longer shows a pairwise client the user IDs of users who acted through token exchange. Each user in `act` is named by the `sub` that client sees for that user. JWT access tokens carry the same values when `accessTokenSubject` is `"pairwise"`; with the default `"user"`, they still carry user IDs in `act`. A service named in `act` keeps its client ID, and `may_act` still matches user IDs.

- [#12584](https://github.com/better-auth/better-auth/pull/12584) [`20176ed`](https://github.com/better-auth/better-auth/commit/20176ed728daca51a15c7a44dff3c4a4d32f5220) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspection no longer shows a pairwise client the user ID in `may_act.sub`. It presents that user by the `sub` the client sees, and JWT access tokens do the same when `accessTokenSubject` is `"pairwise"`. With the default `accessTokenSubject: "user"`, JWTs still carry the user ID, as they do in `sub`. The exchange still matches the real IDs: the user ID for a user and the client ID for a service. A `may_act` that names a service by `sub` needs `sub_profile: "service"` to keep its client ID.

- [#12575](https://github.com/better-auth/better-auth/pull/12575) [`2e65ae2`](https://github.com/better-auth/better-auth/commit/2e65ae2541be7d1554605113983d4870561b255e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Access-token claims set to `undefined` are now left out instead of removing a claim of the same name from a lower-priority source. The rule covers every access-token claim source: extension claims, per-issuance `accessTokenClaims`, `customAccessTokenClaims`, and per-resource `customClaims`. It matches how ID token and UserInfo claims already work, and JWT and opaque access tokens now return the same claims.

  **Behavior change:** before, `customAccessTokenClaims: () => ({ tenant: user.tenantId })` with no `tenantId` removed a `tenant` claim that an extension or `issueTokens` set, in both token formats. A per-issuance `undefined` did the same in JWT access tokens. The lower-priority value now stays. To override it, return a value, such as `null`.

- [#12510](https://github.com/better-auth/better-auth/pull/12510) [`670b682`](https://github.com/better-auth/better-auth/commit/670b682f4280cd9364143121dceb53f85c6165df) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Clients created through dynamic client registration, a Client ID Metadata Document, or `createOAuthClient` can now use RP-initiated logout at `/oauth2/end-session` when you set the new `clientRegistrationEnableEndSession` option. Before, only clients an administrator created with `enable_end_session: true` could log out, and every other client was refused.

  Pass `true` to allow it for every such client, or a function that decides from the client's validated metadata and its `registrationSource` (`"dynamic"`, `"clientMetadataDocument"`, or `"createOAuthClient"`). The option defaults to `false`, so existing setups behave as before. Better Auth decides when it creates the client, and a metadata document refresh never changes the decision.

  A client allowed to log out must keep each `post_logout_redirect_uris` entry on the scheme, host, and port of one of its `redirect_uris`, so logout never redirects users anywhere authorization could not. Loopback hosts such as `localhost` and `127.0.0.1` match on any port, and private-use URIs such as `com.example.app:/logout` match on scheme and authority. A metadata document client may also use its `client_id` origin. Registration or a refresh that breaks this rule fails with `invalid_client_metadata`.

- [#12606](https://github.com/better-auth/better-auth/pull/12606) [`4cf8fa4`](https://github.com/better-auth/better-auth/commit/4cf8fa4206ba74bce4a0642f1f4a68983ef11028) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.requireActiveAccessToken` now refuses a DPoP-bound access token with `401 invalid_token` and a `DPoP` challenge. Before, it accepted the token without checking a DPoP proof, so a leaked DPoP-bound token worked at an endpoint that used it. Endpoints that call `requireActiveAccessToken` and then `enforceDpopBinding` now reject every DPoP-bound token; replace both calls with `provider.verifyResourceRequest()`, which checks the proof. `provider.validateAccessToken` still returns the claims of any token.

- [#12513](https://github.com/better-auth/better-auth/pull/12513) [`4b21a39`](https://github.com/better-auth/better-auth/commit/4b21a39e200fb9b06623b8bc183a57a26583bf7b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `authorization_details_types_supported` in protected resource metadata is now typed as `string[]`, matching RFC 9728. The type previously accepted only a single string, so metadata built from it was not a valid JSON array. If you pass this field to `getProtectedResourceMetadata`, wrap the value in an array.

- [#12507](https://github.com/better-auth/better-auth/pull/12507) [`10243fd`](https://github.com/better-auth/better-auth/commit/10243fd48d2bf085c4e297870731b3d20b75e8be) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - JWT access tokens can now be revoked at `/oauth2/revoke` when you set `revocableJwtAccessTokens: true`. A revoked token is reported inactive by introspection and `validateAccessToken`, and UserInfo rejects it, until the token expires. With secondary storage alone, an evicted entry makes the token valid again, so use storage that keeps entries until they expire or set `verification.storeInDatabase: true`. Resource servers that verify tokens locally against the JWKS don't see the revocation and must introspect to honor it. The option is off by default because each of those checks adds a verification-store lookup. It adds no columns of its own: revocation by grant uses the `grantId` columns that every `oauthProvider()` setup needs in this release.

- [#12520](https://github.com/better-auth/better-auth/pull/12520) [`9c5d7c2`](https://github.com/better-auth/better-auth/commit/9c5d7c21d696bcb0780e5306f30c080c5d9f706b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - With `revocableJwtAccessTokens`, revoking a refresh token now also revokes the JWT access tokens of its grant, including those issued before earlier rotations. The same happens when a rotated refresh token or an authorization code is replayed. With the option on, JWT access tokens issued with a refresh token or for an authorization code carry the grant in a new `grant_id` claim, and each introspection, UserInfo, or `validateAccessToken` check of such a token looks up the grant as well as the token.

- [#12520](https://github.com/better-auth/better-auth/pull/12520) [`9c5d7c2`](https://github.com/better-auth/better-auth/commit/9c5d7c21d696bcb0780e5306f30c080c5d9f706b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking a refresh token at `/oauth2/revoke` now deletes every opaque access token of its grant, including those issued before earlier refreshes. Previously only the access tokens issued alongside that exact refresh token were deleted, so a token from before the last refresh stayed active until it expired. Opaque access tokens issued before you upgrade are still deleted only with the refresh token that issued them.

  This release adds optional `grantId` columns to the `oauthRefreshToken` and `oauthAccessToken` tables, which every `oauthProvider()` setup needs. Apply them before deploying: run `npx auth@latest migrate` with the built-in Kysely adapter, or run `npx auth@latest generate` and apply the schema with your ORM.

- [#12517](https://github.com/better-auth/better-auth/pull/12517) [`a503a34`](https://github.com/better-auth/better-auth/commit/a503a34ea466fb0c01ae3089c9c7c5ab71c5bfe3) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Public clients can now use token exchange when you opt in with `oauthTokenExchange({ publicClients: "dpop-bound" })`. Such a client can exchange only a DPoP-bound access token issued to itself, must send a DPoP proof from that token's key, and gets a token bound to the same key. It cannot send an `actor_token`. Without the option, public clients still get `invalid_client`.

- [#12588](https://github.com/better-auth/better-auth/pull/12588) [`4913d04`](https://github.com/better-auth/better-auth/commit/4913d04fda4fa5ee08fb55a6bb4029cda910490f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `updateOAuthClient` now rejects a new `post_logout_redirect_uris` entry with `invalid_client_metadata` when the client may use RP-initiated logout and none of its `redirect_uris` share the entry's scheme, host, and port. Before, a client's owner could point logout redirects at any origin.

  The rule matches registration: loopback hosts match on any port, and private-use URIs match on scheme and authority. Entries the client already has are kept, so post-logout URIs an administrator set stay valid, and `adminUpdateOAuthClient` is not limited by the rule, except when it grants `enable_end_session` to a client you do not own. That grant checks every stored entry, so it fails with `invalid_client_metadata` if an existing entry is on another origin. A metadata document client may also use the origin of its `client_id`.

- [#12605](https://github.com/better-auth/better-auth/pull/12605) [`e1fb9ff`](https://github.com/better-auth/better-auth/commit/e1fb9ff2f924fe315718bc458ffbfc99063a6aeb) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - UserInfo now answers an access token without the `openid` scope with `403 insufficient_scope` and a challenge naming `openid`, as RFC 6750 and OpenID Connect describe. Before, it returned `400 invalid_scope`.

  UserInfo no longer reads an `Authorization` header without the `Bearer` or `DPoP` scheme as a bare token. Such a request now gets a `401` challenge, like a request without a token. Send the token as `Authorization: Bearer <token>`.

### Patch Changes

- [#12643](https://github.com/better-auth/better-auth/pull/12643) [`bf97152`](https://github.com/better-auth/better-auth/commit/bf971528dcd353f9942db2877b05e8242964f23c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking a refresh token, or replaying a rotated one, now retries the refresh-token family teardown when a delete fails, such as when it loses a MySQL deadlock to a concurrent refresh by the same client and user. The request still fails if all three attempts fail.

## 1.8.0-beta.9

### Minor Changes

- [#12440](https://github.com/better-auth/better-auth/pull/12440) [`d55aaa4`](https://github.com/better-auth/better-auth/commit/d55aaa46a92225356eb610a887e665209c2eff4c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A `client_credentials` token is now bound to the `confirmation` a `clientAuthentication` strategy returns, such as an mTLS certificate thumbprint. Before, the grant ignored it and issued an unbound token, unless the request also carried a DPoP proof. The token's `cnf` now holds that confirmation, and introspection returns it.

  When the strategy returns a DPoP key (`jkt`), the token type is now `DPoP`. The client must then send a DPoP proof with each request to a protected resource. Strategies that return no confirmation are unaffected.

  A confirmation that is not a DPoP key, such as a certificate thumbprint, no longer replaces a required DPoP binding in any grant, including extension grants. When the client is registered with `dpop_bound_access_tokens: true`, or a resource sets `dpopBoundAccessTokensRequired: true`, such an issuance now fails with `invalid_dpop_proof` instead of returning a token without a DPoP binding. `provider.resolveConfirmation()` applies the same rule, so the device code and CIBA grants reject it before they consume the code.

- [#12437](https://github.com/better-auth/better-auth/pull/12437) [`f85e180`](https://github.com/better-auth/better-auth/commit/f85e18016c6a7007cd3698850fad78fa63fa0a71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin endpoints on the auth server can verify DPoP proofs with the token endpoint's rules, including server-provided nonces. Call `verifyDpopProof()` or `issueDpopNonce()` on `getOAuthProviderApi(ctx, opts)`. Do not combine `verifyDpopProof()` with `issueTokens` or `resolveConfirmation` on one request, because they already verify the proof. A proof on an `auth.api` call without an HTTP request fails. Custom `OAuthProviderApi` implementations must add both methods.

- [#12436](https://github.com/better-auth/better-auth/pull/12436) [`3d9db7a`](https://github.com/better-auth/better-auth/commit/3d9db7a78960f33f56e80a17c7f988e2fe57b097) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `provider.resolveConfirmation()` accepts an `expectedJkt` option, so an extension grant can keep a DPoP-bound token bound to the same key, as the built-in refresh and token exchange grants do. With `expectedJkt`, the request must carry a DPoP proof signed by that key, or client authentication must return a `confirmation` with the same `jkt`. Otherwise the request is rejected, as on refresh. Calls without `expectedJkt` behave as before.

- [#12439](https://github.com/better-auth/better-auth/pull/12439) [`fc81d8e`](https://github.com/better-auth/better-auth/commit/fc81d8ec1c96b4718b1673c0d2147872d29a722e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `oauthTokenExchange()` now supports RFC 8693 delegation. A service can send an `actor_token` with `actor_token_type=urn:ietf:params:oauth:token-type:access_token`. The exchanged token then names the actor in an `act` claim, nesting earlier actors from the subject token. Introspection returns `act` for JWT and opaque access tokens. Before, any request with `actor_token` failed with `invalid_request`.

  The actor token must be an active access token this server issued to the exchanging client, such as the service's own `client_credentials` token. A delegated token, one that already carries `act`, cannot be an actor token. A subject token with a `may_act` claim can only be exchanged by an actor that matches it. `delegation.maxDepth` limits the number of actors and defaults to `1`. Set it to `0` to keep rejecting actor tokens. `allowExchange` now also receives `actor` and `act`, and `delegation.actorClaims` adds your own fields to the current actor's entry.

  Introspection now reports an opaque access token inactive when its user no longer exists. Before, adapters without foreign keys, such as MongoDB, returned it as active without a `sub`.

  **Breaking for claim contributors:** `act` is now owned by the authorization server, like `cnf`. A value set by `customAccessTokenClaims`, an extension `claims.accessToken` contributor, or a resource's `customClaims` is stripped with a warning. Custom grants can pass `act` to `issueTokens` instead.

  **Migration required:** opaque delegated tokens store their actor chain in a new optional `act` column on `oauthAccessToken`. Run `npx auth@latest migrate` or `npx auth@latest generate` before upgrading.

### Patch Changes

- [#12443](https://github.com/better-auth/better-auth/pull/12443) [`c1c19fe`](https://github.com/better-auth/better-auth/commit/c1c19fe4047f28984219dd6e60d579dc0f517166) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A malformed `confirmation` from a `clientAuthentication` strategy, or one passed to `issueTokens` or `resolveConfirmation`, now fails the request with `server_error` instead of issuing a token. A confirmation must have exactly one member, `jkt` or `x5t#S256`, and its value must be a non-empty string. Before, a confirmation with both members produced a token that DPoP proofs treated as DPoP-bound only, which dropped its certificate binding.

- [#12438](https://github.com/better-auth/better-auth/pull/12438) [`868ba35`](https://github.com/better-auth/better-auth/commit/868ba355e38b18e825fe39d9766d788c923d3b4a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - When a client exchanges its own access token with `oauthTokenExchange()`, and that token is bound by a mechanism other than DPoP, such as an mTLS certificate in `cnf["x5t#S256"]`, the client's `clientAuthentication` strategy must now return the same `confirmation`. Otherwise the exchange fails with `invalid_request`. DPoP-bound tokens, and exchanges by a service in the token's audience, are unchanged.

## 1.8.0-beta.8

### Minor Changes

- [#12376](https://github.com/better-auth/better-auth/pull/12376) [`b91d155`](https://github.com/better-auth/better-auth/commit/b91d155bf775b43186bd2c817446c367bdfab657) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OAuth provider can require server-provided DPoP nonces (RFC 9449 §8 and §9). A nonce stops a client from using DPoP proofs it signed ahead of time. Set `dpop: { nonce: { required: true } }` on `oauthProvider()` or `mcp()`. The token and UserInfo endpoints then answer a proof without a current nonce with `use_dpop_nonce` and a fresh nonce in the `DPoP-Nonce` header. Successful DPoP responses carry the next nonce. The token endpoint checks the nonce before it redeems an authorization code, device code, or refresh token, so the client's retry still succeeds. Nonces are derived from the auth secret and are not stored, so any instance that shares the secret accepts them.

  Resource servers can require nonces too. Pass `dpop: { nonce: { required: true, secret } }` to `verifyAccessTokenRequest`, answer failures with `createResourceServerChallenge`, and send the next nonce with `createDpopNonce({ secret })` from `better-auth/oauth2`. Responses the library builds with a nonce are marked `Cache-Control: no-store`; mark your own nonce-bearing responses the same way. `requireMcpAuth` and the resource client created with your auth instance default to the auth secret and the provider's nonce lifetime.

- [#11802](https://github.com/better-auth/better-auth/pull/11802) [`bca6570`](https://github.com/better-auth/better-auth/commit/bca65701bfcf9e416d1850506adbac542eaabde4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client secret expiry now takes effect. If you set `clientRegistrationClientSecretExpiration`, or pass `client_secret_expires_at` to `adminCreateOAuthClient` or `adminUpdateOAuthClient`, the expiry is now saved on the client and returned as `client_secret_expires_at` when the client is registered or read. Once it passes, the token, introspection, and revocation endpoints reject the secret with `invalid_client`. Previously the value was discarded, every response reported `client_secret_expires_at: 0`, and the secret never expired.

  Clients created before you upgrade have no stored expiry, so their secrets still never expire. To give one an expiry, set `client_secret_expires_at` with `adminUpdateOAuthClient`; `0` removes it. A string value is read as a time span from now, such as `"90d"`. A string that is not a time span, or a timestamp too large to be a date, is rejected with `invalid_client_metadata`. Rotating a secret keeps the client's current expiry.

  This adds an optional `expiresAt` column to the `oauthClient` table, which must exist in your database before you deploy:
  - With the built-in Kysely adapter, run `npx auth@latest migrate`.
  - With Prisma or Drizzle, run `npx auth@latest generate` and apply the migration to your database before you deploy the regenerated client or schema. If the regenerated client or schema is deployed first, every request that reads an OAuth client fails, even if you never set an expiry.
  - MongoDB needs no migration.

  Until the column exists, creating or updating a client with an expiry fails, and so does every dynamic registration that issues a client secret when `clientRegistrationClientSecretExpiration` is set.

## 1.8.0-beta.7

## 1.8.0-beta.6

### Minor Changes

- [#12261](https://github.com/better-auth/better-auth/pull/12261) [`82b3c47`](https://github.com/better-auth/better-auth/commit/82b3c47121cfd16de7ca7606f898e657a55ebe01) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A form-encoded POST to `/oauth2/authorize` now follows the same repeated-parameter rules as a GET request. A standard parameter sent more than once, such as `state=a&state=b`, returns `invalid_request` with "state must not appear more than once". Before, the provider used the last value and could issue a code. A repeated `resource` now keeps every value instead of only the last one. A repeated custom parameter, such as `organization`, reaches `postLogin.consentReferenceId` and the signed `oauth_query` with every value. Clients that send each standard parameter once are unaffected.

### Patch Changes

- [#12262](https://github.com/better-auth/better-auth/pull/12262) [`ba21f31`](https://github.com/better-auth/better-auth/commit/ba21f310679512006f95d5629956889660f7263b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - With `oauthTokenExchange()`, a client that exchanges its own DPoP-bound access token must now prove the same key, as it does for a refresh. It sends a DPoP proof signed by that key, or its `clientAuthentication` strategy returns that key as `confirmation`. The exchanged token stays bound to that key, and a request that does not prove it fails with `invalid_dpop_proof`. Exchanges by a resource server are unchanged: the exchanged token is bound to the resource server's own proof, or is a bearer token when it sends none and none is required.

  DPoP checks on an exchange now run before `allowExchange`. A request that fails them never reaches your policy.

## 1.8.0-beta.5

### Minor Changes

- [#12202](https://github.com/better-auth/better-auth/pull/12202) [`de9fb2b`](https://github.com/better-auth/better-auth/commit/de9fb2b91d3248f844729477b050f9bd8e8dbfda) Thanks [@bytaesu](https://github.com/bytaesu)! - With a server-side session store, passkey registration, device-code approval, two-factor enrollment, phone number changes, social account linking, and organization invitations now require a session that is still active in the store, even with cookie caching, so sessions created from API keys with `enableSessionForAPIKeys` are refused there. Social link callbacks also require the session that started the link, so direct `linkOAuthAccount` callers must pass it in OAuth state.

## 1.8.0-beta.4

## 1.8.0-beta.3

## 1.8.0-beta.2

### Minor Changes

- [#11967](https://github.com/better-auth/better-auth/pull/11967) [`39235e1`](https://github.com/better-auth/better-auth/commit/39235e1433118ca3359bc7b7cc22979f47f05b12) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `postLogin.consentReferenceId` and the `shouldRedirect` hooks of `signup`, `selectAccount`, and `postLogin` now receive `query`, the validated authorization request. Hooks can read parameters the client adds, such as the `organization` a consent is for, and every requested `resource`.

  Your consent page can send the organization the user picked as `reference_id` to `/oauth2/consent`, and `consentReferenceId` receives it as `consent.referenceId` to verify. Accepting with `reference_id` fails with `invalid_request` when `postLogin.consentReferenceId` is not configured; a denial ignores it. `consentReferenceId` now runs once per acceptance instead of twice.

## 1.8.0-beta.1

### Minor Changes

- [#11832](https://github.com/better-auth/better-auth/pull/11832) [`92ec221`](https://github.com/better-auth/better-auth/commit/92ec221d66693e518635c6f3052a29fa7d403183) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Apps with protected dynamic client registration can now give a machine client its `client_credentials` scopes at registration. Return `clientCredentialsScopes` from `validateInitialAccessToken` alongside `referenceId`, and the client registers with that scope ceiling. Before, an administrator had to assign it afterwards through `adminUpdateOAuthClient`. Registration fails if a scope is one the provider does not offer, or if the client is public or does not register the `client_credentials` grant. Apps that don't return the field see no change.

## 1.8.0-beta.0

### Minor Changes

- [#11610](https://github.com/better-auth/better-auth/pull/11610) [`034da07`](https://github.com/better-auth/better-auth/commit/034da07dbe92a0ce0ef735f2f31baff756cc25d1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you use `oauthDeviceAuthorization()`, users now approve OAuth device codes on the provider's sign-in, account selection, post-login, and consent pages, the same as an authorization request. Your device verification page sends the browser to `/oauth2/authorize?user_code=<code>`. The consent page always opens for a device and receives `user_code` to display, and afterwards the user returns to your verification page with `status=approved` or `status=denied`, or with `error` and `error_description` when the code is unknown, expired, or already used. Device tokens and their refreshes now carry the `referenceId` from `postLogin.consentReferenceId` and the user's authentication time, and each approval records a consent.

  Previously, approval pages called `/device/approve` or `/device/deny` directly, which skipped post-login selection and consent. Those endpoints and `/device` now refuse OAuth device codes with `invalid_request` and name the URL to use, so update your approval page before upgrading. Standalone `deviceAuthorization()` setups are unaffected.

  `oauthDeviceAuthorization()` adds optional `referenceId` and `authTime` columns to the `deviceCode` table. Apply them before deploying: run `npx auth@latest migrate` with the built-in Kysely adapter, or run `npx auth@latest generate` and apply the schema with your ORM.

- [#11826](https://github.com/better-auth/better-auth/pull/11826) [`296133c`](https://github.com/better-auth/better-auth/commit/296133cc414ac24283ed8e33501e2e4e501ab5e0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Device authorization and CIBA clients that poll the token endpoint with a missing or invalid DPoP proof now receive `invalid_dpop_proof` and can poll again with a valid proof. Previously the rejected poll used up the approved device code or CIBA request, so the user had to approve again. Clients that send valid proofs, or no proof when none is required, are unaffected.

  Extension grants that consume a one-time credential can call `provider.resolveConfirmation()` before the claim and pass its result to `issueTokens` as `confirmation` to get the same behavior.

- [#11788](https://github.com/better-auth/better-auth/pull/11788) [`cd404a0`](https://github.com/better-auth/better-auth/commit/cd404a0b46abb929ccaea0129ecdff23fb074a8f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - With `oauthDeviceAuthorization()` and an `authenticationContext` resolver, ID tokens from the device code grant now carry the `acr` and `amr` that `resolve` returns when the user approves the device code, and refreshed ID tokens keep them. Previously device-issued ID tokens always reported `acr: "0"` and no `amr`. Setups without `oauthDeviceAuthorization()` are unaffected.

  This adds optional `acr` and `amr` columns to the `deviceCode` table when `oauthDeviceAuthorization()` is enabled. Apply them before deploying: run `npx auth@latest migrate` with the built-in Kysely adapter, or run `npx auth@latest generate` and apply the schema with your ORM.

- [#11787](https://github.com/better-auth/better-auth/pull/11787) [`ed71a21`](https://github.com/better-auth/better-auth/commit/ed71a211e803f9f336ebfa83c4ef96610e621fd1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `oauthProvider()` accepts a new `authenticationContext` option that sets the `acr` and `amr` claims in ID tokens. List the classes you issue in `acrValuesSupported`, which discovery advertises as `acr_values_supported`, and return the current session's `acr` and `amr` from `resolve`. Previously every ID token carried `acr: "0"` and no `amr`, and that is still the default.

  With a resolver, a request whose essential `claims.id_token.acr` the session does not satisfy fails with `access_denied`. A voluntary request through `acr_values` continues and the ID token reports the session's current `acr`. A resolver that returns an `acr` outside `acrValuesSupported`, or an `amr` that is not a string array, fails the authorization with `server_error`. ID tokens from refreshed tokens keep the `acr` and `amr` of the original authorization.

  This release adds optional `acr` and `amr` columns to the `oauthRefreshToken` table, which every `oauthProvider()` setup needs. Apply them before deploying: run `npx auth@latest migrate` with the built-in Kysely adapter, or run `npx auth@latest generate` and apply the schema with your ORM.

- [#11767](https://github.com/better-auth/better-auth/pull/11767) [`2417879`](https://github.com/better-auth/better-auth/commit/2417879cf6b2cb5c97ab679b83df0038760e045d) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugins that extend `oauthProvider()` with `extendOAuthProvider()` can now define their own client registration fields with `clientMetadata`. A client with invalid values for those fields is rejected with `invalid_client_metadata` when it registers through `/oauth2/register` or a client metadata document, or when an admin creates or updates it, instead of when it first uses them.

  Dynamic registration and client metadata documents now accept the fields an extension declares as top-level fields and store them in the client's `metadata`. They still ignore all other unrecognized fields. Registration in setups without such an extension is unchanged.

  Updating a client with an empty `metadata` object now clears its stored metadata. Previously the update left the old metadata in place.

- [#9923](https://github.com/better-auth/better-auth/pull/9923) [`c750fc5`](https://github.com/better-auth/better-auth/commit/c750fc5ad2cccf42d3bc6de9820c510a8cdb2cd4) Thanks [@shiminshen](https://github.com/shiminshen)! - OAuth providers can now notify relying parties through the browser with OpenID Connect Front-Channel Logout 1.0. Register a `frontchannel_logout_uri` on a client, using the scheme, host, and port of one of its `redirect_uris`. When a user logs out through `/oauth2/end-session` in the browser, the provider loads that URI in a hidden iframe with `iss` and `sid`, then continues to the verified `post_logout_redirect_uri`. Clients with this URI also receive `sid` in their ID tokens.

  Front-channel logout is reliable only when the provider and its relying parties share a registrable domain, because browsers block or partition third-party cookies. Use back-channel logout for relying parties on other sites. Providers with no front-channel clients see no change.

  Run `npx auth@latest migrate`, or `npx auth@latest generate` if you manage the schema yourself, to add the `frontchannelLogoutUri` and `frontchannelLogoutSessionRequired` columns to `oauthClient`.

- [#11610](https://github.com/better-auth/better-auth/pull/11610) [`034da07`](https://github.com/better-auth/better-auth/commit/034da07dbe92a0ce0ef735f2f31baff756cc25d1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugins that extend OAuth Provider through `extendOAuthProvider()` can register `interactionRequests`: requests other than an authorization request, keyed by a query parameter, that users approve on the provider's sign-in, account selection, post-login, and consent pages. The provider resumes them through `/oauth2/authorize`, can require consent on every approval, and sends errors to a page the request names. `oauthDeviceAuthorization()` uses one keyed by `user_code`.

- [#11796](https://github.com/better-auth/better-auth/pull/11796) [`9f53222`](https://github.com/better-auth/better-auth/commit/9f532221bee7cd99a5c4e6593313dead87bf8f0d) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/revoke` and `/oauth2/introspect` now follow RFC 7009 and RFC 7662 when they look up the presented token. Check your clients and tests for these changes:
  - `/oauth2/revoke` returns `200` for an unknown or already revoked token. Before, it returned `400 invalid_request`, including for a second revoke of the same refresh token and for a revoke that raced a refresh.
  - A token sent with the wrong `token_type_hint` is found. Before, `/oauth2/revoke` returned `400` and left the token active, and `/oauth2/introspect` reported `{ "active": false }` for a valid token.
  - Revoking a token issued to a different client returns `400 invalid_request` when the caller is a confidential client. Before, it returned `200` without revoking anything, or `400 unsupported_token_type` for a JWT access token. A public client gets `200`, and the token stays valid.
  - A JWT-shaped token that fails verification (for example `alg: none`, a forged signature, or an unknown `kid`) is treated as an invalid token: `200` from revoke, `{ "active": false }` from introspect, and `401 invalid_token` from userinfo. Before, all three returned `500`.
  - At `/oauth2/token`, a refresh token without the configured `prefix.refreshToken` now gets `400 invalid_grant`, like any other unknown refresh token. Before, it got `400 invalid_token`.
  - An async `formatRefreshToken.encrypt`, such as the JWE example in the docs, now works. Before, the issued refresh token was the string `[object Promise]`.
  - In an extension grant handler, `provider.validateAccessToken` returns `{ active: false }` for an unknown token instead of throwing. `provider.requireActiveAccessToken` still throws.

  A valid JWT access token still returns `400 unsupported_token_type` from revoke, and failed client authentication still returns `401`.

- [#11763](https://github.com/better-auth/better-auth/pull/11763) [`c7c8331`](https://github.com/better-auth/better-auth/commit/c7c83314009540df912fb608b746fad3c02214ee) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you set a `reference_id` claim on access tokens yourself, through `customAccessTokenClaims`, an extension, or a resource's `customClaims`, it is now dropped with a warning, because the provider sets this claim itself. Rename your claim to keep sending it. When `postLogin.consentReferenceId` returns a consent reference, such as an organization, JWT access tokens now include it as `reference_id`, and introspection returns it. Setups that use neither see no change to their tokens.

  Services that receive a user's access token, such as an MCP server or a backend for frontend, can now exchange it for an access token to another registered API with OAuth 2.0 Token Exchange (RFC 8693), instead of forwarding the user's token. Add `oauthTokenExchange()` next to `oauthProvider()` and register the service as a confidential client with the `TOKEN_EXCHANGE_GRANT_TYPE` grant. The exchanged token represents the same user and keeps the consent reference, such as the organization, the user approved. It is limited to the subject token's scopes and never outlives the subject token. Delegation (`actor_token`) and refresh tokens for exchanged tokens are not supported yet.

  Extension authors can pass `maxExpiresAt` to `issueTokens` to cap when the access token expires.

- [#11746](https://github.com/better-auth/better-auth/pull/11746) [`0d4609f`](https://github.com/better-auth/better-auth/commit/0d4609f4a904d919353acae7ef04d2e68ff1be15) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The `/oauth2/token`, `/oauth2/introspect`, and `/oauth2/revoke` endpoints now reject form parameters sent more than once with `400 invalid_request`, and the description names the parameter. For example, `code=a&code=b` at the token endpoint, for any grant type, returns "code must not be repeated", and `token=a&token=b` at introspection returns "token must not be repeated". Before, these endpoints used the last value, so the token endpoint could issue tokens and introspection or revocation acted on a token other than the first one sent. At the token endpoint, `resource` and `audience` may still repeat, and extension grants now receive every `audience` value instead of only the last one. A parameter sent without a value counts as omitted wherever it appears, so `scope=read&scope=` is the same as `scope=read`. Clients that send each parameter once and never send an empty value are unaffected.

  A malformed `resource` at the token endpoint, such as one with a fragment or a relative URI, now returns `invalid_target` instead of `invalid_request`. If your client matches on the error code for these requests, update it. An empty `resource` is now treated as omitted, as RFC 6749 §3.2 requires; before, `resource=` returned `invalid_request`.

  Token, introspection, registration, and end-session requests rejected by schema validation, such as a missing `grant_type`, now carry `Cache-Control: no-store`, like every other response from those endpoints.

- [#11650](https://github.com/better-auth/better-auth/pull/11650) [`6e5a88e`](https://github.com/better-auth/better-auth/commit/6e5a88e57b0b5253bc49797cede415ff27a82931) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Pairwise clients with authority-free private-use redirect URIs, such as `com.example.app:/callback`, or loopback redirect URIs, such as `http://localhost:8787/callback`, now each receive a `sub` of their own. Previously, unrelated clients of either kind could receive the same pairwise `sub`. HTTPS clients on the same host still share a `sub`.

  This adds a `sectorIdentifier` column to the `oauthClient` table. Run `npx auth@latest migrate`, or `npx auth@latest generate` for your ORM, before upgrading. Existing clients keep their current `sub`; the new rule applies to clients created after the upgrade.

### Patch Changes

- [#10731](https://github.com/better-auth/better-auth/pull/10731) [`94907fd`](https://github.com/better-auth/better-auth/commit/94907fd5ffc10ad8263b77b49dd7539f5fa72651) Thanks [@erikpr1994](https://github.com/erikpr1994)! - Client ID Metadata Document clients that declare a grant the server does not offer (such as Claude's enterprise `jwt-bearer` grant) can now register. Only documents sharing no grant with the server are refused.

- [#9923](https://github.com/better-auth/better-auth/pull/9923) [`c750fc5`](https://github.com/better-auth/better-auth/commit/c750fc5ad2cccf42d3bc6de9820c510a8cdb2cd4) Thanks [@shiminshen](https://github.com/shiminshen)! - OAuth client updates can now remove a logout URI. Sending `backchannel_logout_uri: null` or `frontchannel_logout_uri: null` to `/oauth2/update-client` or `adminUpdateOAuthClient` clears the URI and its `*_session_required` flag, and the client stops receiving those logout notifications. Before, `null` was rejected and a registered logout URI could only be replaced.

- [#11610](https://github.com/better-auth/better-auth/pull/11610) [`034da07`](https://github.com/better-auth/better-auth/commit/034da07dbe92a0ce0ef735f2f31baff756cc25d1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - An authorization request with an empty `scope` parameter no longer stores a consent for a scope named `""`. The consent endpoint now ignores empty entries in both the requested and the accepted scopes.

- Updated dependencies [[`5fd850f`](https://github.com/better-auth/better-auth/commit/5fd850f926a9500219d14d13adc5cbd2436d105e), [`ec0afde`](https://github.com/better-auth/better-auth/commit/ec0afdef5aa6d0dfb93b14357ae470977e28ecdf), [`ec0afde`](https://github.com/better-auth/better-auth/commit/ec0afdef5aa6d0dfb93b14357ae470977e28ecdf), [`034da07`](https://github.com/better-auth/better-auth/commit/034da07dbe92a0ce0ef735f2f31baff756cc25d1)]:
  - better-auth@1.8.0-beta.0
  - @better-auth/core@1.8.0-beta.0

## 1.7.30

### Patch Changes

- [#13127](https://github.com/better-auth/better-auth/pull/13127) [`8ef56c6`](https://github.com/better-auth/better-auth/commit/8ef56c6d96cb984c0ba75a0255d2e62a46e57981) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - When the verifier allows the DPoP proof's algorithm, a proof whose header JWK contains an ML-DSA (`AKP`) private seed (`priv`) now returns `invalid_dpop_proof` with "DPoP proof jwk must not contain private key material". Client registration and key rotation already rejected `AKP` keys; a key that carries `priv` now gets the private key error instead of the unsupported key error.

- [#13091](https://github.com/better-auth/better-auth/pull/13091) [`fd72b12`](https://github.com/better-auth/better-auth/commit/fd72b12a4999e4e69c48b92eab363db6d8bf63d5) Thanks [@bytaesu](https://github.com/bytaesu)! - A rotated DPoP-bound refresh token presented without a valid proof for its key now gets `invalid_dpop_proof` and no longer revokes the user's other refresh tokens for the client.

## 1.7.29

### Patch Changes

- [#12958](https://github.com/better-auth/better-auth/pull/12958) [`bde96d1`](https://github.com/better-auth/better-auth/commit/bde96d18d5f64b956d190e5cf092db50e862781a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The authorization endpoint no longer redirects with an authorization code when a `verification.create.before` database hook returns `false` for the code record. It now redirects to the client with `error=server_error`, as RFC 6749 §4.1.2.1 defines, instead of a code that the token endpoint would reject.

- [#12951](https://github.com/better-auth/better-auth/pull/12951) [`1e05684`](https://github.com/better-auth/better-auth/commit/1e05684af9f0f7fc226651d2453283f5b06dc740) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fix the resource admin endpoints returning a 500 with the Drizzle adapter when a resource or client-resource link already exists. Creating a duplicate resource now returns the 400 "already exists" error, and linking an already linked client returns `alreadyLinked: true`. Other database errors are no longer reported as "already exists" when the resource identifier or client ID contains words such as "duplicate" or "unique".

## 1.7.28

### Patch Changes

- [#12789](https://github.com/better-auth/better-auth/pull/12789) [`f62411e`](https://github.com/better-auth/better-auth/commit/f62411e874cd4ec88ece36b1612381bd696e3e56) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The `WWW-Authenticate: Basic` challenge on a failed client authentication now includes the `realm` parameter that [RFC 7617 §2](https://www.rfc-editor.org/rfc/rfc7617#section-2) requires. Paths that sent a bare `Basic` now send `Basic realm="oauth"`. Challenges for other schemes are unchanged.

- [#12853](https://github.com/better-auth/better-auth/pull/12853) [`2ba7622`](https://github.com/better-auth/better-auth/commit/2ba762276c39db0ed5e5de3e8180fd3f85039921) Thanks [@bytaesu](https://github.com/bytaesu)! - Fix Client ID Metadata Document registration treating a failed insert as a registration race when the query parameters in the wrapped error message contain words such as "duplicate". The original database error is now returned.

- [#12850](https://github.com/better-auth/better-auth/pull/12850) [`ddec4d7`](https://github.com/better-auth/better-auth/commit/ddec4d7c4630681eb18fec2284fd80ea02f50291) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client assertion verification now uses the most recently cached key set when overlapping JWKS refreshes finish out of order.

- [#12863](https://github.com/better-auth/better-auth/pull/12863) [`dd557b6`](https://github.com/better-auth/better-auth/commit/dd557b6a5739181980aa33a0b2858efb258544ac) Thanks [@bytaesu](https://github.com/bytaesu)! - Fix `oauthProviderClient` requests without a body failing with a 415 error on pages with a signed OAuth query. The `oauth_query` body it adds is now sent as `application/json`.

- [#12854](https://github.com/better-auth/better-auth/pull/12854) [`c870302`](https://github.com/better-auth/better-auth/commit/c87030213b959e86c416896f6c7beeeae080e490) Thanks [@bytaesu](https://github.com/bytaesu)! - A client ID with characters outside the range RFC 6749 allows, such as NUL, now gets the same `invalid_client` response as any unknown client, instead of a 500 on PostgreSQL.

- [#12854](https://github.com/better-auth/better-auth/pull/12854) [`c870302`](https://github.com/better-auth/better-auth/commit/c87030213b959e86c416896f6c7beeeae080e490) Thanks [@bytaesu](https://github.com/bytaesu)! - Requesting an OAuth device code without a `resource` no longer fails with a 500 on Prisma with PostgreSQL, CockroachDB or MongoDB, which cannot store `null` in a list column.

## 1.7.27

### Patch Changes

- [#12819](https://github.com/better-auth/better-auth/pull/12819) [`89e01c8`](https://github.com/better-auth/better-auth/commit/89e01c84249dcb920464b51d4aaff6a8386c8ef1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A Client ID Metadata Document or `jwks_uri` response that is refused before its body is read, such as an error status or a non-JSON content type, now releases its connection right away. Previously the connection stayed open for as long as the server kept sending the body.

- [#12823](https://github.com/better-auth/better-auth/pull/12823) [`2a11b26`](https://github.com/better-auth/better-auth/commit/2a11b2687640211b38ba999fdf791e24af5775a0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add the `isCrossOriginJwksUriAllowed` option to `cimd()` so you can accept a Client ID Metadata Document client whose `jwks_uri` is on a different origin than its `client_id`, without adding that origin to `trustedOrigins`. Such a `jwks_uri` is still rejected by default, and the option is consulted only for that case: at registration, when the document is refreshed, when an administrator updates the client, and before each client assertion.

- [#12821](https://github.com/better-auth/better-auth/pull/12821) [`0706b66`](https://github.com/better-auth/better-auth/commit/0706b6660308e2313d1b6dd37acdaa75ad5b5ef0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A signing key or post-logout redirect URI that a client removes from its Client ID Metadata Document now stops working at the next refresh. Previously, a refresh kept the stored value of any field the document no longer listed, so a removed inline `jwks` key could still authenticate the client and a removed `post_logout_redirect_uris` entry was still accepted. The client's name, URIs, contacts, keys, software identifiers, and `dpop_bound_access_tokens` are now cleared the same way, as are its `response_types` once the document drops the `authorization_code` grant, while a stored `subject_type` is kept when the document omits it.

- [#12820](https://github.com/better-auth/better-auth/pull/12820) [`9f4dece`](https://github.com/better-auth/better-auth/commit/9f4dece3684f4a4a16cdd7720f705ab5cae2e15c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fix concurrent first requests from the same Client ID Metadata Document client failing with a server error when the database layer wraps the unique-constraint error in `error.cause`. The losing request now reuses the client the other request registered, as it already did for unwrapped errors, and unique-violation codes from more database drivers are recognized.

- [#12671](https://github.com/better-auth/better-auth/pull/12671) [`260b869`](https://github.com/better-auth/better-auth/commit/260b86979594b89a983c24daf90e9ff4efb290b6) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/introspect` now returns the client ID as the `sub` of a JWT `client_credentials` access token issued to a client with `subject_type: "pairwise"`. Before, it returned a pairwise hash of the client ID, which matched neither the token's own `sub` nor `client_id`. For a pairwise client registered without `redirect_uris`, introspecting such a token no longer fails with a 500.

- [#12726](https://github.com/better-auth/better-auth/pull/12726) [`ca5f6b4`](https://github.com/better-auth/better-auth/commit/ca5f6b4376c08272206f64e3cb8c380cfa749964) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `oauthProviderClient` now adds `oauth_query` to form-encoded bodies as a form field, including bodies whose content type carries a charset, and leaves JSON bodies that are not objects, such as arrays, as written. Previously, a form body sent from a page with a signed OAuth query was re-sent as JSON under a form content type, and an array body was turned into an object.

- [#12726](https://github.com/better-auth/better-auth/pull/12726) [`ca5f6b4`](https://github.com/better-auth/better-auth/commit/ca5f6b4376c08272206f64e3cb8c380cfa749964) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `oauthProviderClient` no longer rewrites request bodies on pages whose query string is not a signed OAuth query, so ISO timestamp strings, form bodies, and top-level arrays are sent as written.

- [#12817](https://github.com/better-auth/better-auth/pull/12817) [`b89c0d2`](https://github.com/better-auth/better-auth/commit/b89c0d26e777470d0b1f9a0baecbec8cf1842768) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fixed back-channel logout, `jwks_uri` client authentication, and Client ID Metadata Document fetches failing on Cloudflare Workers, which rejects `redirect: "error"`. Redirects from these endpoints are still refused. With a fetch-based transport, a redirecting metadata URL now reports `Metadata document fetch returned HTTP 30x` instead of `Failed to fetch metadata document (network error or redirect blocked)`; the error code and status are unchanged.

- [#12713](https://github.com/better-auth/better-auth/pull/12713) [`0c6305e`](https://github.com/better-auth/better-auth/commit/0c6305e21225d58e7e42c71469a6c366fa02e69f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The end-session endpoint now accepts an ID token the provider issued as `id_token_hint` when `baseURL` has a path and ends with a slash, or when `jwt.issuer` ends with a slash. These ID tokens carry the issuer as configured, while the hint check compared it with the published issuer, which drops the trailing slash, so logout answered `invalid_token` or asked for confirmation. The issuer in discovery and in issued tokens is unchanged.

- [#12721](https://github.com/better-auth/better-auth/pull/12721) [`7db8d0b`](https://github.com/better-auth/better-auth/commit/7db8d0b563f09b0742d26f9b5aa7cb12d4152708) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A `private_key_jwt` client that keeps authenticating now keeps its cached `jwks_uri` key set when more than 500 clients' key sets are cached. Previously the key set stored first was evicted first even while in use, so that client's next assertion fetched its `jwks_uri` again and failed if the `jwks_uri` was unreachable.

- [#12721](https://github.com/better-auth/better-auth/pull/12721) [`7db8d0b`](https://github.com/better-auth/better-auth/commit/7db8d0b563f09b0742d26f9b5aa7cb12d4152708) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Concurrent `private_key_jwt` assertions for one `jwks_uri` now share a single fetch of the client's key set. Previously each assertion that needed the key set, including each one naming a key missing from the cached set, made its own request to the client's `jwks_uri`.

- [#12824](https://github.com/better-auth/better-auth/pull/12824) [`32b8b6e`](https://github.com/better-auth/better-auth/commit/32b8b6e7448a5715a3588e23c3c62fc5eadeade1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A client discovery can now set `jwksStaleIfError` to keep verifying its clients' assertions with cached `jwks_uri` keys, for up to that many seconds (at most 24 hours), while refetching them fails transiently. Discoveries that don't set it are unchanged. An administrator's edit of a discovered client no longer changes its `updatedAt`, which records when its metadata was last validated.

- [#12729](https://github.com/better-auth/better-auth/pull/12729) [`3a7e13c`](https://github.com/better-auth/better-auth/commit/3a7e13c5ed47e224d29ce2b64495f95e4b1212c9) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Added the `requireOpenId` option to `oauthProvider`. When it is `true`, a request to `/oauth2/authorize` that leaves out the `openid` scope, or sends no `scope`, is redirected to the client's validated `redirect_uri` with `invalid_scope`, so the provider serves only OpenID Connect requests there. The option does not apply to device authorization requests. It defaults to `false`, which keeps the current behavior, and `openid` must be in `scopes`.

- [#12733](https://github.com/better-auth/better-auth/pull/12733) [`70a7143`](https://github.com/better-auth/better-auth/commit/70a7143729b3852b656fa1c36c9e2c8cb91797da) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add a `resourceSeedScope` option so apps that build Better Auth on every request stop reading `oauthResource` before each request. Set it to `"process"` to remember finished `resources` seeds for the life of the process instead of per database adapter. The default, `"adapter"`, is unchanged. Use `"process"` only when every instance in the process uses the same database.

- [#12728](https://github.com/better-auth/better-auth/pull/12728) [`929e29f`](https://github.com/better-auth/better-auth/commit/929e29f8987cd37287136201e8ad4d2a7b4ca174) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fix the signed OAuth query failing with `invalid_signature` when a proxy, router, or login page URL-decodes the query once. The check now accepts a `sig` whose `+` characters became spaces, and a `sig` written in the base64url alphabet. Signing is unchanged.

- [#12823](https://github.com/better-auth/better-auth/pull/12823) [`2a11b26`](https://github.com/better-auth/better-auth/commit/2a11b2687640211b38ba999fdf791e24af5775a0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - An administrator can now update a discovered client that publishes its keys at a `jwks_uri`, such as setting its `client_credentials_scopes` through `adminUpdateOAuthClient`. Before, the update failed with `jwks_uri must belong to a trusted origin or the Client ID Metadata Document origin` when the `jwks_uri` was on the client's `client_id` origin or on an origin that `isCrossOriginJwksUriAllowed` allows.

- [#12732](https://github.com/better-auth/better-auth/pull/12732) [`dd04a88`](https://github.com/better-auth/better-auth/commit/dd04a88384d8ac8f935c47872318a3dac000f43b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add `advertisedMetadata.token_endpoint_auth_methods_supported` so a provider can state which client authentication methods its token endpoint accepts in discovery. Before, a provider with `allowUnauthenticatedClientRegistration: false` and no client discovery listed only `client_secret_basic`, `client_secret_post`, and `private_key_jwt`, so clients that follow RFC 8414 concluded that public clients were unsupported even though the token endpoint accepts them. Set the list to include `none` to advertise public clients. Unset, the advertisement is unchanged, and the option does not open `/oauth2/register` or change what the token endpoint accepts.

- [#12812](https://github.com/better-auth/better-auth/pull/12812) [`297ef88`](https://github.com/better-auth/better-auth/commit/297ef887c91c3d19876019db7e63f51bb81b2a78) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Refresh tokens without `offline_access` now stop working once their session expires or is deleted. Since 1.7.26, a client could refresh such a token after the session ended, including a refresh that read the token just before sign-out, and receive an access token that introspection and UserInfo still accepted. The `refresh_token` grant now fails with `invalid_grant` for these tokens, and introspection reports them inactive. A refresh of an `offline_access` token that would drop `offline_access` after the session ended, because the client narrowed the scope or a resource's allowed scopes exclude it, also fails, instead of replacing the token with one that no longer works. Tokens from the device authorization grant have no session and are not affected. Refresh tokens with `offline_access` are unchanged: they keep working after the session ends, and the tokens they issue leave out `sid`.

- [#12812](https://github.com/better-auth/better-auth/pull/12812) [`297ef88`](https://github.com/better-auth/better-auth/commit/297ef887c91c3d19876019db7e63f51bb81b2a78) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fixed a client losing its `offline_access` grants on other devices when it used a refresh token after the user signed out. Sign-out revoked the session's refresh tokens that lack `offline_access`, and presenting one of them later was treated as a replayed refresh token, which revokes every refresh token the client holds for that user. Such a token is now rejected because its session has ended, before the replay check runs, so the client's other grants stay valid. The request still fails with `invalid_grant`.

- [#12727](https://github.com/better-auth/better-auth/pull/12727) [`50f7240`](https://github.com/better-auth/better-auth/commit/50f72404050f327715b0089491118d2c62875b7e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Signing in through an OIDC provider with `signIn.sso` on the login page of an OAuth authorization now continues that authorization, as social sign-in already did. Before, the user was left on the sign-in `callbackURL` and the OAuth client never received a code. SAML providers on `/sign-in/sso` are still not resumed, and neither are other sign-in endpoints that leave for an external provider. A rule that resumes any of them from the signed `oauth_query` in the request body is deferred.

## 1.7.26

### Patch Changes

- [`f242834`](https://github.com/better-auth/better-auth/commit/f2428340b9b58609401d3c4a06b0779684687248) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add the `assertionClockTolerance` option so a `private_key_jwt` client whose clock runs a few seconds ahead of or behind the server no longer fails token exchange with "client assertion signature verification failed". The default of `0` keeps the current strict check, and values above 60 seconds are treated as 60.

- [#12622](https://github.com/better-auth/better-auth/pull/12622) [`d04ea26`](https://github.com/better-auth/better-auth/commit/d04ea262d2c39df5ef76d433dca6a44dfa84ed1e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspection and revocation requests with no client credentials, and `private_key_jwt` client assertions with an invalid signature, now get a `WWW-Authenticate: Basic` challenge with their `401 invalid_client` response. Browser clients on another origin can read it through `Access-Control-Expose-Headers`. Before, these 401 responses had no challenge. Status codes and error bodies don't change.

- [#12624](https://github.com/better-auth/better-auth/pull/12624) [`7604fd4`](https://github.com/better-auth/better-auth/commit/7604fd45d8587699bdba74705a93e66a01ac4c6b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OAuth provider and `requireMcpAuth` no longer cache keys returned by a custom JWT plugin `adapter.getJwks`, so keys it returns for one tenant or request can no longer verify a token presented in another. They now call it on every verification; cache inside the store if reads are expensive. The built-in database store is still cached.

- [#12624](https://github.com/better-auth/better-auth/pull/12624) [`7604fd4`](https://github.com/better-auth/better-auth/commit/7604fd45d8587699bdba74705a93e66a01ac4c6b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A custom JWT plugin `adapter.getJwks` again receives the request being verified when the OAuth provider reads signing keys for introspection, revocation, or end-session, and when `requireMcpAuth` verifies a token. Since 1.7.25 it received only the auth context, without `request` or `headers`, so a key store that picks keys by the request's host or headers found none.

- [#11201](https://github.com/better-auth/better-auth/pull/11201) [`eca5b9c`](https://github.com/better-auth/better-auth/commit/eca5b9cc02fe97d32de3130e31fec2bc17269335) Thanks [@SibteProf](https://github.com/SibteProf)! - Omit the `given_name` and `family_name` claims for users who have no name, instead of failing the request. Requesting the `profile` scope for such a user previously returned a 500 from `/userinfo`.

- [#12724](https://github.com/better-auth/better-auth/pull/12724) [`1904081`](https://github.com/better-auth/better-auth/commit/1904081ba517707eeaa6a0a44c483102ca82c884) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking another client's already revoked refresh token no longer deletes the presenting client's own refresh tokens and the opaque access tokens they issued. The revoked-token check ran before the ownership check, so a client that presented a token it did not own was treated as replaying its own token and ended its own grants for that user. The response is unchanged: the request still gets a `400 invalid_request`.

- [#12725](https://github.com/better-auth/better-auth/pull/12725) [`b9369e5`](https://github.com/better-auth/better-auth/commit/b9369e5c4756d3def4d0796d537b56c6975e4f1a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspection and revocation no longer return a `500` when a custom `formatRefreshToken.decrypt` throws a JOSE error about the value itself, such as `compactDecrypt` does, for a value that is not a refresh token. This happened for an unknown token sent without a hint or with `token_type_hint=refresh_token`, and for an access token sent with `token_type_hint=refresh_token`. Introspection now reports these as `{ active: false }`, and revocation answers with a `400`, as it does for any other unknown token. A `decrypt` that throws a key set failure (`JWKSTimeout`, `JWKSInvalid`, or `JWKSMultipleMatchingKeys`) or any other error still returns a `500`, so a failing key service is not mistaken for an inactive token.

- [#12723](https://github.com/better-auth/better-auth/pull/12723) [`b0cda69`](https://github.com/better-auth/better-auth/commit/b0cda692bc85ce5425c2cbdb43fe26aeef307844) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fixed the `refresh_token` grant issuing access and ID tokens whose `sid` names a session that has expired or been deleted. Introspection reported those tokens inactive as soon as they were issued, so a client that refreshed after the user's session ended got a token it couldn't use. Refreshed tokens now leave out `sid` once the session has ended, the same way refresh token introspection already does.

## 1.7.25

### Patch Changes

- [#12587](https://github.com/better-auth/better-auth/pull/12587) [`75c0821`](https://github.com/better-auth/better-auth/commit/75c0821fa61c8ed0ea20f1027d5ad42d16e0daae) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - DPoP now works on deployments that keep verification values only in secondary storage. Before, every request with a DPoP proof to the OAuth provider, UserInfo, or `requireMcpAuth` failed with a 500 error unless `verification.storeInDatabase: true` was set. Used proofs are now recorded in secondary storage, so a replayed proof is still rejected across instances. `createDpopReplayStore` now also accepts the auth context, as `createDpopReplayStore(await auth.$context)`, and picks the same storage.

- [#12603](https://github.com/better-auth/better-auth/pull/12603) [`ad07edd`](https://github.com/better-auth/better-auth/commit/ad07edda1bcb4b5e40368989aa70801839a5926b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Every 401 challenge from the OAuth provider now lists `WWW-Authenticate` in `Access-Control-Expose-Headers`, including client registration, initial access tokens, and token endpoint client authentication. A browser client on another origin, such as a browser MCP client that registers itself, can now read the challenge. Before, only UserInfo and resource challenges exposed it.

- [#12578](https://github.com/better-auth/better-auth/pull/12578) [`7fab39e`](https://github.com/better-auth/better-auth/commit/7fab39e988eb0e57378f6138875c1ddc82e44697) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The end-session endpoint now verifies `id_token_hint` with the signing keys of the auth instance instead of requesting its own `/jwks` endpoint, so RP-initiated logout works on runtimes that block requests to their own hostname.

- [#12578](https://github.com/better-auth/better-auth/pull/12578) [`7fab39e`](https://github.com/better-auth/better-auth/commit/7fab39e988eb0e57378f6138875c1ddc82e44697) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Introspection and revocation no longer report a valid JWT access token as inactive when two auth instances share one `jwt()` plugin object. Each instance now caches its own signing keys.

- [#12578](https://github.com/better-auth/better-auth/pull/12578) [`7fab39e`](https://github.com/better-auth/better-auth/commit/7fab39e988eb0e57378f6138875c1ddc82e44697) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `oauthProviderResourceClient(auth)` now reads the signing keys from the auth instance instead of requesting its own `/jwks` endpoint, so APIs served from the same app as the auth server can verify tokens on runtimes that block requests to their own hostname. Set `jwksUrl` to keep fetching the keys over HTTP.

## 1.7.24

### Patch Changes

- [#12502](https://github.com/better-auth/better-auth/pull/12502) [`0597f4c`](https://github.com/better-auth/better-auth/commit/0597f4c2f3e576c90e22866bfcf81384c7af308f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Official packages now accept any `better-call` 1.4 patch release from 1.4.5 as a peer.

- [#12598](https://github.com/better-auth/better-auth/pull/12598) [`d7f831c`](https://github.com/better-auth/better-auth/commit/d7f831cdd4ae3a5ebf591641d34a0b2561316aa8) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Discovery no longer advertises endpoint URLs with a double slash when `baseURL` ends in `/`, such as `https://example.com/api/auth/`. Those URLs returned 404, so clients that followed discovery could not reach the token, introspection, revocation, or other endpoints. The client assertion audiences that `private_key_jwt` accepts now use the same single-slash endpoint URLs.

- [#12503](https://github.com/better-auth/better-auth/pull/12503) [`87ede79`](https://github.com/better-auth/better-auth/commit/87ede7984d4df152ae3c0f5a58a2d08299b24281) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fixed errors from hooks and endpoints turning into generic 500 responses or skipping their error handling in the OAuth provider, Client ID Metadata Document, passkey, SSO, SCIM, and Stripe plugins when the app installs more than one copy of `better-call`.

- [#12498](https://github.com/better-auth/better-auth/pull/12498) [`3dcbc10`](https://github.com/better-auth/better-auth/commit/3dcbc1044cf8bf2d51bd73273581a980c5400591) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The `requireActiveAccessToken` documentation now states that it checks only the token. For a DPoP-bound token, your endpoint must also call `enforceDpopBinding` from `better-auth/oauth2` with the request and a shared replay store.

## 1.7.23

### Patch Changes

- [#12499](https://github.com/better-auth/better-auth/pull/12499) [`b9c259b`](https://github.com/better-auth/better-auth/commit/b9c259b61d453a2ca604b2f054e05e0d0a653625) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A token request that fails validation no longer uses up its authorization code or approved device code. Before, the code was consumed before the `code_verifier`, `redirect_uri`, `resource`, and DPoP proof were checked, so a client that retried with a corrected request got `invalid_grant` and the user had to sign in or approve the device again. Codes are now consumed only after the request passes validation. A DPoP proof whose `jti` was already used is still detected after the code is consumed, so that request uses up the code and returns `invalid_dpop_proof`, as before. Codes stay single-use, and an authorization code presented after redemption still revokes the tokens issued from it.

- [#12525](https://github.com/better-auth/better-auth/pull/12525) [`06925b3`](https://github.com/better-auth/better-auth/commit/06925b35dd14ca39e2080fb2b8e85c14f5c2931b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Answer a DPoP request whose token lacks a required scope with a `DPoP` challenge. Before, the `insufficient_scope` 403 always carried a `Bearer` challenge, even when the client sent a valid DPoP-bound token and proof. The `DPoP` challenge keeps `error="insufficient_scope"` and the missing scopes in `scope`, so the client can still authorize again for them. Like other `DPoP` challenges, it lists the accepted proof algorithms in `algs` and has no `resource_metadata`. A `Bearer` request still gets the `Bearer` challenge with `resource_metadata`. This applies when `createResourceServerChallenge` receives the failed `request`, which the resource client's `verifyAccessTokenRequest`, `requireMcpAuth`, and `createMcpProtectedRequestHandler` pass automatically, including for an `insufficient_scope` error thrown by an MCP tool handler.

- [#12521](https://github.com/better-auth/better-auth/pull/12521) [`7c61c40`](https://github.com/better-auth/better-auth/commit/7c61c40534b878f6e53d50daf03fba5db6fbdd59) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Browser clients on another origin can now read resource-server and MCP `WWW-Authenticate` challenges. `createResourceServerChallenge`, and the resource client and MCP helpers built on it, now send `Access-Control-Expose-Headers: WWW-Authenticate` with every Bearer, `insufficient_scope`, and `DPoP` challenge. If your CORS layer sets its own `Access-Control-Expose-Headers`, include `WWW-Authenticate` in it.

- [#12500](https://github.com/better-auth/better-auth/pull/12500) [`be0d01c`](https://github.com/better-auth/better-auth/commit/be0d01c8c254dbde2ec35975cd72ac437245b256) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OAuth provider now logs a warning when two extensions contribute the same discovery metadata key. The first-registered extension's value is still the one served, so discovery output is unchanged, but the dropped contribution is no longer silent.

- [#12515](https://github.com/better-auth/better-auth/pull/12515) [`2959544`](https://github.com/better-auth/better-auth/commit/295954490665cdef7f25f0ec0f7fa671b368bc45) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - A protected resource request that uses an unsupported authorization scheme, such as `Basic`, or sends a token with no scheme, now gets a `Bearer` challenge with its `resource_metadata` pointer instead of a `DPoP` challenge. MCP clients can find the authorization server again from that response.

## 1.7.22

### Patch Changes

- [#12447](https://github.com/better-auth/better-auth/pull/12447) [`5976842`](https://github.com/better-auth/better-auth/commit/59768427a963413f1a7a4eb7595b00b395713770) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Answer a failed request that used the `DPoP` authorization scheme with a `DPoP` challenge. Before, an expired, revoked, or otherwise invalid DPoP-bound token got a `Bearer` challenge, which a client that supports only DPoP might not act on. `createResourceServerChallenge` accepts a new `request` option, either the failed `Request` or `{ authorizationHeader }`, and reads the scheme from it. The resource client's `verifyAccessTokenRequest`, `requireMcpAuth`, and `createMcpProtectedRequestHandler` pass it automatically.

- [#12445](https://github.com/better-auth/better-auth/pull/12445) [`e9d8e59`](https://github.com/better-auth/better-auth/commit/e9d8e5977cb37ab1aa3824f1bb67b5c99a444e9b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Resource-server challenges no longer turn a rejected request into a 500, and they now tell clients when the token they sent is invalid.

  `createResourceServerChallenge` used to throw when an `error_description` contained a character that RFC 6750 does not allow in that parameter. Better Auth's own DPoP message `DPoP proof typ must be "dpop+jwt"` was one of them. The description is now fitted into the allowed characters: `"` becomes `'`, other disallowed characters become spaces, and an empty result is left out. Invalid scope tokens in `challengeScopes` still throw.

  When the request presented a token that failed verification, the 401 Bearer challenge now carries `error="invalid_token"` and an `error_description`, following RFC 6750 §3 and §3.1. A request without a token still gets no error code. `verifyBearerToken` and `verifyAccessTokenRequest` now set `error: "invalid_token"` and `error_description` on their expired, invalid, inactive, and unreadable token errors, and the challenge's response body includes both fields alongside `message`.

- [#12446](https://github.com/better-auth/better-auth/pull/12446) [`1393028`](https://github.com/better-auth/better-auth/commit/139302823057cdf9693bca48735fca99faf3ccfd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Send a `WWW-Authenticate` challenge on every 401 from `/oauth2/userinfo`. Previously, a DPoP-bound token with a missing or invalid proof, a mismatched `htu` or `htm`, or the wrong authorization scheme got a 401 with no challenge, and so did a request with no access token. A client could not tell from the response which scheme or proof algorithms to retry with.

  DPoP-bound tokens and requests that use the `DPoP` scheme now get a `DPoP` challenge with `algs` (RFC 9449 §7.1). Other failures keep the `Bearer` challenge, and a request with no token is offered both schemes. The challenge is also listed in `Access-Control-Expose-Headers`, so browser clients on other origins can read it. Response bodies are unchanged.

## 1.7.21

### Patch Changes

- [#12126](https://github.com/better-auth/better-auth/pull/12126) [`4739122`](https://github.com/better-auth/better-auth/commit/4739122fa67c77cde71c4d1b60d84483fc1bf11b) Thanks [@hardikguptaofficialgit](https://github.com/hardikguptaofficialgit)! - On Prisma with MongoDB, when your id columns use `@db.ObjectId`, magic link and email OTP sign-in for users with an unverified email no longer fail with a 500 (`Malformed ObjectID`). SAML sign-in, DPoP-bound OAuth requests, and `private_key_jwt` client authentication are fixed the same way, and Sign-In with Ethereum now keeps the email the user supplied instead of a placeholder. Setups with plain `String` id columns and other databases are unaffected.

- [#12385](https://github.com/better-auth/better-auth/pull/12385) [`fd66861`](https://github.com/better-auth/better-auth/commit/fd66861c353574418a7bf48e0b79c0ebe4251c1c) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Denying consent now redirects to the client only while the client is enabled and its `redirect_uri` is still valid. Before, a denial within the signed request lifetime still redirected to the `redirect_uri` after the client was disabled, the URI was removed from its registration, or `allowInsecureRedirectUri` or `validateRedirectUri` stopped accepting it. The user now sees the server error page instead.

- [#12389](https://github.com/better-auth/better-auth/pull/12389) [`db930d9`](https://github.com/better-auth/better-auth/commit/db930d90115a1d6182bac83a3f010205d86baa3b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - On databases that do not enforce foreign keys, such as the memory adapter and MongoDB, an opaque access token could stay valid after refresh token reuse or a replayed authorization code revoked its grant, if the token request was still issuing a refresh token. That request now fails with `invalid_grant`, and refresh token reuse revokes every access token in the family, even past 100 refresh tokens. JWT access tokens and opaque access tokens issued without a refresh token stay valid until they expire.

- [#11911](https://github.com/better-auth/better-auth/pull/11911) [`900195d`](https://github.com/better-auth/better-auth/commit/900195df3f1313d84301f7b7dc4997845e568a8e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - When a client sent the same refresh token twice at nearly the same time, one of the requests could fail with a 500 error. This happened when the second request arrived after the first had already rotated the token. The second request counts as refresh token reuse and revokes the token family, including the tokens the first request was still issuing, so the first request then failed on the database insert. Both requests now return `invalid_grant`, and the client must sign in again, as after any detected reuse. The same applies when an authorization code is redeemed twice at once.

  Only opaque access tokens on databases that enforce foreign keys were affected. JWT access tokens, and duplicate refreshes inside `refreshTokenReuseInterval`, were not.

- [#12409](https://github.com/better-auth/better-auth/pull/12409) [`9362c0d`](https://github.com/better-auth/better-auth/commit/9362c0d42e7f65a1dbfd6318360cd97ea9dd9d5b) Thanks [@bytaesu](https://github.com/bytaesu)! - Refresh tokens are issued correctly when `formatRefreshToken.encrypt` is async. Before, the client received `[object Promise]` in place of the token.

- [#12395](https://github.com/better-auth/better-auth/pull/12395) [`b0ced9d`](https://github.com/better-auth/better-auth/commit/b0ced9d2576db02f5c41b493e07e847d5a260e4d) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - On Cloudflare Workers, sign-ins with a `genericOAuth` provider that uses `discoveryUrl`, and OAuth provider requests that use a configured resource (`resources`), no longer hang. An auth instance created at module scope retries discovery and resource seeding on later requests. Previously, if the request running that retry ended first, every later request that needed it waited forever. Each request now retries on its own until one succeeds.

  On other runtimes, concurrent requests may send a few more discovery requests or resource lookups while the identity provider or database is unreachable.

- [#12391](https://github.com/better-auth/better-auth/pull/12391) [`79d61b0`](https://github.com/better-auth/better-auth/commit/79d61b0fb0ff3750ec42aa1ef5cd136f573c996b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client registration and client updates now return `invalid_redirect_uri`, not `invalid_client_metadata`, when a `post_logout_redirect_uris` entry uses `http` outside the allowed hosts or contains credentials, matching `redirect_uris`. Clients that match on the old error code need to check for the new one.

## 1.7.20

### Patch Changes

- [#11904](https://github.com/better-auth/better-auth/pull/11904) [`a3f50d0`](https://github.com/better-auth/better-auth/commit/a3f50d064dd3bd1ee8a83a687ea54428aaec8997) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth provider deployments served over plain HTTP on a private network, such as a LAN address, a VPN, or a private DNS name, can now accept `http` redirect URIs through the new `allowInsecureRedirectUri` option. Return `true` from it for origins you control. The same option lets web clients use `localhost` callbacks during development. Without the option, redirect URI validation is unchanged.

  If your issuer (`baseURL`, or `jwt.issuer` when set) uses `http` on a non-loopback host, discovery and the `iss` authorization response parameter now report it as configured instead of rewriting it to `https`. They now match the issuer in issued tokens, so OpenID Connect sign-ins no longer fail on the mismatch. If a proxy terminates TLS in front of Better Auth, set `baseURL` to the public `https` URL.

  When an authorization request uses a registered `http` redirect URI that the HTTPS policy rejects, the error now appears on the server error page instead of being redirected to that URI.

  Client registration and updates now reject post-logout redirect URIs that contain credentials, such as `https://user:pass@example.com/logged-out`, matching the existing rule for redirect URIs.

- [#12237](https://github.com/better-auth/better-auth/pull/12237) [`dc07ae4`](https://github.com/better-auth/better-auth/commit/dc07ae4565205d27589cb285052455ede56ce3f7) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - With `allowPublicClientPrelogin` enabled, `POST /oauth2/public-client-prelogin` now returns a client only when its `client_id` matches the one in the signed `oauth_query`. Before, any valid signed query returned the public fields of any client. A request for a different client now gets a `401` with `invalid_client`. The built-in client plugin and sign-in pages that pass the `client_id` from the current authorization request are unaffected.

- [#12234](https://github.com/better-auth/better-auth/pull/12234) [`1a368a1`](https://github.com/better-auth/better-auth/commit/1a368a15350814822126ca5e4db05772784c9ed8) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Resource servers that pass `auth` to `oauthProviderResourceClient(auth)` and rely on its defaults now accept the access tokens the OAuth provider issues when `baseURL` is only an origin, such as `https://example.com`. Previously the default issuer left out the auth path (`/api/auth` by default), and when `basePath` was not set the default JWKS and introspection URLs left it out too, so valid tokens failed verification unless `issuer` and `jwksUrl` were passed explicitly. The default audience and protected resource metadata now use the same base URL. Explicitly passed options and the JWT plugin's `jwt.issuer` and `jwks.remoteUrl` still take precedence.

## 1.7.19

### Patch Changes

- [#12328](https://github.com/better-auth/better-auth/pull/12328) [`76f9d55`](https://github.com/better-auth/better-auth/commit/76f9d554b371c3c7874ccfa54af97a4d4f3db82b) Thanks [@bytaesu](https://github.com/bytaesu)! - Client `metadata` is now written to the `json` column as an object instead of a JSON string, so Postgres `jsonb` operators such as `->` and `@>` work on it with adapters that pass JSON through natively (Drizzle `pg`). Rows written as strings by earlier versions are still read.

- [#12327](https://github.com/better-auth/better-auth/pull/12327) [`b0f795a`](https://github.com/better-auth/better-auth/commit/b0f795a0bbb934b35a7f2601a8853f5a48fbe7ca) Thanks [@bytaesu](https://github.com/bytaesu)! - A client secret without the configured `prefix.clientSecret` is now rejected like any other wrong secret: `client_secret_basic` gets 401 with a `WWW-Authenticate: Basic` challenge and `client_secret_post` gets 400.

- [#12325](https://github.com/better-auth/better-auth/pull/12325) [`6080a5e`](https://github.com/better-auth/better-auth/commit/6080a5e542db35016bf8309bc89b033db823f0b3) Thanks [@bytaesu](https://github.com/bytaesu)! - Calling `auth.api.oauth2Consent({ headers, body })` from a server route no longer fails with `request not found`.

## 1.7.18

## 1.7.17

## 1.7.16

## 1.7.15

## 1.7.14

## 1.7.13

## 1.7.12

## 1.7.11

### Patch Changes

- [#11830](https://github.com/better-auth/better-auth/pull/11830) [`a1f6f0b`](https://github.com/better-auth/better-auth/commit/a1f6f0bf19ba1be85e977d891d0f0ca43723c0a3) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Apps using the CIMD plugin no longer lose an administrator's change to a discovered client when a metadata refresh is running at the same time. Before, disabling the client, setting `skipConsent` or `enableEndSession`, or assigning `client_credentials` scopes while its document was being fetched could be undone by the refresh. No action is needed.

- [#10881](https://github.com/better-auth/better-auth/pull/10881) [`37debaa`](https://github.com/better-auth/better-auth/commit/37debaa8a17d11d05f8eeabdb94877a4b1575a1d) Thanks [@sahiljagtap08](https://github.com/sahiljagtap08)! - Corrected the OpenAPI response schemas for `/oauth2/consent` and `/oauth2/continue` to describe `{ redirect: true, url: string }`, so generated clients no longer expect a nonexistent `redirect_uri` field. Runtime responses are unchanged.

## 1.7.10

### Patch Changes

- [#11786](https://github.com/better-auth/better-auth/pull/11786) [`cdd491b`](https://github.com/better-auth/better-auth/commit/cdd491b9d023f57f511d2905e0dcf55f565666d6) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - DPoP proofs are accepted again for two setups that broke in v1.7.9:
  - Plugin endpoints with route params, such as `/extension/:tenant/token`, that issue tokens with a DPoP proof. A valid proof for `/extension/acme/token` was rejected with `invalid_dpop_proof`, because the expected `htu` contained the literal `:tenant`.
  - Token and UserInfo requests to a URL with a trailing slash, such as `/api/auth/oauth2/token/`, when `advanced.skipTrailingSlashes` is on. The proof was rejected because the expected `htu` dropped the slash.

  The expected `htu` still takes its origin and base path from `baseURL`, so keep `baseURL` set to the public URL clients call. Other setups are unaffected.

- [#11815](https://github.com/better-auth/better-auth/pull/11815) [`44f14bb`](https://github.com/better-auth/better-auth/commit/44f14bbf82be7352bdafbd78ebdcfa90850eaab0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Device-code clients that request `offline_access` and poll the token endpoint for only some of the RFC 8707 resources the user approved can now refresh for any approved resource. Previously, a refresh for an approved resource left out of the poll failed with `invalid_target`. Device codes polled without `resource`, or for every approved resource, are unaffected.

- [#11695](https://github.com/better-auth/better-auth/pull/11695) [`fe550a9`](https://github.com/better-auth/better-auth/commit/fe550a9c57fa0454c6234cd9e46af4ed9eef9201) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Confidential `private_key_jwt` clients that register inline `jwks` can now replace their own signing keys without a user session. Until now those keys were fixed at registration. The feature is off by default; set `allowClientKeyRotation: true` to enable it. No database migration is needed, but the provider refuses to start with it enabled on the memory adapter or with `advanced.database.generateId: "serial"`, because neither enforces single-use client assertions.

  The client calls `POST /oauth2/client/rotate-keys` with its complete new `jwks` and a client assertion signed by one of its current keys, whose `aud` includes the rotation endpoint's URL. An assertion addressed only to the token endpoint or the issuer is rejected. Keys left out of the new set stop working at once, so roll a key in two steps: send the old and new keys together, then drop the old key once every instance signs with the new one.

- [#11801](https://github.com/better-auth/better-auth/pull/11801) [`99cdfe7`](https://github.com/better-auth/better-auth/commit/99cdfe7c2e6bb3b8556b1ea8c3a336369cba6976) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If `postLogin.consentReferenceId` returns no reference for some authorizations (for example, it returns an organization ID only for organization scopes), consent is now kept separate per reference. Approving consent without a reference no longer overwrites the consent stored for an organization, and an authorization without a reference no longer skips the consent prompt because the user consented under an organization. Previously, approving `read write` without a reference could replace an organization's stored `read` consent, so later authorizations for that organization were granted `write` without asking. For new authorizations, an empty string is treated the same as no reference, including the `referenceId` passed to token claim callbacks.

  Users may see the consent prompt once for authorizations that were previously approved through another reference's consent. Until they do, silent (`prompt=none`) authorizations in these setups return `consent_required`. Consent overwritten before this release is not repaired; users can review or revoke it through the consent management endpoints. Setups that never configured `consentReferenceId`, or that always return a reference, are unaffected.

- [#11797](https://github.com/better-auth/better-auth/pull/11797) [`906c32f`](https://github.com/better-auth/better-auth/commit/906c32f4b595c01f14917f753a79b77a068f36f0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you enable dynamic client registration, Claude's MCP connector can now register. It requests `urn:ietf:params:oauth:grant-type:jwt-bearer` along with `authorization_code` and `refresh_token`, and Better Auth rejected the whole registration with `invalid_client_metadata` because one grant was unsupported. Dynamic registration now keeps the requested grants the server supports and lists them in the registration response. A request that shares no grant with the server is still rejected. Clients created with `createOAuthClient` or `adminCreateOAuthClient` still reject unsupported grants.

- [#11798](https://github.com/better-auth/better-auth/pull/11798) [`2fa7e2f`](https://github.com/better-auth/better-auth/commit/2fa7e2f8bb603c1013855d43888ec54f6a442ba4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - With `clientRegistrationDefaultApplicationType: "infer"`, clients that register an `http` callback on `localhost`, `127.0.0.1`, or `[::1]` without `application_type` now register as `native`. This includes older Claude Code releases, which register `http://127.0.0.1:<port>/callback`. Current Claude Code releases send `application_type: "native"` and were not affected. Before, `"infer"` chose `native` only for callbacks whose scheme is not `http` or `https`, so these registrations were treated as `web` and rejected with `invalid_redirect_uri`. The `"web"` default and the `"native"` setting are unchanged, and an `application_type` the client sends is never overridden.

- [#11176](https://github.com/better-auth/better-auth/pull/11176) [`8f3da46`](https://github.com/better-auth/better-auth/commit/8f3da46ae5b1fe577b38bd7952af1116af3087ff) Thanks [@Bekacru](https://github.com/Bekacru)! - The token endpoint now returns `invalid_client` instead of `invalid_grant` when a request names a `client_id` that is not registered, for the `authorization_code`, `refresh_token`, and device code grants. MCP clients whose registration was deleted, for example by a database reset or an upgrade that dropped OAuth tables, now register again and prompt the user to sign in. Before, they kept the deleted `client_id` and stayed signed out until the user cleared their saved credentials by hand. A registered client that sends wrong credentials also gets `invalid_client` now, even when its code or refresh token is also invalid.

- [#11596](https://github.com/better-auth/better-auth/pull/11596) [`963b7f9`](https://github.com/better-auth/better-auth/commit/963b7f9417d676725215ce97e9910370f18d5477) Thanks [@mahoor](https://github.com/mahoor)! - `/oauth2/userinfo`, `/oauth2/introspect` and `/oauth2/revoke` now answer a JWT that fails verification the way they answer any unknown token. Before, they returned an empty 500. This covers an `alg: none` token, a tampered signature, an unknown `kid` and a wrong issuer: userinfo returns 401 `invalid_token` with a `WWW-Authenticate` challenge, introspection returns `{ "active": false }`, and revocation returns its unknown-token error. Valid JWT and opaque access tokens are unaffected, including JWT-shaped tokens issued by `generateOpaqueAccessToken`.

  If you set `disableJwtPlugin: true`, a JWT-shaped token that is not a stored access token, such as an ID token, now gets the same unknown-token response instead of a 500.

  A key set the server cannot use, such as one where two keys share a `kid`, still returns 500.

- [#11781](https://github.com/better-auth/better-auth/pull/11781) [`e34b828`](https://github.com/better-auth/better-auth/commit/e34b8282747b3b0148b011be4c2f8b07364788a7) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you configure `cachedTrustedClients`, attempts to update, delete, or rotate the secret of one of those clients through the client management endpoints now fail with HTTP 400 instead of 500. The response body is unchanged (`error: "invalid_client"`), so only code that branches on the status code is affected. A 500 previously made a deliberate refusal look like a server failure.

- [#11799](https://github.com/better-auth/better-auth/pull/11799) [`f42c0c2`](https://github.com/better-auth/better-auth/commit/f42c0c220d42fbfcb672c492e5ef1d2b29da3d2f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Requests that name a `client_id` the server does not know now fail with `error_description` set to `client not found`. Before, `/oauth2/authorize` said `client_id is required`, which read as a missing parameter, `/oauth2/token`, `/oauth2/revoke`, and `/oauth2/introspect` said `missing client`, and requests that authenticate with a `private_key_jwt` client assertion said `unknown client`. You would see this, for example, when an MCP client kept a registration the server had deleted. The `invalid_client` error code is unchanged.

- [#11724](https://github.com/better-auth/better-auth/pull/11724) [`4d7da0b`](https://github.com/better-auth/better-auth/commit/4d7da0bef84d78e39e855efabbe913067225ce8f) Thanks [@drewsephski](https://github.com/drewsephski)! - Clients exchanging an authorization code with PKCE now get the token errors RFC 7636 and RFC 6749 specify. A `code_verifier` that does not match the authorization request's `code_challenge` returns HTTP 400 `invalid_grant`; it previously returned HTTP 401 `invalid_request`. For clients where PKCE is optional, a missing or unexpected `code_verifier` still returns `invalid_request`, now with HTTP 400 instead of 401. No request that failed before now succeeds.

## 1.7.9

### Patch Changes

- [#10799](https://github.com/better-auth/better-auth/pull/10799) [`54a0994`](https://github.com/better-auth/better-auth/commit/54a09948e8a98f9166b650f791b083818c3dab27) Thanks [@bytaesu](https://github.com/bytaesu)! - DPoP token and UserInfo requests now succeed when the server sees a different request URL than the one the client called. This affects deployments behind a proxy that rewrites the host or path, and the Next.js dev server, which reports every request as `localhost`. Before, a client that built the proof's `htu` from the public endpoint URL got `invalid_dpop_proof` for every grant that accepts DPoP.

  The expected `htu` is now the public endpoint URL built from `baseURL`, such as `https://auth.example.com/api/auth/oauth2/token`, or the URL of a plugin endpoint that issues tokens. Behind a proxy, set `baseURL` to the public URL clients call, not the internal one. A client that sends proofs to a host other than `baseURL` must build `htu` from the public URL instead. Deployments where the request URL already matches `baseURL` are unaffected.

- [#11185](https://github.com/better-auth/better-auth/pull/11185) [`0a1a87e`](https://github.com/better-auth/better-auth/commit/0a1a87e388c0b50c8d18f3c411c6963c205b11f1) Thanks [@johanneskares](https://github.com/johanneskares)! - If you use `postLogin` with the documented organization selector, users who belong to more than one organization can now finish authorization. Since v1.6.16, selecting an organization and calling `oauth2.continue({ postLogin: true })` sent these users back to the selection page every time.

  `postLogin.shouldRedirect` now receives `isContinuation`, which is `true` when the user returns from your post login page. To stop the loop, update your callback to match the [Post Login Screen example](https://www.better-auth.com/docs/plugins/oauth-provider/sign-in-flow#post-login-screen): on a new authorization, ask users with several organizations to choose; on continuation, return `false` once the session's active organization is one the user belongs to. Callbacks that do not read `isContinuation` behave as before.

## 1.7.8

### Patch Changes

- [#11512](https://github.com/better-auth/better-auth/pull/11512) [`4175b34`](https://github.com/better-auth/better-auth/commit/4175b34a8f70d5abb542ac7fc205dc42f564c03a) Thanks [@bytaesu](https://github.com/bytaesu)! - Align the installed `@better-auth/utils` version with `better-call` while accepting `^0.4.2 || ^0.5.0` across official package peers.

- [#11625](https://github.com/better-auth/better-auth/pull/11625) [`369176e`](https://github.com/better-auth/better-auth/commit/369176e7f6201b4170269991bd3a14d3722eda41) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Fixed single-use checks for apps that set `advanced.database.generateId: "uuid"`. Default id generation is unaffected, and no migration is needed.
  - On SQLite and MySQL, SAML sign-in, DPoP-bound requests checked against the database replay store, `private_key_jwt` client authentication, and magic link or email OTP sign-ins that adopt an unverified account failed with a `NOT NULL` error on the `id` column. They now work. SIWE sign-in ignored the `email` field and used the wallet-derived address; it now uses the supplied email when no other account has it.
  - On Postgres and MongoDB, a reused SAML assertion, DPoP proof, or client assertion was accepted. Each one is now accepted only once.

  With `generateId: "serial"`, behavior is unchanged: these checks need string ids, and Better Auth now logs a warning the first time one of these flows runs.

- [#10956](https://github.com/better-auth/better-auth/pull/10956) [`6214610`](https://github.com/better-auth/better-auth/commit/62146108c70bbba57aab034bc79f98f016147e78) Thanks [@disbell](https://github.com/disbell)! - Native OAuth clients and Client ID Metadata Documents can now use custom-scheme redirect URIs with a host and a path, such as Cursor's `cursor://anysphere.cursor-mcp/oauth/callback`. Previously, only the authority-free reverse-domain form, such as `com.example.app:/callback`, was accepted, and these registrations failed with `invalid_redirect_uri`.

  Cursor also omits `application_type` when it registers, so the `web` default still rejects it. To accept Cursor, set the new `clientRegistrationDefaultApplicationType` option to `"infer"`. A dynamic registration that omits `application_type` then becomes `native` when any of its redirect URIs uses a custom scheme, and every redirect URI must pass the native rules. Setting `"native"` treats every registration that omits the field as `native`. The default remains `"web"`, and an `application_type` the client sends is never overridden.

  Pairwise clients (`subject_type: "pairwise"`) cannot use these host-bearing custom-scheme redirect URIs. Web clients are unaffected: they still accept only `https` redirect URIs on non-loopback hosts.

- [#11658](https://github.com/better-auth/better-auth/pull/11658) [`847acd0`](https://github.com/better-auth/better-auth/commit/847acd02bb2d6d17e757ab2b44a837fa0c3ba669) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you configure `clientPrivileges`, the callback now receives `clientId` when a user reads, updates, deletes, rotates the secret of, or configures scopes on an existing client. You can use it to allow or deny actions per client among users who share a `clientReference`. Before, the callback could not tell which client the request targeted. `clientId` is absent for creating and listing clients, and the callback still cannot grant access to a client owned by someone else, apart from the existing scope-only updates through `adminUpdateOAuthClient`. Existing callbacks keep working unchanged.

- [#10266](https://github.com/better-auth/better-auth/pull/10266) [`c68b2cd`](https://github.com/better-auth/better-auth/commit/c68b2cd8a5a03012ea77071ce74a7708210ea5a9) Thanks [@shiminshen](https://github.com/shiminshen)! - Projects that enable `exactOptionalPropertyTypes` can use the `oauthProvider()` and `mcp()` plugins again. Since 1.7.0, adding either plugin to `betterAuth()` failed to type-check with a TS2322 error.

- [#11654](https://github.com/better-auth/better-auth/pull/11654) [`1a9be41`](https://github.com/better-auth/better-auth/commit/1a9be41d184ee2fcbc7f39b1ef1ab5cb492f7147) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Authorized client owners can pause and resume an OAuth client by updating its `disabled` field through `adminUpdateOAuthClient`. A disabled client cannot obtain new tokens, and token introspection reports its existing tokens as inactive.

- [#11655](https://github.com/better-auth/better-auth/pull/11655) [`38f3bb3`](https://github.com/better-auth/better-auth/commit/38f3bb34af7de8b17078a5d4e26bf2f430337b58) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - If you register OAuth clients from your server with `adminCreateOAuthClient`, you can now pass `resources` to link the new client to protected resources in the same call. Previously you created the client first and then called `adminLinkClientResource` for each resource. When `resourcePrivileges` is configured, it is called with the `link` action for each requested resource, and a missing or disabled resource rejects the registration with `invalid_target`. Dynamic client registration and `adminLinkClientResource` are unchanged.

- [#11655](https://github.com/better-auth/better-auth/pull/11655) [`38f3bb3`](https://github.com/better-auth/better-auth/commit/38f3bb34af7de8b17078a5d4e26bf2f430337b58) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Resource identifiers created with `adminCreateOAuthResource` or listed in the `resources` option now follow the same rules as the `resource` parameter in token and registration requests. An identifier with an empty fragment (`https://api.example.com/#`) or a `javascript:`, `data:`, or `vbscript:` scheme is rejected, and startup seeding skips it with a warning. Token requests already rejected these identifiers, so no working resource is affected. Setups with a custom `identifierValidator` are unaffected.

- [#11726](https://github.com/better-auth/better-auth/pull/11726) [`aaf0d7d`](https://github.com/better-auth/better-auth/commit/aaf0d7da3e854ab6e19c184b682308d4f024e4f0) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Apps that configure protected resources, through `resources` in `oauthProvider()` or `resource` in `mcp()`, keep working when the resource table cannot be written at startup. Since 1.7.0, a database that was briefly unreachable, a table that was not migrated yet, or two instances starting at the same time made every auth route fail until the process restarted, and `auth generate` failed for Drizzle projects. The auth instance now starts, logs the error through your configured `logger`, and writes the resources on the first request that needs one.

  With Prisma on PostgreSQL, CockroachDB, or MongoDB, a resource without `allowedScopes`, including the one `mcp()` adds, still cannot be stored. The app now starts, but requests that use any configured resource fail until you declare `allowedScopes` for that resource.

## 1.7.7

### Patch Changes

- [#8686](https://github.com/better-auth/better-auth/pull/8686) [`683ac1d`](https://github.com/better-auth/better-auth/commit/683ac1ddc31f1007171b045230827edb08b99f91) Thanks [@lennondotw](https://github.com/lennondotw)! - Add an optional `validateRedirectUri` callback for trusted deployments with dynamic OAuth redirect URIs. Existing configurations keep their registered URI validation behavior.

- [#11402](https://github.com/better-auth/better-auth/pull/11402) [`b26057e`](https://github.com/better-auth/better-auth/commit/b26057e23a3c4fc8c97c346857751564d57324c6) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Export `verifyOAuthQueryParams` from the package root, so an application that renders its own consent page can verify the `sig`/`exp` this plugin's `signParams` puts on the authorization query before it renders anything.

## 1.7.6

## 1.7.5

## 1.7.4

## 1.7.3

### Patch Changes

- [#11090](https://github.com/better-auth/better-auth/pull/11090) [`4d09d50`](https://github.com/better-auth/better-auth/commit/4d09d502254f1bfe65dafc8d813d803225429c4a) Thanks [@Salman-Arshad](https://github.com/Salman-Arshad)! - Allow native OAuth clients with `localhost` loopback redirect URIs to use ephemeral callback ports, and ensure loopback port variance changes only the port.

## 1.7.2

### Patch Changes

- [#11010](https://github.com/better-auth/better-auth/pull/11010) [`bb8d7c4`](https://github.com/better-auth/better-auth/commit/bb8d7c4541992baedd53325761e19a919a805fc7) Thanks [@bytaesu](https://github.com/bytaesu)! - Client ID Metadata Document clients that declare a grant the server does not offer (such as Claude's enterprise `jwt-bearer` grant) can now register. Only documents sharing no grant with the server are refused.

- [#10979](https://github.com/better-auth/better-auth/pull/10979) [`fced1a5`](https://github.com/better-auth/better-auth/commit/fced1a5d360c14e6358f88dedc9014ff862873f1) Thanks [@bytaesu](https://github.com/bytaesu)! - Allow relative callback and redirect URLs to use standard path, query, and fragment syntax while preserving open-redirect protections.

## 1.7.1

## 1.7.0

### Minor Changes

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth clients now store `applicationType` and expose it as `application_type` in OAuth metadata. `tokenEndpointAuthMethod` alone determines authentication: `"none"` is public, and every other method is confidential. The legacy `type` and `public` fields are removed.

  `OAuthClient` no longer has a catch-all string index. Model custom wire extensions explicitly with a named intersection such as `OAuthClient & YourExtensionMetadata`; legacy `type` and `public` fields no longer type-check as unknown baggage.
  - Dynamic, administrative, and user-managed registrations default an omitted `application_type` to `web`. Client ID Metadata Documents preserve an omitted value as `null`.
  - Web redirects require HTTPS on a non-loopback host. Native redirects accept claimed HTTPS URLs, exact HTTP loopback hosts, or reverse-domain private-use schemes.
  - Registration resource options control resource links. `mcp()` contributes its protected resource by default, so standards-based clients no longer need a `resources` extension.
  - `mcp()` no longer enables unauthenticated Dynamic Client Registration. Compose `mcp()` with `cimd()` for Client ID Metadata Documents, or enable both DCR flags explicitly.

  This release requires a database migration. Add `applicationType` and nullable `clientDiscoveryId`; map old `web` and `native` values directly, map `user-agent-based` to `NULL` for manual reclassification, and never derive it from `public`. Set `clientDiscoveryId` only from known discovery provenance, never by inspecting an HTTPS client ID. Deduplicate existing `(clientId, resourceId)` links before adding the new compound unique index, then drop the legacy columns. Deployments with custom schema mappings must apply this backfill manually.

  Machine-to-machine scope authority is now stored separately in nullable `oauthClient.clientCredentialsScopes`. Missing, `NULL`, and empty values deny `client_credentials` token issuance. Only the administrative create and update endpoints expose `client_credentials_scopes`, and assigning a non-empty value requires `clientPrivileges` to approve the new `configure-client-credentials-scopes` action. DCR, CIMD, and user-managed registration cannot assign this field; CIMD refresh preserves an existing administrator-owned value. Remove `clientCredentialGrantDefaultScopes`, backfill every existing client to `[]`, configure `[]` as the default for new rows, then explicitly assign every approved machine scope after auditing the client.

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client ID Metadata Documents now follow shared-cache freshness rules and fail closed when freshness is ambiguous. The plugin prefers `s-maxage` over `max-age` and `Expires`, honors `s-maxage=0`, conditionally revalidates with ETag or Last-Modified, and treats invalid or duplicate freshness directives as immediately stale. Concurrent refreshes converge on one client-resource link instead of failing on its unique constraint.

  Shared OAuth metadata validation now rejects a blank `client_name` without trimming a valid display name. Native private-use redirects require the RFC 8252 single-slash form, such as `com.example.app:/callback`. Native HTTP redirects accept only exact `localhost`, `127.0.0.1`, or `[::1]` hosts; other `127.0.0.0/8` addresses and localhost subdomains are rejected.

  CIMD now bounds metadata request amplification through `metadataFetchPolicy`: same-client fetches coalesce, per-client pacing and global/per-origin concurrency reject immediately, and rolling 60-second budgets cap unique-client sprays. HTTP `no-store`, `private`, and `Vary: *` behavior is unchanged and never feeds metadata or validators into the governor.

  Node.js deployments can import `fetchClientMetadataResource` from `@better-auth/cimd/node`. The transport resolves once, rejects any non-public DNS answer, pins the approved connection without using the global HTTPS pool, preserves Host and TLS certificate identity, and returns redirects and response bodies without buffering. Other runtimes remain responsible for providing an equivalent secure transport.

  Unknown draft-02 metadata members are now ignored and never persisted. Recognized secrets, privilege fields, and server controls remain fatal, while generic internal aliases and nonstandard client-credentials authority spellings are stripped.

- [#9159](https://github.com/better-auth/better-auth/pull/9159) [`cd8313b`](https://github.com/better-auth/better-auth/commit/cd8313ba003a8b3c46b11fefeae9a53305908cc3) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add `@better-auth/cimd` for [Client ID Metadata Document draft-02](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-02). An exact HTTPS metadata-document URL becomes the OAuth `client_id`, and OAuth discovery advertises support when the plugin is installed. The explicit `metadataProfile: "mcp-2026-07-28"` mode applies the draft-00 metadata requirements pinned by MCP 2026-07-28.
  - Validate the complete shared OAuth client metadata schema. Generic draft-02 clients may omit `client_name` and `redirect_uris` and may use any grant supported by the OAuth Provider; the MCP profile requires `client_id`, `client_name`, and `redirect_uris`.
  - Reject client secrets, private JWK material, back-channel logout metadata, server-owned fields, unsafe metadata URLs, non-JSON responses, oversized documents, redirects, and private or reserved network targets. Loopback Client Identifier URLs are no longer supported.
  - Validate registered, discovered, and remotely fetched client JWKS through one public-asymmetric-key boundary. RFC 7517 JWK Sets must use `{ "keys": [...] }`; replace the removed bare-array form `jwks: [key]` with `jwks: { keys: [key] }`. Empty, malformed, symmetric, private, and unsupported key sets fail before they can enter a provider-scoped cache. EC keys must use P-256, P-384, or P-521; OKP keys must use Ed25519. A declared `alg` must match the key type and curve. Existing OAuth client rows written through `oauthToSchema` are already normalized, so no database rewrite is required unless rows were written outside Better Auth.
  - Require `fetchClientMetadataResource` as the deployment-owned transport for both metadata documents and discovery-owned `jwks_uri` resources. It must resolve once, reject RFC 6890 special-use addresses, pin the approved address for the connection, and refuse redirects. `isMetadataDocumentUrlAllowed` remains available for additional application policy.
  - Cache only valid successful metadata with bounded storage, HTTP shared-cache freshness rules, ETag and Last-Modified conditional revalidation, and fail-closed refresh behavior. `Cache-Control: private` and `Vary: *` are noncacheable, and an unconditional `304` is rejected.
  - Persist `oauthClient.clientDiscoveryId` as nullable discovery provenance. Discovery IDs are globally unique, and an owned client fails closed when its matching discovery is unavailable. Only that discovery may refresh the client or provide transport for its metadata-owned resources, so managed and DCR HTTPS client IDs cannot be taken over.
  - Preserve custom model names, resource links, and administrator-controlled client flags when clients are created or refreshed. Refresh notifications now receive `previousClient`.

  OAuth Provider also exposes `clientDiscovery` for custom verified client-resolution plugins. A discovery may provide `fetchClientMetadataResource`, and its stable `id` is persisted as client provenance.

  Prerelease adopters must rename `createCimdResolver` or `cimdClientDiscovery` to `createCimdClientDiscovery`, `ClientIdMetadataDocumentResult` to `CimdMetadataValidationResult`, `ValidateCimdMetadataOptions` to `CimdMetadataValidationOptions`, `isUrlClientId` to `isCimdClientIdUrlCandidate`, and `MetadataDocumentFetch` to `ClientMetadataResourceFetch`. Rename `refreshRate` to `metadataRevalidationInterval`; there is no compatibility fallback. Numeric revalidation and `minimumFetchInterval` values are seconds.

  Lifecycle callbacks now receive named `CimdClientCreatedEvent` and `CimdClientRefreshedEvent` values. Read validated metadata from `clientMetadataDocument` instead of `metadata`, and the endpoint context from `context` instead of `ctx`. `CimdOptions` is now required because `fetchClientMetadataResource` is mandatory. Remove the prerelease `allowFetch`, `fetchMetadataDocument`, and `allowLoopback` options.

  When adopting CIMD, remove `allowUnauthenticatedClientRegistration` unless the authorization server deliberately supports Dynamic Client Registration as a separate fallback.

- [#10746](https://github.com/better-auth/better-auth/pull/10746) [`6782647`](https://github.com/better-auth/better-auth/commit/6782647d7c2d248246f9ef3980e656725c29ce64) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth device grants now use `oauthDeviceAuthorization()` alongside `oauthProvider()` or `mcp()`. This single integration replaces both the standalone `deviceCodeGrant()` plugin and the shared-grant configuration. Standalone Device Authorization no longer accepts or stores RFC 8707 resources, and `onDeviceAuthRequest` receives only `clientId` and `scope`. The OAuth integration rejects resource indicators that are not absolute, fragment-free URIs.

  The OAuth integration replaces the optional `resource` column with `oauthClientId` and `resources`. Regenerate and apply the schema when using it. Before upgrading from an earlier 1.7 prerelease, let pending OAuth device codes expire or delete them because they cannot be exchanged through the new integration.

- [#10156](https://github.com/better-auth/better-auth/pull/10156) [`e3125e8`](https://github.com/better-auth/better-auth/commit/e3125e872d40cdd6588cbcb65d8ca0d640bae15b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OIDC provider now honors the `claims.userinfo` authorization request parameter. A client can ask for individual standard claims, and the UserInfo endpoint returns the ones it can supply in addition to the scope-granted claims. The requested claims become part of the user's consent, and `claims_parameter_supported` is advertised in discovery.

  Authorization requests that use the `claims` parameter without requesting the `openid` scope are rejected.

  A claim requested through `claims.userinfo` is honored for opaque access tokens. With a JWT access token, UserInfo returns only the claims the granted scopes cover, so request the backing scope when a client needs a specific claim.

  This adds a `requestedUserInfoClaims` column to the OAuth access-token, refresh-token, and consent tables. Run your database migrations after upgrading.

- [#10146](https://github.com/better-auth/better-auth/pull/10146) [`a8200b2`](https://github.com/better-auth/better-auth/commit/a8200b297c4092cb51397a9285ef4d1f024dea75) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider now lets servers set `clientRegistrationRequirePKCE: false` to allow confidential clients created through Dynamic Client Registration to complete authorization-code flows without PKCE. Public clients and authorization requests with `offline_access` still require PKCE.

- [#9277](https://github.com/better-auth/better-auth/pull/9277) [`5c6de4e`](https://github.com/better-auth/better-auth/commit/5c6de4ed265e7aa30e7e42a0e493386cf3ad6c96) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider endpoints now return standard OAuth `{ error, error_description }` responses for malformed requests. Token requests distinguish missing input (`invalid_request`), failed client authentication (`invalid_client`), and invalid or mismatched grants (`invalid_grant`). Failed HTTP Basic authentication also returns `401` with a `WWW-Authenticate` challenge.

  Authorization errors redirect to a registered client's trusted redirect URI with `state` and `iss`. The response uses the URL fragment for implicit `token` and `id_token` responses unless the client explicitly requests query mode. Requests without a trusted redirect URI continue to use the server error page.

  Token, introspection, and revocation requests now treat empty credential values as omitted, reject repeated non-empty client credentials, and require confidential clients to use their registered `token_endpoint_auth_method`. Introspection and revocation requests also ignore unrecognized `token_type_hint` values instead of rejecting the request.

- [#9836](https://github.com/better-auth/better-auth/pull/9836) [`b4b0867`](https://github.com/better-auth/better-auth/commit/b4b086722c2da179f885ad2680e10ed3410ad849) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Bind OAuth 2.0 resource indicators (RFC 8707) to the authorization grant. The requested `resource` values were previously read from the token request and checked only against the server-wide `validAudiences` allowlist. A client could therefore obtain an access token for any allow-listed resource, regardless of what the authorization covered. The provider now captures `resource` at `/authorize`, records it on the grant, and lets the token and refresh endpoints narrow it without widening it. Refresh tokens retain the resources of the original grant (RFC 8707 §2.2), and `/oauth2/introspect` reports the token's `aud`.

  Breaking change: when the authorization includes a `resource`, the token and refresh requests may only narrow it. A request for a resource the authorization did not cover returns `invalid_target`. The `customAccessTokenClaims` callback now receives a `resources` array in place of the `resource` string.

  Migration: run the schema migration (`npx auth migrate`, or `npx auth generate` if you manage the schema yourself) to add the new resource columns.

- [#9069](https://github.com/better-auth/better-auth/pull/9069) [`c7d2253`](https://github.com/better-auth/better-auth/commit/c7d22539ec4f7322d9625ae2953d397c3863d097) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Rewrite the generic OAuth plugin as a first-class social provider with OAuth 2.1 security defaults. Providers now use `signIn.social` + `callback/:id` instead of dedicated plugin endpoints, with PKCE required by default (OAuth 2.1), RFC 9207 issuer validation, OIDC auto-discovery with `openid` scope injection, and typed provider IDs.

  **Breaking changes:**
  - `signIn.oauth2({ providerId })` replaced by `signIn.social({ provider })`
  - `oauth2.link()` replaced by `linkSocial()`
  - Callback URL changed from `/api/auth/oauth2/callback/:id` to `/api/auth/callback/:id`
  - `genericOAuthClient()` removed; generic OAuth providers now use the standard social client APIs
  - `pkce` defaults to `true` (was `false`); set `pkce: false` for providers that reject PKCE
  - `authorizationUrlParams` and `tokenUrlParams` only accept `Record<string, string>`
  - `issuer` and `requireIssuerValidation` config fields removed; issuer validation is automatic via OIDC discovery
  - `mapProfileToUser` profile typed as `OAuth2UserInfo & Record<string, unknown>`

- [#10140](https://github.com/better-auth/better-auth/pull/10140) [`335cda7`](https://github.com/better-auth/better-auth/commit/335cda702ef8e2aecad4b26a427f16953e3aabd2) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `customIdTokenClaims`, extension ID-token claims, and per-issuance `idTokenClaims` can no longer set OIDC/JWT protocol claims such as issuer, subject, audience, token lifetime, nonce, session or hash binding, `auth_time`, `acr`, `amr`, or `azp`. Namespaced custom claims still appear in ID tokens.

- [#10790](https://github.com/better-auth/better-auth/pull/10790) [`a966815`](https://github.com/better-auth/better-auth/commit/a966815b134cbfda0565724cd533f584347443cf) Thanks [@bytaesu](https://github.com/bytaesu)! - ID tokens now use `acr: "0"`, indicating that authentication did not meet ISO/IEC 29115 level 1, and OpenID discovery advertises only `"0"`. Because `acr_values` is voluntary, requests for other classes continue instead of failing. Essential `claims.id_token.acr` requests in OpenID Connect flows still fail when their required `value` or `values` cannot be met.

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - MCP clients that hit a scope wall now learn exactly which scopes to ask for. Missing protected scopes produce a `403` with an RFC 6750 `insufficient_scope` `WWW-Authenticate` challenge that names every missing scope. Clients can union those scopes into one authorization request instead of opening one browser redirect per scope.
  - Configure protected scopes with `requiredScopes` through `RequireMcpAuthOptions` or the matching `createMcpProtectedRequestHandler` verifier option. Exact membership remains the default; `isScopeSatisfied` can define hierarchical policies.
  - Use `createInsufficientScopeError` when an operation determines its required scopes dynamically. `createResourceServerChallenge` converts that signal and recognized token failures into safe RFC 6750 challenges.
  - Use `challengeScopes` only as the unauthenticated challenge hint.

  Handler-produced responses, ordinary permission denials, configuration failures, and unrelated thrown values keep their original status and identity.

- [#9992](https://github.com/better-auth/better-auth/pull/9992) [`e53582c`](https://github.com/better-auth/better-auth/commit/e53582ce55a0ddbca62f52efeb3459523816f222) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The MCP plugin moves out of `better-auth` into its own package, `@better-auth/mcp`, built on `@better-auth/oauth-provider`. Import the authorization plugin and protected-request helpers from the package root. The in-core MCP client (`createMcpAuthClient` and its adapters) is removed; MCP protocol and transport clients come from the official version 2 `@modelcontextprotocol/client` and `@modelcontextprotocol/server` packages. The OAuth endpoints move from `/mcp/*` to `/oauth2/*`, with discovery at `/.well-known/oauth-authorization-server` and protected resource metadata at `/.well-known/oauth-protected-resource`. Discovery-based MCP clients pick up the new locations on their own.

  The shared-auth route helper is renamed from `withMcpAuth` to `requireMcpAuth`. The standalone protected-resource factory is renamed from `mcpHandler` to `createMcpProtectedRequestHandler`; pass one flat `McpProtectedRequestHandlerOptions` object with `issuer`, a single `audience`, optional `jwtVerifyOptions`, token-verification fields, and challenge fields. Its callback receives `accessTokenClaims`. `requireMcpAuth` verifies the access token against the published JWKS, validates DPoP proofs for DPoP-bound tokens, and passes the verified access-token claims to your handler.

  `createInsufficientScopeError` now validates a custom description against the RFC 6750 `error_description` character set when the error is constructed. Invalid descriptions throw `TypeError("invalid error_description")` before an error can reach resource-challenge serialization.

  MCP 2026-07-28 uses a stateless request and response transport. Serve MCP routes with version 2 of `@modelcontextprotocol/server`, configure `createMcpHandler` with `legacy: "reject"`, wrap it with `requireMcpAuth`, and export only `POST`. Remove MCP-route `GET` and `DELETE` exports and session-store options such as `redisUrl`. OAuth clients, consent, authorization codes, refresh tokens, and security records remain durable authorization state.

  To migrate, install `@better-auth/mcp`, `@better-auth/cimd`, and the official version 2 MCP client or server package needed by your application; add the `jwt()` plugin, which is now required for token signing; and move options that were nested under `oidcConfig` to flat options on `mcp({ ... })`. The database models change: `oauthApplication` becomes `oauthClient`, with new `oauthRefreshToken` and `oauthClientAssertion` tables. Regenerate or migrate your schema with `npx auth migrate` or `npx auth generate`.

- [#10045](https://github.com/better-auth/better-auth/pull/10045) [`2fd3d58`](https://github.com/better-auth/better-auth/commit/2fd3d5850006d164317d4f53a81ac95f2d1f549a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/introspect` now returns the same claims for opaque and JWT access tokens, and lets a resource server introspect a token meant for it.

  Introspecting an opaque token now returns the claims a JWT would carry for the same grant: your `customAccessTokenClaims` and any per-resource `customClaims`. Opaque tokens used to return a smaller set. The server owns the reserved claim names (`iss`, `sub`, `aud`, `scope`, `auth_time`, and similar); if a `customAccessTokenClaims` callback returns one, it is now dropped instead of overwriting the server's value.

  An opaque token's claims are recomputed on every introspection, so the response shows current state. Deleting its resource now makes it report `{ active: false }`, the same as a JWT. Disabling a resource keeps existing tokens valid until they expire. A JWT, by contrast, always reflects what was signed when it was issued.

  A resource server can now introspect a token issued to a different client. This is the usual setup: a frontend holds the token and a separate API validates it. The API must be registered as a resource and linked to the client. Any other authenticated client still gets `{ active: false }`, and a refresh token can only be introspected by the client that requested it.

- [#10039](https://github.com/better-auth/better-auth/pull/10039) [`aedcb97`](https://github.com/better-auth/better-auth/commit/aedcb974f055c3514fe0464dc53d71d45a8a1725) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider)!: DPoP-bound access tokens (RFC 9449)

  OAuth provider integrations can issue and verify DPoP sender-constrained tokens. Clients request them with `dpop_bound_access_tokens` at registration, `dpop_jkt` on the authorization request, or by targeting a resource configured with `dpopBoundAccessTokensRequired`. Issued tokens carry `cnf.jkt`, return `token_type: "DPoP"`, and stay bound through refresh-token rotation, introspection, and userinfo.

  Resource servers verify DPoP requests with `verifyAccessTokenRequest`, which checks the `Authorization: DPoP` scheme, the proof, the request target, the access-token hash, and proof replay. The MCP package advertises DPoP in protected resource metadata and verifies DPoP-bound requests. Proof replay is rejected through the database-backed verification store, so anti-replay holds across instances. `verifyAccessTokenRequest` and `requireMcpAuth` use that store by default; build one with `createDpopReplayStore(internalAdapter)` or pass a custom `dpop.replayStore`. This needs database-backed verification storage: a secondary-storage-only deployment rejects DPoP requests rather than skipping replay protection.

  Breaking: the raw-token verifier `verifyAccessToken` is renamed to `verifyBearerToken`, both in `better-auth/oauth2` and as the `oauthProviderResourceClient` action, and it rejects DPoP-bound tokens. Use `verifyAccessTokenRequest` on any endpoint that may receive them. The resource-request input type is renamed from `AccessTokenRequestInput` to `ResourceRequestInput`, and the DPoP algorithm option is `signingAlgorithms` everywhere.

  Run a schema migration for the DPoP token-binding fields: the `confirmation` column on the access-token and refresh-token tables. DPoP-bound clients also gain `dpopBoundAccessTokens` and resources `dpopBoundAccessTokensRequired`. No dedicated replay table is added; proof replay reuses the verification store.

- [#9079](https://github.com/better-auth/better-auth/pull/9079) [`6f2948e`](https://github.com/better-auth/better-auth/commit/6f2948e87bb5fa14bd2174a91f7143e1eced1b87) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider): compute `at_hash` in ID tokens per OIDC Core §3.1.3.6

  ID tokens issued alongside an access token now include the `at_hash` claim, which cryptographically binds the two tokens to prevent token substitution attacks. The hash algorithm is selected based on the actual signing key's algorithm (EdDSA/Ed25519 uses SHA-512, RS/ES/PS384 uses SHA-384, RS/ES/PS512 uses SHA-512, all others use SHA-256).

  A new `resolveSigningKey()` export is available from `better-auth/plugins` to resolve the current JWKS signing key (including its algorithm). When using a custom `jwt.sign` callback, the signed ID token's header is validated against the declared algorithm to prevent `at_hash` mismatches.

- [#9304](https://github.com/better-auth/better-auth/pull/9304) [`e0d2b9e`](https://github.com/better-auth/better-auth/commit/e0d2b9eb9b4a515e1b73be71e1e3681faaa9b55f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Propagate sign-out to every connected app and cut off API access immediately, via OIDC Back-Channel Logout 1.0.

  When a user's session ends at the OP (sign-out, `/oauth2/end-session`, admin revoke, ban), `@better-auth/oauth-provider` now notifies every Relying Party that holds tokens for that session. The user's API access is cut off right away, instead of access tokens staying usable until their own TTL. Each client opts in by registering a `backchannel_logout_uri` (and optionally `backchannel_logout_session_required`) via DCR or the admin client-create endpoint. The provider signs a `logout+jwt` Logout Token per client and POSTs it to that client in parallel, with a short per-RP timeout.

  **Breaking change.** Introspection of an opaque or JWT access token whose bound session has ended now returns `{ active: false }`, and `/oauth2/userinfo` rejects it with `invalid_token`. Previously the token stayed active until its own TTL. If you relied on access tokens outliving the user's session, that no longer holds.

  Refresh tokens without `offline_access` are revoked on session end; `offline_access` refresh tokens are preserved so long-lived API access can survive the browser session (OIDC Back-Channel Logout 1.0 §2.7). Access-token invalidation on session end is an additional OP hardening choice beyond §2.7, enforced by session liveness, so it holds even when the JWT plugin is disabled.

  Delivery runs through the host's background task handler when one is configured (Vercel `waitUntil`, Cloudflare `ctx.waitUntil`); without a handler it completes inline so notifications are not lost on request teardown. Configure `advanced.backgroundTasks.handler` on serverless runtimes to keep sign-out fast.

  Discovery at `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server` advertises `backchannel_logout_supported: true` and `backchannel_logout_session_supported: true` when the JWT plugin is enabled. Every registered `backchannel_logout_uri` must be a credential-free public HTTPS URL without a fragment; loopback HTTP is rejected for both public and confidential clients. CIMD documents cannot register back-channel logout metadata. The SSRF host guard, which blocks private, reserved, tunneled, and cloud-metadata hosts, also covers a `private_key_jwt` client's `jwks_uri`.

  Schema changes on `@better-auth/oauth-provider`:
  - `oauthClient.backchannelLogoutUri: string | null`
  - `oauthClient.backchannelLogoutSessionRequired: boolean`
  - `oauthAccessToken.revoked: Date | null`

  `better-auth`'s `signJWT` gains an optional `header` argument, forwarded to custom remote signers. JWT profiles that need an explicit media type, such as `typ: "logout+jwt"`, can now set it without reaching for the low-level signing primitives.

- [#10135](https://github.com/better-auth/better-auth/pull/10135) [`f68044d`](https://github.com/better-auth/better-auth/commit/f68044dcfbd9fb83763249ed9509cfacbcce47be) Thanks [@brentmitchell25](https://github.com/brentmitchell25)! - Registered OAuth clients can now use the RFC 8628 device flow to obtain OAuth access tokens. Add `oauthDeviceAuthorization()` alongside `oauthProvider()` or `mcp()`, request a code at `/device/code`, and exchange it at `/oauth2/token` after the user approves it. OAuth and OpenID discovery advertise the `device_authorization_endpoint`.

  Device authorization requests can bind RFC 8707 resource indicators. `GET /device` returns the requested client, scopes, and resources to the authenticated user who owns the request. Token requests can reuse or narrow the approved resources, but cannot add new ones. Existing first-party device clients continue to receive Better Auth session tokens from `/device/token`.

  Enabling `oauthDeviceAuthorization()` adds nullable `oauthClientId` and `resources` fields to `deviceCode`. Regenerate and apply the database schema after adding the integration.

  Confidential clients authenticate at `/device/code` with their registered method, while public clients send `client_id`. Empty `client_id`, `scope`, `user_id`, and authentication values are treated as omitted; multiple non-empty values for any of these parameters return `invalid_request`, while multiple `resource` values remain supported. Unknown OAuth client IDs enter the standalone device flow only when `oauthDeviceAuthorization({ validateClient })` accepts them.

- [#10030](https://github.com/better-auth/better-auth/pull/10030) [`050ef2d`](https://github.com/better-auth/better-auth/commit/050ef2dfcf22429135b49804de195f945f59f3c1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add an OAuth Provider extension surface so companion plugins can register token grants, assertion-based client authentication methods, additive discovery metadata, access-token/ID-token/UserInfo claim contributors, and client-id discovery sources without changing provider core for each OAuth RFC. Register through `extendOAuthProvider(ctx, extension)` in a plugin `init()` hook.

  Contributions are guarded: grant types, auth methods, and assertion types must be disjoint across extensions; metadata and claims are additive and never override authorization-server core. Assertion-based client authentication methods can reuse the exported `consumeClientAssertion` helper for the RFC 7523 audience, lifetime, and `jti` replay checks. A client authentication strategy proves only which client id the caller controls. The authorization server resolves and authorizes the client record itself, bound to the grant being issued, so a strategy cannot influence a client's grants, scopes, or enabled state, and a handler cannot authorize one grant while minting another.

  Plugins reach provider capabilities through one surface. A grant handler receives a `provider` (resolve a client, issue tokens, hash or look up a token, verify a token), and a plugin's own endpoints obtain the same object with `getOAuthProviderApi(ctx, opts, grantType?)`. An issued token can be sender-constrained by passing a `confirmation` (RFC 7800 `cnf`) to `issueTokens` or returning it from a client-authentication strategy; the authorization server owns `cnf`, so a claim contributor cannot set it.

  Client-id discovery is contributed through this surface: a plugin that resolves clients from an external source registers it with `extendOAuthProvider(ctx, { clientDiscovery })`, or composes one directly via `oauthProvider({ extensions: [{ clientDiscovery }] })`.

- [#9936](https://github.com/better-auth/better-auth/pull/9936) [`0e1770a`](https://github.com/better-auth/better-auth/commit/0e1770ac7563a27b1daab96d5d571657b3a45f75) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `max_age` is now enforced. When a client requests `max_age` and the user authenticated longer ago than that window, the provider sends them back to log in, and the resulting ID token's `auth_time` reflects the fresh login. Previously `max_age` was accepted but ignored, so flows that relied on it being a no-op will now prompt the user to log in again.

- [#10703](https://github.com/better-auth/better-auth/pull/10703) [`a796214`](https://github.com/better-auth/better-auth/commit/a7962147b3a759ce6da542300e31f3b5705a63fa) Thanks [@ping-maxwell](https://github.com/ping-maxwell)! - Removed the `silenceWarnings` option from the oauth-provider plugin. The plugin already serves the oauth-authorization-server and openid-configuration metadata endpoints, so the init warnings and the config flag used to silence them are no longer needed. Delete any `silenceWarnings` entries from your oauthProvider config.

- [#9648](https://github.com/better-auth/better-auth/pull/9648) [`d2a79ba`](https://github.com/better-auth/better-auth/commit/d2a79bae79b88e2b28cb678f5eefd9759239b627) Thanks [@brentmitchell25](https://github.com/brentmitchell25)! - OAuth provider now models protected resources explicitly. Configure them with `resources` or create them through the `oauthResource` admin API. Each resource can define token TTLs, allowed scopes, custom JWT claims, and JWT signing pins.

  `validAudiences` is removed. Move each existing resource identifier into `resources`; link clients that should be limited to specific resources through `oauthClientResource` or Dynamic Client Registration `resources`.

  Access-token issuance now applies resource policy to the requested RFC 8707 `resource` values. The OAuth provider narrows scopes to resource allowlists, uses the shortest configured TTL, strips reserved RFC 9068 claim names from custom claims, emits `jti`, and keeps repeated `resource` form parameters.

  Refresh-token TTLs now use the shortest applicable lifetime. Deployments with a per-resource `refreshTokenTtl` longer than `refreshTokenExpiresIn` will see refresh tokens expire at the provider default instead of the longer resource value.

  JWT signing can now honor per-resource pins. `signJWT()` accepts `signingKeyId` and `signingAlgorithm`; JWKS adapters expose `getKeyById()` and `getLatestKeyByAlg()`. The `jwks` table adds nullable `alg` and `crv` columns, and `keyPairConfigs` can provision multiple algorithms in one keyring.

  After upgrading, run `npx auth generate` and apply the migration before deploying. The migration adds `oauthResource`, `oauthClientResource`, and the new `jwks` columns. Without it, resources using `signingAlgorithm` cannot find matching keys.

  Resource servers should publish RFC 9728 protected-resource metadata at their own origin. The OAuth provider exposes challenge helpers that point clients at that metadata.

  `@better-auth/mcp` now requires an explicit `resource` option. The plugin stores that identifier as an OAuth resource, publishes RFC 9728 protected-resource metadata for it, and binds issued access tokens to that resource. Existing `mcp({ loginPage, consentPage })` setups should add a protected MCP resource identifier, for example `resource: "https://api.example.com/mcp"`.

- [#9970](https://github.com/better-auth/better-auth/pull/9970) [`3e852a2`](https://github.com/better-auth/better-auth/commit/3e852a26500446b2c4ad608933c71b616ceddba5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking a JWT access token that still verifies for this server now returns `400 unsupported_token_type` at `/oauth2/revoke` instead of a misleading `200`. A JWT is self-contained and is never stored, so the server cannot revoke it; the previous success response implied otherwise while the token kept working until expiry. An already-expired JWT or a JWT with an audience rejected by the OAuth resource model fails verification and still returns a successful `200` no-op.

  To cut off access for a JWT access token, end the session (sign-out, admin revoke, or back-channel logout), which marks `sid`-bound tokens inactive at introspection and userinfo, or rely on a short token lifetime. Opaque and refresh token revocation are unchanged.

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`93d3871`](https://github.com/better-auth/better-auth/commit/93d3871bd2f7c2fdd423c4c88a22a50b6333e656) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add client authentication configuration for token endpoint requests across the stack, including `private_key_jwt` (RFC 7523).

  Generic OAuth providers now accept `tokenEndpointAuth` for token endpoint client authentication. Use `tokenEndpointAuth: { method: "private_key_jwt", getClientAssertion }` for JWT client assertions, `{ method: "none" }` for public clients, and `{ method: "client_secret_basic" }` or `{ method: "client_secret_post" }` with `clientSecret` for explicit secret-based client authentication. The existing `authentication: "basic" | "post"` option remains available for secret-based token requests.

  Use `createPrivateKeyJwtClientAssertionGetter()` to sign RFC 7523 assertions from a private key. The assertion getter receives `{ clientId, tokenEndpoint, grantType }`, so integrations do not duplicate client ID or token endpoint values inside assertion helpers. Core OAuth2 now exports private-key JWT-specific helpers and types: `signPrivateKeyJwtClientAssertion`, `createPrivateKeyJwtClientAssertionGetter`, `PrivateKeyJwtSigningAlgorithm`, and `PRIVATE_KEY_JWT_SIGNING_ALGORITHMS`.

  Token endpoint client authentication parameters are derived from `clientId`, `clientSecret`, and `tokenEndpointAuth`. Configured token endpoint authentication requires `clientId`; secret-based token endpoint authentication also requires `clientSecret`. Custom token parameters are for provider-specific fields and do not replace the configured client authentication values.

  `refreshAccessToken()` now forwards `resource` values to refresh-token requests, so RFC 8707 resource indicators work through both the high-level refresh helper and `refreshAccessTokenRequest()`.

  The synchronous OAuth2 request builders `createAuthorizationCodeRequest`, `createRefreshAccessTokenRequest`, and `createClientCredentialsTokenRequest` have been removed. Use the async `authorizationCodeRequest`, `refreshAccessTokenRequest`, and `clientCredentialsTokenRequest` helpers instead.

  Servers verify JWT client assertions signed with asymmetric keys, and clients can use the same token endpoint authentication contract for authorization code, refresh, and client credentials token requests.

- [#10037](https://github.com/better-auth/better-auth/pull/10037) [`0143d69`](https://github.com/better-auth/better-auth/commit/0143d69195870ea6550a40add8618361dbbc3b8f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Machine clients can now register without a user session. Send an RFC 7591 initial access token in the `Authorization: Bearer` header to `POST /oauth2/register`, and validate it with the new `validateInitialAccessToken` option. This provisions public or confidential clients directly, each optionally tagged with an owner `referenceId`.

  The client-creation endpoints now return `201 Created` for a newly created client. They previously responded `200 OK`.

- [#10145](https://github.com/better-auth/better-auth/pull/10145) [`5838df2`](https://github.com/better-auth/better-auth/commit/5838df2f4146433164ca16ffdba2d196a4f8ff51) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider can now replay the same refresh-token response for duplicate refresh requests during a configured `refreshTokenReuseInterval`. OAuth Provider keeps strict replay handling by default; set this option to opt into the overlap window.

  The MCP plugin defaults that interval to 30 seconds for every configured client. A retried refresh can recover the response produced when another request rotated the token. OAuth Provider remains strict by default; set `refreshTokenReuseInterval: 0` on `mcp()` to disable the overlap window.

### Patch Changes

- [#9930](https://github.com/better-auth/better-auth/pull/9930) [`0cbaf81`](https://github.com/better-auth/better-auth/commit/0cbaf81bed9dec4c56880ee78a532262386e1ec5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Anonymous account linking now works after social and generic OAuth sign-in in Expo and other in-app browsers, where the OAuth callback returns without the session cookie. `onLinkAccount` fires and the anonymous user is migrated; before, it was silently skipped.

  Plugins can now carry server-trusted data across an OAuth redirect with the new `addOAuthServerContext` API, read back on the callback via `getOAuthState().serverContext`. Unlike `additionalData`, it cannot be set from the request body, so it is the right place for values the server must trust.

  For `@better-auth/oauth-provider`, the post-login authorization query now travels through that server-only channel, so it can no longer be injected through `additionalData`.

- [#10149](https://github.com/better-auth/better-auth/pull/10149) [`132e293`](https://github.com/better-auth/better-auth/commit/132e293d7a82db30d7d1a63fb32c28df863204ae) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider authorization requests that omit `response_type` now return `invalid_request` to the verified client redirect URI instead of falling back to the provider error page.

- [#10151](https://github.com/better-auth/better-auth/pull/10151) [`267229b`](https://github.com/better-auth/better-auth/commit/267229bd24d5f918ac4c9c7eca7507e8c603e310) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Adds form-encoded POST support to the OIDC authorization endpoint and explicitly rejects unsupported OpenID Connect request objects with standard `request_not_supported` and `request_uri_not_supported` errors.

- [#10113](https://github.com/better-auth/better-auth/pull/10113) [`4fe730a`](https://github.com/better-auth/better-auth/commit/4fe730a9c12f2ff68ca84523817b550adc7b2982) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider claim contributors registered through `extendOAuthProvider` now receive the issuing session id. A `claims.idToken` or `claims.accessToken` contributor reads it from `input.sessionId` to derive per-session claims on the `authorization_code` and `refresh_token` grants. It is undefined where there is no session, such as `client_credentials`, opaque-token introspection, or a session that was deleted.

- [#10150](https://github.com/better-auth/better-auth/pull/10150) [`508d8d6`](https://github.com/better-auth/better-auth/commit/508d8d6f06488d33a44d11059c873fcb8721d7a1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider authorization-code replay now returns `invalid_grant` with a `400` token response and revokes previously issued opaque tokens from that authorization code.

- [#10065](https://github.com/better-auth/better-auth/pull/10065) [`2196ea6`](https://github.com/better-auth/better-auth/commit/2196ea65e724830d9f1066c6593210579de586b9) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth and device-authorization responses that carry credentials now consistently send `Cache-Control: no-store` and `Pragma: no-cache`, so proxies, CDNs, and browsers never cache them. This covers the token, introspection, and userinfo endpoints, dynamic and admin client registration, client secret rotation, and the device code and device token responses, including the error responses from those endpoints.

  Endpoints declare this with `metadata: { noStore: true }`, and the header set is exported from `@better-auth/core` as `NO_STORE_HEADERS` for responses built by hand.

- [#10159](https://github.com/better-auth/better-auth/pull/10159) [`7d1288e`](https://github.com/better-auth/better-auth/commit/7d1288e7c56a2385713cbcc232a376a7fe228be4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `redirect_uri` is enforced conditionally at the OAuth token endpoint: required and matched only when the authorization request included one (RFC 6749 §4.1.3), so an authorization code issued without a `redirect_uri` can be exchanged without one. A `redirect_uri` that does not match the code's bound value now returns `invalid_grant` instead of `invalid_request` (RFC 6749 §5.2).

- [#10152](https://github.com/better-auth/better-auth/pull/10152) [`d368217`](https://github.com/better-auth/better-auth/commit/d368217efc1265996460d96c539b2ca669e33d49) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Keeps `profile` and `email` scope claims on the OIDC UserInfo response instead of adding them to authorization-code ID tokens by default.

- [#10153](https://github.com/better-auth/better-auth/pull/10153) [`dd42701`](https://github.com/better-auth/better-auth/commit/dd42701af4b8aa56287c6890a8217a270249571f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Allows confidential OIDC clients that have opted out of PKCE to request `offline_access` when the authorization request includes both `openid` and `nonce`.

- [#9657](https://github.com/better-auth/better-auth/pull/9657) [`1e5b808`](https://github.com/better-auth/better-auth/commit/1e5b80847208cf839c9d45363ca19b8eab41c68a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Harden `private_key_jwt` and token endpoint client authentication, and add the helpers that make the fix structural.

  `@better-auth/core/oauth2` now exposes `encodeBasicCredentials` and `decodeBasicCredentials`, a round-trip-tested pair that follows RFC 6749 §2.3.1 (`application/x-www-form-urlencoded` each value, split on the first `:` only). The decoder accepts the scheme case-insensitively and tolerates one or more spaces before the credentials per RFC 7235 §2.1. `client_secret_basic` on the client side and the Better Auth OAuth provider on the server side both go through these helpers, so credentials containing reserved characters round-trip cleanly across the stack and headers like `basic xxx` or `Basic  xxx` are accepted.

  `createPrivateKeyJwtClientAssertionGetter` validates options eagerly. Unsupported algorithms (`HS256`, `none`), a JWK with no key material, and disagreement between an explicit `algorithm` and the JWK-embedded `alg` all throw at construction rather than on the first token request. `signPrivateKeyJwtClientAssertion` enforces the same checks for direct callers. **Breaking:** configurations that paired an unsupported JWK `alg` with a different explicit `algorithm` used to silently sign with the explicit option; they now fail at construction.

  **Breaking:** `@better-auth/oauth-provider` accepts client `jwks` metadata only as an RFC 7517 JWK Set object with a non-empty `keys` array. Replace `jwks: [key]` with `jwks: { keys: [key] }` in DCR payloads, administrative and user client creation, Client ID Metadata Documents, test fixtures, and generated client code. Remotely fetched `jwks_uri` responses must use the same object shape. EC keys must use P-256, P-384, or P-521; OKP keys must use Ed25519. When a key declares `alg`, it must be a supported `private_key_jwt` algorithm that matches the key type and curve; omit `alg` when the client chooses the algorithm in its assertion header. OAuth client rows previously written through `oauthToSchema` are already stored as JWK Set objects, so this is a request, configuration, and type migration rather than another database rewrite; audit rows written outside Better Auth separately.

  The SSO `private_key_jwt` flow redirects with `error_description=no_private_key_available` when a `resolvePrivateKey` callback returns no `privateKeyJwk` or `privateKeyPem`. The redirect path previously short-circuited only when the resolver was absent entirely; an empty resolver return fell through into an internal signing error.

  `better-auth/test` adds `getHttpTestInstance`, a counterpart to `getTestInstance` that binds a real HTTP listener on an OS-assigned port and constructs the auth instance against the discovered URL. It removes the temp-server-then-rebind race that test files have been individually copy-pasting.

- [#10811](https://github.com/better-auth/better-auth/pull/10811) [`801968e`](https://github.com/better-auth/better-auth/commit/801968e354067869318718f4766d7011c0218a86) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `private_key_jwt` client assertions can use either the receiving endpoint URL or the OpenID Provider issuer as `aud`. The claim may be a string or an array containing at least one accepted value. This rule applies to token, introspection, and revocation requests.

- [#10154](https://github.com/better-auth/better-auth/pull/10154) [`6f9a188`](https://github.com/better-auth/better-auth/commit/6f9a188bbb2665e56be1f1fb566eb1f5f919e1c8) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Refresh-token requests now return `invalid_grant` with an `invalid refresh token` description when a client tries to use a refresh token issued to another OAuth client.

- [#10812](https://github.com/better-auth/better-auth/pull/10812) [`f451d1c`](https://github.com/better-auth/better-auth/commit/f451d1c7589ddb4d2995fa54aee9375472ebea33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The RP-Initiated Logout endpoint continues to accept `GET` and now accepts form-encoded `POST` requests. It also supports the JSON bodies sent by Better Auth's generated client. After explicit confirmation, browser users can log out without an `id_token_hint`. They receive clear confirmation, success, or error pages. Invalid ID token hints fail safely, and logout redirects require an exact registered `post_logout_redirect_uri`.

- [#10472](https://github.com/better-auth/better-auth/pull/10472) [`69acb7a`](https://github.com/better-auth/better-auth/commit/69acb7a3db3cd148a9cd1db5063dbdc69909165a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoke session-bound OAuth tokens and deliver back-channel logout only after the related session deletion succeeds.

- [#10155](https://github.com/better-auth/better-auth/pull/10155) [`5ac6249`](https://github.com/better-auth/better-auth/commit/5ac62493ef7296b4ac89359d257a0a99305ac189) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OIDC UserInfo `POST` requests now accept bearer access tokens in an `application/x-www-form-urlencoded` request body. Requests that send bearer tokens in both the Authorization header and form body now return `invalid_request`.

- [#10068](https://github.com/better-auth/better-auth/pull/10068) [`6d97c47`](https://github.com/better-auth/better-auth/commit/6d97c4754c80010524b922c39b28a7afd4012457) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/userinfo` now returns a `401 invalid_token` response with a `WWW-Authenticate` challenge when an access token is invalid, expired, revoked, or unknown. `/oauth2/introspect` still reports those tokens as inactive.

## 1.7.0-rc.6

### Patch Changes

- [#10811](https://github.com/better-auth/better-auth/pull/10811) [`801968e`](https://github.com/better-auth/better-auth/commit/801968e354067869318718f4766d7011c0218a86) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `private_key_jwt` client assertions can use either the receiving endpoint URL or the OpenID Provider issuer as `aud`. The claim may be a string or an array containing at least one accepted value. This rule applies to token, introspection, and revocation requests.

- [#10812](https://github.com/better-auth/better-auth/pull/10812) [`f451d1c`](https://github.com/better-auth/better-auth/commit/f451d1c7589ddb4d2995fa54aee9375472ebea33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The RP-Initiated Logout endpoint continues to accept `GET` and now accepts form-encoded `POST` requests. It also supports the JSON bodies sent by Better Auth's generated client. After explicit confirmation, browser users can log out without an `id_token_hint`. They receive clear confirmation, success, or error pages. Invalid ID token hints fail safely, and logout redirects require an exact registered `post_logout_redirect_uri`.

## 1.7.0-rc.5

### Minor Changes

- [#10746](https://github.com/better-auth/better-auth/pull/10746) [`6782647`](https://github.com/better-auth/better-auth/commit/6782647d7c2d248246f9ef3980e656725c29ce64) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth device grants now use `oauthDeviceAuthorization()` alongside `oauthProvider()` or `mcp()`. This single integration replaces both the standalone `deviceCodeGrant()` plugin and the shared-grant configuration. Standalone Device Authorization no longer accepts or stores RFC 8707 resources, and `onDeviceAuthRequest` receives only `clientId` and `scope`. The OAuth integration rejects resource indicators that are not absolute, fragment-free URIs.

  The OAuth integration replaces the optional `resource` column with `oauthClientId` and `resources`. Regenerate and apply the schema when using it. Before upgrading from an earlier 1.7 prerelease, let pending OAuth device codes expire or delete them because they cannot be exchanged through the new integration.

- [#10703](https://github.com/better-auth/better-auth/pull/10703) [`a796214`](https://github.com/better-auth/better-auth/commit/a7962147b3a759ce6da542300e31f3b5705a63fa) Thanks [@ping-maxwell](https://github.com/ping-maxwell)! - Removed the `silenceWarnings` option from the oauth-provider plugin. The plugin already serves the oauth-authorization-server and openid-configuration metadata endpoints, so the init warnings and the config flag used to silence them are no longer needed. Delete any `silenceWarnings` entries from your oauthProvider config.

## 1.7.0-rc.4

## 1.7.0-rc.3

### Minor Changes

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth clients now store `applicationType` and expose it as `application_type` in OAuth metadata. `tokenEndpointAuthMethod` alone determines authentication: `"none"` is public, and every other method is confidential. The legacy `type` and `public` fields are removed.

  `OAuthClient` no longer has a catch-all string index. Model custom wire extensions explicitly with a named intersection such as `OAuthClient & YourExtensionMetadata`; legacy `type` and `public` fields no longer type-check as unknown baggage.
  - Dynamic, administrative, and user-managed registrations default an omitted `application_type` to `web`. Client ID Metadata Documents preserve an omitted value as `null`.
  - Web redirects require HTTPS on a non-loopback host. Native redirects accept claimed HTTPS URLs, exact HTTP loopback hosts, or reverse-domain private-use schemes.
  - Registration resource options control resource links. `mcp()` contributes its protected resource by default, so standards-based clients no longer need a `resources` extension.
  - `mcp()` no longer enables unauthenticated Dynamic Client Registration. Compose `mcp()` with `cimd()` for Client ID Metadata Documents, or enable both DCR flags explicitly.

  This release requires a database migration. Add `applicationType` and nullable `clientDiscoveryId`; map old `web` and `native` values directly, map `user-agent-based` to `NULL` for manual reclassification, and never derive it from `public`. Set `clientDiscoveryId` only from known discovery provenance, never by inspecting an HTTPS client ID. Deduplicate existing `(clientId, resourceId)` links before adding the new compound unique index, then drop the legacy columns. Deployments with custom schema mappings must apply this backfill manually.

  Machine-to-machine scope authority is now stored separately in nullable `oauthClient.clientCredentialsScopes`. Missing, `NULL`, and empty values deny `client_credentials` token issuance. Only the administrative create and update endpoints expose `client_credentials_scopes`, and assigning a non-empty value requires `clientPrivileges` to approve the new `configure-client-credentials-scopes` action. DCR, CIMD, and user-managed registration cannot assign this field; CIMD refresh preserves an existing administrator-owned value. Remove `clientCredentialGrantDefaultScopes`, backfill every existing client to `[]`, configure `[]` as the default for new rows, then explicitly assign every approved machine scope after auditing the client.

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Client ID Metadata Documents now follow shared-cache freshness rules and fail closed when freshness is ambiguous. The plugin prefers `s-maxage` over `max-age` and `Expires`, honors `s-maxage=0`, conditionally revalidates with ETag or Last-Modified, and treats invalid or duplicate freshness directives as immediately stale. Concurrent refreshes converge on one client-resource link instead of failing on its unique constraint.

  Shared OAuth metadata validation now rejects a blank `client_name` without trimming a valid display name. Native private-use redirects require the RFC 8252 single-slash form, such as `com.example.app:/callback`. Native HTTP redirects accept only exact `localhost`, `127.0.0.1`, or `[::1]` hosts; other `127.0.0.0/8` addresses and localhost subdomains are rejected.

  CIMD now bounds metadata request amplification through `metadataFetchPolicy`: same-client fetches coalesce, per-client pacing and global/per-origin concurrency reject immediately, and rolling 60-second budgets cap unique-client sprays. HTTP `no-store`, `private`, and `Vary: *` behavior is unchanged and never feeds metadata or validators into the governor.

  Node.js deployments can import `fetchClientMetadataResource` from `@better-auth/cimd/node`. The transport resolves once, rejects any non-public DNS answer, pins the approved connection without using the global HTTPS pool, preserves Host and TLS certificate identity, and returns redirects and response bodies without buffering. Other runtimes remain responsible for providing an equivalent secure transport.

  Unknown draft-02 metadata members are now ignored and never persisted. Recognized secrets, privilege fields, and server controls remain fatal, while generic internal aliases and nonstandard client-credentials authority spellings are stripped.

- [#10577](https://github.com/better-auth/better-auth/pull/10577) [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - MCP clients that hit a scope wall now learn exactly which scopes to ask for. Missing protected scopes produce a `403` with an RFC 6750 `insufficient_scope` `WWW-Authenticate` challenge that names every missing scope. Clients can union those scopes into one authorization request instead of opening one browser redirect per scope.
  - Configure protected scopes with `requiredScopes` through `RequireMcpAuthOptions` or the matching `createMcpProtectedRequestHandler` verifier option. Exact membership remains the default; `isScopeSatisfied` can define hierarchical policies.
  - Use `createInsufficientScopeError` when an operation determines its required scopes dynamically. `createResourceServerChallenge` converts that signal and recognized token failures into safe RFC 6750 challenges.
  - Use `challengeScopes` only as the unauthenticated challenge hint.

  Handler-produced responses, ordinary permission denials, configuration failures, and unrelated thrown values keep their original status and identity.

- [#10135](https://github.com/better-auth/better-auth/pull/10135) [`f68044d`](https://github.com/better-auth/better-auth/commit/f68044dcfbd9fb83763249ed9509cfacbcce47be) Thanks [@brentmitchell25](https://github.com/brentmitchell25)! - Registered OAuth clients can now use the RFC 8628 device flow to obtain provider-managed OAuth tokens. Add `deviceCodeGrant()` alongside `deviceAuthorization()` and `oauthProvider()`; clients request a code at `/device/code` and exchange it at `/oauth2/token` after the user approves it. OAuth and OpenID discovery now advertise `device_authorization_endpoint`.

  Device authorization requests can bind RFC 8707 resource indicators. `GET /device` now returns the requesting `client_id`, `scope`, and `resource` values to the authenticated user who owns the request, and `onDeviceAuthRequest` receives the resource as its third argument. Token requests can reuse or narrow the approved resource set, but requests that add a resource are rejected. Existing first-party device clients continue to receive Better Auth session tokens from `/device/token`.

  The `deviceCode` table adds an optional `resource` field. Run `npx @better-auth/cli generate` and apply the migration before deploying this update.

## 1.7.0-rc.2

### Patch Changes

- [#10472](https://github.com/better-auth/better-auth/pull/10472) [`69acb7a`](https://github.com/better-auth/better-auth/commit/69acb7a3db3cd148a9cd1db5063dbdc69909165a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoke session-bound OAuth tokens and deliver back-channel logout only after the related session deletion succeeds.

## 1.7.0-rc.1

## 1.7.0-rc.0

## 1.7.0-beta.10

### Minor Changes

- [#10145](https://github.com/better-auth/better-auth/pull/10145) [`5838df2`](https://github.com/better-auth/better-auth/commit/5838df2f4146433164ca16ffdba2d196a4f8ff51) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider can now replay the same refresh-token response for duplicate refresh requests during a configured `refreshTokenReuseInterval`. OAuth Provider keeps strict replay handling by default; set this option to opt into the overlap window.

  The MCP plugin defaults that interval to 30 seconds for every configured client. A retried refresh can recover the response produced when another request rotated the token. OAuth Provider remains strict by default; set `refreshTokenReuseInterval: 0` on `mcp()` to disable the overlap window.

## 1.7.0-beta.9

### Minor Changes

- [#10156](https://github.com/better-auth/better-auth/pull/10156) [`e3125e8`](https://github.com/better-auth/better-auth/commit/e3125e872d40cdd6588cbcb65d8ca0d640bae15b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The OIDC provider now honors the `claims.userinfo` authorization request parameter. A client can ask for individual standard claims, and the UserInfo endpoint returns the ones it can supply in addition to the scope-granted claims. The requested claims become part of the user's consent, and `claims_parameter_supported` is advertised in discovery.

  A claim requested through `claims.userinfo` is honored for opaque access tokens. With a JWT access token, UserInfo returns only the claims the granted scopes cover, so request the backing scope when a client needs a specific claim.

  This adds a `requestedUserInfoClaims` column to the OAuth access-token, refresh-token, and consent tables. Run your database migrations after upgrading.

- [#10146](https://github.com/better-auth/better-auth/pull/10146) [`a8200b2`](https://github.com/better-auth/better-auth/commit/a8200b297c4092cb51397a9285ef4d1f024dea75) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider now lets servers set `clientRegistrationRequirePKCE: false` to allow confidential clients created through Dynamic Client Registration to complete authorization-code flows without PKCE. Public clients and authorization requests with `offline_access` still require PKCE.

- [#10140](https://github.com/better-auth/better-auth/pull/10140) [`335cda7`](https://github.com/better-auth/better-auth/commit/335cda702ef8e2aecad4b26a427f16953e3aabd2) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - ID tokens now report `acr: "0"` instead of the InCommon Bronze URI. The default OpenID discovery document no longer advertises `acr_values_supported`, since the provider does not support requestable ACR classes yet.

  `customIdTokenClaims`, extension ID-token claims, and per-issuance `idTokenClaims` can no longer set OIDC/JWT protocol claims such as issuer, subject, audience, token lifetime, nonce, session or hash binding, `auth_time`, `acr`, `amr`, or `azp`. Namespaced custom claims still appear in ID tokens.

### Patch Changes

- [#10149](https://github.com/better-auth/better-auth/pull/10149) [`132e293`](https://github.com/better-auth/better-auth/commit/132e293d7a82db30d7d1a63fb32c28df863204ae) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider authorization requests that omit `response_type` now return `invalid_request` to the verified client redirect URI instead of falling back to the provider error page.

- [#10151](https://github.com/better-auth/better-auth/pull/10151) [`267229b`](https://github.com/better-auth/better-auth/commit/267229bd24d5f918ac4c9c7eca7507e8c603e310) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Adds form-encoded POST support to the OIDC authorization endpoint and explicitly rejects unsupported OpenID Connect request objects with standard `request_not_supported` and `request_uri_not_supported` errors.

- [#10150](https://github.com/better-auth/better-auth/pull/10150) [`508d8d6`](https://github.com/better-auth/better-auth/commit/508d8d6f06488d33a44d11059c873fcb8721d7a1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider authorization-code replay now returns `invalid_grant` with a `400` token response and revokes previously issued opaque tokens from that authorization code.

- [#10159](https://github.com/better-auth/better-auth/pull/10159) [`7d1288e`](https://github.com/better-auth/better-auth/commit/7d1288e7c56a2385713cbcc232a376a7fe228be4) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `redirect_uri` is enforced conditionally at the OAuth token endpoint: required and matched only when the authorization request included one (RFC 6749 §4.1.3), so an authorization code issued without a `redirect_uri` can be exchanged without one. A `redirect_uri` that does not match the code's bound value now returns `invalid_grant` instead of `invalid_request` (RFC 6749 §5.2).

- [#10152](https://github.com/better-auth/better-auth/pull/10152) [`d368217`](https://github.com/better-auth/better-auth/commit/d368217efc1265996460d96c539b2ca669e33d49) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Keeps `profile` and `email` scope claims on the OIDC UserInfo response instead of adding them to authorization-code ID tokens by default, advertises `acr_values_supported: ["0"]`, and rejects unsupported
  `acr_values` authorization requests instead of silently downgrading them.

- [#10153](https://github.com/better-auth/better-auth/pull/10153) [`dd42701`](https://github.com/better-auth/better-auth/commit/dd42701af4b8aa56287c6890a8217a270249571f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Allows confidential OIDC clients that have opted out of PKCE to request `offline_access` when the authorization request includes both `openid` and `nonce`.

- [#10154](https://github.com/better-auth/better-auth/pull/10154) [`6f9a188`](https://github.com/better-auth/better-auth/commit/6f9a188bbb2665e56be1f1fb566eb1f5f919e1c8) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Refresh-token requests now return `invalid_grant` with an `invalid refresh token` description when a client tries to use a refresh token issued to another OAuth client.

- [#10155](https://github.com/better-auth/better-auth/pull/10155) [`5ac6249`](https://github.com/better-auth/better-auth/commit/5ac62493ef7296b4ac89359d257a0a99305ac189) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OIDC UserInfo `POST` requests now accept bearer access tokens in an `application/x-www-form-urlencoded` request body. Requests that send bearer tokens in both the Authorization header and form body now return `invalid_request`.

- Updated dependencies []:
  - better-auth@1.7.0-beta.9
  - @better-auth/core@1.7.0-beta.9

## 1.7.0-beta.8

### Patch Changes

- Updated dependencies [[`7c7313c`](https://github.com/better-auth/better-auth/commit/7c7313c8189baabd11a2ecb681bd2b16eb40fa4d), [`06daf70`](https://github.com/better-auth/better-auth/commit/06daf7011e548ef5a7d513c96e3a440331977a7d), [`a83152e`](https://github.com/better-auth/better-auth/commit/a83152e2e884b1ac1724f95cea2056795d60e5cc), [`97903c9`](https://github.com/better-auth/better-auth/commit/97903c9cca47f5fa62cf1d2ab86f6228db04aff0), [`3a79aff`](https://github.com/better-auth/better-auth/commit/3a79aff58ed82e45caf04c2ee4acaf0f4d09a86c)]:
  - better-auth@1.7.0-beta.8
  - @better-auth/core@1.7.0-beta.8

## 1.7.0-beta.7

### Patch Changes

- [#10113](https://github.com/better-auth/better-auth/pull/10113) [`4fe730a`](https://github.com/better-auth/better-auth/commit/4fe730a9c12f2ff68ca84523817b550adc7b2982) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth Provider claim contributors registered through `extendOAuthProvider` now receive the issuing session id. A `claims.idToken` or `claims.accessToken` contributor reads it from `input.sessionId` to derive per-session claims on the `authorization_code` and `refresh_token` grants. It is undefined where there is no session, such as `client_credentials`, opaque-token introspection, or a session that was deleted.

- Updated dependencies [[`3d04fab`](https://github.com/better-auth/better-auth/commit/3d04fababbf3efd4c46a4012f46ed9397715c2e3), [`de8394d`](https://github.com/better-auth/better-auth/commit/de8394de207bae2fe9d0b8d7e901a196c1dc08d0)]:
  - better-auth@1.7.0-beta.7
  - @better-auth/core@1.7.0-beta.7

## 1.7.0-beta.6

### Minor Changes

- [#9992](https://github.com/better-auth/better-auth/pull/9992) [`e53582c`](https://github.com/better-auth/better-auth/commit/e53582ce55a0ddbca62f52efeb3459523816f222) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The MCP plugin moves out of `better-auth` into its own package, `@better-auth/mcp`, built on `@better-auth/oauth-provider`. Import the server plugin and its helpers from `@better-auth/mcp`, and the remote client and adapters from `@better-auth/mcp/client` and `@better-auth/mcp/client/adapters` (previously imported from `better-auth/plugins` and `better-auth/plugins/mcp/client`). The OAuth endpoints move from `/mcp/*` to `/oauth2/*`, with discovery at `/.well-known/oauth-authorization-server` and protected resource metadata at `/.well-known/oauth-protected-resource`. Discovery-based MCP clients pick up the new locations on their own.

  The route helper is renamed `requireMcpAuth` (was `withMcpAuth`), and the remote client is `createMcpResourceClient` (was `createMcpAuthClient`). `requireMcpAuth` verifies the bearer token against the published JWKS and passes the verified JWT claims to your handler.

  To migrate, install `@better-auth/mcp`, add the `jwt()` plugin (now required for token signing), and move options that were nested under `oidcConfig` to flat options on `mcp({ ... })`. The database models change: `oauthApplication` becomes `oauthClient`, with new `oauthRefreshToken` and `oauthClientAssertion` tables. Regenerate or migrate your schema with `npx auth migrate` or `npx auth generate`.

- [#10045](https://github.com/better-auth/better-auth/pull/10045) [`2fd3d58`](https://github.com/better-auth/better-auth/commit/2fd3d5850006d164317d4f53a81ac95f2d1f549a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/introspect` now returns the same claims for opaque and JWT access tokens, and lets a resource server introspect a token meant for it.

  Introspecting an opaque token now returns the claims a JWT would carry for the same grant: your `customAccessTokenClaims` and any per-resource `customClaims`. Opaque tokens used to return a smaller set. The server owns the reserved claim names (`iss`, `sub`, `aud`, `scope`, `auth_time`, and similar); if a `customAccessTokenClaims` callback returns one, it is now dropped instead of overwriting the server's value.

  An opaque token's claims are recomputed on every introspection, so the response shows current state. Deleting its resource now makes it report `{ active: false }`, the same as a JWT. Disabling a resource keeps existing tokens valid until they expire. A JWT, by contrast, always reflects what was signed when it was issued.

  A resource server can now introspect a token issued to a different client. This is the usual setup: a frontend holds the token and a separate API validates it. The API must be registered as a resource and linked to the client. Any other authenticated client still gets `{ active: false }`, and a refresh token can only be introspected by the client that requested it.

- [#10039](https://github.com/better-auth/better-auth/pull/10039) [`aedcb97`](https://github.com/better-auth/better-auth/commit/aedcb974f055c3514fe0464dc53d71d45a8a1725) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider)!: DPoP-bound access tokens (RFC 9449)

  OAuth provider integrations can issue and verify DPoP sender-constrained tokens. Clients request them with `dpop_bound_access_tokens` at registration, `dpop_jkt` on the authorization request, or by targeting a resource configured with `dpopBoundAccessTokensRequired`. Issued tokens carry `cnf.jkt`, return `token_type: "DPoP"`, and stay bound through refresh-token rotation, introspection, and userinfo.

  Resource servers verify DPoP requests with `verifyAccessTokenRequest`, which checks the `Authorization: DPoP` scheme, the proof, the request target, the access-token hash, and proof replay. The MCP package advertises DPoP in protected resource metadata and verifies DPoP-bound requests. Proof replay is rejected through the database-backed verification store, so anti-replay holds across instances. `verifyAccessTokenRequest` and `requireMcpAuth` use that store by default; build one with `createDpopReplayStore(internalAdapter)` or pass a custom `dpop.replayStore`. This needs database-backed verification storage: a secondary-storage-only deployment rejects DPoP requests rather than skipping replay protection.

  Breaking: the raw-token verifier `verifyAccessToken` is renamed to `verifyBearerToken`, both in `better-auth/oauth2` and as the `oauthProviderResourceClient` action, and it rejects DPoP-bound tokens. Use `verifyAccessTokenRequest` on any endpoint that may receive them. The resource-request input type is renamed from `AccessTokenRequestInput` to `ResourceRequestInput`, and the DPoP algorithm option is `signingAlgorithms` everywhere.

  Run a schema migration for the DPoP token-binding fields: the `confirmation` column on the access-token and refresh-token tables. DPoP-bound clients also gain `dpopBoundAccessTokens` and resources `dpopBoundAccessTokensRequired`. No dedicated replay table is added; proof replay reuses the verification store.

- [#10030](https://github.com/better-auth/better-auth/pull/10030) [`050ef2d`](https://github.com/better-auth/better-auth/commit/050ef2dfcf22429135b49804de195f945f59f3c1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add an OAuth Provider extension surface so companion plugins can register token grants, assertion-based client authentication methods, additive discovery metadata, access-token/ID-token/UserInfo claim contributors, and client-id discovery sources without changing provider core for each OAuth RFC. Register through `extendOAuthProvider(ctx, extension)` in a plugin `init()` hook.

  Contributions are guarded: grant types, auth methods, and assertion types must be disjoint across extensions; metadata and claims are additive and never override authorization-server core. Assertion-based client authentication methods can reuse the exported `consumeClientAssertion` helper for the RFC 7523 audience, lifetime, and `jti` replay checks. A client authentication strategy proves only which client id the caller controls. The authorization server resolves and authorizes the client record itself, bound to the grant being issued, so a strategy cannot influence a client's grants, scopes, or enabled state, and a handler cannot authorize one grant while minting another.

  Plugins reach provider capabilities through one surface. A grant handler receives a `provider` (resolve a client, issue tokens, hash or look up a token, verify a token), and a plugin's own endpoints obtain the same object with `getOAuthProviderApi(ctx, opts, grantType?)`. An issued token can be sender-constrained by passing a `confirmation` (RFC 7800 `cnf`) to `issueTokens` or returning it from a client-authentication strategy; the authorization server owns `cnf`, so a claim contributor cannot set it.

  Client-id discovery is contributed through this surface: a plugin that resolves clients from an external source registers it with `extendOAuthProvider(ctx, { clientDiscovery })`, or composes one directly via `oauthProvider({ extensions: [{ clientDiscovery }] })`.

- [#9648](https://github.com/better-auth/better-auth/pull/9648) [`d2a79ba`](https://github.com/better-auth/better-auth/commit/d2a79bae79b88e2b28cb678f5eefd9759239b627) Thanks [@brentmitchell25](https://github.com/brentmitchell25)! - OAuth provider now models protected resources explicitly. Configure them with `resources` or create them through the `oauthResource` admin API. Each resource can define token TTLs, allowed scopes, custom JWT claims, and JWT signing pins.

  `validAudiences` is removed. Move each existing resource identifier into `resources`; link clients that should be limited to specific resources through `oauthClientResource` or Dynamic Client Registration `resources`.

  Access-token issuance now applies resource policy to the requested RFC 8707 `resource` values. The OAuth provider narrows scopes to resource allowlists, uses the shortest configured TTL, strips reserved RFC 9068 claim names from custom claims, emits `jti`, and keeps repeated `resource` form parameters.

  Refresh-token TTLs now use the shortest applicable lifetime. Deployments with a per-resource `refreshTokenTtl` longer than `refreshTokenExpiresIn` will see refresh tokens expire at the provider default instead of the longer resource value.

  JWT signing can now honor per-resource pins. `signJWT()` accepts `signingKeyId` and `signingAlgorithm`; JWKS adapters expose `getKeyById()` and `getLatestKeyByAlg()`. The `jwks` table adds nullable `alg` and `crv` columns, and `keyPairConfigs` can provision multiple algorithms in one keyring.

  After upgrading, run `npx @better-auth/cli generate` and apply the migration before deploying. The migration adds `oauthResource`, `oauthClientResource`, and the new `jwks` columns. Without it, resources using `signingAlgorithm` cannot find matching keys.

  Resource servers should publish RFC 9728 protected-resource metadata at their own origin. The OAuth provider exposes challenge helpers that point clients at that metadata.

  `@better-auth/mcp` now requires an explicit `resource` option. The plugin stores that identifier as an OAuth resource, publishes RFC 9728 protected-resource metadata for it, and binds issued access tokens to that resource. Existing `mcp({ loginPage, consentPage })` setups should add a protected MCP resource identifier, for example `resource: "https://api.example.com/mcp"`.

- [#10037](https://github.com/better-auth/better-auth/pull/10037) [`0143d69`](https://github.com/better-auth/better-auth/commit/0143d69195870ea6550a40add8618361dbbc3b8f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Machine clients can now register without a user session. Send an RFC 7591 initial access token in the `Authorization: Bearer` header to `POST /oauth2/register`, and validate it with the new `validateInitialAccessToken` option. This provisions public or confidential clients directly, each optionally tagged with an owner `referenceId`.

  The client-creation endpoints now return `201 Created` for a newly created client. They previously responded `200 OK`.

### Patch Changes

- [#10065](https://github.com/better-auth/better-auth/pull/10065) [`2196ea6`](https://github.com/better-auth/better-auth/commit/2196ea65e724830d9f1066c6593210579de586b9) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - OAuth and device-authorization responses that carry credentials now consistently send `Cache-Control: no-store` and `Pragma: no-cache`, so proxies, CDNs, and browsers never cache them. This covers the token, introspection, and userinfo endpoints, dynamic and admin client registration, client secret rotation, and the device code and device token responses, including the error responses from those endpoints.

  Endpoints declare this with `metadata: { noStore: true }`, and the header set is exported from `@better-auth/core` as `NO_STORE_HEADERS` for responses built by hand.

- [#10068](https://github.com/better-auth/better-auth/pull/10068) [`6d97c47`](https://github.com/better-auth/better-auth/commit/6d97c4754c80010524b922c39b28a7afd4012457) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `/oauth2/userinfo` now returns a `401 invalid_token` response with a `WWW-Authenticate` challenge when an access token is invalid, expired, revoked, or unknown. `/oauth2/introspect` still reports those tokens as inactive.

- Updated dependencies [[`b36c38f`](https://github.com/better-auth/better-auth/commit/b36c38f9842d3416689340552989449a32007819), [`73541c1`](https://github.com/better-auth/better-auth/commit/73541c119041113b1909fe244ff4b8210618b5b5), [`bf39cbf`](https://github.com/better-auth/better-auth/commit/bf39cbf13f3b934f728cde72b1e7ebdc4c85f641), [`e53582c`](https://github.com/better-auth/better-auth/commit/e53582ce55a0ddbca62f52efeb3459523816f222), [`aedcb97`](https://github.com/better-auth/better-auth/commit/aedcb974f055c3514fe0464dc53d71d45a8a1725), [`2196ea6`](https://github.com/better-auth/better-auth/commit/2196ea65e724830d9f1066c6593210579de586b9), [`d2a79ba`](https://github.com/better-auth/better-auth/commit/d2a79bae79b88e2b28cb678f5eefd9759239b627), [`34558bc`](https://github.com/better-auth/better-auth/commit/34558bc52b0e043021a1072f78de5f5439ae1734), [`652fa53`](https://github.com/better-auth/better-auth/commit/652fa53e4912837fe234651e7c7705fb35abe188), [`6fe9faa`](https://github.com/better-auth/better-auth/commit/6fe9faab65eb640dbe9bb762954a068586e8661c), [`ad35ead`](https://github.com/better-auth/better-auth/commit/ad35eadd130162565a1b93c27f3a66910dca0b0e)]:
  - better-auth@1.7.0-beta.6
  - @better-auth/core@1.7.0-beta.6

## 1.7.0-beta.5

### Minor Changes

- [#9304](https://github.com/better-auth/better-auth/pull/9304) [`e0d2b9e`](https://github.com/better-auth/better-auth/commit/e0d2b9eb9b4a515e1b73be71e1e3681faaa9b55f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Propagate sign-out to every connected app and cut off API access immediately, via OIDC Back-Channel Logout 1.0.

  When a user's session ends at the OP (sign-out, `/oauth2/end-session`, admin revoke, ban), `@better-auth/oauth-provider` now notifies every Relying Party that holds tokens for that session. The user's API access is cut off right away, instead of access tokens staying usable until their own TTL. Each client opts in by registering a `backchannel_logout_uri` (and optionally `backchannel_logout_session_required`) via DCR or the admin client-create endpoint. The provider signs a `logout+jwt` Logout Token per client and POSTs it to that client in parallel, with a short per-RP timeout.

  **Breaking change.** Introspection of an opaque or JWT access token whose bound session has ended now returns `{ active: false }`, and `/oauth2/userinfo` rejects it with `invalid_token`. Previously the token stayed active until its own TTL. If you relied on access tokens outliving the user's session, that no longer holds.

  Refresh tokens without `offline_access` are revoked on session end; `offline_access` refresh tokens are preserved so long-lived API access can survive the browser session (OIDC Back-Channel Logout 1.0 §2.7). Access-token invalidation on session end is an additional OP hardening choice beyond §2.7, enforced by session liveness, so it holds even when the JWT plugin is disabled.

  Delivery runs through the host's background task handler when one is configured (Vercel `waitUntil`, Cloudflare `ctx.waitUntil`); without a handler it completes inline so notifications are not lost on request teardown. Configure `advanced.backgroundTasks.handler` on serverless runtimes to keep sign-out fast.

  Discovery at `/.well-known/openid-configuration` and `/.well-known/oauth-authorization-server` advertises `backchannel_logout_supported: true` and `backchannel_logout_session_supported: true` when the JWT plugin is enabled. Registering a `backchannel_logout_uri` rejects fragments, non-http(s) schemes, and non-HTTPS targets on confidential clients. Its SSRF host guard, which blocks private, reserved, tunneled, and cloud-metadata hosts, now also covers a `private_key_jwt` client's `jwks_uri`.

  Schema changes on `@better-auth/oauth-provider`:
  - `oauthClient.backchannelLogoutUri: string | null`
  - `oauthClient.backchannelLogoutSessionRequired: boolean`
  - `oauthAccessToken.revoked: Date | null`

  `better-auth`'s `signJWT` gains an optional `header` argument, forwarded to custom remote signers. JWT profiles that need an explicit media type, such as `typ: "logout+jwt"`, can now set it without reaching for the low-level signing primitives.

- [#9936](https://github.com/better-auth/better-auth/pull/9936) [`0e1770a`](https://github.com/better-auth/better-auth/commit/0e1770ac7563a27b1daab96d5d571657b3a45f75) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `max_age` is now enforced. When a client requests `max_age` and the user authenticated longer ago than that window, the provider sends them back to log in, and the resulting ID token's `auth_time` reflects the fresh login. Previously `max_age` was accepted but ignored, so flows that relied on it being a no-op will now prompt the user to log in again.

- [#9970](https://github.com/better-auth/better-auth/pull/9970) [`3e852a2`](https://github.com/better-auth/better-auth/commit/3e852a26500446b2c4ad608933c71b616ceddba5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Revoking a JWT access token that still verifies for this server now returns `400 unsupported_token_type` at `/oauth2/revoke` instead of a misleading `200`. A JWT is self-contained and is never stored, so the server cannot revoke it; the previous success response implied otherwise while the token kept working until expiry. An already-expired or wrong-audience JWT fails verification and still returns a successful `200` no-op.

  To cut off access for a JWT access token, end the session (sign-out, admin revoke, or back-channel logout), which marks `sid`-bound tokens inactive at introspection and userinfo, or rely on a short token lifetime. Opaque and refresh token revocation are unchanged.

### Patch Changes

- [#9930](https://github.com/better-auth/better-auth/pull/9930) [`0cbaf81`](https://github.com/better-auth/better-auth/commit/0cbaf81bed9dec4c56880ee78a532262386e1ec5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Anonymous account linking now works after social and generic OAuth sign-in in Expo and other in-app browsers, where the OAuth callback returns without the session cookie. `onLinkAccount` fires and the anonymous user is migrated; before, it was silently skipped.

  Plugins can now carry server-trusted data across an OAuth redirect with the new `addOAuthServerContext` API, read back on the callback via `getOAuthState().serverContext`. Unlike `additionalData`, it cannot be set from the request body, so it is the right place for values the server must trust.

  For `@better-auth/oauth-provider`, the post-login authorization query now travels through that server-only channel, so it can no longer be injected through `additionalData`.

- Updated dependencies [[`0cbaf81`](https://github.com/better-auth/better-auth/commit/0cbaf81bed9dec4c56880ee78a532262386e1ec5), [`e014029`](https://github.com/better-auth/better-auth/commit/e0140297a59ddb59cccbcb4ba46c513de8cb86a7), [`ec8a38c`](https://github.com/better-auth/better-auth/commit/ec8a38c08f5cfe2d922be0f8a49f2d0fa84de799), [`7fe0e2b`](https://github.com/better-auth/better-auth/commit/7fe0e2b165c17207a43863b0f1c12c401976d6b2), [`4f53b61`](https://github.com/better-auth/better-auth/commit/4f53b61f49b470a40ccab18fe1fe4d80f225905f), [`e0d2b9e`](https://github.com/better-auth/better-auth/commit/e0d2b9eb9b4a515e1b73be71e1e3681faaa9b55f), [`91f235f`](https://github.com/better-auth/better-auth/commit/91f235f8604cd432749adf18c7bd7d658aa1519b), [`76a3342`](https://github.com/better-auth/better-auth/commit/76a33429fc2a3edcc85307bf81b9d92a95f9de6c), [`41cca60`](https://github.com/better-auth/better-auth/commit/41cca606d14e7b8a1d16da662d644ca39fe4281f)]:
  - better-auth@1.7.0-beta.5
  - @better-auth/core@1.7.0-beta.5

## 1.7.0-beta.4

### Minor Changes

- [#9836](https://github.com/better-auth/better-auth/pull/9836) [`b4b0867`](https://github.com/better-auth/better-auth/commit/b4b086722c2da179f885ad2680e10ed3410ad849) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Bind OAuth 2.0 resource indicators (RFC 8707) to the authorization grant. The `resource` (audience) was previously read from the token request and checked only against the server-wide `validAudiences` allowlist. A client could therefore obtain an access token for any allow-listed resource, regardless of what the authorization covered. The provider now captures `resource` at `/authorize`, records it on the grant, and lets the token and refresh endpoints narrow it without widening it. Refresh tokens retain the resources of the original grant (RFC 8707 §2.2), and `/oauth2/introspect` reports the token's `aud`.

  Breaking change: when the authorization includes a `resource`, the token and refresh requests may only narrow it. A request for a resource the authorization did not cover returns `invalid_target`. The `customAccessTokenClaims` callback now receives a `resources` array in place of the `resource` string.

  Migration: run the schema migration (`npx @better-auth/cli migrate`, or `generate` if you manage the schema yourself) to add the new resource columns.

## 1.6.30

### Patch Changes

- Updated dependencies [[`07c1718`](https://github.com/better-auth/better-auth/commit/07c17189f58502bf038e5f22766f8a99df60ac99)]:
  - @better-auth/core@1.6.30
  - better-auth@1.6.30

## 1.6.29

### Patch Changes

- Updated dependencies [[`e6e1b4e`](https://github.com/better-auth/better-auth/commit/e6e1b4e8146a84d2a2c5fe2c497c81d03dfc2ad3)]:
  - better-auth@1.6.29
  - @better-auth/core@1.6.29

## 1.6.28

### Patch Changes

- Updated dependencies [[`773de54`](https://github.com/better-auth/better-auth/commit/773de54b18c0e920a3542bdecaf8b42fffc0dc4b), [`2ad2928`](https://github.com/better-auth/better-auth/commit/2ad2928f967afa9f9858caecd01466ecb8686982)]:
  - better-auth@1.6.28
  - @better-auth/core@1.6.28

## 1.6.27

### Patch Changes

- Updated dependencies [[`2ae491e`](https://github.com/better-auth/better-auth/commit/2ae491eac3ece50839a0eb2d4f868c4deedac67b), [`90b5093`](https://github.com/better-auth/better-auth/commit/90b509344794b8064700371cbc04b985d0519839)]:
  - @better-auth/core@1.6.27
  - better-auth@1.6.27

## 1.6.26

### Patch Changes

- Updated dependencies [[`9ede805`](https://github.com/better-auth/better-auth/commit/9ede8059b56e1415c1e8cfdd93ff72691b848bbf), [`5a811f1`](https://github.com/better-auth/better-auth/commit/5a811f1b4314b8bcf6f21c0b72de5cb67d552d97), [`d8327f1`](https://github.com/better-auth/better-auth/commit/d8327f1fea92243b6fea1b0ab183e2a989792c0c), [`e2c73fb`](https://github.com/better-auth/better-auth/commit/e2c73fbec87f5e19f6a2b5ac371bc5bba9bd49ff), [`af50c45`](https://github.com/better-auth/better-auth/commit/af50c45553a62cfb6cdcdede86828731ca00c22c), [`701cd43`](https://github.com/better-auth/better-auth/commit/701cd43babac52784d855291a6adc0cf3fba7970), [`a30e274`](https://github.com/better-auth/better-auth/commit/a30e274b5daed6057086d76b91d17abfa02196d7), [`e7b0eba`](https://github.com/better-auth/better-auth/commit/e7b0eba327e050f50764802e21484c6cabb56600), [`2b4a14f`](https://github.com/better-auth/better-auth/commit/2b4a14f180ed2eeb9692d6933064b001f66ec52c), [`7552a3b`](https://github.com/better-auth/better-auth/commit/7552a3b563fe1ae922fb65db12d005c38a12614d), [`ea38fca`](https://github.com/better-auth/better-auth/commit/ea38fcac7435137604e9b3ba2fe149a1848d0eeb), [`a03e4c1`](https://github.com/better-auth/better-auth/commit/a03e4c18677e2dc01a9b47b2a8017b92dbf9ece7)]:
  - better-auth@1.6.26
  - @better-auth/core@1.6.26

## 1.6.25

### Patch Changes

- Updated dependencies [[`5124c34`](https://github.com/better-auth/better-auth/commit/5124c3487903e96223bb3f54347724bb0204bb95), [`0ffd1fb`](https://github.com/better-auth/better-auth/commit/0ffd1fb28d44a8266d62791cd4c97e263444d03b), [`7439359`](https://github.com/better-auth/better-auth/commit/743935991f9991e8243d6c3d14773b9cfca462e8)]:
  - better-auth@1.6.25
  - @better-auth/core@1.6.25

## 1.6.24

### Patch Changes

- Updated dependencies [[`03dc5a0`](https://github.com/better-auth/better-auth/commit/03dc5a046f536994950800ea557b8e2e2e0cdfdd), [`7508940`](https://github.com/better-auth/better-auth/commit/750894037639c4158472cc1d4994b0e07bf1f59a), [`bae7198`](https://github.com/better-auth/better-auth/commit/bae71988ab79aeb4f19f245ceabac9eca8706a50), [`ef4d273`](https://github.com/better-auth/better-auth/commit/ef4d27360cec8a0bc11a94e135ea4a3dd32b1969), [`6758231`](https://github.com/better-auth/better-auth/commit/6758231905d2e86a7b3f058dd05c17ba739aa80f), [`99dbdd7`](https://github.com/better-auth/better-auth/commit/99dbdd7ea98740d11689394220a718dfb9579276), [`086ca91`](https://github.com/better-auth/better-auth/commit/086ca91f51dd8158aff6cbf54c4f9c7ce220914d), [`8f2dedd`](https://github.com/better-auth/better-auth/commit/8f2dedd89301da9fb52c1a64df6a9683f9be55fd), [`4e685ee`](https://github.com/better-auth/better-auth/commit/4e685eef420b5576913b9803b58c7e7ee7342203), [`3bf0e49`](https://github.com/better-auth/better-auth/commit/3bf0e4981e025ba9af684013a27b0102a04f7c56), [`f59a0ee`](https://github.com/better-auth/better-auth/commit/f59a0ee7895a024ddd4c5c387344173888e17be4), [`54fab08`](https://github.com/better-auth/better-auth/commit/54fab084469a27257e66a0814523ebac7145ef5d), [`0f2cc1b`](https://github.com/better-auth/better-auth/commit/0f2cc1b33b77850948dac4d889e5f46bba41e8d5), [`ae78109`](https://github.com/better-auth/better-auth/commit/ae781091186f321b4e4ec9e84f64b6e4d5ea1043), [`46d2bf0`](https://github.com/better-auth/better-auth/commit/46d2bf02c98902da7b344753372d48cfe0e5ebb3), [`29a373e`](https://github.com/better-auth/better-auth/commit/29a373eaf1778820061a9380c29831c2de2ce704), [`f6d18fa`](https://github.com/better-auth/better-auth/commit/f6d18fa8f79b9323e10b50f72e2b1a088844e4bb), [`f23ce50`](https://github.com/better-auth/better-auth/commit/f23ce5012ea47fac1a69b1dad203dfdef3830fd0), [`c4d1dda`](https://github.com/better-auth/better-auth/commit/c4d1ddaa952eab7edfec942fab223f35798518ab)]:
  - better-auth@1.6.24
  - @better-auth/core@1.6.24

## 1.6.23

### Patch Changes

- Updated dependencies [[`8581f97`](https://github.com/better-auth/better-auth/commit/8581f97ea0000e03edd6aa7911efabf694a9ff95)]:
  - better-auth@1.6.23
  - @better-auth/core@1.6.23

## 1.6.22

### Patch Changes

- Updated dependencies [[`c06a56d`](https://github.com/better-auth/better-auth/commit/c06a56d83a40bbaeac12d3a8b8b67e59f92a9110), [`8bd43d9`](https://github.com/better-auth/better-auth/commit/8bd43d9d8312fd9ddbfb8fb5c827cf0a0e55132d), [`3a035e9`](https://github.com/better-auth/better-auth/commit/3a035e968e27bfdee1e53ad857e5569090d9f2d1)]:
  - better-auth@1.6.22
  - @better-auth/core@1.6.22

## 1.6.21

### Patch Changes

- Updated dependencies [[`e0762a1`](https://github.com/better-auth/better-auth/commit/e0762a127ce351a96614e60866b3455e6eddffa1), [`882cf9e`](https://github.com/better-auth/better-auth/commit/882cf9e592d1d305b5b78cadbb10aaeee7acd6dc), [`f52e1ab`](https://github.com/better-auth/better-auth/commit/f52e1ab50b60d289b64d6b06f1bff5a4358cdfd0), [`90d509e`](https://github.com/better-auth/better-auth/commit/90d509e0b9f72614170ad7124ae9d3a7a97d7d3a), [`b5bec19`](https://github.com/better-auth/better-auth/commit/b5bec193a56cec2f7b71c84d71dacb632f0b96a0), [`816d7f9`](https://github.com/better-auth/better-auth/commit/816d7f92522518e90d437c2a366d75db56690f86), [`239bcc8`](https://github.com/better-auth/better-auth/commit/239bcc836cf39c4fb409a15333be45134f9e9e65), [`1bc370a`](https://github.com/better-auth/better-auth/commit/1bc370aef5c249e82127cb9d35972101087ecde6), [`570267c`](https://github.com/better-auth/better-auth/commit/570267cd5e782f018933ce3af4f51dbd250bf7de), [`461ca6f`](https://github.com/better-auth/better-auth/commit/461ca6fd2453a2e145fa18a1df543e435e884701), [`88409b0`](https://github.com/better-auth/better-auth/commit/88409b0078c2bfddcc6503031fff333bfa045cd2), [`5953157`](https://github.com/better-auth/better-auth/commit/5953157acf619bcb8233c91952b1e4072202f055), [`b046f9e`](https://github.com/better-auth/better-auth/commit/b046f9ec112b2cf547efea8dc870a4895602c53b), [`ae647b4`](https://github.com/better-auth/better-auth/commit/ae647b4abe5a4d606c326f1ce0ffa2500b5424d1)]:
  - better-auth@1.6.21
  - @better-auth/core@1.6.21

## 1.6.20

### Patch Changes

- Updated dependencies [[`21448b1`](https://github.com/better-auth/better-auth/commit/21448b1b77681e71e80ae0728d8658c936c18eb8), [`8ecf238`](https://github.com/better-auth/better-auth/commit/8ecf23817f5e501bdd8ab63ad5fdf2554ff1dff5), [`930f534`](https://github.com/better-auth/better-auth/commit/930f5341d956bf3075f43758392a5c7f50947104)]:
  - better-auth@1.6.20
  - @better-auth/core@1.6.20

## 1.6.19

### Patch Changes

- [#10086](https://github.com/better-auth/better-auth/pull/10086) [`5bd5e1c`](https://github.com/better-auth/better-auth/commit/5bd5e1cc73d2c9c38e69011f03038b61a4312a63) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Refresh-token rotation and token revocation, two-factor backup-code regeneration, device-code claiming, and organization invitation acceptance now work on Prisma. Concurrent or repeat requests in these flows could previously return an error on Prisma instead of the expected result.

  On MongoDB servers older than 5.0, these flows and other guarded value updates (rate-limit window resets, API-key refills) no longer fail with an empty-update error.

  `@better-auth/core`: `incrementOne` now reports a clear error when called with no `increment` and no `set`.

- Updated dependencies [[`de4aa52`](https://github.com/better-auth/better-auth/commit/de4aa52e991f0a56786300af3e0d9ac8331f1996), [`b4b0266`](https://github.com/better-auth/better-auth/commit/b4b02660c760fe4c8889d1311a3dbf3165f88d0b), [`5bd5e1c`](https://github.com/better-auth/better-auth/commit/5bd5e1cc73d2c9c38e69011f03038b61a4312a63), [`581f827`](https://github.com/better-auth/better-auth/commit/581f8271fb911cea2ce74810e086709909457cd3), [`8407885`](https://github.com/better-auth/better-auth/commit/840788502a13d6fa4aa4540b930ddb4a99dc1ed6), [`c1a8a64`](https://github.com/better-auth/better-auth/commit/c1a8a64c146fab20c7ad0076ffdf12eff9adc17a), [`635f190`](https://github.com/better-auth/better-auth/commit/635f1908702d0c63cf66b4e5f054e9d527a3c8f7), [`a787e0b`](https://github.com/better-auth/better-auth/commit/a787e0b66b368a1af0b4ba17c9750c2839668246), [`c2f718f`](https://github.com/better-auth/better-auth/commit/c2f718fcdeec0c1767bb8acd5fefdd3810863b0a), [`7d18175`](https://github.com/better-auth/better-auth/commit/7d18175637a0b95a501fde0cf3db080879367a9d)]:
  - better-auth@1.6.19
  - @better-auth/core@1.6.19

## 1.6.18

### Patch Changes

- [#9941](https://github.com/better-auth/better-auth/pull/9941) [`729fd84`](https://github.com/better-auth/better-auth/commit/729fd84034d547f37bb8c1c5b8958280c5bdb487) Thanks [@GautamBytes](https://github.com/GautamBytes)! - Fix OAuth provider signed query verification so CDN or proxy query parameter reordering does not break signature validation. Existing signed redirects created before this patch is deployed may fail until their short expiration window elapses.

- Updated dependencies [[`9ef7240`](https://github.com/better-auth/better-auth/commit/9ef7240fec4a9d8469dd5ed24249949d3400e732), [`b21a5f7`](https://github.com/better-auth/better-auth/commit/b21a5f7f6ca1f63c6b69666a498b4227b15e316c)]:
  - better-auth@1.6.18
  - @better-auth/core@1.6.18

## 1.6.17

### Patch Changes

- [#9987](https://github.com/better-auth/better-auth/pull/9987) [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8) Thanks [@bytaesu](https://github.com/bytaesu)! - Token introspection and revocation no longer fetch the signing keys from the database on every request. Keys are cached per auth instance with the same five-minute refresh as remote JWKS sources.

- Updated dependencies [[`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`3e99e6c`](https://github.com/better-auth/better-auth/commit/3e99e6c77ef788377a3ddb7abe790c7dc3df1493), [`96c78c3`](https://github.com/better-auth/better-auth/commit/96c78c3e983ab3a2d914780fcc5d66d90537f9ac), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`ed7b6c9`](https://github.com/better-auth/better-auth/commit/ed7b6c9ac0fa2bb7f246f552b41046302ef8138c), [`e0a768c`](https://github.com/better-auth/better-auth/commit/e0a768c973f9d9ccd4aee959efcbe1fbcc2e608d), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`d9c526b`](https://github.com/better-auth/better-auth/commit/d9c526b2a57afe9e01ff25da400f1d634b4c1ac7), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`8960f5f`](https://github.com/better-auth/better-auth/commit/8960f5f3bd2f0dccbfb768d69737d8a24d793a9e), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`5c289b5`](https://github.com/better-auth/better-auth/commit/5c289b52bc166be3a36ec3c112b04195dc7621d8), [`1dbf5bb`](https://github.com/better-auth/better-auth/commit/1dbf5bb59de5d628f0d07d5e846eba8287b831d7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`59e0ccb`](https://github.com/better-auth/better-auth/commit/59e0ccbedc6c336b1e77f71c62484d654fd2fca3), [`b803c61`](https://github.com/better-auth/better-auth/commit/b803c61fdcfc64be4e26bf6fa10953621f0070cc), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7)]:
  - better-auth@1.6.17
  - @better-auth/core@1.6.17

## 1.6.16

### Patch Changes

- [#9974](https://github.com/better-auth/better-auth/pull/9974) [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15) Thanks [@Bekacru](https://github.com/Bekacru)! - The `/oauth2/continue` post-login step no longer treats the client-submitted `postLogin` flag as proof that an interactive gate completed. Completion is now derived from the server-issued, session-bound marker on the signed `oauth_query` (matching the consent endpoint); when it is absent, `authorize` re-runs `postLogin.shouldRedirect` against the current session and redirects back to the gate if selection is still required.

- [#9974](https://github.com/better-auth/better-auth/pull/9974) [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15) Thanks [@Bekacru](https://github.com/Bekacru)! - Token introspection now requires JWT access tokens to carry an `azp` (client) claim and resolve to an enabled client before being reported as active. This ensures only tokens issued by the OAuth token endpoint are treated as access tokens, since the JWT plugin can mint session JWTs that share the same issuer, audience, and signing keys.

- [#9974](https://github.com/better-auth/better-auth/pull/9974) [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15) Thanks [@Bekacru](https://github.com/Bekacru)! - Enforce per-client grant types at the token endpoint. Previously only the provider-wide `grantTypes` allowlist was checked, so a client registered for `authorization_code` could still request `client_credentials` tokens, turning a user-delegated client into a machine-to-machine client. The `client_credentials` and `authorization_code` grants are now rejected with `unauthorized_client` unless the client declares them. Refresh tokens remain available to any client permitted the `authorization_code` grant (gated by `offline_access`), but are no longer issued to pure `client_credentials` clients. Clients with no recorded `grantTypes` fall back to `["authorization_code"]`, matching the registration default.

- Updated dependencies [[`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`87e7aa5`](https://github.com/better-auth/better-auth/commit/87e7aa5e0fd8f19b326beb5bec409a9ed1f245ca), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`893cf6c`](https://github.com/better-auth/better-auth/commit/893cf6cb3f1f2669b39f6ac8d3d49cf830e5732e), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`5e49c56`](https://github.com/better-auth/better-auth/commit/5e49c56a9e12a9b6b3fd1202bbc7a2fc97aeeafd), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15)]:
  - better-auth@1.6.16
  - @better-auth/core@1.6.16

## 1.6.15

### Patch Changes

- [#9919](https://github.com/better-auth/better-auth/pull/9919) [`b0ddfd3`](https://github.com/better-auth/better-auth/commit/b0ddfd3433cafac312ee99ec5fb7dbb9a240da35) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Run configured hooks through the whole OAuth sign-in flow

  `hooks.before` / `hooks.after` configured on the auth instance now run for the OAuth authorization that continues after a user signs in, selects an account, or consents. They were being skipped there.

  Headers or cookies a `hooks.before` sets before returning its own response are no longer dropped, and a `hooks.after` that throws an `APIError` no longer loses either its cookies or the error's headers.

- [#9937](https://github.com/better-auth/better-auth/pull/9937) [`fe9600b`](https://github.com/better-auth/better-auth/commit/fe9600bc0734eeb2e6fbb0c53d3b81888bd4247d) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The UserInfo endpoint (`/oauth2/userinfo`) now accepts `POST` with the access token in the `Authorization` header, in addition to `GET`.

- Updated dependencies [[`1012b69`](https://github.com/better-auth/better-auth/commit/1012b690466ccd7078441dbfb406eef166fca805), [`ad60333`](https://github.com/better-auth/better-auth/commit/ad60333d1517142d688c61b6ccee14b4c30864ae), [`0933c05`](https://github.com/better-auth/better-auth/commit/0933c050ff8735466a273347c9aab0fdd8cd38ff), [`b0ddfd3`](https://github.com/better-auth/better-auth/commit/b0ddfd3433cafac312ee99ec5fb7dbb9a240da35)]:
  - better-auth@1.6.15
  - @better-auth/core@1.6.15

## 1.6.14

### Patch Changes

- [#9845](https://github.com/better-auth/better-auth/pull/9845) [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Harden redirect-URI validation across the OAuth provider plugins. `isSafeUrlScheme` and `SafeUrlSchema` no longer call `URL.canParse`, which is absent on some supported runtimes and could throw or silently disable the dangerous-scheme check. They now parse with a `try`/`catch` fallback. `SafeUrlSchema` also rejects redirect URIs that contain a fragment component, per RFC 6749 §3.1.2.

- Updated dependencies [[`2d9781a`](https://github.com/better-auth/better-auth/commit/2d9781a83ddc7b51ecffbd7d24c28e4b917e2323), [`5a2d642`](https://github.com/better-auth/better-auth/commit/5a2d642bc7d940f4242df9b304818a8653ea2a10), [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f), [`9d3450a`](https://github.com/better-auth/better-auth/commit/9d3450ae23e8387d24adfb7bb1cb24cc6965b6e3)]:
  - better-auth@1.6.14
  - @better-auth/core@1.6.14

## 1.6.13

### Patch Changes

- [#9657](https://github.com/better-auth/better-auth/pull/9657) [`1e5b808`](https://github.com/better-auth/better-auth/commit/1e5b80847208cf839c9d45363ca19b8eab41c68a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Harden `private_key_jwt` and token endpoint client authentication, and add the helpers that make the fix structural.

  `@better-auth/core/oauth2` now exposes `encodeBasicCredentials` and `decodeBasicCredentials`, a round-trip-tested pair that follows RFC 6749 §2.3.1 (`application/x-www-form-urlencoded` each value, split on the first `:` only). The decoder accepts the scheme case-insensitively and tolerates one or more spaces before the credentials per RFC 7235 §2.1. `client_secret_basic` on the client side and the Better Auth OAuth provider on the server side both go through these helpers, so credentials containing reserved characters round-trip cleanly across the stack and headers like `basic xxx` or `Basic  xxx` are accepted.

  `createPrivateKeyJwtClientAssertionGetter` validates options eagerly. Unsupported algorithms (`HS256`, `none`), a JWK with no key material, and disagreement between an explicit `algorithm` and the JWK-embedded `alg` all throw at construction rather than on the first token request. `signPrivateKeyJwtClientAssertion` enforces the same checks for direct callers. **Breaking:** configurations that paired an unsupported JWK `alg` with a different explicit `algorithm` used to silently sign with the explicit option; they now fail at construction.

  `@better-auth/oauth-provider` rejects empty `jwks` payloads at the schema layer (`jwks: []` and `jwks: { keys: [] }`) so the documented client metadata contract matches what `checkOAuthClient` already enforces at runtime. Schema consumers (TypeScript, OpenAPI, generated SDKs) now see the constraint.

  The SSO `private_key_jwt` flow redirects with `error_description=no_private_key_available` when a `resolvePrivateKey` callback returns no `privateKeyJwk` or `privateKeyPem`. The redirect path previously short-circuited only when the resolver was absent entirely; an empty resolver return fell through into an internal signing error.

  `better-auth/test` adds `getHttpTestInstance`, a counterpart to `getTestInstance` that binds a real HTTP listener on an OS-assigned port and constructs the auth instance against the discovered URL. It removes the temp-server-then-rebind race that test files have been individually copy-pasting.

- [#9845](https://github.com/better-auth/better-auth/pull/9845) [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Harden redirect-URI validation across the OAuth provider plugins. `isSafeUrlScheme` and `SafeUrlSchema` no longer call `URL.canParse`, which is absent on some supported runtimes and could throw or silently disable the dangerous-scheme check. They now parse with a `try`/`catch` fallback. `SafeUrlSchema` also rejects redirect URIs that contain a fragment component, per RFC 6749 §3.1.2.

- Updated dependencies [[`e7eb45b`](https://github.com/better-auth/better-auth/commit/e7eb45b065903f5fccddae491696cb069814a3c8), [`03e6c94`](https://github.com/better-auth/better-auth/commit/03e6c94e965a7e87c1d44074b8e90257cb1f1cd2), [`1e5b808`](https://github.com/better-auth/better-auth/commit/1e5b80847208cf839c9d45363ca19b8eab41c68a), [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f)]:
  - better-auth@1.7.0-beta.4
  - @better-auth/core@1.7.0-beta.4

## 1.7.0-beta.3

### Patch Changes

- Updated dependencies [[`4e8e4c7`](https://github.com/better-auth/better-auth/commit/4e8e4c7fc5fb2723144cbf41c4a1bfa28de8d671), [`523f95c`](https://github.com/better-auth/better-auth/commit/523f95c10db24b790bbd75fe85c86c34d3465267), [`729c00d`](https://github.com/better-auth/better-auth/commit/729c00d74c94f558893da1e3a9ee86451d1b23da)]:
  - better-auth@1.7.0-beta.3
  - @better-auth/core@1.7.0-beta.3

## 1.7.0-beta.2

### Minor Changes

- [#9277](https://github.com/better-auth/better-auth/pull/9277) [`5c6de4e`](https://github.com/better-auth/better-auth/commit/5c6de4ed265e7aa30e7e42a0e493386cf3ad6c96) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): return RFC-compliant `{ error, error_description }` envelopes from validation failures

  An internal `createOAuthEndpoint` wrapper now translates zod validation failures into the envelope required by RFC 6749 §5.2, 7009 §2.2.1, 7662 §2.3, and 7591 §3.2.2. Failing issues are routed per field:
  - an absent required value maps to `errorCodesByField[name].missing` or the endpoint's `defaultError`.
  - an unsupported value (unknown enum member) maps to `errorCodesByField[name].invalid` or `defaultError`.
  - any other failure (wrong type, duplicated query params, invalid format, refinement) maps to `defaultError`, so RFC 6749 §3.1 malformed requests emit the endpoint's default code regardless of field.

  All six OAuth endpoints (`/oauth2/token`, `/oauth2/authorize`, `/oauth2/revoke`, `/oauth2/introspect`, `/oauth2/register`, `/oauth2/end-session`) now return RFC-compliant errors for malformed requests. `/oauth2/authorize` validation failures redirect to the relying party with `error`, `error_description`, echoed `state`, and `iss` whenever `client_id` and `redirect_uri` resolve against the registered client; requests without a trusted RP fall back to the server error page.

  Additional RFC compliance fixes on the same endpoints:
  - `/oauth2/revoke` and `/oauth2/introspect` now ignore an unknown `token_type_hint` instead of rejecting it. RFC 7009 §2.2.1 and RFC 7662 §2.1 reserve `unsupported_token_type` for the token itself, not the hint value; servers MAY ignore unrecognized hints and search across supported token types.
  - `/oauth2/authorize` error redirects now respect OIDC Core 1.0 §5 response modes. Errors for `response_type=token` or `id_token` are delivered in the URL fragment per RFC 6749 §4.2.2.1; an explicit `response_mode=query` overrides the default.

### Patch Changes

- Updated dependencies [[`9aed910`](https://github.com/better-auth/better-auth/commit/9aed910499eb4cbc3dd0c395ff5534893daab7a4), [`acbd6ef`](https://github.com/better-auth/better-auth/commit/acbd6ef69f88ea54174446ac0465a426bad7ca09), [`954b664`](https://github.com/better-auth/better-auth/commit/954b664f4f251f8dd028451dab3ab43067dbf890), [`39d6af2`](https://github.com/better-auth/better-auth/commit/39d6af2a392dc41018a036d1d909dc48c09749c9)]:
  - better-auth@1.7.0-beta.2
  - @better-auth/core@1.7.0-beta.2

## 1.7.0-beta.1

### Minor Changes

- [#9069](https://github.com/better-auth/better-auth/pull/9069) [`c7d2253`](https://github.com/better-auth/better-auth/commit/c7d22539ec4f7322d9625ae2953d397c3863d097) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Rewrite the generic OAuth plugin as a first-class social provider with OAuth 2.1 security defaults. Providers now use `signIn.social` + `callback/:id` instead of dedicated plugin endpoints, with PKCE required by default (OAuth 2.1), RFC 9207 issuer validation, OIDC auto-discovery with `openid` scope injection, and typed provider IDs.

  **Breaking changes:**
  - `signIn.oauth2({ providerId })` replaced by `signIn.social({ provider })`
  - `oauth2.link()` replaced by `linkSocial()`
  - Callback URL changed from `/api/auth/oauth2/callback/:id` to `/api/auth/callback/:id`
  - `genericOAuthClient()` removed; generic OAuth providers now use the standard social client APIs
  - `pkce` defaults to `true` (was `false`); set `pkce: false` for providers that reject PKCE
  - `authorizationUrlParams` and `tokenUrlParams` only accept `Record<string, string>`
  - `issuer` and `requireIssuerValidation` config fields removed; issuer validation is automatic via OIDC discovery
  - `mapProfileToUser` profile typed as `OAuth2UserInfo & Record<string, unknown>`

- [#9079](https://github.com/better-auth/better-auth/pull/9079) [`6f2948e`](https://github.com/better-auth/better-auth/commit/6f2948e87bb5fa14bd2174a91f7143e1eced1b87) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider): compute `at_hash` in ID tokens per OIDC Core §3.1.3.6

  ID tokens issued alongside an access token now include the `at_hash` claim, which cryptographically binds the two tokens to prevent token substitution attacks. The hash algorithm is selected based on the actual signing key's algorithm (EdDSA/Ed25519 uses SHA-512, RS/ES/PS384 uses SHA-384, RS/ES/PS512 uses SHA-512, all others use SHA-256).

  A new `resolveSigningKey()` export is available from `better-auth/plugins` to resolve the current JWKS signing key (including its algorithm). When using a custom `jwt.sign` callback, the signed ID token's header is validated against the declared algorithm to prevent `at_hash` mismatches.

### Patch Changes

- [#9123](https://github.com/better-auth/better-auth/pull/9123) [`e2e25a4`](https://github.com/better-auth/better-auth/commit/e2e25a49545f3e386cfcc4e86b33c1796a1430b1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): override confidential auth methods to public in unauthenticated DCR

  When `allowUnauthenticatedClientRegistration` is enabled, unauthenticated DCR
  requests that specify `client_secret_post`, `client_secret_basic`, or omit
  `token_endpoint_auth_method` (which defaults to `client_secret_basic` per
  [RFC 7591 §2](https://datatracker.ietf.org/doc/html/rfc7591#section-2)) are
  now silently overridden to `token_endpoint_auth_method: "none"` (public client)
  instead of being rejected with HTTP 401.

  This follows [RFC 7591 §3.2.1](https://datatracker.ietf.org/doc/html/rfc7591#section-3.2.1),
  which allows the server to "reject or replace any of the client's requested
  metadata values submitted during the registration and substitute them with
  suitable values." The registration response communicates the actual method
  back to the client, allowing compliant clients to adjust.

  This fixes interoperability with real-world MCP clients (Claude, Codex, Factory
  Droid, and others) that send `token_endpoint_auth_method: "client_secret_post"`
  in their DCR payload because the server metadata advertises it in
  `token_endpoint_auth_methods_supported`.

  Closes [#8588](https://github.com/better-auth/better-auth/issues/8588)

- [#9131](https://github.com/better-auth/better-auth/pull/9131) [`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - harden dynamic `baseURL` handling for direct `auth.api.*` calls and plugin metadata helpers

  **Direct `auth.api.*` calls**
  - Throw `APIError` with a clear message when the baseURL can't be resolved (no source and no `fallback`), instead of leaving `ctx.context.baseURL = ""` for downstream plugins to crash on.
  - Convert `allowedHosts` mismatches on the direct-API path to `APIError`.
  - Honor `advanced.trustedProxyHeaders` on the dynamic path (default `true`, unchanged). Previously `x-forwarded-host` / `-proto` were unconditionally trusted with `allowedHosts`; they now go through the same gate as the static path. The default flip to `false` ships in a follow-up PR.
  - `resolveRequestContext` rehydrates `trustedProviders` and cookies per call (in addition to `trustedOrigins`). User-defined `trustedOrigins(req)` / `trustedProviders(req)` callbacks receive a `Request` synthesized from forwarded headers when no full `Request` is available.
  - Infer `http` for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`) on the headers-only protocol fallback, so local-dev calls don't silently resolve to `https://localhost:3000`.
  - `hasRequest` uses `isRequestLike`, which now rejects objects that spoof `Symbol.toStringTag` without a real `url` / `headers.get` shape.

  **Plugin metadata helpers**
  - `oauthProviderAuthServerMetadata`, `oauthProviderOpenIdConfigMetadata`, `oAuthDiscoveryMetadata`, and `oAuthProtectedResourceMetadata` forward the incoming request to their chained `auth.api` calls, so `issuer` and discovery URLs reflect the request host on dynamic configs.
  - `withMcpAuth` forwards the incoming request to `getMcpSession`, threads `trustedProxyHeaders`, and emits a bare `Bearer` challenge when `baseURL` can't be resolved (instead of `Bearer resource_metadata="undefined/..."`).
  - `metadataResponse` in `@better-auth/oauth-provider` normalizes headers via `new Headers()` so callers can pass `Headers`, tuple arrays, or records without silently dropping entries.

- [#9118](https://github.com/better-auth/better-auth/pull/9118) [`314e06f`](https://github.com/better-auth/better-auth/commit/314e06f0fd84ac90b55b5430624a74c5a8d62bfd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider): add `customTokenResponseFields` callback and Zod validation for authorization codes

  Add `customTokenResponseFields` callback to `OAuthOptions` for injecting custom fields into token endpoint responses across all grant types. Standard OAuth fields (`access_token`, `token_type`, etc.) cannot be overridden. Follows the same pattern as `customAccessTokenClaims` and `customIdTokenClaims`.

  Authorization code verification values are now validated with a Zod schema at deserialization, consistently returning `invalid_verification` errors for malformed or corrupted values instead of potential 500s.

- Updated dependencies [[`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45), [`484ce6a`](https://github.com/better-auth/better-auth/commit/484ce6a262c39b9c1be91d37774a2a13de3a5a1f), [`f875897`](https://github.com/better-auth/better-auth/commit/f8758975ae475429d56b34aa6067e304ee973c8f), [`c7d2253`](https://github.com/better-auth/better-auth/commit/c7d22539ec4f7322d9625ae2953d397c3863d097), [`9a6d475`](https://github.com/better-auth/better-auth/commit/9a6d4759cd4451f0535d53f171bcfc8891c41db7), [`513dabb`](https://github.com/better-auth/better-auth/commit/513dabb132e2c08a5b6d3b7e88dd397fcd66c1af), [`6f2948e`](https://github.com/better-auth/better-auth/commit/6f2948e87bb5fa14bd2174a91f7143e1eced1b87)]:
  - better-auth@1.7.0-beta.1
  - @better-auth/core@1.7.0-beta.1

## 1.7.0-beta.0

### Minor Changes

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`93d3871`](https://github.com/better-auth/better-auth/commit/93d3871bd2f7c2fdd423c4c88a22a50b6333e656) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add `private_key_jwt` (RFC 7523) client authentication across the stack. Servers verify JWT client assertions signed with asymmetric keys; clients sign them for authorization code, refresh, and client credentials flows.

### Patch Changes

- Updated dependencies [[`6ce30cf`](https://github.com/better-auth/better-auth/commit/6ce30cf13853619b9022e93bd6ecb956bc32482d), [`f6428d0`](https://github.com/better-auth/better-auth/commit/f6428d02fcabc2e628f39b0e402f1a6eb0602649), [`c5066fe`](https://github.com/better-auth/better-auth/commit/c5066fe5d68babf2376cfc63d813de5542eca463), [`5f84335`](https://github.com/better-auth/better-auth/commit/5f84335815d75410320bdfa665a6712d3416b04f), [`93d3871`](https://github.com/better-auth/better-auth/commit/93d3871bd2f7c2fdd423c4c88a22a50b6333e656), [`544f1c6`](https://github.com/better-auth/better-auth/commit/544f1c63c9826831d96a126fbe568d8a8a8fde68)]:
  - better-auth@1.7.0-beta.0
  - @better-auth/core@1.7.0-beta.0

## 1.6.10

### Patch Changes

- [#9344](https://github.com/better-auth/better-auth/pull/9344) [`408a307`](https://github.com/better-auth/better-auth/commit/408a3076bdd5b450c96bdad82be797ac8a8d3f83) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): bind consent-accept postLogin skip to the signing session

  When `authorize` emits a signed redirect past the postLogin gate it now
  records `ba_pl=<sessionId>` in the signed authorization query. On consent
  accept, `authorizeEndpoint` is called with `{ postLogin: true }` only when
  the incoming signed query's marker matches the current session's id;
  otherwise it re-enters `authorize` with `postLogin.shouldRedirect` still
  enforced. Resolves the post-consent bounce back to the postLogin page for
  `setActive`-driven flows, blocks a direct POST to `/oauth2/consent` with
  a pre-postLogin signed query from skipping `shouldRedirect`, and prevents
  a different or newly logged-in session from re-using another session's
  marker to skip `shouldRedirect`.

- [#9389](https://github.com/better-auth/better-auth/pull/9389) [`f7bc1c7`](https://github.com/better-auth/better-auth/commit/f7bc1c73490d657a8ffa92a58ecfa9d8403d4fda) Thanks [@zllovesuki](https://github.com/zllovesuki)! - Add indexes to OAuth provider foreign-key fields in generated schemas.

- [#9344](https://github.com/better-auth/better-auth/pull/9344) [`408a307`](https://github.com/better-auth/better-auth/commit/408a3076bdd5b450c96bdad82be797ac8a8d3f83) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): complete stale `prompt=login consent` continuations after forced login

  Consent continuations now carry the signed authorization request issue time and
  only clear a lingering `login` prompt when the active session was created for
  that request. This preserves forced reauthentication semantics while avoiding
  the loop where a completed reauthentication is sent back to `/login`.

- [#9406](https://github.com/better-auth/better-auth/pull/9406) [`d427d1d`](https://github.com/better-auth/better-auth/commit/d427d1dba91db8861d935ca5838f49eb7e617f67) Thanks [@cyphercodes](https://github.com/cyphercodes)! - Export OAuth provider helper types used by public declarations so downstream declaration emit can name auth instances portably.

- [#9324](https://github.com/better-auth/better-auth/pull/9324) [`6b03a45`](https://github.com/better-auth/better-auth/commit/6b03a45a14d905aa070068290adfedfd4c5f4e2d) Thanks [@dvanmali](https://github.com/dvanmali)! - Make `sessionId` optional in refresh token types to match the refresh token schema.

- Updated dependencies [[`1e0f26d`](https://github.com/better-auth/better-auth/commit/1e0f26d4c83608d14a533f33458ade0f8504fd16), [`8c1e917`](https://github.com/better-auth/better-auth/commit/8c1e91757d91d103c332e90201c39ce5892c37e8), [`b2d655c`](https://github.com/better-auth/better-auth/commit/b2d655c77c7c627ada17456d1de106fdce6fa18e), [`09f1327`](https://github.com/better-auth/better-auth/commit/09f1327acb9c6bbfeb272dc62c7013172cf33153), [`906b7b3`](https://github.com/better-auth/better-auth/commit/906b7b34a710d49798e166395da2bcd2be13ef46), [`e9c978e`](https://github.com/better-auth/better-auth/commit/e9c978e2af9e61d35f50fd040305cbb8fdda32ba), [`e71aad3`](https://github.com/better-auth/better-auth/commit/e71aad3b6d67502cfb770fa8890f3ab58c537114), [`80a655d`](https://github.com/better-auth/better-auth/commit/80a655d271dcae5f785a70f13be60f80fb828cf1), [`15ff28a`](https://github.com/better-auth/better-auth/commit/15ff28a957a18df8ecd2aa08d66b94c91ae9a6a4), [`88a7c67`](https://github.com/better-auth/better-auth/commit/88a7c678f4db3f7da580d53071b2595b92354a45), [`9a7b51d`](https://github.com/better-auth/better-auth/commit/9a7b51d0d3dfbc6b2697fe5f9edd0bb480bdf89b), [`1b25902`](https://github.com/better-auth/better-auth/commit/1b259024dcd1bbbc08559ee057f22c01929a72a7), [`cf59136`](https://github.com/better-auth/better-auth/commit/cf591360e72a8d01741618cd61cdeea84cf8398a), [`a597ee0`](https://github.com/better-auth/better-auth/commit/a597ee01ed4e6d85aba5ee9f15100acc578390d9), [`fc02ced`](https://github.com/better-auth/better-auth/commit/fc02cedb708e2b5987a177539a903cc35155a426), [`9f1ef1f`](https://github.com/better-auth/better-auth/commit/9f1ef1f7e5500e0b3dbe2a18e25e3519847cd7a9), [`36ef808`](https://github.com/better-auth/better-auth/commit/36ef808c6cedec6eeb9a3a4e6790e0ab46d96ff3), [`c1336c5`](https://github.com/better-auth/better-auth/commit/c1336c563d45f93ca3fd4da4e6c767fc267d86d0), [`3a9a2c3`](https://github.com/better-auth/better-auth/commit/3a9a2c37eeab1d0c98845a47642d4dc27fe54ceb), [`fde0432`](https://github.com/better-auth/better-auth/commit/fde043207ef3d5a5e1f74aa5ddabf77d523d52d4), [`2220a6d`](https://github.com/better-auth/better-auth/commit/2220a6d6c25ebd24c8568131636389dc0c12f82b)]:
  - better-auth@1.6.10
  - @better-auth/core@1.6.10

## 1.6.9

### Patch Changes

- Updated dependencies [[`815ecf6`](https://github.com/better-auth/better-auth/commit/815ecf62b6f6c5bf656ab55da393ce63d7eed0a6)]:
  - @better-auth/core@1.6.9
  - better-auth@1.6.9

## 1.6.8

### Patch Changes

- [#9328](https://github.com/better-auth/better-auth/pull/9328) [`8e3cc34`](https://github.com/better-auth/better-auth/commit/8e3cc3453c8e0b066dd3ba3d492d9494a1670d62) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): accept authorization-code flows without `state`

  Align authorization-code verification with the authorize endpoint and OAuth/OIDC semantics by treating `state` as optional for the authorization server. The provider still echoes `state` when present, and Better Auth client helpers continue to generate and validate it.

- Updated dependencies [[`856ab24`](https://github.com/better-auth/better-auth/commit/856ab2426c0dce7377ee1ca26dbb7d9e52fb6429), [`9aa8e63`](https://github.com/better-auth/better-auth/commit/9aa8e63de84549634216e13e407cf6d8aa61acc3)]:
  - better-auth@1.6.8
  - @better-auth/core@1.6.8

## 1.6.7

### Patch Changes

- [#9244](https://github.com/better-auth/better-auth/pull/9244) [`4e0e6e1`](https://github.com/better-auth/better-auth/commit/4e0e6e1fd32705063cf4831c0339212066aa369f) Thanks [@TanishValesha](https://github.com/TanishValesha)! - read OAuth2 userinfo `Authorization` from `ctx.headers` when `ctx.request` is absent, so `auth.api.oauth2UserInfo({ headers })` matches HTTP `GET /oauth2/userinfo`.

- Updated dependencies [[`307196a`](https://github.com/better-auth/better-auth/commit/307196a405e067f4a863de2ed68528e8d4bdc162), [`4a180f0`](https://github.com/better-auth/better-auth/commit/4a180f0b0c084c59e7b006058d3fdbd8542face5), [`4f373ee`](https://github.com/better-auth/better-auth/commit/4f373eed8a42e02460dbd2ee9973b9493cea04eb), [`e1b1cfc`](https://github.com/better-auth/better-auth/commit/e1b1cfc7a262c8bf0c383a7b2b1d140472d33e56), [`d053a45`](https://github.com/better-auth/better-auth/commit/d053a4583e0db9132e52a100ae33e13d040a6bae)]:
  - better-auth@1.6.7
  - @better-auth/core@1.6.7

## 1.6.6

### Patch Changes

- [#9226](https://github.com/better-auth/better-auth/pull/9226) [`e64ff72`](https://github.com/better-auth/better-auth/commit/e64ff720fb8514cb78aedd1660223d8b948284da) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Consolidate host/IP classification behind `@better-auth/core/utils/host` and close several loopback/SSRF bypasses that the previous per-package regex checks missed.

  **Electron user-image proxy: SSRF bypasses closed (`@better-auth/electron`).** `fetchUserImage` previously gated outbound requests with a bespoke IPv4/IPv6 regex that missed multiple vectors. All of the following were reachable in production and are now blocked:
  - `http://tenant.localhost/` and other `*.localhost` names (RFC 6761 reserves the entire TLD for loopback).
  - `http://[::ffff:169.254.169.254]/` (IPv4-mapped IPv6 to AWS IMDS, the classic SSRF bypass).
  - `http://metadata.google.internal/`, `http://metadata.goog/` (GCP instance metadata).
  - `http://instance-data/`, `http://instance-data.ec2.internal/` (AWS IMDS alternate FQDNs).
  - `http://100.100.100.200/` (Alibaba Cloud IMDS; lives in RFC 6598 shared address space `100.64/10`, which the old regex did not cover).
  - `http://0.0.0.0:PORT/` (the Linux/macOS kernel routes the unspecified address to loopback: Oligo's "0.0.0.0 Day").
  - `http://[fc00::...]/`, `http://[fd00::...]/` (IPv6 ULA per RFC 4193) and IPv6 link-local `fe80::/10`, neither of which the regex recognized.

  Documentation ranges (RFC 5737 / RFC 3849), benchmarking (`198.18/15`), multicast, and broadcast are also now rejected.

  **`better-auth`: `0.0.0.0` is no longer treated as loopback.** The previous `isLoopbackHost` implementation in `packages/better-auth/src/utils/url.ts` classified `0.0.0.0` alongside `127.0.0.1` / `::1` / `localhost`. `0.0.0.0` is the unspecified address, not loopback; treating it as such lets browser-origin requests reach localhost-bound dev services (Oligo's "0.0.0.0 Day"). The helper now accepts the full `127.0.0.0/8` range and any `*.localhost` name, and rejects `0.0.0.0`.

  **`better-auth`: trusted-origin substring hardening.** `getTrustedOrigins` previously used `host.includes("localhost") || host.includes("127.0.0.1")` when deciding whether to add an `http://` variant for a dynamic `baseURL.allowedHosts` entry. Misconfigurations like `evil-localhost.com` or `127.0.0.1.nip.io` would incorrectly gain an HTTP origin in the trust list. The check now uses the shared classifier, so only real loopback hosts get the HTTP variant.

  **`@better-auth/oauth-provider`: RFC 8252 compliance.**
  - §7.3 redirect URI matching now accepts the full `127.0.0.0/8` range (not just `127.0.0.1`) plus `[::1]`, with port-flexible comparison. Port-flexible matching is limited to IP literals; DNS names such as `localhost` continue to use exact-string matching per §8.3 ("NOT RECOMMENDED" for loopback).
  - `validateIssuerUrl` uses the shared loopback check rather than a two-hostname literal comparison.

  **New module: `@better-auth/core/utils/host`.** Exposes `classifyHost`, `isLoopbackIP`, `isLoopbackHost`, and `isPublicRoutableHost`. One RFC 6890 / RFC 6761 / RFC 8252 implementation that handles IPv4, IPv6 (including bracketed literals, zone IDs, IPv4-mapped addresses, and 6to4 / NAT64 / Teredo tunnel forms with embedded-IPv4 recursion), and FQDNs, with a curated cloud-metadata FQDN set. All bespoke loopback/private/link-local checks across the monorepo now route through it.

- Updated dependencies [[`b5742f9`](https://github.com/better-auth/better-auth/commit/b5742f9d08d7c6ae0848279b79c8bcc0a09082d7), [`4debfb6`](https://github.com/better-auth/better-auth/commit/4debfb600ff448f3e63ed242a2fb5a2c41654be1), [`9ea7eb1`](https://github.com/better-auth/better-auth/commit/9ea7eb1eab28d50d40836ab4e2cbe5a81c4da1aa), [`a844c7d`](https://github.com/better-auth/better-auth/commit/a844c7dd087715678787cb10bf9670fad46e535b), [`ab4c10f`](https://github.com/better-auth/better-auth/commit/ab4c10fbc09defcd851d614acecc111cc114b543), [`a61083e`](https://github.com/better-auth/better-auth/commit/a61083e023163d0a14d9e886ce556ba459677428), [`e64ff72`](https://github.com/better-auth/better-auth/commit/e64ff720fb8514cb78aedd1660223d8b948284da)]:
  - @better-auth/core@1.6.6
  - better-auth@1.6.6

## 1.6.5

### Patch Changes

- [`5b900a2`](https://github.com/better-auth/better-auth/commit/5b900a2b43a734ecde6b624b92a4e21468376012) Thanks [@chdanielmueller](https://github.com/chdanielmueller)! - fix(oauth-provider): enforce client privilege checks on OAuth client creation

- Updated dependencies [[`938dd80`](https://github.com/better-auth/better-auth/commit/938dd80e2debfab7f7ef480792a5e63876e779d9), [`0538627`](https://github.com/better-auth/better-auth/commit/05386271ca143d07416297611d3b31e6c20e2f2a)]:
  - better-auth@1.6.5
  - @better-auth/core@1.6.5

## 1.6.4

### Patch Changes

- Updated dependencies [[`9aed910`](https://github.com/better-auth/better-auth/commit/9aed910499eb4cbc3dd0c395ff5534893daab7a4), [`acbd6ef`](https://github.com/better-auth/better-auth/commit/acbd6ef69f88ea54174446ac0465a426bad7ca09), [`39d6af2`](https://github.com/better-auth/better-auth/commit/39d6af2a392dc41018a036d1d909dc48c09749c9)]:
  - better-auth@1.6.4
  - @better-auth/core@1.6.4

## 1.6.3

### Patch Changes

- [#9123](https://github.com/better-auth/better-auth/pull/9123) [`e2e25a4`](https://github.com/better-auth/better-auth/commit/e2e25a49545f3e386cfcc4e86b33c1796a1430b1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): override confidential auth methods to public in unauthenticated DCR

  When `allowUnauthenticatedClientRegistration` is enabled, unauthenticated DCR
  requests that specify `client_secret_post`, `client_secret_basic`, or omit
  `token_endpoint_auth_method` (which defaults to `client_secret_basic` per
  [RFC 7591 §2](https://datatracker.ietf.org/doc/html/rfc7591#section-2)) are
  now silently overridden to `token_endpoint_auth_method: "none"` (public client)
  instead of being rejected with HTTP 401.

  This follows [RFC 7591 §3.2.1](https://datatracker.ietf.org/doc/html/rfc7591#section-3.2.1),
  which allows the server to "reject or replace any of the client's requested
  metadata values submitted during the registration and substitute them with
  suitable values." The registration response communicates the actual method
  back to the client, allowing compliant clients to adjust.

  This fixes interoperability with real-world MCP clients (Claude, Codex, Factory
  Droid, and others) that send `token_endpoint_auth_method: "client_secret_post"`
  in their DCR payload because the server metadata advertises it in
  `token_endpoint_auth_methods_supported`.

  Closes [#8588](https://github.com/better-auth/better-auth/issues/8588)

- [#9131](https://github.com/better-auth/better-auth/pull/9131) [`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - harden dynamic `baseURL` handling for direct `auth.api.*` calls and plugin metadata helpers

  **Direct `auth.api.*` calls**
  - Throw `APIError` with a clear message when the baseURL can't be resolved (no source and no `fallback`), instead of leaving `ctx.context.baseURL = ""` for downstream plugins to crash on.
  - Convert `allowedHosts` mismatches on the direct-API path to `APIError`.
  - Honor `advanced.trustedProxyHeaders` on the dynamic path (default `true`, unchanged). Previously `x-forwarded-host` / `-proto` were unconditionally trusted with `allowedHosts`; they now go through the same gate as the static path. The default flip to `false` ships in a follow-up PR.
  - `resolveRequestContext` rehydrates `trustedProviders` and cookies per call (in addition to `trustedOrigins`). User-defined `trustedOrigins(req)` / `trustedProviders(req)` callbacks receive a `Request` synthesized from forwarded headers when no full `Request` is available.
  - Infer `http` for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`) on the headers-only protocol fallback, so local-dev calls don't silently resolve to `https://localhost:3000`.
  - `hasRequest` uses `isRequestLike`, which now rejects objects that spoof `Symbol.toStringTag` without a real `url` / `headers.get` shape.

  **Plugin metadata helpers**
  - `oauthProviderAuthServerMetadata`, `oauthProviderOpenIdConfigMetadata`, `oAuthDiscoveryMetadata`, and `oAuthProtectedResourceMetadata` forward the incoming request to their chained `auth.api` calls, so `issuer` and discovery URLs reflect the request host on dynamic configs.
  - `withMcpAuth` forwards the incoming request to `getMcpSession`, threads `trustedProxyHeaders`, and emits a bare `Bearer` challenge when `baseURL` can't be resolved (instead of `Bearer resource_metadata="undefined/..."`).
  - `metadataResponse` in `@better-auth/oauth-provider` normalizes headers via `new Headers()` so callers can pass `Headers`, tuple arrays, or records without silently dropping entries.

- [#9118](https://github.com/better-auth/better-auth/pull/9118) [`314e06f`](https://github.com/better-auth/better-auth/commit/314e06f0fd84ac90b55b5430624a74c5a8d62bfd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - feat(oauth-provider): add `customTokenResponseFields` callback and Zod validation for authorization codes

  Add `customTokenResponseFields` callback to `OAuthOptions` for injecting custom fields into token endpoint responses across all grant types. Standard OAuth fields (`access_token`, `token_type`, etc.) cannot be overridden. Follows the same pattern as `customAccessTokenClaims` and `customIdTokenClaims`.

  Authorization code verification values are now validated with a Zod schema at deserialization, consistently returning `invalid_verification` errors for malformed or corrupted values instead of potential 500s.

- Updated dependencies [[`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45), [`484ce6a`](https://github.com/better-auth/better-auth/commit/484ce6a262c39b9c1be91d37774a2a13de3a5a1f), [`f875897`](https://github.com/better-auth/better-auth/commit/f8758975ae475429d56b34aa6067e304ee973c8f), [`6ce30cf`](https://github.com/better-auth/better-auth/commit/6ce30cf13853619b9022e93bd6ecb956bc32482d), [`f6428d0`](https://github.com/better-auth/better-auth/commit/f6428d02fcabc2e628f39b0e402f1a6eb0602649), [`9a6d475`](https://github.com/better-auth/better-auth/commit/9a6d4759cd4451f0535d53f171bcfc8891c41db7), [`513dabb`](https://github.com/better-auth/better-auth/commit/513dabb132e2c08a5b6d3b7e88dd397fcd66c1af), [`c5066fe`](https://github.com/better-auth/better-auth/commit/c5066fe5d68babf2376cfc63d813de5542eca463), [`5f84335`](https://github.com/better-auth/better-auth/commit/5f84335815d75410320bdfa665a6712d3416b04f)]:
  - better-auth@1.6.3
  - @better-auth/core@1.6.3

## 1.6.2

### Patch Changes

- [#9060](https://github.com/better-auth/better-auth/pull/9060) [`4c829bf`](https://github.com/better-auth/better-auth/commit/4c829bf2892a7fbf9f137f9bc9972b0c8fff12b5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix(oauth-provider): preserve multi-valued query params through prompt redirects
  - `serializeAuthorizationQuery` now uses `params.append()` for array values instead of `String(array)` which collapsed them into a single comma-joined entry.
  - `deleteFromPrompt` return type widens from `Record<string, string>` to `Record<string, string | string[]>`. The previous type was incorrect — `Object.fromEntries()` silently dropped duplicate keys, so the narrower type only held because the data was being corrupted.

- [#8998](https://github.com/better-auth/better-auth/pull/8998) [`c6922dc`](https://github.com/better-auth/better-auth/commit/c6922dce8edaed9293ce8d8962fa6ec03dafb2ce) Thanks [@dvanmali](https://github.com/dvanmali)! - Typescript specifies skip_consent type never and errors through zod

- Updated dependencies [[`9deb793`](https://github.com/better-auth/better-auth/commit/9deb7936aba7931f2db4b460141f476508f11bfd), [`2cbcb9b`](https://github.com/better-auth/better-auth/commit/2cbcb9baacdd8e6fa1ed605e9b788f8922f0a8c2), [`b20fa42`](https://github.com/better-auth/better-auth/commit/b20fa424c379396f0b86f94fbac1604e4a17fe19), [`608d8c3`](https://github.com/better-auth/better-auth/commit/608d8c3082c2d6e52c6ca6a8f38348619869b1ae), [`8409843`](https://github.com/better-auth/better-auth/commit/84098432ad8432fe33b3134d933e574259f3430a), [`e78a7b1`](https://github.com/better-auth/better-auth/commit/e78a7b120d56b7320cc8d818270e20057963a7b2)]:
  - better-auth@1.6.2
  - @better-auth/core@1.6.2

## 1.6.1

### Patch Changes

- Updated dependencies [[`2e537df`](https://github.com/better-auth/better-auth/commit/2e537df5f7f2a4263f52cce74d7a64a0a947792b), [`f61ad1c`](https://github.com/better-auth/better-auth/commit/f61ad1cab7360e4460e6450904e97498298a79d5), [`7495830`](https://github.com/better-auth/better-auth/commit/749583065958e8a310badaa5ea3acc8382dc0ca2)]:
  - better-auth@1.6.1
  - @better-auth/core@1.6.1

## 1.6.0

### Minor Changes

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add optional version field to the plugin interface and expose version from all built-in plugins

### Patch Changes

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Only require storeSessionInDatabase when secondaryStorage is configured

- [#8632](https://github.com/better-auth/better-auth/pull/8632) [`e5091ee`](https://github.com/better-auth/better-auth/commit/e5091ee1e64fcbe69bdeb4ed86e774e32ca85d7d) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - fix PAR scope loss, loopback redirect matching, and DCR skip_consent
  - **PAR (RFC 9126)**: resolve `request_uri` into stored params before processing; discard front-channel URL params per §4 to prevent prompt/scope injection
  - **Loopback (RFC 8252 §7.3)**: port-agnostic redirect URI matching for `127.0.0.1` and `[::1]`; scheme, host, path, and query must still match
  - **DCR**: accept `skip_consent` in schema but reject it during dynamic registration to prevent privilege escalation
  - **Serialization**: fix `oAuthState` query serialization and preserve non-string values like `max_age`

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Allow customIdTokenClaims to override acr and auth_time in ID tokens

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Handle dynamic baseURL config in init without crashing on object-format URLs

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Normalize session timestamps before deriving OIDC auth_time across adapter shapes

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Return JSON redirects from post-login OAuth continuation to fix CORS-blocked 302 responses

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Enforce database-backed sessions when secondary storage is enabled to fail fast at initialization

- Updated dependencies [[`dd537cb`](https://github.com/better-auth/better-auth/commit/dd537cbdeb618abe9e274129f1670d0c03e89ae5), [`bd9bd58`](https://github.com/better-auth/better-auth/commit/bd9bd58f8768b2512f211c98c227148769d533c5), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`469eee6`](https://github.com/better-auth/better-auth/commit/469eee6d846b32a43f36b418868e6a4c916382dc), [`560230f`](https://github.com/better-auth/better-auth/commit/560230f751dfc5d6efc8f7f3f12e5970c9ba09ea)]:
  - better-auth@1.6.0
  - @better-auth/core@1.6.0

## 1.6.0-beta.0

### Minor Changes

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Add optional version field to the plugin interface and expose version from all built-in plugins

### Patch Changes

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Only require storeSessionInDatabase when secondaryStorage is configured

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Allow customIdTokenClaims to override acr and auth_time in ID tokens

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Handle dynamic baseURL config in init without crashing on object-format URLs

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Normalize session timestamps before deriving OIDC auth_time across adapter shapes

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Return JSON redirects from post-login OAuth continuation to fix CORS-blocked 302 responses

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Enforce database-backed sessions when secondary storage is enabled to fail fast at initialization

- Updated dependencies [[`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b)]:
  - better-auth@1.6.0-beta.0
  - @better-auth/core@1.6.0-beta.0
