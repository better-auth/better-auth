import type { BetterAuthPluginDBSchema } from "@better-auth/core/db";

export const schema = {
	oauthClient: {
		modelName: "oauthClient",
		fields: {
			// Important Fields
			clientId: {
				type: "string",
				unique: true,
				required: true,
			},
			clientSecret: {
				type: "string",
				required: false,
			},
			clientDiscoveryId: {
				type: "string",
				required: false,
			},
			disabled: {
				type: "boolean",
				defaultValue: false,
				required: false,
			},
			skipConsent: {
				type: "boolean",
				required: false,
			},
			enableEndSession: {
				type: "boolean",
				required: false,
			},
			subjectType: {
				type: "string",
				required: false,
			},
			idTokenSignedResponseAlg: {
				type: "string",
				required: false,
			},
			sectorIdentifier: {
				type: "string",
				required: false,
			},
			scopes: {
				type: "string[]",
				required: false,
			},
			clientCredentialsScopes: {
				type: "string[]",
				required: false,
				defaultValue: [],
			},
			// Recommended client data
			userId: {
				type: "string",
				required: false,
				references: {
					model: "user",
					field: "id",
				},
				index: true,
			},
			createdAt: {
				type: "date",
				required: false,
			},
			updatedAt: {
				type: "date",
				required: false,
			},
			expiresAt: {
				type: "date",
				required: false,
			},
			// UI Metadata
			name: {
				type: "string",
				required: false,
			},
			uri: {
				type: "string",
				required: false,
			},
			icon: {
				type: "string",
				required: false,
			},
			contacts: {
				type: "string[]",
				required: false,
			},
			tos: {
				type: "string",
				required: false,
			},
			policy: {
				type: "string",
				required: false,
			},
			// User Software Identifiers
			softwareId: {
				type: "string",
				required: false,
			},
			softwareVersion: {
				type: "string",
				required: false,
			},
			softwareStatement: {
				type: "string",
				required: false,
			},
			// Authentication Metadata
			redirectUris: {
				type: "string[]",
				required: true,
			},
			postLogoutRedirectUris: {
				type: "string[]",
				required: false,
			},
			backchannelLogoutUri: {
				type: "string",
				required: false,
			},
			backchannelLogoutSessionRequired: {
				type: "boolean",
				required: false,
			},
			frontchannelLogoutUri: {
				type: "string",
				required: false,
			},
			frontchannelLogoutSessionRequired: {
				type: "boolean",
				required: false,
			},
			tokenEndpointAuthMethod: {
				type: "string",
				required: false,
			},
			applicationType: {
				type: "string",
				required: false,
			},
			jwks: {
				type: "string",
				required: false,
			},
			jwksUri: {
				type: "string",
				required: false,
			},
			grantTypes: {
				type: "string[]",
				required: false,
			},
			responseTypes: {
				type: "string[]",
				required: false,
			},
			requirePKCE: {
				type: "boolean",
				required: false,
			},
			dpopBoundAccessTokens: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			requirePushedAuthorizationRequests: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			// All other metadata
			referenceId: {
				type: "string",
				required: false,
			},
			metadata: {
				type: "json",
				required: false,
			},
		},
	},
	/**
	 * A protected resource the authorization server issues access tokens for.
	 *
	 * Stores admin-managed resources, admin overrides for fields omitted from
	 * plugin `resources` config, and placeholder rows created when a client is
	 * linked to a configured resource. A null value on any policy column means
	 * "inherit the plugin-level default at token issuance time".
	 *
	 * @see RFC 8707 (Resource Indicators) - `identifier` is the `resource` parameter value
	 * @see RFC 9068 §2.2 - `customClaims` cannot override reserved JWT claims (enforced server-side)
	 */
	oauthResource: {
		modelName: "oauthResource",
		fields: {
			// Business key used in the `aud` claim and as the RFC 8707 `resource` value.
			identifier: {
				type: "string",
				required: true,
				unique: true,
			},
			// Human-friendly label for admin UIs.
			name: {
				type: "string",
				required: true,
			},
			// Token policy — null means "inherit plugin default at issuance time".
			accessTokenTtl: {
				type: "number",
				required: false,
			},
			refreshTokenTtl: {
				type: "number",
				required: false,
			},
			// "jwt" or "opaque"; null inherits `resourceDefaults`, then "jwt".
			accessTokenFormat: {
				type: "string",
				required: false,
			},
			// Signing — when set, overrides the JWT plugin's getLatestKey() default.
			signingAlgorithm: {
				type: "string",
				required: false,
			},
			signingKeyId: {
				type: "string",
				required: false,
			},
			// Scope allowlist. `policyVersion` decides what an empty list means.
			allowedScopes: {
				type: "string[]",
				required: false,
			},
			// Per-resource custom claims. Reserved RFC 9068 claim names are stripped at
			// issuance with a warning log (never silently dropped).
			customClaims: {
				type: "json",
				required: false,
			},
			dpopBoundAccessTokensRequired: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			// Clients that serve this resource: they may introspect and exchange
			// tokens issued to other clients for it. Written only by admins.
			serverClientIds: {
				type: "string[]",
				required: false,
			},
			// Lifecycle: disabled → no new issuance, existing tokens still verify.
			disabled: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			// True for placeholder rows created automatically for a configured
			// `resources` entry. Removing the entry disables the row until deleted
			// or explicitly re-enabled through the admin API.
			configManaged: {
				type: "boolean",
				required: false,
				defaultValue: false,
			},
			createdAt: {
				type: "date",
				required: false,
			},
			updatedAt: {
				type: "date",
				required: false,
			},
			// Keep the legacy default. Only writes that set an explicit scope
			// policy may mark an empty list as unrestricted.
			policyVersion: {
				type: "number",
				required: false,
				defaultValue: 1,
			},
			// Open-ended extension data for fields not yet promoted to columns
			// (e.g. RFC 9728 non-standard metadata).
			metadata: {
				type: "json",
				required: false,
			},
		},
	},
	/**
	 * Join table — which clients are allowed to request which resources.
	 *
	 * Authoritative only when `enforcePerClientResources: true` on plugin options.
	 * When the flag is off, clients implicitly have access to all enabled resources
	 * (preserves pre-entity behavior).
	 *
	 * Composite uniqueness on `(clientId, resourceId)` is load-bearing — the
	 * `enforcePerClientResources` linkage check assumes one row per pair.
	 *
	 * Concurrent inserts of the same pair surface as a UNIQUE-constraint
	 * error which the endpoint catches and converts to a 200 "alreadyLinked"
	 * response (idempotency).
	 */
	oauthClientResource: {
		modelName: "oauthClientResource",
		fields: {
			clientId: {
				type: "string",
				required: true,
				references: {
					model: "oauthClient",
					field: "clientId",
					onDelete: "cascade",
				},
				index: true,
			},
			resourceId: {
				type: "string",
				required: true,
				references: {
					model: "oauthResource",
					field: "identifier",
					onDelete: "cascade",
				},
				index: true,
			},
			metadata: {
				type: "json",
				required: false,
			},
			createdAt: {
				type: "date",
				required: false,
			},
		},
		indexes: [{ fields: ["clientId", "resourceId"], unique: true }],
	},
	/**
	 * An opaque refresh token created with "offline_access"
	 *
	 * Refresh tokens are linked to a session.
	 */
	oauthRefreshToken: {
		fields: {
			token: {
				type: "string",
				required: true,
				unique: true,
			},
			clientId: {
				type: "string",
				required: true,
				references: {
					model: "oauthClient",
					field: "clientId",
				},
				index: true,
			},
			// Session used during authorization
			sessionId: {
				type: "string",
				required: false,
				references: {
					model: "session",
					field: "id",
					// session can be deleted but refresh still active
					onDelete: "set null",
				},
				index: true,
			},
			userId: {
				type: "string",
				required: true,
				references: {
					model: "user",
					field: "id",
				},
				index: true,
			},
			referenceId: {
				type: "string",
				required: false,
			},
			authorizationCodeId: {
				type: "string",
				required: false,
				index: true,
			},
			// Shared by every rotation of one grant.
			grantId: {
				type: "string",
				required: false,
			},
			resources: {
				type: "string[]",
				required: false,
			},
			requestedUserInfoClaims: {
				type: "string[]",
				required: false,
			},
			expiresAt: {
				type: "date",
			},
			createdAt: {
				type: "date",
			},
			revoked: {
				type: "date",
				required: false,
			},
			rotatedAt: {
				type: "date",
				required: false,
			},
			rotationReplayResponse: {
				type: "string",
				required: false,
			},
			rotationReplayExpiresAt: {
				type: "date",
				required: false,
			},
			authTime: {
				type: "date",
				required: false,
			},
			acr: {
				type: "string",
				required: false,
			},
			amr: {
				type: "string[]",
				required: false,
			},
			// RFC 7800 `cnf` confirmation that sender-constrains this refresh-token
			// family (for example DPoP `{ jkt }`). Carried forward on rotation.
			confirmation: {
				type: "json",
				required: false,
			},
			// Immutable
			scopes: {
				type: "string[]",
				required: true,
			},
		},
	},
	/**
	 * An opaque access token sent when there is no resource audience claim
	 * to assigned to the JWT.
	 *
	 * Access tokens are linked to a session, better-auth
	 * authors SHALL always check for valid session!
	 *
	 * AccessTokens SHALL only be created at refresh,
	 * destroyed at revoke, and read at introspection.
	 * NEVER update an access token! Typically a refresh and
	 * revoke (if not expired) may want to occur at the same time.
	 */
	oauthAccessToken: {
		modelName: "oauthAccessToken",
		fields: {
			token: {
				type: "string",
				unique: true,
			},
			clientId: {
				type: "string",
				required: true,
				references: {
					model: "oauthClient",
					field: "clientId",
				},
				index: true,
			},
			sessionId: {
				type: "string",
				// Optional for client credentials grant
				required: false,
				// Not unique, multiple sessions could exist
				references: {
					model: "session",
					field: "id",
					// session can be deleted but refresh still active
					onDelete: "set null",
				},
				index: true,
			},
			userId: {
				type: "string",
				required: false,
				references: {
					model: "user",
					field: "id",
				},
				index: true,
			},
			referenceId: {
				type: "string",
				required: false,
			},
			authorizationCodeId: {
				type: "string",
				required: false,
				index: true,
			},
			resources: {
				type: "string[]",
				required: false,
			},
			requestedUserInfoClaims: {
				type: "string[]",
				required: false,
			},
			refreshId: {
				type: "string",
				required: false,
				references: {
					model: "oauthRefreshToken",
					field: "id",
				},
				index: true,
			},
			// The refresh-token grant this token was issued under, so revoking any
			// refresh token of the grant can revoke it (RFC 7009 §2.1).
			grantId: {
				type: "string",
				required: false,
				index: true,
			},
			expiresAt: {
				type: "date",
			},
			createdAt: {
				type: "date",
			},
			revoked: {
				type: "date",
				required: false,
			},
			// RFC 7800 `cnf` confirmation that sender-constrains this access token
			// (for example DPoP `{ jkt }`). Surfaced as `cnf` at introspection.
			confirmation: {
				type: "json",
				required: false,
			},
			// RFC 8693 `act` actor chain of a delegated (token exchange) access
			// token. Surfaced as `act` at introspection.
			act: {
				type: "json",
				required: false,
			},
			// Per-issuance `accessTokenClaims`, returned at introspection.
			accessTokenClaims: {
				type: "json",
				required: false,
			},
			// Shall be same as refreshId.scopes if using refreshId
			scopes: {
				type: "string[]",
				required: true,
			},
		},
	},
	oauthConsent: {
		modelName: "oauthConsent",
		fields: {
			clientId: {
				type: "string",
				required: true,
				references: {
					model: "oauthClient",
					field: "clientId",
				},
				index: true,
			},
			userId: {
				type: "string",
				required: false,
				references: {
					model: "user",
					field: "id",
				},
				index: true,
			},
			referenceId: {
				type: "string",
				required: false,
			},
			resources: {
				type: "string[]",
				required: false,
			},
			requestedUserInfoClaims: {
				type: "string[]",
				required: false,
			},
			scopes: {
				type: "string[]",
				required: true,
			},
			createdAt: {
				type: "date",
			},
			updatedAt: {
				type: "date",
			},
		},
	},
	/**
	 * Single-use record for `private_key_jwt` client assertion `jti` values. The
	 * row id is a digest of the per-client assertion identifier, so a replayed or
	 * concurrent assertion collides on the primary key and the insert fails
	 * atomically on every adapter (SQL primary key, MongoDB `_id`), including
	 * across multiple server processes.
	 *
	 * A row keeps blocking its id until deleted; `expiresAt` marks when removal
	 * is safe, since the assertion it guards has expired and is rejected earlier.
	 * TODO: no scheduled job prunes expired rows yet; like the verification
	 * table, they accumulate until a deployment-level sweep removes them.
	 */
	oauthClientAssertion: {
		modelName: "oauthClientAssertion",
		fields: {
			expiresAt: {
				type: "date",
				required: true,
			},
		},
	},
} satisfies BetterAuthPluginDBSchema;
