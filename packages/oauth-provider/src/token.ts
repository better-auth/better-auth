import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "better-auth/api";
import {
	generateRandomString,
	symmetricDecrypt,
	symmetricEncrypt,
} from "better-auth/crypto";
import type {
	DpopReplayReservation,
	DpopReplayStore,
} from "better-auth/oauth2";
import {
	createDpopReplayStore,
	generateCodeChallenge,
	getConfirmationJkt,
	isDpopProofError,
	verifyDpopProof,
} from "better-auth/oauth2";
import { resolveSigningKey, signJWT, toExpJWT } from "better-auth/plugins";
import type { Session, User } from "better-auth/types";
import type { JWTPayload } from "jose";
import { base64url, decodeProtectedHeader, SignJWT } from "jose";
import {
	LEVEL_0_ACR,
	stripReservedIdTokenClaims,
} from "./authentication-context";
import { resolveAccessTokenClaims } from "./claims";
import { getRequestedUserInfoClaims } from "./claims-request";
import { getDpopProofJwt, getEndpointUrl } from "./dpop";
import {
	collectExtensionIdTokenClaims,
	getExtensionGrantHandler,
	getSupportedGrantTypes,
} from "./extensions";
import { isUserDelegatedScope } from "./oauthClient/client-credentials";
import type { ResolvedResourcePolicy } from "./resources";
import { resolveResourcePolicy } from "./resources";
import { getSupportedClaims, STANDARD_CLAIM_NAMES } from "./standard-claims";
import type {
	Confirmation,
	OAuthAuthenticatedClient,
	OAuthClientAuthenticationRequest,
	OAuthOptions,
	OAuthProviderApi,
	OAuthRefreshToken,
	OAuthTokenIssueParams,
	OAuthTokenResponse,
	SchemaClient,
	Scope,
	StoreTokenType,
	TokenType,
	VerificationValue,
} from "./types";
import type { GrantType } from "./types/oauth";
import { verificationValueSchema } from "./types/zod";
import { pickClaims } from "./userinfo";
import {
	clientAllowsGrant,
	decryptStoredClientSecret,
	destructureCredentials,
	extractClientCredentials,
	getAuthEndpointUrl,
	getClient,
	getJwtPlugin,
	getStoredToken,
	isInvalidJwtError,
	isPKCERequired,
	isSessionBoundRefreshToken,
	normalizeTimestampValue,
	parseClientMetadata,
	resolveRefreshTokenSession,
	resolveSessionAuthTime,
	resolveSubjectIdentifier,
	storeToken,
	toAudienceClaim,
	toResourceList,
	validateClientCredentials,
	validateClientScopes,
} from "./utils";

// Seed the ID token with the standard UserInfo claim names set to `undefined`,
// so a `customIdTokenClaims` or extension contributor cannot inject a
// scope-gated identity claim into the ID token. Derived from the one claim
// registry so the guard tracks the standard claims with no separate list.
const ID_TOKEN_SCOPE_CLAIM_GUARDS: Record<string, undefined> =
	Object.fromEntries(
		STANDARD_CLAIM_NAMES.map((name) => [name, undefined] as const),
	);

/**
 * Token presentation scheme implied by a confirmation: a DPoP key thumbprint
 * (`jkt`) yields `"DPoP"`; any other confirmation (including mTLS `x5t#S256`)
 * keeps `"Bearer"`, since that constraint lives at the TLS layer.
 */
export function confirmationTokenType(confirmation?: Confirmation): TokenType {
	return getConfirmationJkt(confirmation) ? "DPoP" : "Bearer";
}

const JWT_ACCESS_TOKEN_TYPE = "at+jwt";

/**
 * Handles the /oauth2/token endpoint by delegating
 * the grant types
 */
export async function tokenEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const grantType: GrantType = ctx.body.grant_type;

	if (!getSupportedGrantTypes(opts).includes(grantType)) {
		throw new APIError("BAD_REQUEST", {
			error_description: `unsupported grant_type ${grantType}`,
			error: "unsupported_grant_type",
		});
	}

	switch (grantType) {
		case "authorization_code":
			return handleAuthorizationCodeGrant(ctx, opts);
		case "client_credentials":
			return handleClientCredentialsGrant(ctx, opts);
		case "refresh_token":
			return handleRefreshTokenGrant(ctx, opts);
		default: {
			const handler = getExtensionGrantHandler(opts, grantType);
			if (handler) {
				return handler({
					ctx,
					opts,
					grantType,
					provider: getOAuthProviderApi(ctx, opts, grantType),
				});
			}
			throw new APIError("BAD_REQUEST", {
				error_description: `unsupported grant_type ${grantType}`,
				error: "unsupported_grant_type",
			});
		}
	}
}

/**
 * Returns the OAuth Provider's server-side capability surface bound to `ctx`.
 * The token endpoint passes one (pre-bound to the dispatched grant) to each
 * extension grant handler; a companion plugin's own endpoint calls this directly
 * with its grant type. `grantType` is bound here, not per issuance, so a handler
 * cannot mislabel the grant; omit it for capabilities that do not issue tokens
 * (`getClient`, `validateAccessToken`, `requireActiveAccessToken`), and
 * `issueTokens` then throws.
 */
export function getOAuthProviderApi(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	grantType?: GrantType,
): OAuthProviderApi {
	return {
		getClient: (clientId: string) => getClient(ctx, opts, clientId),
		authenticateClient: async (
			request?: OAuthClientAuthenticationRequest,
		): Promise<OAuthAuthenticatedClient> => {
			const credentials = await extractClientCredentials(
				ctx,
				opts,
				// Bind the RFC 7523 assertion audience to the endpoint actually
				// serving this request: the token endpoint for an in-grant handler,
				// or a plugin's own endpoint out-of-grant. A fixed token-endpoint
				// audience would let an assertion be replayed across endpoints, or
				// reject a valid assertion minted for the real endpoint.
				getAuthEndpointUrl(ctx, ctx.path ?? "/oauth2/token"),
			);
			const { clientId, clientSecret, preVerified, authMethod, confirmation } =
				destructureCredentials(credentials);
			if (!clientId) {
				throw new APIError("BAD_REQUEST", {
					error_description: "Missing required client_id",
					error: "invalid_request",
				});
			}
			if (
				request?.requireCredentials !== false &&
				!clientSecret &&
				!preVerified
			) {
				throw new APIError("BAD_REQUEST", {
					error_description: "Missing required client credentials",
					error: "invalid_client",
				});
			}
			const client = await validateClientCredentials(
				ctx,
				opts,
				clientId,
				clientSecret,
				request?.scopes,
				preVerified,
				grantType,
				authMethod,
			);
			return {
				clientId,
				client,
				method: authMethod,
				confirmation,
			};
		},
		issueTokens: (params: OAuthTokenIssueParams) => {
			if (!grantType) {
				throw new APIError("INTERNAL_SERVER_ERROR", {
					error_description:
						"issueTokens requires a grant type; pass it to getOAuthProviderApi(ctx, opts, grantType).",
					error: "server_error",
				});
			}
			return createUserTokens(ctx, opts, { ...params, grantType });
		},
		hashToken: (token: string, type: StoreTokenType) =>
			storeToken(opts.storeTokens, token, type),
		validateAccessToken: async (token: string, clientId?: string) => {
			const { validateAccessToken } = await import("./introspect");
			return validateAccessToken(ctx, opts, token, clientId);
		},
		requireActiveAccessToken: async (token: string, clientId?: string) => {
			const { requireActiveAccessToken } = await import("./introspect");
			return requireActiveAccessToken(ctx, opts, token, clientId);
		},
	};
}

// User Jwt SHALL follow oAuth 2
// NOTE: Requires jwt plugin (assert !opts.disableJwtPlugin)
async function createJwtAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	user: User | undefined,
	client: SchemaClient<Scope[]>,
	audienceClaim: string | string[],
	scopes: string[],
	overrides?: {
		iat?: number;
		exp?: number;
		sid?: string;
		/**
		 * Per-resource signing config resolved by {@link resolveResourcePolicy}.
		 * `null` falls back to the JWT plugin's primary key.
		 */
		signingAlgorithm?: ResolvedResourcePolicy["signingAlgorithm"];
		signingKeyId?: ResolvedResourcePolicy["signingKeyId"];
		/**
		 * Enriched access-token claims from {@link resolveAccessTokenClaims}
		 * (reserved AS-owned names already stripped). The AS-owned claims below
		 * are stamped after and always win.
		 */
		accessTokenClaims?: Record<string, unknown>;
		/**
		 * Sender-constraint to stamp as the RFC 7800 `cnf` claim. AS-owned: it is
		 * stamped after the enriched claims (which have `cnf` stripped), so a
		 * contributor cannot forge it.
		 */
		confirmation?: Confirmation;
	},
) {
	const iat = overrides?.iat ?? Math.floor(Date.now() / 1000);
	const exp = overrides?.exp ?? iat + (opts.accessTokenExpiresIn ?? 3600);

	const jwtPluginOptions = getJwtPlugin(ctx.context).options;
	const subject = user?.id ?? client.clientId;

	// Sign token — pass per-resource signing config if set; otherwise fall
	// back to the JWT plugin's default.
	return signJWT(ctx, {
		options: jwtPluginOptions,
		header: { typ: JWT_ACCESS_TOKEN_TYPE },
		signingKeyId: overrides?.signingKeyId ?? undefined,
		signingAlgorithm: overrides?.signingAlgorithm ?? undefined,
		payload: {
			...(overrides?.accessTokenClaims ?? {}),
			// RFC 9068 §2.2 requires `sub` on every JWT access token. For
			// client_credentials, no resource owner participates, so the client is
			// the subject represented to the resource server.
			sub: subject,
			aud: toAudienceClaim(audienceClaim),
			// RFC 9068 §2.2.3: `client_id` MUST be present in JWT access tokens.
			// Distinct from `azp` (authorized party — OIDC), kept for back-compat
			// with introspection flows that key on it. The AS owns this value;
			// `resolveAccessTokenClaims` strips reserved names so resource or
			// plugin claims can't override it.
			client_id: client.clientId,
			azp: client.clientId,
			scope: scopes.join(" "),
			sid: overrides?.sid,
			iss: jwtPluginOptions?.jwt?.issuer ?? ctx.context.baseURL,
			iat,
			exp,
			// RFC 9068 §2.2.4: `jti` SHOULD be present. Emit a 128-bit random ID
			// so audit trails and (future) revocation lookups can reference
			// individual tokens.
			jti: generateRandomString(32),
			// RFC 7800 sender-constraint, stamped last so the AS owns it.
			...(overrides?.confirmation ? { cnf: overrides.confirmation } : {}),
		},
	});
}

/**
 * Computes an OIDC hash (at_hash, c_hash) per OIDC Core §3.1.3.6.
 * Hashes the token, takes the left half, and base64url-encodes it.
 */
async function computeOidcHash(
	token: string,
	signingAlg: string,
): Promise<string> {
	let hashAlg: string;
	if (signingAlg === "EdDSA") {
		hashAlg = "SHA-512";
	} else if (signingAlg.endsWith("384")) {
		hashAlg = "SHA-384";
	} else if (signingAlg.endsWith("512")) {
		hashAlg = "SHA-512";
	} else {
		hashAlg = "SHA-256";
	}

	const digest = new Uint8Array(
		await crypto.subtle.digest(hashAlg, new TextEncoder().encode(token)),
	);
	return base64url.encode(digest.slice(0, digest.length / 2));
}

/**
 * Creates a user id token in code_authorization with scope of 'openid'
 * and hybrid/implicit (not yet implemented) flows
 */
async function createIdToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	user: User,
	client: SchemaClient<Scope[]>,
	scopes: string[],
	nonce?: string,
	sessionId?: string,
	authTime?: Date,
	accessToken?: string,
	extraClaims?: Record<string, unknown>,
) {
	const iat = Math.floor(Date.now() / 1000);
	const exp = iat + (opts.idTokenExpiresIn ?? 36000);
	const resolvedSub = await resolveSubjectIdentifier(user.id, client, opts);
	const authTimeSec =
		authTime != null ? Math.floor(authTime.getTime() / 1000) : undefined;

	const customClaims = stripReservedIdTokenClaims(
		opts.customIdTokenClaims
			? await opts.customIdTokenClaims({
					user,
					scopes,
					metadata: parseClientMetadata(client.metadata),
				})
			: undefined,
	);

	const jwtPluginOptions = opts.disableJwtPlugin
		? undefined
		: getJwtPlugin(ctx.context).options;

	// Resolve the signing key once: used for both at_hash and signing
	const resolvedKey =
		!opts.disableJwtPlugin && !jwtPluginOptions?.jwt?.sign
			? await resolveSigningKey(ctx, jwtPluginOptions)
			: undefined;

	// For custom signer, alg is guaranteed set by JWT plugin init validation
	const signingAlg = opts.disableJwtPlugin
		? "HS256"
		: (resolvedKey?.alg ?? jwtPluginOptions?.jwks?.keyPairConfig?.alg!);
	const atHash = accessToken
		? await computeOidcHash(accessToken, signingAlg)
		: undefined;

	const emitSid = Boolean(
		client.enableEndSession || client.backchannelLogoutUri,
	);
	const payload: JWTPayload = {
		...ID_TOKEN_SCOPE_CLAIM_GUARDS,
		auth_time: authTimeSec,
		acr: LEVEL_0_ACR,
		...customClaims,
		at_hash: atHash,
		iss: jwtPluginOptions?.jwt?.issuer ?? ctx.context.baseURL,
		sub: resolvedSub,
		aud: client.clientId,
		nonce,
		iat,
		exp,
		sid: emitSid ? sessionId : undefined,
	};
	// Extension and grant claims are additive: reserved OIDC/JWT names are
	// stripped, and the remaining claims only fill keys the provider does not
	// already own.
	const additiveClaims = stripReservedIdTokenClaims(extraClaims);
	Object.assign(payload, pickClaims(additiveClaims, payload));

	// Public clients without a client secret cannot receive an idToken as it can't be verified
	// Confidential clients would still receive an idToken signed by the clientSecret
	if (opts.disableJwtPlugin && !client.clientSecret) {
		return undefined;
	}

	const idToken = opts.disableJwtPlugin
		? await new SignJWT(payload)
				.setProtectedHeader({ alg: "HS256" })
				.sign(
					new TextEncoder().encode(
						await decryptStoredClientSecret(
							ctx,
							opts.storeClientSecret,
							client.clientSecret!,
						),
					),
				)
		: await signJWT(ctx, {
				options: jwtPluginOptions,
				payload,
				resolvedKey: resolvedKey ?? undefined,
			});

	// When using a custom jwt.sign callback, validate that the actual
	// signing algorithm matches what was used for at_hash (OIDC Core §3.1.3.6)
	if (idToken && atHash && jwtPluginOptions?.jwt?.sign) {
		const header = decodeProtectedHeader(idToken);
		if (header.alg !== signingAlg) {
			throw new APIError("INTERNAL_SERVER_ERROR", {
				error_description:
					`ID token signed with "${header.alg}" but at_hash was computed ` +
					`for "${signingAlg}". Ensure jwt.sign uses the algorithm ` +
					`declared in keyPairConfig.alg.`,
				error: "server_error",
			});
		}
	}

	return idToken;
}

/**
 * Encodes a refresh token for a client
 */
async function encodeRefreshToken(
	opts: OAuthOptions<Scope[]>,
	token: string,
	sessionId?: string,
) {
	return (
		(opts.prefix?.refreshToken ?? "") +
		(opts.formatRefreshToken?.encrypt
			? await opts.formatRefreshToken.encrypt(token, sessionId)
			: token)
	);
}

/**
 * Decodes a refresh token for a client
 *
 * @internal
 */
async function decodeRefreshToken(opts: OAuthOptions<Scope[]>, token: string) {
	if (opts.prefix?.refreshToken) {
		if (token.startsWith(opts.prefix.refreshToken)) {
			token = token.replace(opts.prefix.refreshToken, "");
		} else {
			throw new APIError("BAD_REQUEST", {
				error_description: "refresh token not found",
				error: "invalid_token",
			});
		}
	}

	return opts.formatRefreshToken?.decrypt
		? opts.formatRefreshToken?.decrypt(token)
		: { token };
}

/**
 * Decodes a value that may be another token type, as introspection and
 * revocation search across types. A value `formatRefreshToken.decrypt` rejects
 * with a JOSE error, such as `compactDecrypt` throws, is not a refresh token of
 * this server, so it fails like an unknown token: a 400 `invalid_token`. Any
 * other failure of the decoder, including a key set failure, is a server error
 * and is not hidden.
 *
 * @internal
 */
export async function decodeRefreshTokenForLookup(
	opts: OAuthOptions<Scope[]>,
	token: string,
) {
	try {
		return await decodeRefreshToken(opts, token);
	} catch (error) {
		if (isInvalidJwtError(error)) {
			throw new APIError("BAD_REQUEST", {
				error_description: "refresh token not found",
				error: "invalid_token",
			});
		}
		throw error;
	}
}

async function createOpaqueAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	user: User | undefined,
	client: SchemaClient<Scope[]>,
	scopes: string[],
	payload: JWTPayload,
	resources?: string[],
	referenceId?: string,
	authorizationCodeId?: string,
	refreshId?: string,
	confirmation?: Confirmation,
	requestedUserInfoClaims?: string[],
) {
	const iat = payload.iat ?? Math.floor(Date.now() / 1000);
	const exp = payload?.exp ?? iat + (opts.accessTokenExpiresIn ?? 3600);
	const token = opts.generateOpaqueAccessToken
		? await opts.generateOpaqueAccessToken()
		: generateRandomString(32, "A-Z", "a-z");
	const storedToken = await storeToken(opts.storeTokens, token, "access_token");
	let accessTokenId: string;
	try {
		const created = await ctx.context.adapter.create<{ id: string }>({
			model: "oauthAccessToken",
			data: {
				token: storedToken,
				clientId: client.clientId,
				sessionId: payload?.sid,
				userId: user?.id,
				referenceId,
				authorizationCodeId,
				resources,
				refreshId,
				confirmation,
				requestedUserInfoClaims: requestedUserInfoClaims?.length
					? requestedUserInfoClaims
					: undefined,
				scopes,
				createdAt: new Date(iat * 1000),
				expiresAt: new Date(exp * 1000),
			},
		});
		accessTokenId = created.id;
	} catch (error) {
		// A concurrent reuse detection or code replay can delete the refresh
		// token issued with this one before this insert runs.
		if (refreshId && !(await refreshTokenExists(ctx, refreshId))) {
			ctx.context.logger.warn(
				"access token not stored: its refresh token was revoked during issuance",
				error,
			);
			throw grantRevokedDuringIssuance();
		}
		throw error;
	}
	// Adapters that do not enforce the `refreshId` foreign key, such as the
	// memory and MongoDB adapters, accept the insert after that revocation.
	// Revocation deletes linked access tokens again after the refresh rows, so
	// an insert it misses always sees the refresh token gone here.
	if (refreshId && !(await refreshTokenExists(ctx, refreshId))) {
		await ctx.context.adapter.delete({
			model: "oauthAccessToken",
			where: [{ field: "id", value: accessTokenId }],
		});
		throw grantRevokedDuringIssuance();
	}
	return (opts.prefix?.opaqueAccessToken ?? "") + token;
}

async function refreshTokenExists(
	ctx: GenericEndpointContext,
	refreshId: string,
) {
	return !!(await ctx.context.adapter.findOne({
		model: "oauthRefreshToken",
		where: [{ field: "id", value: refreshId }],
	}));
}

function grantRevokedDuringIssuance() {
	return new APIError("BAD_REQUEST", {
		error_description: "grant revoked during token issuance",
		error: "invalid_grant",
	});
}

/**
 * Tear down the entire refresh-token family for a (client, user) pair, plus
 * any access tokens that reference those refresh rows, per RFC 9700 §4.14.
 * Access tokens are deleted first so the parent rows' foreign-key children
 * do not block the refresh-row delete.
 *
 * A rotation in flight stores its replacement before it consumes the presented
 * token. If this delete removes the presented token first, that rotation fails
 * and removes its own replacement. See `rotateRefreshToken`.
 *
 * @internal
 */
export async function invalidateRefreshFamily(
	ctx: GenericEndpointContext,
	clientId: string,
	userId: string,
) {
	// Every access token linked to this family's refresh rows carries the same
	// client and user, so the delete needs no list of refresh IDs, which
	// `findMany` would cap at `defaultFindManyLimit`.
	const deleteLinkedAccessTokens = () =>
		ctx.context.adapter.deleteMany({
			model: "oauthAccessToken",
			where: [
				{ field: "clientId", value: clientId },
				{ field: "userId", value: userId },
				{ field: "refreshId", operator: "ne", value: null },
			],
		});
	await deleteLinkedAccessTokens();
	await ctx.context.adapter.deleteMany({
		model: "oauthRefreshToken",
		where: [
			{ field: "clientId", value: clientId },
			{ field: "userId", value: userId },
		],
	});
	// Without a foreign key, an in-flight issuance can store an access token
	// between the two deletes above. See `createOpaqueAccessToken`.
	await deleteLinkedAccessTokens();
}

async function revokeTokensIssuedForAuthorizationCode(
	ctx: GenericEndpointContext,
	authorizationCodeId: string,
) {
	const deleteIssuedTokens = async (
		model: "oauthAccessToken" | "oauthRefreshToken",
	) => {
		try {
			await ctx.context.adapter.deleteMany({
				model,
				where: [{ field: "authorizationCodeId", value: authorizationCodeId }],
			});
		} catch (error) {
			ctx.context.logger.error(
				"authorization code replay cleanup failed",
				error,
			);
		}
	};

	await deleteIssuedTokens("oauthAccessToken");
	await deleteIssuedTokens("oauthRefreshToken");
	// Without a foreign key, an in-flight redemption can store an access token
	// between the two deletes above. See `createOpaqueAccessToken`.
	await deleteIssuedTokens("oauthAccessToken");
}

/**
 * Stores a new refresh token. On a rotation, the presented token stays usable
 * until {@link rotateRefreshToken} consumes it.
 */
async function createRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	user: User,
	referenceId: string | undefined,
	authorizationCodeId: string | undefined,
	client: SchemaClient<Scope[]>,
	scopes: string[],
	payload: JWTPayload,
	originalRefresh?: OAuthRefreshToken<Scope[]> & { id: string },
	authTime?: Date,
	resources?: string[],
	confirmation?: Confirmation,
	requestedUserInfoClaims?: string[],
) {
	const iat = payload.iat ?? Math.floor(Date.now() / 1000);
	const exp = payload?.exp ?? iat + (opts.refreshTokenExpiresIn ?? 2592000);
	const token = opts.generateRefreshToken
		? await opts.generateRefreshToken()
		: generateRandomString(32, "A-Z", "a-z");
	// A rotated token stays bound to its parent's session after that session
	// ends, so deleting the session still revokes it. Only the `sid` claim drops.
	const sessionId =
		originalRefresh?.sessionId ?? (payload?.sid as string | undefined);
	const storedToken = await storeToken(
		opts.storeTokens,
		token,
		"refresh_token",
	);
	// Encode before the insert, so a failing `formatRefreshToken.encrypt` leaves
	// no row behind.
	const encodedToken = await encodeRefreshToken(opts, token, sessionId);
	const refreshToken = await ctx.context.adapter.create<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({
		model: "oauthRefreshToken",
		data: {
			token: storedToken,
			clientId: client.clientId,
			sessionId,
			userId: user.id,
			referenceId,
			authorizationCodeId,
			authTime,
			confirmation,
			requestedUserInfoClaims: requestedUserInfoClaims?.length
				? requestedUserInfoClaims
				: undefined,
			scopes,
			resources,
			createdAt: new Date(iat * 1000),
			expiresAt: new Date(exp * 1000),
		},
	});
	return { id: refreshToken.id, token: encodedToken };
}

/**
 * Consumes the presented refresh token once every token that replaces it is
 * ready. The replay record is part of the same write, so it only ever
 * describes a rotation whose replacement is stored.
 *
 * The write is an atomic compare-and-swap on the parent row. Concurrent
 * rotations of the same parent all read `revoked === null` in
 * `handleRefreshTokenGrant`, but only one wins. A loser, or a rotation whose
 * parent was revoked or deleted in the meantime, removes the replacement it
 * stored and fails with `invalid_grant`.
 *
 * FIXME(strict-family-invalidation): RFC 9700 §4.14 prescribes immediate
 * family invalidation on detected concurrent redemption. Doing that here
 * requires wrapping the entire mint chain in a real database transaction, so
 * the race-loser's family delete cannot interleave with the winner's
 * still-in-flight inserts. Tracked for a follow-up minor once the adapter
 * contract exposes opt-in transactional rotation.
 */
async function rotateRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		originalRefresh: OAuthRefreshToken<Scope[]> & { id: string };
		replacementId: string;
		iat: number;
		replay: RefreshTokenRotationReplay;
	},
) {
	const rotatedAt = new Date(params.iat * 1000);
	const rotation: Record<string, unknown> = { revoked: rotatedAt, rotatedAt };
	const consumeOriginal = (set: Record<string, unknown>) =>
		ctx.context.adapter.incrementOne<{ id: string }>({
			model: "oauthRefreshToken",
			where: [
				{ field: "id", value: params.originalRefresh.id },
				{ field: "revoked", operator: "eq", value: null },
			],
			increment: {},
			set,
		});

	const reuseInterval = opts.refreshTokenReuseInterval ?? 0;
	let replayResponse: string | undefined;
	if (reuseInterval > 0) {
		rotation.rotationReplayExpiresAt = new Date(
			(params.iat + reuseInterval) * 1000,
		);
		try {
			replayResponse = await encryptRefreshTokenRotationReplay(
				ctx,
				params.replay,
			);
		} catch (error) {
			// The replay record is best effort: rotate without it.
			ctx.context.logger.error(
				"failed to encrypt refresh token rotation replay",
				error,
			);
		}
	}

	// Only a write that carried the replay record can hand this replacement to a
	// retry. If that write threw, it may still have been applied, so the
	// replacement must stay. In every other case nobody can receive it.
	let replayMayBeStored = false;
	let won: { id: string } | null;
	try {
		if (replayResponse === undefined) {
			won = await consumeOriginal(rotation);
		} else {
			try {
				won = await consumeOriginal({
					...rotation,
					rotationReplayResponse: replayResponse,
				});
			} catch (error) {
				ctx.context.logger.error(
					"failed to store refresh token rotation replay",
					error,
				);
				replayMayBeStored = true;
				won = await consumeOriginal(rotation);
			}
		}
	} catch (error) {
		if (!replayMayBeStored) {
			await discardReplacementTokens(ctx, params.replacementId);
		}
		throw error;
	}
	if (won) return;

	if (!replayMayBeStored) {
		await discardReplacementTokens(ctx, params.replacementId);
	}
	throw new APIError("BAD_REQUEST", {
		error_description: "invalid refresh token",
		error: "invalid_grant",
	});
}

/**
 * Removes the tokens a refresh stored but never returned to the client. The
 * access token goes first, as it references the refresh token.
 */
async function discardReplacementTokens(
	ctx: GenericEndpointContext,
	replacementId: string,
) {
	try {
		await ctx.context.adapter.deleteMany({
			model: "oauthAccessToken",
			where: [{ field: "refreshId", value: replacementId }],
		});
		await ctx.context.adapter.deleteMany({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: replacementId }],
		});
	} catch (error) {
		// Nobody received these tokens, so report the original failure instead.
		ctx.context.logger.error(
			"failed to remove unissued refresh token replacement",
			error,
		);
	}
}

type CreateUserTokensParams = OAuthTokenIssueParams & {
	grantType: GrantType;
	authorizationCodeId?: string;
	/** The policy already resolved for this client, scopes, and resources. */
	resourcePolicy?: ResolvedResourcePolicy;
};

interface ResourceGrantIssuance {
	audienceClaim: ResolvedResourcePolicy["audienceClaim"];
	effectiveScopes: string[];
	accessTokenExpiresAtSeconds: number;
	refreshTokenExpiresAtSeconds: number;
	refreshResources?: string[];
	signingAlgorithm: ResolvedResourcePolicy["signingAlgorithm"];
	signingKeyId: ResolvedResourcePolicy["signingKeyId"];
	resourceCustomClaims: Record<string, unknown>;
	dpopBoundAccessTokensRequired: boolean;
}

async function resolveResourceGrantIssuance(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		clientId: string;
		requestedScopes: string[];
		resources?: string[];
		originalResources?: string[];
		refreshToken?: OAuthRefreshToken<Scope[]> & { id: string };
		iat: number;
		scopeExpiresAtSeconds: number;
		/** The policy already resolved for this client, scopes, and resources. */
		resourcePolicy?: ResolvedResourcePolicy;
	},
): Promise<ResourceGrantIssuance> {
	const resourcePolicy =
		params.resourcePolicy ??
		(await resolveResourcePolicy(ctx, opts, {
			resource: params.resources,
			clientId: params.clientId,
			requestedScopes: params.requestedScopes,
		}));
	const resourceExpiresAtSeconds =
		resourcePolicy.accessTokenTtl !== null
			? params.iat + resourcePolicy.accessTokenTtl
			: params.scopeExpiresAtSeconds;
	const refreshTokenDefaultTtl = opts.refreshTokenExpiresIn ?? 2592000;
	const refreshTokenTtl =
		resourcePolicy.refreshTokenTtl !== null
			? Math.min(resourcePolicy.refreshTokenTtl, refreshTokenDefaultTtl)
			: refreshTokenDefaultTtl;

	return {
		audienceClaim: resourcePolicy.audienceClaim,
		effectiveScopes: resourcePolicy.effectiveScopes,
		accessTokenExpiresAtSeconds: Math.min(
			params.scopeExpiresAtSeconds,
			resourceExpiresAtSeconds,
		),
		refreshTokenExpiresAtSeconds: params.iat + refreshTokenTtl,
		refreshResources:
			params.refreshToken?.resources ??
			params.originalResources ??
			params.resources,
		signingAlgorithm: resourcePolicy.signingAlgorithm,
		signingKeyId: resourcePolicy.signingKeyId,
		resourceCustomClaims: resourcePolicy.rawCustomClaims,
		dpopBoundAccessTokensRequired: resourcePolicy.dpopBoundAccessTokensRequired,
	};
}

function throwInvalidDpopProof(errorDescription: string): never {
	throw new APIError("BAD_REQUEST", {
		error: "invalid_dpop_proof",
		error_description: errorDescription,
	});
}

function clientRequiresDpopBoundAccessTokens(client: SchemaClient<Scope[]>) {
	const metadata = (parseClientMetadata(client.metadata) ?? {}) as Record<
		string,
		unknown
	>;
	return (
		client.dpopBoundAccessTokens === true ||
		metadata.dpop_bound_access_tokens === true
	);
}

async function resolveDpopTokenBinding(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		grantIssuance: Pick<ResourceGrantIssuance, "dpopBoundAccessTokensRequired">;
		verificationValue?: VerificationValue;
		refreshToken?: OAuthRefreshToken<Scope[]> & { id: string };
		replayStore?: DpopReplayStore;
	},
): Promise<Confirmation | undefined> {
	const authCodeDpopJkt = params.verificationValue?.query.dpop_jkt;
	const refreshJkt = getConfirmationJkt(params.refreshToken?.confirmation);
	const expectedJkt = refreshJkt ?? authCodeDpopJkt;
	const dpopProofJwt = getDpopProofJwt(ctx);
	const dpopRequired =
		clientRequiresDpopBoundAccessTokens(params.client) ||
		params.grantIssuance.dpopBoundAccessTokensRequired ||
		!!authCodeDpopJkt ||
		!!refreshJkt;

	if (!dpopProofJwt) {
		if (dpopRequired) {
			throwInvalidDpopProof("DPoP proof header is required");
		}
		return undefined;
	}

	try {
		const proof = await verifyDpopProof({
			proofJwt: dpopProofJwt,
			method: "POST",
			// The endpoint serving this request: the token endpoint, or a plugin's
			// own endpoint that issues tokens out-of-grant.
			url: getEndpointUrl(ctx, ctx.path ?? "/oauth2/token"),
			expectedJkt,
			proofMaxAgeSeconds: opts.dpop?.proofMaxAgeSeconds,
			signingAlgorithms: opts.dpop?.signingAlgorithms,
			replayStore: params.replayStore ?? createDpopReplayStore(ctx.context),
		});
		return { jkt: proof.jkt };
	} catch (error) {
		if (isDpopProofError(error)) {
			throwInvalidDpopProof(error.message);
		}
		throw error;
	}
}

/**
 * Checks the token request's DPoP proof before a one-time code is consumed,
 * under the resource policy issuance applies, so a rejected proof leaves the
 * code for a retry.
 *
 * The proof's `jti` is not recorded yet: call `recordReplay` once the code is
 * consumed, then pass `confirmation` to issuance. Recording it earlier would
 * report the loser of a concurrent redemption as a replayed proof instead of a
 * spent code.
 */
export async function checkDpopProofBeforeConsume(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		scopes: string[];
		resources?: string[];
		verificationValue?: VerificationValue;
		/** The policy already resolved for this client, scopes, and resources. */
		policy?: ResolvedResourcePolicy;
	},
): Promise<{
	confirmation?: Confirmation;
	recordReplay: () => Promise<void>;
}> {
	const policy =
		params.policy ??
		(await resolveResourcePolicy(ctx, opts, {
			resource: params.resources,
			clientId: params.client.clientId,
			requestedScopes: params.scopes,
		}));
	let reservation: DpopReplayReservation | undefined;
	const confirmation = await resolveDpopTokenBinding(ctx, opts, {
		client: params.client,
		grantIssuance: policy,
		verificationValue: params.verificationValue,
		replayStore: {
			reserve: (pending) => {
				reservation = pending;
				return true;
			},
		},
	});
	return {
		confirmation,
		recordReplay: async () => {
			if (!reservation) return;
			const reserved = await createDpopReplayStore(ctx.context).reserve({
				...reservation,
				now: new Date(),
			});
			if (!reserved) {
				throwInvalidDpopProof("DPoP proof jti has already been used");
			}
		},
	};
}

type RefreshTokenRotationReplayRequest = {
	effectiveScopes: string[];
	requestedResources?: string[];
	confirmation?: Confirmation;
};

type RefreshTokenRotationReplay = {
	request: RefreshTokenRotationReplayRequest;
	response: OAuthTokenResponse;
};

function normalizeReplayValues(values: string[] | undefined) {
	return values ? [...new Set(values)].sort() : undefined;
}

function sameReplayValues(
	left: string[] | undefined,
	right: string[] | undefined,
) {
	const normalizedLeft = normalizeReplayValues(left);
	const normalizedRight = normalizeReplayValues(right);
	if (normalizedLeft === undefined || normalizedRight === undefined) {
		return normalizedLeft === normalizedRight;
	}
	if (normalizedLeft.length !== normalizedRight.length) {
		return false;
	}
	return normalizedLeft.every(
		(value, index) => value === normalizedRight[index],
	);
}

function confirmationReplayKey(confirmation: Confirmation | undefined) {
	if (!confirmation) {
		return undefined;
	}
	if ("jkt" in confirmation) {
		return `jkt:${confirmation.jkt}`;
	}
	return `x5t#S256:${confirmation["x5t#S256"]}`;
}

function sameConfirmation(
	left: Confirmation | undefined,
	right: Confirmation | undefined,
) {
	return confirmationReplayKey(left) === confirmationReplayKey(right);
}

function isConfirmation(value: unknown): value is Confirmation {
	if (!value || typeof value !== "object") {
		return false;
	}
	const confirmation = value as Record<string, unknown>;
	return (
		(typeof confirmation.jkt === "string" &&
			confirmation["x5t#S256"] === undefined) ||
		(typeof confirmation["x5t#S256"] === "string" &&
			confirmation.jkt === undefined)
	);
}

function isTokenType(value: unknown): value is TokenType {
	return value === "Bearer" || value === "DPoP";
}

function isOAuthTokenResponse(value: unknown): value is OAuthTokenResponse {
	if (!value || typeof value !== "object") {
		return false;
	}
	const response = value as Record<string, unknown>;
	return (
		typeof response.access_token === "string" &&
		typeof response.expires_in === "number" &&
		typeof response.expires_at === "number" &&
		isTokenType(response.token_type) &&
		typeof response.scope === "string" &&
		(response.refresh_token === undefined ||
			typeof response.refresh_token === "string") &&
		(response.id_token === undefined || typeof response.id_token === "string")
	);
}

function isRefreshTokenRotationReplay(
	value: unknown,
): value is RefreshTokenRotationReplay {
	if (!value || typeof value !== "object") {
		return false;
	}
	const replay = value as Record<string, unknown>;
	const request = replay.request as Record<string, unknown> | undefined;
	return (
		!!request &&
		Array.isArray(request.effectiveScopes) &&
		request.effectiveScopes.every((scope) => typeof scope === "string") &&
		(request.requestedResources === undefined ||
			(Array.isArray(request.requestedResources) &&
				request.requestedResources.every(
					(resource) => typeof resource === "string",
				))) &&
		(request.confirmation === undefined ||
			isConfirmation(request.confirmation)) &&
		isOAuthTokenResponse(replay.response)
	);
}

function buildRefreshTokenRotationReplayRequest(params: {
	effectiveScopes: string[];
	requestedResources?: string[];
	confirmation?: Confirmation;
}): RefreshTokenRotationReplayRequest {
	const requestedResources = normalizeReplayValues(params.requestedResources);
	return {
		effectiveScopes: normalizeReplayValues(params.effectiveScopes) ?? [],
		...(requestedResources ? { requestedResources } : {}),
		...(params.confirmation ? { confirmation: params.confirmation } : {}),
	};
}

function sameRefreshTokenRotationReplayRequest(
	left: RefreshTokenRotationReplayRequest,
	right: RefreshTokenRotationReplayRequest,
) {
	return (
		sameReplayValues(left.effectiveScopes, right.effectiveScopes) &&
		sameReplayValues(left.requestedResources, right.requestedResources) &&
		sameConfirmation(left.confirmation, right.confirmation)
	);
}

async function encryptRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	replay: RefreshTokenRotationReplay,
) {
	return symmetricEncrypt({
		key: ctx.context.secretConfig,
		data: JSON.stringify(replay),
	});
}

async function decryptRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	value: string,
) {
	const decrypted = await symmetricDecrypt({
		key: ctx.context.secretConfig,
		data: value,
	});
	const parsed: unknown = JSON.parse(decrypted);
	if (!isRefreshTokenRotationReplay(parsed)) {
		return undefined;
	}
	return parsed;
}

function isWithinRefreshTokenReuseInterval(
	refreshToken: OAuthRefreshToken<Scope[]>,
) {
	return (
		!!refreshToken.rotatedAt &&
		!!refreshToken.rotationReplayExpiresAt &&
		refreshToken.rotationReplayExpiresAt >= new Date()
	);
}

async function getRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	refreshToken: OAuthRefreshToken<Scope[]>,
	request: RefreshTokenRotationReplayRequest,
) {
	if (!isWithinRefreshTokenReuseInterval(refreshToken)) {
		return undefined;
	}
	if (!refreshToken.rotationReplayResponse) {
		return undefined;
	}

	try {
		const replay = await decryptRefreshTokenRotationReplay(
			ctx,
			refreshToken.rotationReplayResponse,
		);
		if (
			!replay ||
			!sameRefreshTokenRotationReplayRequest(replay.request, request)
		) {
			return undefined;
		}
		return replay.response;
	} catch (error) {
		ctx.context.logger.error("refresh token rotation replay failed", error);
		return undefined;
	}
}

async function resolveRefreshTokenRotationReplayRequest(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		refreshToken: OAuthRefreshToken<Scope[]> & { id: string };
		scopes: string[];
		resources?: string[];
	},
) {
	const iat = Math.floor(Date.now() / 1000);
	const grantIssuance = await resolveResourceGrantIssuance(ctx, opts, {
		clientId: params.client.clientId,
		requestedScopes: params.scopes,
		resources: params.resources,
		refreshToken: params.refreshToken,
		iat,
		scopeExpiresAtSeconds: iat + (opts.accessTokenExpiresIn ?? 3600),
	});
	const confirmation = await resolveDpopTokenBinding(ctx, opts, {
		client: params.client,
		grantIssuance,
		refreshToken: params.refreshToken,
	});
	return buildRefreshTokenRotationReplayRequest({
		effectiveScopes: grantIssuance.effectiveScopes,
		requestedResources: params.resources,
		confirmation,
	});
}

function replayRefreshTokenRotationResponse(
	ctx: GenericEndpointContext,
	response: OAuthTokenResponse,
) {
	const now = Math.floor(Date.now() / 1000);
	return ctx.json({
		...response,
		expires_in: Math.max(0, response.expires_at - now),
	});
}

async function createUserTokens(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: CreateUserTokensParams,
): Promise<OAuthTokenResponse> {
	const {
		client,
		scopes,
		user,
		grantType,
		referenceId,
		sessionId,
		nonce,
		refreshToken: existingRefreshToken,
		authTime,
		verificationValue,
	} = params;

	const iat = Math.floor(Date.now() / 1000);
	const baseExpiry = user
		? (opts.accessTokenExpiresIn ?? 3600)
		: (opts.m2mAccessTokenExpiresIn ?? 3600);
	const defaultExp = iat + baseExpiry;
	const scopeExp = opts.scopeExpirations
		? scopes
				.map((sc) =>
					opts.scopeExpirations?.[sc]
						? toExpJWT(opts.scopeExpirations[sc], iat)
						: defaultExp,
				)
				.reduce((prev, curr) => {
					return prev < curr ? prev : curr;
				}, defaultExp)
		: defaultExp;

	const grantIssuance = await resolveResourceGrantIssuance(ctx, opts, {
		clientId: client.clientId,
		requestedScopes: scopes,
		resources: params.resources,
		originalResources: params.originalResources,
		refreshToken: params.refreshToken,
		iat,
		scopeExpiresAtSeconds: scopeExp,
		resourcePolicy: params.resourcePolicy,
	});
	const audienceClaim = grantIssuance.audienceClaim;
	const effectiveScopes = grantIssuance.effectiveScopes;
	const exp = grantIssuance.accessTokenExpiresAtSeconds;
	const refreshTokenExp = grantIssuance.refreshTokenExpiresAtSeconds;
	// Only mint a refresh token when the client may use refresh tokens.
	// Otherwise an `offline_access` scope alone would hand a refresh token to a
	// pure machine-to-machine client that was never authorized for one.
	const isRefreshToken =
		user &&
		clientAllowsGrant(client, "refresh_token") &&
		(existingRefreshToken?.scopes?.includes("offline_access") ||
			scopes.includes("offline_access"));
	// A refresh that drops `offline_access`, whether the client narrowed the
	// scope or a resource policy filtered it, asks for a session-bound grant,
	// which cannot start once the session has ended. Refuse before rotation so
	// the presented `offline_access` token stays usable.
	if (
		isRefreshToken &&
		existingRefreshToken &&
		!sessionId &&
		isSessionBoundRefreshToken(existingRefreshToken, effectiveScopes)
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}
	const isJwtAccessToken = audienceClaim && !opts.disableJwtPlugin;
	const isIdToken = user && effectiveScopes.includes("openid");
	const metadata = parseClientMetadata(client.metadata);
	const additionalIdTokenClaims =
		isIdToken && user
			? {
					...(await collectExtensionIdTokenClaims(opts, {
						ctx,
						opts,
						user,
						client,
						scopes: effectiveScopes,
						grantType,
						referenceId,
						sessionId,
						resources: params.resources,
						metadata,
					})),
					...(params.idTokenClaims ?? {}),
				}
			: undefined;

	// Resolve custom fields before any token side effects (refresh rotation, DB writes)
	const customFields = opts.customTokenResponseFields
		? await opts.customTokenResponseFields({
				grantType,
				user,
				scopes: effectiveScopes,
				metadata,
				verificationValue,
			})
		: undefined;

	const refreshResources = grantIssuance.refreshResources;
	// A confirmation supplied by the caller (an extension client-authentication
	// strategy, for example mTLS `x5t#S256`, or a binding captured out-of-grant
	// for CIBA push/ping) takes precedence; a DPoP proof on the token request is
	// the fallback. Either way the AS owns the RFC 7800 `cnf`: stamped into a JWT
	// access token, persisted on opaque access and refresh tokens, and surfaced
	// as `cnf` at introspection.
	const confirmation =
		params.confirmation ??
		(await resolveDpopTokenBinding(ctx, opts, {
			client,
			grantIssuance,
			verificationValue,
			refreshToken: existingRefreshToken,
		}));
	const requestedUserInfoClaims =
		params.requestedUserInfoClaims ??
		existingRefreshToken?.requestedUserInfoClaims ??
		[];

	// Enriched (non-AS-owned) access-token claims, resolved once for the JWT
	// mint. Opaque tokens persist no claims and re-derive the same set at
	// introspection through this same resolver, so the formats cannot drift.
	const accessTokenClaims = isJwtAccessToken
		? await resolveAccessTokenClaims({
				ctx,
				opts,
				user,
				client,
				scopes: effectiveScopes,
				grantType,
				sessionId,
				resources: params.resources,
				referenceId,
				metadata,
				perRequestClaims: params.accessTokenClaims,
				resourcePolicyClaims: grantIssuance.resourceCustomClaims,
			})
		: undefined;

	let refreshTokenInsert: ReturnType<typeof createRefreshToken> | undefined;
	const issueRefreshToken = () => {
		if (!isRefreshToken || !user) return undefined;
		refreshTokenInsert = createRefreshToken(
			ctx,
			opts,
			user,
			referenceId,
			params.authorizationCodeId,
			client,
			effectiveScopes,
			{
				iat,
				exp: refreshTokenExp,
				sid: sessionId,
			},
			existingRefreshToken,
			authTime,
			refreshResources,
			confirmation,
			requestedUserInfoClaims,
		);
		return refreshTokenInsert;
	};

	const issueTokens = async () => {
		// An opaque access token references the refresh token's id
		const earlyRefreshToken = isJwtAccessToken
			? undefined
			: await issueRefreshToken();

		// Create access token and refresh token in parallel
		const [accessToken, refreshToken] = await Promise.all([
			isJwtAccessToken
				? createJwtAccessToken(
						ctx,
						opts,
						user,
						client,
						audienceClaim,
						effectiveScopes,
						{
							iat,
							exp,
							sid: sessionId,
							signingAlgorithm: grantIssuance.signingAlgorithm,
							signingKeyId: grantIssuance.signingKeyId,
							accessTokenClaims,
							confirmation,
						},
					)
				: createOpaqueAccessToken(
						ctx,
						opts,
						user,
						client,
						effectiveScopes,
						{
							iat,
							exp,
							sid: sessionId,
						},
						params?.resources,
						referenceId,
						params.authorizationCodeId,
						earlyRefreshToken?.id,
						confirmation,
						requestedUserInfoClaims,
					),
			earlyRefreshToken ?? issueRefreshToken(),
		]);

		// ID token created after access token so at_hash can be computed
		const idToken = isIdToken
			? await createIdToken(
					ctx,
					opts,
					user,
					client,
					effectiveScopes,
					nonce,
					sessionId,
					authTime,
					accessToken,
					additionalIdTokenClaims,
				)
			: undefined;

		return { accessToken, refreshToken, idToken };
	};

	let issued: Awaited<ReturnType<typeof issueTokens>>;
	try {
		issued = await issueTokens();
	} catch (error) {
		// The presented refresh token is not consumed yet, so the client can retry
		// with it. Remove the replacement, whose insert may still be in flight.
		if (existingRefreshToken) {
			const replacement = await refreshTokenInsert?.catch(() => undefined);
			if (replacement) await discardReplacementTokens(ctx, replacement.id);
		}
		throw error;
	}
	const { accessToken, refreshToken, idToken } = issued;

	const responseBody: OAuthTokenResponse = {
		...customFields,
		...(params.tokenResponse ?? {}),
		access_token: accessToken,
		expires_in: exp - iat,
		expires_at: exp,
		token_type: confirmationTokenType(confirmation),
		refresh_token: refreshToken?.token,
		scope: effectiveScopes.join(" "),
		id_token: idToken,
	};
	if (existingRefreshToken?.id && refreshToken?.id) {
		await rotateRefreshToken(ctx, opts, {
			originalRefresh: existingRefreshToken,
			replacementId: refreshToken.id,
			iat,
			replay: {
				request: buildRefreshTokenRotationReplayRequest({
					effectiveScopes,
					requestedResources: params.resources,
					confirmation,
				}),
				response: responseBody,
			},
		});
	}
	return ctx.json(responseBody);
}

/**
 * Rejects an unknown, expired, or already-redeemed authorization code. A code
 * presented after redemption revokes the tokens it issued (RFC 6749 §4.1.2).
 */
async function rejectAuthorizationCode(
	ctx: GenericEndpointContext,
	authorizationCodeId: string,
): Promise<never> {
	await revokeTokensIssuedForAuthorizationCode(ctx, authorizationCodeId);
	throw new APIError("BAD_REQUEST", {
		error_description: "invalid code",
		error: "invalid_grant",
	});
}

/**
 * Reads and checks the verification value without consuming it. The caller
 * consumes the code only after every request-level check passes, so a rejected
 * verifier, binding, or DPoP proof leaves the code for a retry. A DPoP proof
 * whose `jti` was already used is the exception: it is detected after the
 * claim, so it spends the code.
 */
async function checkVerificationValue(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	code: string,
	client_id: string,
	redirect_uri?: string,
	resource?: string[],
) {
	const authorizationCodeId = await storeToken(
		opts.storeTokens,
		code,
		"authorization_code",
	);
	const verification =
		await ctx.context.internalAdapter.findVerificationValue(
			authorizationCodeId,
		);
	// Secondary storage returns `expiresAt` as a JSON string, so coerce it.
	if (
		!verification ||
		new Date(verification.expiresAt).getTime() < Date.now()
	) {
		return rejectAuthorizationCode(ctx, authorizationCodeId);
	}

	let rawValue: unknown;
	try {
		rawValue = JSON.parse(verification.value);
	} catch {
		throw new APIError("BAD_REQUEST", {
			error_description: "malformed verification value",
			error: "invalid_grant",
		});
	}
	const parsed = verificationValueSchema.safeParse(rawValue);
	if (!parsed.success) {
		throw new APIError("BAD_REQUEST", {
			error_description: "malformed verification value",
			error: "invalid_grant",
		});
	}
	// Zod's passthrough adds index signature; the schema already validates the structure
	const verificationValue = parsed.data as VerificationValue;

	if (verificationValue.query.client_id !== client_id) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid client_id",
			error: "invalid_grant",
		});
	}
	// RFC 6749 §4.1.3: redirect_uri is bound at the token endpoint only when the
	// authorization request carried one. Enforce an exact correspondence in both
	// directions: a code minted with a redirect_uri must be redeemed with the
	// identical value, and a headless code (first-party-apps / device-style)
	// minted without one must be redeemed without one.
	const boundRedirectUri = verificationValue.query.redirect_uri;
	if (boundRedirectUri) {
		if (!redirect_uri) {
			throw new APIError("BAD_REQUEST", {
				error_description: "redirect_uri is required",
				error: "invalid_request",
			});
		}
		if (boundRedirectUri !== redirect_uri) {
			throw new APIError("BAD_REQUEST", {
				// RFC 6749 §5.2: a redirect_uri that does not match the one bound to
				// the code is an invalid grant, not a malformed request.
				error_description: "redirect_uri mismatch",
				error: "invalid_grant",
			});
		}
	} else if (redirect_uri) {
		throw new APIError("BAD_REQUEST", {
			error_description: "redirect_uri mismatch",
			error: "invalid_grant",
		});
	}
	// Prefer the new top-level field, but keep compatibility with legacy values in query.resource.
	const storedResources =
		toResourceList(verificationValue.resource) ??
		toResourceList(verificationValue.query.resource);
	const effectiveResources = resource ?? storedResources;

	if (resource && storedResources) {
		const requestedSet = new Set(resource);
		const authorizedSet = new Set(storedResources);
		for (const r of requestedSet) {
			if (!authorizedSet.has(r)) {
				throw new APIError("BAD_REQUEST", {
					error_description: "requested resource not authorized",
					error: "invalid_target",
				});
			}
		}
	}

	return {
		verificationValue,
		verificationId: verification.id,
		effectiveResources,
		authorizedResources: storedResources,
		authorizationCodeId,
	};
}

/**
 * Obtains new Session Jwt and Refresh Tokens using a code
 */
async function handleAuthorizationCodeGrant(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const credentials = await extractClientCredentials(
		ctx,
		opts,
		getAuthEndpointUrl(ctx, "/oauth2/token"),
	);
	const {
		clientId: client_id,
		clientSecret: client_secret,
		preVerified,
		authMethod,
	} = destructureCredentials(credentials);

	const {
		code,
		code_verifier,
		redirect_uri,
		resource,
	}: {
		code?: string;
		code_verifier?: string;
		redirect_uri?: string;
		resource?: string | string[];
	} = ctx.body;
	const resources = toResourceList(resource);

	if (!client_id) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client_id is required",
			error: "invalid_request",
		});
	}
	if (!code) {
		throw new APIError("BAD_REQUEST", {
			error_description: "code is required",
			error: "invalid_request",
		});
	}
	// redirect_uri is validated conditionally against the stored code in
	// checkVerificationValue (RFC 6749 §4.1.3): required and matched only when the
	// authorization request included one, so headless codes can omit it.

	const isAuthCodeWithSecret = client_id && client_secret;
	const isAuthCodeWithPkce = client_id && code && code_verifier;

	if (!isAuthCodeWithSecret && !isAuthCodeWithPkce && !preVerified) {
		throw new APIError("BAD_REQUEST", {
			error_description: "Either code_verifier or client_secret is required",
			error: "invalid_request",
		});
	}

	/** Verify Client (RFC 6749 §5.2: an unknown or unauthenticated client is
	 * `invalid_client`, so resolve it before the code lookup can report
	 * `invalid_grant` and before a one-time code is consumed). */
	const client = await validateClientCredentials(
		ctx,
		opts,
		client_id,
		client_secret,
		undefined,
		preVerified,
		"authorization_code",
		authMethod,
	);

	/** Get and check Verification Value */
	const {
		verificationValue,
		verificationId,
		effectiveResources,
		authorizedResources,
		authorizationCodeId,
	} = await checkVerificationValue(
		ctx,
		opts,
		code,
		client_id,
		redirect_uri,
		resources,
	);
	const scopes = verificationValue.query.scope?.split(" ");
	if (!scopes) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error_description: "verification scope unset",
			error: "invalid_scope",
		});
	}
	validateClientScopes(client, scopes);

	// Parse scopes from the authorization request
	const requestedScopes =
		(verificationValue.query?.scope as string)?.split(" ") || [];

	// Check if PKCE is required for this client and authorization request
	const pkceRequired = isPKCERequired(client, {
		scopes: requestedScopes,
		nonce: verificationValue.query?.nonce,
	});

	// Validate credentials based on requirements
	if (pkceRequired) {
		// PKCE is required - must have code_verifier
		if (!isAuthCodeWithPkce) {
			throw new APIError("BAD_REQUEST", {
				error_description: "PKCE is required for this client",
				error: "invalid_request",
			});
		}
	} else {
		// PKCE is optional - must have either PKCE, client_secret, or client_assertion
		if (!(isAuthCodeWithPkce || isAuthCodeWithSecret || preVerified)) {
			throw new APIError("BAD_REQUEST", {
				error_description:
					"Either PKCE (code_verifier) or client authentication (client_secret or client_assertion) is required",
				error: "invalid_request",
			});
		}
	}

	/** Check PKCE challenge if verifier is provided */
	const pkceUsedInAuth = !!verificationValue.query?.code_challenge;
	const pkceUsedInToken = !!code_verifier;

	if (pkceUsedInAuth || pkceUsedInToken) {
		// PKCE was used - must verify consistency

		if (pkceUsedInAuth && !pkceUsedInToken) {
			// PKCE was used in authorization but not in token exchange
			throw new APIError("BAD_REQUEST", {
				error_description:
					"code_verifier required because PKCE was used in authorization",
				error: "invalid_request",
			});
		}

		if (!pkceUsedInAuth && pkceUsedInToken) {
			// PKCE was not used in authorization but verifier provided
			throw new APIError("BAD_REQUEST", {
				error_description:
					"code_verifier provided but PKCE was not used in authorization",
				error: "invalid_request",
			});
		}

		// Both sides used PKCE - verify the challenge
		const challenge =
			verificationValue.query?.code_challenge_method === "S256"
				? await generateCodeChallenge(code_verifier!)
				: undefined;

		if (challenge !== verificationValue.query?.code_challenge) {
			throw new APIError("BAD_REQUEST", {
				error_description: "code verification failed",
				error: "invalid_grant",
			});
		}
	}

	/** Get user */
	if (!verificationValue.userId) {
		throw new APIError("BAD_REQUEST", {
			error_description: "missing user, user may have been deleted",
			error: "invalid_user",
		});
	}
	const user = await ctx.context.internalAdapter.findUserById(
		verificationValue.userId,
	);
	if (!user) {
		throw new APIError("BAD_REQUEST", {
			error_description: "missing user, user may have been deleted",
			error: "invalid_user",
		});
	}

	// Check if session used is still active
	const session = await ctx.context.adapter.findOne<Session>({
		model: "session",
		where: [
			{
				field: "id",
				value: verificationValue.sessionId,
			},
		],
	});
	if (!session || session.expiresAt < new Date()) {
		throw new APIError("BAD_REQUEST", {
			error_description: "session no longer exists",
			error: "invalid_request",
		});
	}

	const authTime =
		verificationValue.authTime != null
			? normalizeTimestampValue(verificationValue.authTime)
			: resolveSessionAuthTime(session);
	const requestedUserInfoClaims = getRequestedUserInfoClaims(
		verificationValue.query.claims,
		getSupportedClaims(opts),
	);

	const dpop = await checkDpopProofBeforeConsume(ctx, opts, {
		client,
		scopes,
		resources: effectiveResources,
		verificationValue,
	});

	// Atomic single-use redemption per RFC 6749 §4.1.2, claimed only after the
	// request passed every check above. Concurrent racers receive `null` and
	// are rejected as a replay with `invalid_grant` (RFC 6749 §5.2). Lookup
	// and consume each take the newest row for the identifier, so issue only
	// when they are the same row.
	const consumed =
		await ctx.context.internalAdapter.consumeVerificationValue(
			authorizationCodeId,
		);
	if (!consumed || consumed.id !== verificationId) {
		return rejectAuthorizationCode(ctx, authorizationCodeId);
	}
	await dpop.recordReplay();

	return createUserTokens(ctx, opts, {
		client,
		scopes: verificationValue.query.scope?.split(" ") ?? [],
		user,
		grantType: "authorization_code",
		referenceId: verificationValue.referenceId,
		sessionId: session.id,
		nonce: verificationValue.query?.nonce,
		authTime,
		verificationValue,
		authorizationCodeId,
		requestedUserInfoClaims,
		resources: effectiveResources,
		originalResources: authorizedResources,
		confirmation: dpop.confirmation,
	});
}

/**
 * Grant that allows direct access to an API using the application's credentials
 * This grant is for M2M so the concept of a user id does not exist on the token.
 *
 * MUST follow https://datatracker.ietf.org/doc/html/rfc6749#section-4.4
 */
async function handleClientCredentialsGrant(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const credentials = await extractClientCredentials(
		ctx,
		opts,
		getAuthEndpointUrl(ctx, "/oauth2/token"),
	);
	const {
		clientId: client_id,
		clientSecret: client_secret,
		preVerified,
		authMethod,
	} = destructureCredentials(credentials);
	const { scope, resource }: { scope?: string; resource?: string | string[] } =
		ctx.body;
	const resources = toResourceList(resource);

	if (!client_id) {
		throw new APIError("BAD_REQUEST", {
			error_description: "Missing required client_id",
			error: "invalid_request",
		});
	}

	// Note: Scope check is done below instead of through the function since different requirements
	const client = await validateClientCredentials(
		ctx,
		opts,
		client_id,
		client_secret,
		undefined,
		preVerified,
		"client_credentials",
		authMethod,
	);
	if (client.tokenEndpointAuthMethod === "none") {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"public clients cannot use the client_credentials grant",
			error: "unauthorized_client",
		});
	}
	const clientCredentialsScopes = client.clientCredentialsScopes;
	if (!clientCredentialsScopes?.length) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client has no authorized client_credentials scopes",
			error: "unauthorized_client",
		});
	}

	// OIDC scopes should not be requestable (code authorization grant should be used)
	let requestedScopes = scope?.split(" ");
	if (requestedScopes) {
		const validScopes = new Set(clientCredentialsScopes);
		const invalidScopes = requestedScopes.filter((scope) => {
			return !validScopes.has(scope) || isUserDelegatedScope(scope);
		});
		if (invalidScopes.length) {
			throw new APIError("BAD_REQUEST", {
				error_description: `The following scopes are invalid: ${invalidScopes.join(", ")}`,
				error: "invalid_scope",
			});
		}
	}
	// The server-owned client_credentials ceiling is also the omitted-scope
	// default. User-delegated client scopes never authorize machine access.
	if (!requestedScopes) {
		requestedScopes = [...clientCredentialsScopes];
	}

	return createUserTokens(ctx, opts, {
		client,
		scopes: requestedScopes,
		grantType: "client_credentials",
		resources,
	});
}

async function findRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	refreshToken: string,
) {
	const decoded = await decodeRefreshToken(opts, refreshToken);
	return ctx.context.adapter.findOne<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({
		model: "oauthRefreshToken",
		where: [
			{
				field: "token",
				value: await getStoredToken(
					opts.storeTokens,
					decoded.token,
					"refresh_token",
				),
			},
		],
	});
}

/**
 * Whether `onRefreshTokenReuse` revoked the reused token's grant itself. A hook
 * that fails has not, so the caller revokes the whole family.
 */
async function isRefreshTokenReuseHandled(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	client: SchemaClient<Scope[]>,
	refreshToken: OAuthRefreshToken<Scope[]> & { id: string },
) {
	if (!opts.onRefreshTokenReuse) return false;
	try {
		return (
			(await opts.onRefreshTokenReuse({ ctx, client, refreshToken })) === true
		);
	} catch (error) {
		ctx.context.logger.error("onRefreshTokenReuse failed", error);
		return false;
	}
}

/**
 * Obtains new Session Jwt and Refresh Tokens using a refresh token
 *
 * Refresh tokens will only allow the same or lesser scopes as the initial authorize request.
 * To add scopes, you must restart the authorize process again.
 */
async function handleRefreshTokenGrant(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const credentials = await extractClientCredentials(
		ctx,
		opts,
		getAuthEndpointUrl(ctx, "/oauth2/token"),
	);
	const {
		clientId: client_id,
		clientSecret: client_secret,
		preVerified,
		authMethod,
	} = destructureCredentials(credentials);

	const {
		refresh_token,
		scope,
		resource,
	}: {
		refresh_token?: string;
		scope?: string;
		resource?: string | string[];
	} = ctx.body;
	const resources = toResourceList(resource);

	if (!client_id) {
		throw new APIError("BAD_REQUEST", {
			error_description: "Missing required client_id",
			error: "invalid_request",
		});
	}

	if (!refresh_token) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"Missing a required refresh_token for refresh_token grant",
			error: "invalid_request",
		});
	}

	// Read the client and the refresh token together. Neither read needs the
	// other.
	const clientValidation = validateClientCredentials(
		ctx,
		opts,
		client_id,
		client_secret, // Optional for refresh_grant but required on confidential clients
		undefined,
		preVerified,
		"refresh_token",
		authMethod,
	);
	const refreshTokenLookup = findRefreshToken(ctx, opts, refresh_token);
	await Promise.allSettled([clientValidation, refreshTokenLookup]);
	// RFC 6749 §5.2: an unknown or unauthenticated client is `invalid_client`, so
	// report it before the refresh token lookup can report anything.
	const client = await clientValidation;
	const refreshToken = await refreshTokenLookup;

	// Check refresh
	if (!refreshToken) {
		throw new APIError("BAD_REQUEST", {
			error_description: "session not found",
			error: "invalid_grant",
		});
	}
	if (refreshToken.clientId !== client_id) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}
	if (refreshToken.expiresAt < new Date()) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}
	// Check body resources against refresh token resources
	if (
		resources &&
		refreshToken.resources &&
		!resources.every((v) => refreshToken.resources?.includes(v))
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: "requested resource invalid",
			error: "invalid_target",
		});
	}

	// Check session scopes
	const scopes = refreshToken?.scopes;
	const requestedScopes = scope?.split(" ");
	if (requestedScopes) {
		const validScopes = new Set(scopes);
		for (const requestedScope of requestedScopes) {
			if (!validScopes.has(requestedScope)) {
				throw new APIError("BAD_REQUEST", {
					error_description: `unable to issue scope ${requestedScope}`,
					error: "invalid_scope",
				});
			}
		}
	}

	validateClientScopes(client, requestedScopes ?? scopes);

	// A session-bound refresh token is never rotated, so presenting one that was
	// revoked at sign-out is not replay and must not tear down the client's
	// other grants.
	const session = await resolveRefreshTokenSession(ctx, refreshToken);
	if (session.ended) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}

	if (refreshToken.revoked) {
		if (isWithinRefreshTokenReuseInterval(refreshToken)) {
			const replayRequest = await resolveRefreshTokenRotationReplayRequest(
				ctx,
				opts,
				{
					client,
					refreshToken,
					scopes: requestedScopes ?? scopes,
					resources: resources ?? refreshToken.resources,
				},
			);
			const replay = await getRefreshTokenRotationReplay(
				ctx,
				refreshToken,
				replayRequest,
			);
			if (replay) {
				return replayRefreshTokenRotationResponse(ctx, replay);
			}
			throw new APIError("BAD_REQUEST", {
				error_description: "invalid refresh token",
				error: "invalid_grant",
			});
		}
		// Resource policy is left out so a resource changed since issuance cannot
		// block reuse detection.
		await resolveDpopTokenBinding(ctx, opts, {
			client,
			grantIssuance: { dpopBoundAccessTokensRequired: false },
			refreshToken,
		});
		if (!(await isRefreshTokenReuseHandled(ctx, opts, client, refreshToken))) {
			await invalidateRefreshFamily(ctx, client_id, refreshToken.userId);
		}
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}

	const grantedScopes = requestedScopes ?? scopes;
	const grantedResources = resources ?? refreshToken.resources;

	// Read the user and the resource policy together. A missing user is still
	// reported before a policy error.
	const userLookup = ctx.context.internalAdapter.findUserById(
		refreshToken.userId,
	);
	const policyLookup = resolveResourcePolicy(ctx, opts, {
		resource: grantedResources,
		clientId: client.clientId,
		requestedScopes: grantedScopes,
	});
	await Promise.allSettled([userLookup, policyLookup]);
	const user = await userLookup;
	if (!user) {
		throw new APIError("BAD_REQUEST", {
			error_description: "user not found",
			error: "invalid_request",
		});
	}
	const resourcePolicy = await policyLookup;

	const authTime =
		refreshToken.authTime != null
			? normalizeTimestampValue(refreshToken.authTime)
			: undefined;

	// Generate new tokens
	return createUserTokens(ctx, opts, {
		client,
		scopes: grantedScopes,
		user,
		grantType: "refresh_token",
		referenceId: refreshToken.referenceId,
		authorizationCodeId: refreshToken.authorizationCodeId,
		sessionId: session.sessionId,
		refreshToken,
		resources: grantedResources,
		resourcePolicy,
		authTime,
		requestedUserInfoClaims: refreshToken.requestedUserInfoClaims,
	});
}
