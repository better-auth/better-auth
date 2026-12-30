import type { GenericEndpointContext } from "@better-auth/core";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { APIError } from "better-auth/api";
import {
	generateRandomString,
	symmetricDecrypt,
	symmetricEncrypt,
} from "better-auth/crypto";
import type { DpopReplayStore } from "better-auth/oauth2";
import { generateCodeChallenge, getConfirmationJkt } from "better-auth/oauth2";
import { resolveSigningKey, signJWT, toExpJWT } from "better-auth/plugins";
import type { Session, User } from "better-auth/types";
import type { JWTPayload } from "jose";
import { base64url, decodeProtectedHeader, SignJWT } from "jose";
import type * as z from "zod";
import {
	LEVEL_0_ACR,
	stripReservedIdTokenClaims,
} from "./authentication-context";
import {
	pickClaims,
	resolveAccessTokenClaims,
	toStoredAccessTokenClaims,
} from "./claims";
import { getRequestedUserInfoClaims } from "./claims-request";
import {
	clientAllowsGrant,
	destructureCredentials,
	extractClientCredentials,
	validateClientCredentials,
} from "./client-authentication";
import {
	challengeEndpointDpopNonce,
	getDpopProofJwt,
	getEndpointUrl,
	issueEndpointDpopNonce,
	throwInvalidDpopProof,
	verifyEndpointDpopProof,
	verifyRequestDpopProof,
} from "./dpop";
import {
	collectExtensionIdTokenClaims,
	collectExtensionTokenResponseFields,
	getExtensionGrantHandler,
	getSupportedGrantTypes,
	runBeforeTokenIssuance,
} from "./extensions";
import { getIssuer } from "./issuer";
import { isUserDelegatedScope } from "./oauthClient/client-credentials";
import {
	recordAuthenticatedClient,
	recordVerifiedDpopProof,
} from "./request-authentication";
import type { ResolvedResourcePolicy } from "./resources";
import {
	getMinimumRefreshTokenAbsoluteTtl,
	resolveResourcePolicy,
} from "./resources";
import { getSupportedClaims, STANDARD_CLAIM_NAMES } from "./standard-claims";
import {
	authorizationCodeGrantId,
	DEFAULT_ACCESS_TOKEN_EXPIRES_IN,
	findRefreshToken,
	grantRevocationExpiresAt,
	grantRevocationWindowMs,
	isGrantRevoked,
	markGrantRevoked,
	maxAccessTokenExpiresIn,
	notifyTokenRevoked,
} from "./token-lookup";
import type {
	Confirmation,
	OAuthActorClaim,
	OAuthAuthenticatedClient,
	OAuthAuthenticationContext,
	OAuthBeforeTokenIssuanceInput,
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
import {
	consumedAuthorizationCodeSchema,
	verificationValueSchema,
} from "./types/zod";
import {
	assertConfirmation,
	assertConsentStillCovers,
	decryptStoredClientSecret,
	getAuthEndpointUrl,
	getClient,
	getJwtPlugin,
	isConfirmation,
	isPKCERequired,
	isPublicClient,
	isSessionBoundRefreshToken,
	JWT_ACCESS_TOKEN_TYPE,
	normalizeTimestampValue,
	parseClientMetadata,
	resolveAccessTokenSubject,
	resolveRefreshTokenSession,
	resolveSessionAuthTime,
	resolveSubjectIdentifier,
	storeToken,
	toAudienceClaim,
	toResourceList,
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

	// Before any grant runs: some, such as the refresh token grant, consume their
	// credential before the proof is fully verified, so the retry can redeem it.
	await challengeEndpointDpopNonce(ctx, opts);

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
 * (`getClient`, `validateAccessToken`, `requireActiveAccessToken`,
 * `verifyResourceRequest`), and `issueTokens` then throws.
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
				request?.clientId,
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
			const authenticated = {
				clientId,
				client,
				method: authMethod,
				confirmation,
			};
			await recordAuthenticatedClient(ctx, authenticated);
			return authenticated;
		},
		issueAuthorizationCode: async (params) => {
			const { issueAuthorizationCode } = await import("./authorize");
			return issueAuthorizationCode(ctx, opts, params);
		},
		validateAuthorizationRequest: async (params) => {
			const { validateAuthorizationRequestParams } = await import(
				"./authorize"
			);
			return validateAuthorizationRequestParams(ctx, opts, params);
		},
		issueTokens: (params: OAuthTokenIssueParams) => {
			if (!grantType) {
				throw new APIError("INTERNAL_SERVER_ERROR", {
					error_description:
						"issueTokens requires a grant type; pass it to getOAuthProviderApi(ctx, opts, grantType).",
					error: "server_error",
				});
			}
			assertConfirmation(params.confirmation, "issueTokens");
			return createUserTokens(ctx, opts, { ...params, grantType });
		},
		resolveConfirmation: async (params) => {
			assertConfirmation(params.confirmation, "resolveConfirmation");
			// Resolved even with a proven confirmation: a binding the DPoP policy
			// rejects then fails before a grant consumes a one-time credential, so
			// the credential can still be retried.
			const policy = await resolveResourcePolicy(ctx, opts, {
				resource: params.resources,
				clientId: params.client.clientId,
				requestedScopes: params.scopes,
			});
			return resolveIssuanceConfirmation(ctx, opts, {
				client: params.client,
				dpopBoundAccessTokensRequired: policy.dpopBoundAccessTokensRequired,
				confirmation: params.confirmation,
				expectedJkt: params.expectedJkt,
			});
		},
		// One implementation serves every overload: with `required: true` or an
		// `expectedJkt`, it throws instead of returning `undefined`.
		verifyDpopProof: (async (params?: {
			required?: boolean;
			expectedJkt?: string;
		}) => {
			const proof = await verifyEndpointDpopProof(ctx, opts, params);
			if (proof) await recordVerifiedDpopProof(ctx, proof);
			return proof;
		}) as OAuthProviderApi["verifyDpopProof"],
		issueDpopNonce: () => issueEndpointDpopNonce(ctx, opts),
		challengeDpopNonce: () => challengeEndpointDpopNonce(ctx, opts),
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
		resolveSubject: ({ userId, client }) =>
			resolveSubjectIdentifier(userId, client, opts),
		verifyResourceRequest: async (params) => {
			const { verifyResourceRequest } = await import("./resource-request");
			return (await verifyResourceRequest(ctx, opts, params)).payload;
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
	overrides: {
		iat: number;
		exp: number;
		sid?: string;
		/** Consent reference from `postLogin.consentReferenceId`. */
		referenceId?: string;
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
		/** RFC 8693 actor chain, stamped as `act`. AS-owned, like `cnf`. */
		act?: OAuthActorClaim;
		/** The refresh-token grant, stamped as `grant_id`. AS-owned, like `sid`. */
		grantId?: string;
	},
) {
	const { iat, exp } = overrides;

	const jwtPluginOptions = getJwtPlugin(ctx.context).options;
	// RFC 9068 §2.2 requires `sub` on every JWT access token. For
	// client_credentials, no resource owner participates, so the client is the
	// subject represented to the resource server.
	const subject = user
		? await resolveAccessTokenSubject(
				ctx,
				opts,
				{
					sub: user.id,
					...(overrides?.act ? { act: overrides.act } : {}),
					...(overrides?.accessTokenClaims?.may_act !== undefined
						? { may_act: overrides.accessTokenClaims.may_act }
						: {}),
				},
				client,
			)
		: {
				sub: client.clientId,
				...(overrides?.act ? { act: overrides.act } : {}),
			};

	// Sign token — pass per-resource signing config if set; otherwise fall
	// back to the JWT plugin's default.
	return signJWT(ctx, {
		options: jwtPluginOptions,
		header: { typ: JWT_ACCESS_TOKEN_TYPE },
		signingKeyId: overrides?.signingKeyId ?? undefined,
		signingAlgorithm: overrides?.signingAlgorithm ?? undefined,
		payload: {
			...(overrides?.accessTokenClaims ?? {}),
			...subject,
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
			// AS-owned, like `sid`: grants derived from this token (token exchange)
			// read the consent reference back from here.
			reference_id: overrides?.referenceId,
			...(overrides?.grantId ? { grant_id: overrides.grantId } : {}),
			iss: getIssuer(ctx, opts),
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
	authenticationContext?: OAuthAuthenticationContext,
	grantId?: string,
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
					grantId,
				})
			: undefined,
	);

	const jwtPluginOptions = opts.disableJwtPlugin
		? undefined
		: getJwtPlugin(ctx.context).options;

	// Registration accepts only algorithms the JWT plugin is configured for.
	// Rows without a selection read back as null.
	const registeredAlg = client.idTokenSignedResponseAlg ?? undefined;
	const clientSigningAlg =
		opts.disableJwtPlugin || registeredAlg === "HS256"
			? undefined
			: registeredAlg;

	// Resolve the signing key once: used for both at_hash and signing
	const resolvedKey =
		!opts.disableJwtPlugin && !jwtPluginOptions?.jwt?.sign
			? await resolveSigningKey(
					ctx,
					jwtPluginOptions,
					clientSigningAlg ? { signingAlgorithm: clientSigningAlg } : undefined,
				)
			: undefined;

	// For custom signer, alg is guaranteed set by JWT plugin init validation
	const signingAlg = opts.disableJwtPlugin
		? "HS256"
		: (resolvedKey?.alg ??
			clientSigningAlg ??
			jwtPluginOptions?.jwks?.keyPairConfig?.alg!);
	const atHash = accessToken
		? await computeOidcHash(accessToken, signingAlg)
		: undefined;

	const emitSid = Boolean(
		client.enableEndSession ||
			client.backchannelLogoutUri ||
			client.frontchannelLogoutUri,
	);
	const payload: JWTPayload = {
		...ID_TOKEN_SCOPE_CLAIM_GUARDS,
		auth_time: authTimeSec,
		acr: authenticationContext?.acr ?? LEVEL_0_ACR,
		// Adapters with list columns read an omitted amr back as [].
		amr: authenticationContext?.amr?.length
			? authenticationContext.amr
			: undefined,
		...customClaims,
		at_hash: atHash,
		iss: getIssuer(ctx, opts),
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
				signingAlgorithm: clientSigningAlg,
			});

	// When using a custom jwt.sign callback, validate that the actual
	// signing algorithm matches what was used for at_hash (OIDC Core §3.1.3.6)
	if (idToken && atHash && jwtPluginOptions?.jwt?.sign) {
		const header = decodeProtectedHeader(idToken);
		if (header.alg !== signingAlg) {
			throw new APIError("INTERNAL_SERVER_ERROR", {
				error_description:
					`ID token signed with "${header.alg}" but at_hash was computed ` +
					`for "${signingAlg}". Ensure jwt.sign uses the requested ` +
					`signingAlgorithm, or keyPairConfig.alg when none is requested.`,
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

async function createOpaqueAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	user: User | undefined,
	client: SchemaClient<Scope[]>,
	scopes: string[],
	payload: { iat: number; exp: number; sid?: string },
	resources?: string[],
	referenceId?: string,
	authorizationCodeId?: string,
	refreshId?: string,
	issuance: {
		confirmation?: Confirmation;
		requestedUserInfoClaims?: string[];
		act?: OAuthActorClaim;
		grantId?: string;
		accessTokenClaims?: Record<string, unknown>;
	} = {},
) {
	const { confirmation, requestedUserInfoClaims, act, grantId } = issuance;
	const { iat, exp } = payload;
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
				grantId,
				confirmation,
				act,
				accessTokenClaims: issuance.accessTokenClaims,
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
	return {
		id: accessTokenId,
		token: (opts.prefix?.opaqueAccessToken ?? "") + token,
	};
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
 * Marks every grant revoked, then runs `deleteTokens`. A failed mark does not
 * stop the delete, and the first one is rethrown after it, so the request
 * fails rather than leave a grant's JWT access tokens active unnoticed.
 *
 * With `keepTokensOnFailedMark`, a failed mark skips the delete instead. The
 * stored tokens are the only record of their grant IDs, so a caller that
 * retries needs them to mark the grants again.
 */
async function revokeGrantTokens(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	grants: readonly { grantId?: string | null; clientId: string }[],
	deleteTokens: () => Promise<void>,
	{ keepTokensOnFailedMark = false } = {},
) {
	const marks = await Promise.allSettled(
		grants.map((grant) => markGrantRevoked(ctx, opts, grant)),
	);
	const failed = marks.find((mark) => mark.status === "rejected");
	if (failed && keepTokensOnFailedMark) throw failed.reason;
	await deleteTokens();
	if (failed) throw failed.reason;
}

/**
 * Tears down the grant of a replayed refresh token: its refresh tokens and the
 * access tokens linked to them, per RFC 9700 §4.14.2. The client's other
 * grants for the same user stay valid. The grant ID keys the teardown because
 * every grant has one, including those a device code or a CIBA request
 * started, which have no authorization code. Access tokens are deleted first
 * so the parent rows' foreign-key children do not block the refresh-row
 * delete.
 *
 * A refresh gives the rotated token its grant ID but leaves the access tokens
 * issued before it without one. They are deleted through the grant's refresh
 * rows, because an adapter without the `refreshId` foreign key would not
 * remove them with those rows. A token rotated before grant IDs existed, and
 * before the token that was refreshed after the upgrade, has none either. When
 * the grant started from an authorization code, those rows are found by the
 * code and removed the same way.
 *
 * A refresh token stored without a grant ID, because it was rotated before
 * grant IDs existed, names no grant. Its teardown covers every refresh token
 * of the client and user, and the access tokens linked to them.
 *
 * A rotation of the presented token's grant that is still storing its tokens
 * fails on the grant's revocation mark (see `markGrantRevoked`). A token
 * stored without a grant ID marks no grant, so on that broader teardown any
 * in-flight rotation of the client and user can still store a refresh token
 * after the delete.
 *
 * @internal
 */
export async function invalidateRefreshFamily(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
	refreshToken: Pick<
		OAuthRefreshToken<Scope[]>,
		"userId" | "grantId" | "authorizationCodeId"
	>,
	reason: "revocation_request" | "reuse_detected",
) {
	const { userId, grantId, authorizationCodeId } = refreshToken;
	const pair = [
		{ field: "clientId", value: clientId },
		{ field: "userId", value: userId },
	];
	const familyWhere = grantId
		? [...pair, { field: "grantId", value: grantId }]
		: pair;
	// An access token of a grant carries its ID, and one without a grant ID is
	// linked to a refresh row, so neither delete needs a list of refresh IDs,
	// which `findMany` would cap at `defaultFindManyLimit`.
	const deleteLinkedAccessTokens = () =>
		ctx.context.adapter.deleteMany({
			model: "oauthAccessToken",
			where: grantId
				? familyWhere
				: [...pair, { field: "refreshId", operator: "ne", value: null }],
		});
	const refreshWheres: TokenScope[] = [familyWhere];
	if (grantId && authorizationCodeId) {
		refreshWheres.push([
			...pair,
			{ field: "authorizationCodeId", value: authorizationCodeId },
			{ field: "grantId", value: null },
		]);
	}
	const deletePreGrantAccessTokens = async () => {
		for (const where of refreshWheres) {
			await forEachTokenPage<{ id: string }>(
				ctx,
				"oauthRefreshToken",
				where,
				["id"],
				(rows) =>
					ctx.context.adapter.deleteMany({
						model: "oauthAccessToken",
						where: [
							{
								field: "refreshId",
								operator: "in",
								value: rows.map((row) => row.id),
							},
						],
					}),
			);
		}
	};
	await revokeGrantTokens(
		ctx,
		opts,
		[{ grantId, clientId }],
		// On MySQL, the refresh-row delete can lose a deadlock to a concurrent
		// access-token insert of the same pair, which holds a foreign-key lock
		// on its refresh row. Every delete here is idempotent, so retry them
		// rather than leave the family usable once the grant mark expires.
		() =>
			retryIdempotent(async () => {
				await deleteLinkedAccessTokens();
				if (grantId) await deletePreGrantAccessTokens();
				for (const where of refreshWheres) {
					await ctx.context.adapter.deleteMany({
						model: "oauthRefreshToken",
						where,
					});
				}
				// Without a foreign key, an in-flight issuance can store an access
				// token between the two deletes above. See `createOpaqueAccessToken`.
				await deleteLinkedAccessTokens();
			}),
	);
	await notifyTokenRevoked(opts, {
		type: "refresh_token",
		reason,
		clientId,
		userId,
		grantId: refreshToken.grantId ?? undefined,
		expiresAt: grantRevocationExpiresAt(opts),
		ctx,
	});
}

const TOKEN_PAGE_SIZE = 100;

type TokenScope = { field: string; value: string | null }[];

/**
 * Hands every token row a scope matches to `handle`, a page at a time, because
 * `findMany` would cap the list at `defaultFindManyLimit` and leave the rows
 * past the cap out.
 */
async function forEachTokenPage<Row extends { id: string }>(
	ctx: GenericEndpointContext,
	model: "oauthAccessToken" | "oauthRefreshToken",
	where: TokenScope,
	select: (keyof Row & string)[],
	handle: (rows: Row[]) => Promise<unknown> | unknown,
) {
	for (let offset = 0; ; offset += TOKEN_PAGE_SIZE) {
		const rows = await ctx.context.adapter.findMany<Row>({
			model,
			where,
			select,
			limit: TOKEN_PAGE_SIZE,
			offset,
			sortBy: { field: "id", direction: "asc" },
		});
		if (rows.length) await handle(rows);
		if (rows.length < TOKEN_PAGE_SIZE) return;
	}
}

/**
 * The grants, as grant ID to client ID, of the tokens a scope matches. A grant
 * past the `findMany` cap would stay unmarked, so it reads every page.
 */
async function findGrants(
	ctx: GenericEndpointContext,
	model: "oauthAccessToken" | "oauthRefreshToken",
	where: TokenScope,
	grants: Map<string, string>,
) {
	await forEachTokenPage<{
		id: string;
		clientId: string;
		grantId?: string | null;
	}>(ctx, model, where, ["id", "clientId", "grantId"], (rows) => {
		for (const row of rows) {
			if (row.grantId) grants.set(row.grantId, row.clientId);
		}
	});
}

/**
 * Revokes the access and refresh tokens that any of `scopes` matches. Each
 * grant of those tokens is marked revoked before they are deleted, so a
 * rotation that is still storing its tokens fails with the mark, and the JWT
 * access tokens of the grant are revoked with `revocableJwtAccessTokens`. A
 * token stored without a grant ID, such as an opaque access token issued
 * without a refresh token, is deleted by the scope alone. A JWT access token
 * issued without a refresh token has no stored row to find, so it stays valid
 * until it expires.
 *
 * With `keepTokensOnFailedMark`, a grant that cannot be marked deletes no
 * token and the call throws, so a retry still finds the grant IDs on the
 * stored tokens.
 */
async function revokeTokensInScopes(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	scopes: TokenScope[],
	{ keepTokensOnFailedMark = false } = {},
) {
	const grants = new Map<string, string>();
	for (const where of scopes) {
		for (const model of ["oauthRefreshToken", "oauthAccessToken"] as const) {
			await findGrants(ctx, model, where, grants);
		}
	}
	await revokeGrantTokens(
		ctx,
		opts,
		[...grants].map(([grantId, clientId]) => ({ grantId, clientId })),
		// See `invalidateRefreshFamily` for the retry and the second delete of
		// access tokens.
		() =>
			retryIdempotent(async () => {
				for (const where of scopes) {
					await ctx.context.adapter.deleteMany({
						model: "oauthAccessToken",
						where,
					});
					await ctx.context.adapter.deleteMany({
						model: "oauthRefreshToken",
						where,
					});
					await ctx.context.adapter.deleteMany({
						model: "oauthAccessToken",
						where,
					});
				}
			}),
		{ keepTokensOnFailedMark },
	);
}

/**
 * Revokes the tokens issued under one consent: those stored for its client,
 * user, and reference. The same user's tokens for the client under another
 * reference stay valid. When a grant cannot be marked revoked, no token is
 * deleted, so the caller can retry.
 *
 * @internal
 */
export async function revokeConsentTokens(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	consent: { clientId: string; userId: string; referenceId?: string | null },
) {
	// A consent stored without a reference matches tokens whose reference is
	// null or empty, as `findConsent` does.
	const references = consent.referenceId ? [consent.referenceId] : [null, ""];
	await revokeTokensInScopes(
		ctx,
		opts,
		references.map((referenceId) => [
			{ field: "clientId", value: consent.clientId },
			{ field: "userId", value: consent.userId },
			{ field: "referenceId", value: referenceId },
		]),
		{ keepTokensOnFailedMark: true },
	);
}

/**
 * Revokes every access and refresh token a user holds, for every client and
 * reference, including `offline_access` grants that no session holds.
 *
 * @internal
 */
export async function revokeUserTokens(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	userId: string,
) {
	await revokeTokensInScopes(ctx, opts, [[{ field: "userId", value: userId }]]);
}

const IDEMPOTENT_RETRY_ATTEMPTS = 3;

async function retryIdempotent(operation: () => Promise<void>) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await operation();
		} catch (error) {
			if (attempt >= IDEMPOTENT_RETRY_ATTEMPTS) throw error;
		}
	}
}

/**
 * Revokes the grant an authorization code started. Its grant ID derives from
 * the code, so the mark also fails the redemption this replay raced, even
 * before that redemption stored any token.
 */
async function revokeTokensIssuedForAuthorizationCode(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	authorizationCodeId: string,
	clientId: string,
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

	const grantId = await authorizationCodeGrantId(authorizationCodeId);
	await revokeGrantTokens(ctx, opts, [{ grantId, clientId }], async () => {
		await deleteIssuedTokens("oauthAccessToken");
		await deleteIssuedTokens("oauthRefreshToken");
		// Without a foreign key, an in-flight redemption can store an access
		// token between the two deletes above. See `createOpaqueAccessToken`.
		await deleteIssuedTokens("oauthAccessToken");
	});
	await notifyTokenRevoked(opts, {
		type: "authorization_code",
		reason: "reuse_detected",
		clientId,
		grantId,
		expiresAt: grantRevocationExpiresAt(opts),
		ctx,
	});
}

function consumedAuthorizationCodeIdentifier(authorizationCodeId: string) {
	return `oauth_consumed_code:${authorizationCodeId}`;
}

/**
 * Tokens derived from a code can outlive the code itself, so the record of a
 * consumed code lasts as long as the longest token issued alongside it, and
 * each refresh-token rotation extends it. Per-scope and per-resource lifetimes
 * only shorten these defaults.
 */
function consumedAuthorizationCodeExpiresAt(opts: OAuthOptions<Scope[]>) {
	const lifetimeSeconds = Math.max(
		maxAccessTokenExpiresIn(opts),
		opts.refreshTokenExpiresIn ?? 2592000,
	);
	return new Date(Date.now() + lifetimeSeconds * 1000);
}

async function recordConsumedAuthorizationCode(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	authorizationCodeId: string,
	query: Pick<
		VerificationValue["query"],
		"client_id" | "code_challenge" | "code_challenge_method"
	>,
) {
	try {
		const stored = await ctx.context.internalAdapter.createVerificationValue({
			identifier: consumedAuthorizationCodeIdentifier(authorizationCodeId),
			value: JSON.stringify({
				clientId: query.client_id,
				codeChallenge: query.code_challenge,
				codeChallengeMethod: query.code_challenge_method,
			} satisfies z.infer<typeof consumedAuthorizationCodeSchema>),
			expiresAt: consumedAuthorizationCodeExpiresAt(opts),
		});
		if (!stored) {
			ctx.context.logger.error(
				"consumed authorization code record vetoed by a verification hook; a replay of this code will not revoke its grant",
			);
		}
	} catch (error) {
		ctx.context.logger.error(
			"failed to record consumed authorization code",
			error,
		);
	}
}

async function extendConsumedAuthorizationCodeRecord(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	authorizationCodeId: string,
) {
	try {
		await ctx.context.internalAdapter.updateVerificationByIdentifier(
			consumedAuthorizationCodeIdentifier(authorizationCodeId),
			{ expiresAt: consumedAuthorizationCodeExpiresAt(opts) },
		);
	} catch (error) {
		ctx.context.logger.error(
			"failed to extend consumed authorization code record",
			error,
		);
	}
}

/**
 * Whether a reused code comes from the client it was issued to. The client is
 * already authenticated, so a code issued without PKCE needs only a matching
 * `client_id`. A code issued with PKCE also needs the matching
 * `code_verifier`, or anyone holding a leaked public-client code could revoke
 * that client's tokens (OAuth 2.1 §7.5.3).
 */
async function isReuseByIssuingClient(
	ctx: GenericEndpointContext,
	authorizationCodeId: string,
	clientId: string,
	codeVerifier: string | undefined,
) {
	let record: { value: string; expiresAt: Date | string } | null;
	try {
		record = await ctx.context.internalAdapter.findVerificationValue(
			consumedAuthorizationCodeIdentifier(authorizationCodeId),
		);
	} catch (error) {
		ctx.context.logger.error(
			"failed to read consumed authorization code",
			error,
		);
		return false;
	}
	if (!record || new Date(record.expiresAt) < new Date()) return false;
	const consumed = consumedAuthorizationCodeSchema.safeParse(
		safeJSONParse(record.value),
	);
	if (!consumed.success || consumed.data.clientId !== clientId) return false;
	const { codeChallenge, codeChallengeMethod } = consumed.data;
	if (!codeChallenge) return true;
	return matchesCodeChallenge(codeVerifier, codeChallenge, codeChallengeMethod);
}

/**
 * Whether `codeVerifier` matches the code's PKCE challenge (RFC 7636 §4.6).
 * Only `S256` is accepted, so a stored `plain` challenge never matches.
 */
async function matchesCodeChallenge(
	codeVerifier: string | undefined,
	codeChallenge: string | undefined,
	codeChallengeMethod: string | undefined,
) {
	if (!codeVerifier || !codeChallenge || codeChallengeMethod !== "S256") {
		return false;
	}
	return (await generateCodeChallenge(codeVerifier)) === codeChallenge;
}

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
	authenticationContext?: OAuthAuthenticationContext,
	grantId?: string,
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
	const newRow = {
		token: storedToken,
		clientId: client.clientId,
		sessionId,
		userId: user.id,
		referenceId,
		authorizationCodeId,
		...(grantId ? { grantId } : {}),
		authTime,
		acr: authenticationContext?.acr,
		amr: authenticationContext?.amr,
		confirmation,
		requestedUserInfoClaims: requestedUserInfoClaims?.length
			? requestedUserInfoClaims
			: undefined,
		scopes,
		resources,
		createdAt: new Date(iat * 1000),
		expiresAt: new Date(exp * 1000),
	};

	// Initial issuance (no rotation): single insert.
	if (!originalRefresh?.id) {
		const refreshToken = await ctx.context.adapter.create<
			OAuthRefreshToken<Scope[]> & { id: string }
		>({
			model: "oauthRefreshToken",
			data: newRow,
		});
		return {
			id: refreshToken.id,
			token: await encodeRefreshToken(opts, token, sessionId),
		};
	}

	// Rotation: atomic compare-and-swap on the parent row. Concurrent
	// rotations against the same parent both observe `revoked === null` on
	// the read in `handleRefreshTokenGrant`, but only one wins this update.
	// Without a reuse interval the loser fails closed with `invalid_grant`.
	// When `refreshTokenReuseInterval` is set, the loser is recovered by the
	// replay wait in `handleRefreshTokenGrant` once the winner stores the
	// rotated response.
	//
	// FIXME(strict-family-invalidation): RFC 9700 §4.14 prescribes family
	// invalidation on detected concurrent redemption. The loser does not tear
	// the family down here, so the winner's tokens stay valid until a later
	// reuse of the parent revokes them. That reuse's grant mark also fails this
	// rotation if it is still issuing (see `createUserTokens`).
	const rotatedAt = new Date(iat * 1000);
	const rotationUpdate: Record<string, unknown> = {
		revoked: rotatedAt,
		rotatedAt,
	};
	// A legacy parent gets the grant ID started for it, so a later replay of
	// the parent still revokes the JWT access tokens issued after this rotation.
	if (grantId && !originalRefresh.grantId) {
		rotationUpdate.grantId = grantId;
	}
	const reuseInterval = opts.refreshTokenReuseInterval ?? 0;
	if (reuseInterval > 0) {
		rotationUpdate.rotationReplayExpiresAt = new Date(
			(iat + reuseInterval) * 1000,
		);
	}
	const won = await ctx.context.adapter.incrementOne<{ id: string }>({
		model: "oauthRefreshToken",
		where: [
			{ field: "id", value: originalRefresh.id },
			{ field: "revoked", operator: "eq", value: null },
		],
		increment: {},
		set: rotationUpdate,
	});

	if (!won) {
		if (reuseInterval > 0) {
			throwRefreshTokenRotationInFlight(confirmation);
		}
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}

	try {
		const refreshToken = await ctx.context.adapter.create<
			OAuthRefreshToken<Scope[]> & { id: string }
		>({
			model: "oauthRefreshToken",
			data: newRow,
		});
		if (authorizationCodeId) {
			await extendConsumedAuthorizationCodeRecord(
				ctx,
				opts,
				authorizationCodeId,
			);
		}

		return {
			id: refreshToken.id,
			token: await encodeRefreshToken(opts, token, sessionId),
		};
	} catch (error) {
		if (reuseInterval > 0) {
			await markRefreshTokenRotationReplayUnavailable(ctx, originalRefresh);
		}
		throw error;
	}
}

type CreateUserTokensParams = OAuthTokenIssueParams & {
	grantType: GrantType;
	authorizationCodeId?: string;
	/** Epoch milliseconds, taken before the grant's code or token was consumed. */
	issuanceStartedAt?: number;
};

interface ResourceGrantIssuance {
	audienceClaim: ResolvedResourcePolicy["audienceClaim"];
	effectiveScopes: string[];
	accessTokenExpiresAtSeconds: number;
	refreshTokenExpiresAtSeconds: number;
	refreshTokenAbsoluteExpiresAtSeconds?: number;
	refreshResources?: string[];
	signingAlgorithm: ResolvedResourcePolicy["signingAlgorithm"];
	signingKeyId: ResolvedResourcePolicy["signingKeyId"];
	accessTokenFormat: ResolvedResourcePolicy["accessTokenFormat"];
	resourceCustomClaims: Record<string, unknown>;
	dpopBoundAccessTokensRequired: boolean;
}

function resolveRefreshTokenAbsoluteTtl(
	globalAbsoluteTtl: number | undefined,
	resourceAbsoluteTtl: number | null,
): number | undefined {
	const validGlobal =
		globalAbsoluteTtl !== undefined &&
		Number.isFinite(globalAbsoluteTtl) &&
		globalAbsoluteTtl > 0
			? globalAbsoluteTtl
			: undefined;
	const validResource =
		resourceAbsoluteTtl !== null &&
		Number.isFinite(resourceAbsoluteTtl) &&
		resourceAbsoluteTtl > 0
			? resourceAbsoluteTtl
			: undefined;
	if (validGlobal !== undefined && validResource !== undefined) {
		return Math.min(validGlobal, validResource);
	}
	return validResource ?? validGlobal;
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
		authTime?: Date;
		iat: number;
		scopeExpiresAtSeconds: number;
	},
): Promise<ResourceGrantIssuance> {
	const resourcePolicy = await resolveResourcePolicy(ctx, opts, {
		resource: params.resources,
		clientId: params.clientId,
		requestedScopes: params.requestedScopes,
	});
	const refreshResources =
		params.refreshToken?.resources ??
		params.originalResources ??
		params.resources;
	const requestedResourceSet = new Set(params.resources ?? []);
	const extraRefreshResources = refreshResources?.filter(
		(resource) => !requestedResourceSet.has(resource),
	);
	const extraRefreshAbsoluteTtl = extraRefreshResources?.length
		? await getMinimumRefreshTokenAbsoluteTtl(ctx, opts, extraRefreshResources)
		: null;
	const effectiveResourceAbsoluteTtl =
		resourcePolicy.refreshTokenAbsoluteTtl !== null &&
		extraRefreshAbsoluteTtl !== null
			? Math.min(
					resourcePolicy.refreshTokenAbsoluteTtl,
					extraRefreshAbsoluteTtl,
				)
			: (resourcePolicy.refreshTokenAbsoluteTtl ?? extraRefreshAbsoluteTtl);
	const resourceExpiresAtSeconds =
		resourcePolicy.accessTokenTtl !== null
			? params.iat + resourcePolicy.accessTokenTtl
			: params.scopeExpiresAtSeconds;
	const refreshTokenDefaultTtl = opts.refreshTokenExpiresIn ?? 2592000;
	const refreshTokenTtl =
		resourcePolicy.refreshTokenTtl !== null
			? Math.min(resourcePolicy.refreshTokenTtl, refreshTokenDefaultTtl)
			: refreshTokenDefaultTtl;
	const refreshTokenSlidingExpiresAtSeconds = params.iat + refreshTokenTtl;
	const normalizedAuthTime = normalizeTimestampValue(params.authTime);
	const authTimeSeconds =
		normalizedAuthTime !== undefined
			? Math.floor(normalizedAuthTime.getTime() / 1000)
			: undefined;
	const refreshTokenAbsoluteTtl = resolveRefreshTokenAbsoluteTtl(
		opts.refreshTokenAbsoluteExpiresIn,
		effectiveResourceAbsoluteTtl,
	);
	const refreshTokenAbsoluteExpiresAtSeconds =
		authTimeSeconds !== undefined && refreshTokenAbsoluteTtl !== undefined
			? authTimeSeconds + refreshTokenAbsoluteTtl
			: undefined;
	const refreshTokenExpiresAtSeconds =
		refreshTokenAbsoluteExpiresAtSeconds !== undefined
			? Math.min(
					refreshTokenSlidingExpiresAtSeconds,
					refreshTokenAbsoluteExpiresAtSeconds,
				)
			: refreshTokenSlidingExpiresAtSeconds;

	return {
		audienceClaim: resourcePolicy.audienceClaim,
		effectiveScopes: resourcePolicy.effectiveScopes,
		accessTokenExpiresAtSeconds: Math.min(
			params.scopeExpiresAtSeconds,
			resourceExpiresAtSeconds,
		),
		refreshTokenExpiresAtSeconds,
		refreshTokenAbsoluteExpiresAtSeconds,
		refreshResources,
		signingAlgorithm: resourcePolicy.signingAlgorithm,
		signingKeyId: resourcePolicy.signingKeyId,
		accessTokenFormat: resourcePolicy.accessTokenFormat,
		resourceCustomClaims: resourcePolicy.rawCustomClaims,
		dpopBoundAccessTokensRequired: resourcePolicy.dpopBoundAccessTokensRequired,
	};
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

/**
 * A confirmation that is not a DPoP key, such as an mTLS certificate, cannot
 * stand in for a DPoP binding the client or a resource requires.
 */
function assertConfirmationMeetsDpopPolicy(
	client: SchemaClient<Scope[]>,
	dpopBoundAccessTokensRequired: boolean,
	confirmation: Confirmation | undefined,
) {
	if (
		confirmation &&
		!getConfirmationJkt(confirmation) &&
		(clientRequiresDpopBoundAccessTokens(client) ||
			dpopBoundAccessTokensRequired)
	) {
		throwInvalidDpopProof("A DPoP-bound access token is required");
	}
}

/**
 * Resolves the sender-constraint for an issuance: the `confirmation` the client
 * proved at authentication, or else the request's DPoP proof. With
 * `expectedJkt`, the binding must use that key and a proof is required, as on
 * refresh.
 */
export async function resolveIssuanceConfirmation(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		dpopBoundAccessTokensRequired: boolean;
		confirmation?: Confirmation;
		expectedJkt?: string;
	},
): Promise<Confirmation | undefined> {
	if (params.confirmation) {
		assertConfirmationMeetsDpopPolicy(
			params.client,
			params.dpopBoundAccessTokensRequired,
			params.confirmation,
		);
		if (
			params.expectedJkt !== undefined &&
			getConfirmationJkt(params.confirmation) !== params.expectedJkt
		) {
			throwInvalidDpopProof(
				"Client authentication confirmation does not match the bound token",
			);
		}
		return params.confirmation;
	}
	return resolveDpopTokenBinding(ctx, opts, {
		client: params.client,
		grantIssuance: {
			dpopBoundAccessTokensRequired: params.dpopBoundAccessTokensRequired,
		},
		expectedJkt: params.expectedJkt,
	});
}

async function resolveDpopTokenBinding(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		grantIssuance: Pick<ResourceGrantIssuance, "dpopBoundAccessTokensRequired">;
		verificationValue?: VerificationValue;
		refreshToken?: OAuthRefreshToken<Scope[]> & { id: string };
		expectedJkt?: string;
		replayStore?: DpopReplayStore;
	},
): Promise<Confirmation | undefined> {
	const authCodeDpopJkt = params.verificationValue?.query.dpop_jkt;
	const refreshJkt = getConfirmationJkt(params.refreshToken?.confirmation);
	const expectedJkt = params.expectedJkt ?? refreshJkt ?? authCodeDpopJkt;
	const dpopProofJwt = getDpopProofJwt(ctx);
	const dpopRequired =
		clientRequiresDpopBoundAccessTokens(params.client) ||
		params.grantIssuance.dpopBoundAccessTokensRequired ||
		!!expectedJkt;

	if (!dpopProofJwt) {
		if (dpopRequired) {
			throwInvalidDpopProof("DPoP proof header is required");
		}
		return undefined;
	}

	const proof = await verifyRequestDpopProof(ctx, opts, {
		proofJwt: dpopProofJwt,
		method: "POST",
		// The endpoint serving this request: the token endpoint, or a plugin's
		// own endpoint that issues tokens out-of-grant.
		url: getEndpointUrl(ctx, ctx.path ?? "/oauth2/token"),
		expectedJkt,
		replayStore: params.replayStore,
	});
	return { jkt: proof.jkt };
}

/**
 * Checks the token request's DPoP proof before a one-time code is consumed,
 * under the resource policy issuance applies, so a rejected proof leaves the
 * code for a retry. The proof's `jti` is recorded here too (RFC 9449 §11.1):
 * a proof that was already used fails before it can spend a fresh code. Pass
 * `confirmation` to issuance.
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
): Promise<{ confirmation?: Confirmation }> {
	const policy =
		params.policy ??
		(await resolveResourcePolicy(ctx, opts, {
			resource: params.resources,
			clientId: params.client.clientId,
			requestedScopes: params.scopes,
		}));
	const confirmation = await resolveDpopTokenBinding(ctx, opts, {
		client: params.client,
		grantIssuance: policy,
		verificationValue: params.verificationValue,
	});
	return { confirmation };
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

export function sameConfirmation(
	left: Confirmation | undefined,
	right: Confirmation | undefined,
) {
	return confirmationReplayKey(left) === confirmationReplayKey(right);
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

const REFRESH_TOKEN_ROTATION_REPLAY_UNAVAILABLE = "unavailable";

async function storeRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	refreshToken: OAuthRefreshToken<Scope[]> & { id: string },
	request: RefreshTokenRotationReplayRequest,
	response: OAuthTokenResponse,
) {
	if ((opts.refreshTokenReuseInterval ?? 0) <= 0) {
		return;
	}
	await ctx.context.adapter.update({
		model: "oauthRefreshToken",
		where: [{ field: "id", value: refreshToken.id }],
		update: {
			rotationReplayResponse: await encryptRefreshTokenRotationReplay(ctx, {
				request,
				response,
			}),
		},
	});
}

async function markRefreshTokenRotationReplayUnavailable(
	ctx: GenericEndpointContext,
	refreshToken: OAuthRefreshToken<Scope[]> & { id: string },
) {
	try {
		const latest = await ctx.context.adapter.findOne<
			OAuthRefreshToken<Scope[]> & { id: string }
		>({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: refreshToken.id }],
		});
		if (!latest?.rotatedAt || latest.rotationReplayResponse) {
			return;
		}
		await ctx.context.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: refreshToken.id }],
			update: {
				rotationReplayResponse: REFRESH_TOKEN_ROTATION_REPLAY_UNAVAILABLE,
			},
		});
	} catch (error) {
		ctx.context.logger.error(
			"failed to mark refresh token rotation replay unavailable",
			error,
		);
	}
}

type RefreshTokenRotationReplayLookup =
	| { status: "hit"; response: OAuthTokenResponse }
	| { status: "pending" }
	| { status: "unavailable" };

async function lookupRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	refreshToken: OAuthRefreshToken<Scope[]>,
	request: RefreshTokenRotationReplayRequest,
): Promise<RefreshTokenRotationReplayLookup> {
	if (!isWithinRefreshTokenReuseInterval(refreshToken)) {
		return { status: "unavailable" };
	}
	if (!refreshToken.rotationReplayResponse) {
		return { status: "pending" };
	}
	if (
		refreshToken.rotationReplayResponse ===
		REFRESH_TOKEN_ROTATION_REPLAY_UNAVAILABLE
	) {
		return { status: "unavailable" };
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
			return { status: "unavailable" };
		}
		return { status: "hit", response: replay.response };
	} catch (error) {
		ctx.context.logger.error("refresh token rotation replay failed", error);
		return { status: "unavailable" };
	}
}

/** The first poll delay of a request waiting on a concurrent rotation. */
const REFRESH_TOKEN_REPLAY_POLL_INTERVAL_MS = 25;
/** Polling backs off by doubling the delay, up to this. */
const REFRESH_TOKEN_REPLAY_MAX_POLL_INTERVAL_MS = 400;
/**
 * The longest a request waits for a concurrent rotation, whatever the reuse
 * interval. `mcp()` sets the interval to 30 seconds, and a request that waits
 * that long ties up a connection, so a rotation slower than this fails the
 * duplicate with `invalid_grant`.
 */
const REFRESH_TOKEN_REPLAY_MAX_WAIT_MS = 5_000;

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

const refreshTokenRotationInFlightErrors = new WeakSet<object>();
const refreshTokenRotationInFlightBindings = new WeakMap<
	object,
	Confirmation | undefined
>();

function throwRefreshTokenRotationInFlight(confirmation?: Confirmation): never {
	const error = new APIError("BAD_REQUEST", {
		error_description: "invalid refresh token",
		error: "invalid_grant",
	});
	refreshTokenRotationInFlightErrors.add(error);
	refreshTokenRotationInFlightBindings.set(error, confirmation);
	throw error;
}

function isRefreshTokenRotationInFlightError(error: unknown) {
	return (
		typeof error === "object" &&
		error !== null &&
		refreshTokenRotationInFlightErrors.has(error)
	);
}

function getRefreshTokenRotationInFlightBinding(error: unknown) {
	if (typeof error !== "object" || error === null) {
		return undefined;
	}
	return refreshTokenRotationInFlightBindings.get(error);
}

function refreshTokenReplayWaitDeadline(
	refreshToken: OAuthRefreshToken<Scope[]>,
) {
	return refreshToken.rotationReplayExpiresAt?.getTime() ?? Date.now();
}

/**
 * Wait for a concurrent rotation to store its replay. The winner's CAS revokes
 * the parent before `storeRefreshTokenRotationReplay` runs, so a same-interval
 * loser must poll the parent row instead of returning `invalid_grant`.
 *
 * The wait ends when the replay appears, the request is not pending
 * (including a rotation marked unavailable after issuance or replay storage
 * failed), or the shorter of `rotationReplayExpiresAt` and
 * `REFRESH_TOKEN_REPLAY_MAX_WAIT_MS` elapses. The polls back off from 25 ms to
 * 400 ms, and the last delay stops at that deadline.
 *
 * The stored replay supplies the scopes and resources for comparison, so a
 * mismatched request can also wait. Coordination is through the adapter so
 * overlapping grants on different instances can still recover.
 */
async function waitForRefreshTokenRotationReplay(
	ctx: GenericEndpointContext,
	refreshToken: OAuthRefreshToken<Scope[]> & { id: string },
	request: RefreshTokenRotationReplayRequest,
) {
	const cappedDeadline = Date.now() + REFRESH_TOKEN_REPLAY_MAX_WAIT_MS;
	let latest = refreshToken;
	let polled = false;
	let pollInterval = REFRESH_TOKEN_REPLAY_POLL_INTERVAL_MS;
	while (true) {
		const lookup = await lookupRefreshTokenRotationReplay(ctx, latest, request);
		if (lookup.status === "hit") {
			return lookup.response;
		}
		const deadline = Math.min(
			refreshTokenReplayWaitDeadline(latest),
			cappedDeadline,
		);
		if (lookup.status !== "pending" || Date.now() >= deadline) {
			return undefined;
		}
		if (polled) {
			await wait(Math.min(pollInterval, deadline - Date.now()));
			pollInterval = Math.min(
				pollInterval * 2,
				REFRESH_TOKEN_REPLAY_MAX_POLL_INTERVAL_MS,
			);
		}
		polled = true;
		const next = await ctx.context.adapter.findOne<
			OAuthRefreshToken<Scope[]> & { id: string }
		>({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: refreshToken.id }],
		});
		if (!next) {
			return undefined;
		}
		latest = next;
	}
}

async function replayRefreshTokenRotationOrThrow(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		refreshToken: OAuthRefreshToken<Scope[]> & { id: string };
		scopes: string[];
		resources?: string[];
		verifiedConfirmation?: Confirmation;
		skipDpopVerification?: boolean;
	},
) {
	const replayRequest = await resolveRefreshTokenRotationReplayRequest(
		ctx,
		opts,
		params,
	);
	const replay = await waitForRefreshTokenRotationReplay(
		ctx,
		params.refreshToken,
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

async function resolveRefreshTokenRotationReplayRequest(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		client: SchemaClient<Scope[]>;
		refreshToken: OAuthRefreshToken<Scope[]> & { id: string };
		scopes: string[];
		resources?: string[];
		verifiedConfirmation?: Confirmation;
		skipDpopVerification?: boolean;
	},
) {
	const iat = Math.floor(Date.now() / 1000);
	const authTime =
		params.refreshToken.authTime != null
			? normalizeTimestampValue(params.refreshToken.authTime)
			: undefined;
	const grantIssuance = await resolveResourceGrantIssuance(ctx, opts, {
		clientId: params.client.clientId,
		requestedScopes: params.scopes,
		resources: params.resources,
		refreshToken: params.refreshToken,
		authTime,
		iat,
		scopeExpiresAtSeconds: iat + maxAccessTokenExpiresIn(opts),
	});
	if (
		grantIssuance.refreshTokenAbsoluteExpiresAtSeconds !== undefined &&
		(grantIssuance.refreshTokenAbsoluteExpiresAtSeconds <= iat ||
			grantIssuance.refreshTokenExpiresAtSeconds <= iat)
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}
	const confirmation = params.skipDpopVerification
		? params.verifiedConfirmation
		: await resolveDpopTokenBinding(ctx, opts, {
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

/**
 * Resolves the lifetime of a user access token for one grant.
 *
 * A number is used as is. A function gets copies of the grant the provider
 * already validated and nothing from the request, so a client cannot lengthen
 * its own token by asking. It may throw, which fails the request. It may not
 * return an unusable number: a result that is not finite after rounding down to
 * whole seconds, or is below one second, falls back to the default, and a result
 * above `accessTokenMaxExpiresIn` is lowered to it, so the windows sized from
 * that bound always outlast the token.
 */
async function resolveAccessTokenExpiresIn(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		user: User;
		client: SchemaClient<Scope[]>;
		scopes: string[];
		grantType: GrantType | undefined;
	},
): Promise<number> {
	const configured = opts.accessTokenExpiresIn;
	if (typeof configured !== "function") {
		return configured ?? DEFAULT_ACCESS_TOKEN_EXPIRES_IN;
	}
	const max = maxAccessTokenExpiresIn(opts);
	const result = await configured(structuredClone(params));
	const resolved = typeof result === "number" ? Math.floor(result) : Number.NaN;
	if (!Number.isFinite(resolved) || resolved < 1) {
		ctx.context.logger.warn(
			"accessTokenExpiresIn returned an unusable lifetime, using the default",
		);
		return Math.min(DEFAULT_ACCESS_TOKEN_EXPIRES_IN, max);
	}
	if (resolved > max) {
		ctx.context.logger.warn(
			`accessTokenExpiresIn returned ${resolved} seconds, above accessTokenMaxExpiresIn, using ${max}`,
		);
		return max;
	}
	return resolved;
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
		acr,
		amr,
		verificationValue,
	} = params;
	const authenticationContext = { acr, amr };
	const issuanceStartedAt = params.issuanceStartedAt ?? Date.now();
	// A delegated issuance gets no refresh token (see `isRefreshToken`), so it
	// cannot rotate one either: the parent would stay usable.
	if (params.act && existingRefreshToken) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "issueTokens does not accept act with refreshToken",
		});
	}
	// An issuance without an ID token gets no refresh token either, so it
	// could not rotate one: the parent would stay usable.
	if (params.idToken === false && existingRefreshToken) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description:
				"issueTokens does not accept idToken: false with refreshToken",
		});
	}
	if (params.idToken === false && params.idTokenClaims) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description:
				"issueTokens does not accept idTokenClaims with idToken: false",
		});
	}
	if (params.authorizationDetails?.length && existingRefreshToken) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description:
				"issueTokens does not accept authorizationDetails with refreshToken",
		});
	}
	// RFC 9396 §9.1: a detail that names `locations` goes only to a token for
	// one of them, so a token for another resource does not reveal it.
	const issuedDetails = params.authorizationDetails?.filter(
		(detail) =>
			!detail.locations ||
			detail.locations.some((location) => params.resources?.includes(location)),
	);
	// An empty list still goes to claim resolution, so no claim hook can add
	// details the grant did not approve for this token.
	const grantedClaims = issuedDetails
		? { authorization_details: issuedDetails }
		: undefined;
	const perRequestClaims =
		grantedClaims || params.accessTokenClaims
			? { ...params.accessTokenClaims, ...grantedClaims }
			: undefined;

	const iat = Math.floor(Date.now() / 1000);
	const baseExpiry = user
		? await resolveAccessTokenExpiresIn(ctx, opts, {
				user,
				client,
				scopes,
				grantType,
			})
		: (opts.m2mAccessTokenExpiresIn ?? 3600);
	// Every other access token expiry is min()-ed against this, so the cap holds.
	const defaultExp = Math.min(
		iat + baseExpiry,
		params.maxExpiresAt
			? Math.floor(params.maxExpiresAt.getTime() / 1000)
			: Number.POSITIVE_INFINITY,
	);
	// A cap that has already passed would mint a token that is born expired.
	if (defaultExp <= iat) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: "the token this grant derives from has expired",
		});
	}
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
		authTime,
		iat,
		scopeExpiresAtSeconds: scopeExp,
	});
	const audienceClaim = grantIssuance.audienceClaim;
	const effectiveScopes = grantIssuance.effectiveScopes;
	const exp = grantIssuance.accessTokenExpiresAtSeconds;
	const refreshTokenExp = grantIssuance.refreshTokenExpiresAtSeconds;
	// Only mint a refresh token when the client may use refresh tokens.
	// Otherwise an `offline_access` scope alone would hand a refresh token to a
	// pure machine-to-machine client that was never authorized for one.
	// A delegated issuance gets no refresh token: refreshed tokens do not carry
	// `act`, so a refresh would turn delegated access into impersonation.
	// Refreshed tokens carry neither `act` nor authorization details. An
	// issuance without an ID token gets none either: a refresh would issue one.
	const isRefreshToken =
		user &&
		!params.act &&
		params.idToken !== false &&
		!params.authorizationDetails?.length &&
		clientAllowsGrant(client, "refresh_token") &&
		(existingRefreshToken?.scopes?.includes("offline_access") ||
			scopes.includes("offline_access"));
	if (
		(grantType === "refresh_token" || isRefreshToken) &&
		grantIssuance.refreshTokenAbsoluteExpiresAtSeconds !== undefined &&
		(grantIssuance.refreshTokenAbsoluteExpiresAtSeconds <= iat ||
			grantIssuance.refreshTokenExpiresAtSeconds <= iat)
	) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				grantType === "refresh_token"
					? "invalid refresh token"
					: "authentication is too old to issue a refresh token",
			error: "invalid_grant",
		});
	}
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
	const isJwtAccessToken =
		audienceClaim &&
		grantIssuance.accessTokenFormat === "jwt" &&
		!opts.disableJwtPlugin;
	// Kept across rotations, so revoking any refresh token of the grant can
	// revoke the access tokens it issued. A legacy row without one starts a new
	// grant ID here. A grant from an authorization code takes its ID from the
	// code, so a replay of the code can revoke it.
	const grantId =
		existingRefreshToken?.grantId ??
		(params.authorizationCodeId
			? await authorizationCodeGrantId(params.authorizationCodeId)
			: isRefreshToken
				? generateRandomString(32)
				: undefined);
	const isIdToken =
		params.idToken !== false && user && effectiveScopes.includes("openid");
	const metadata = parseClientMetadata(client.metadata);
	const refreshResources = grantIssuance.refreshResources;
	// A confirmation supplied by the caller (an extension client-authentication
	// strategy, for example mTLS `x5t#S256`, or a binding captured out-of-grant
	// for CIBA push/ping) takes precedence; a DPoP proof on the token request is
	// the fallback. Either way the AS owns the RFC 7800 `cnf`: stamped into a JWT
	// access token, persisted on opaque access and refresh tokens, and surfaced
	// as `cnf` at introspection.
	assertConfirmationMeetsDpopPolicy(
		client,
		grantIssuance.dpopBoundAccessTokensRequired,
		params.confirmation,
	);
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

	// Every input is final here, the DPoP binding included, and nothing is
	// stored yet, so a refusal leaves no token and rotates no refresh token.
	// Each callback gets its own copy of the issuance's values, so it can
	// change neither what is issued nor what a later callback sees.
	const createIssuanceInput = (): OAuthBeforeTokenIssuanceInput => ({
		ctx,
		grantType,
		client,
		user,
		referenceId,
		sessionId,
		acr,
		grantId,
		...structuredClone({
			authTime,
			scopes: effectiveScopes,
			resources: params.resources,
			amr,
			act: params.act,
			authorizationDetails: issuedDetails,
			confirmation,
			verificationValue,
			grantRequest: params.grantRequest,
		}),
	});
	await runBeforeTokenIssuance(opts, createIssuanceInput);
	// A grant with a one-time credential consumes it only now, so a refusal
	// above leaves it redeemable.
	await params.consumeCredential?.();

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
						grantId,
					})),
					...(params.idTokenClaims ?? {}),
				}
			: undefined;

	// Resolved after the policy hook and before any token side effect (refresh
	// rotation, DB writes), so a refusal reaches no response callback.
	const extensionFields = await collectExtensionTokenResponseFields(
		opts,
		createIssuanceInput,
	);
	const customFields = opts.customTokenResponseFields
		? await opts.customTokenResponseFields({
				grantType,
				user,
				scopes: effectiveScopes,
				metadata,
				verificationValue,
				grantId,
			})
		: undefined;

	// Refresh token may need to be created beforehand for id field
	const earlyRefreshToken =
		isRefreshToken && user && !isJwtAccessToken
			? await createRefreshToken(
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
					authenticationContext,
					grantId,
				)
			: undefined;

	// Enriched (non-AS-owned) access-token claims, resolved once for the JWT
	// mint. Opaque tokens store only the per-issuance claims and re-derive the
	// rest at introspection through this same resolver, so the formats cannot
	// drift.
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
				perRequestClaims,
				resourcePolicyClaims: grantIssuance.resourceCustomClaims,
				grantId,
			})
		: undefined;

	const refreshTokenPromise = earlyRefreshToken
		? Promise.resolve(earlyRefreshToken)
		: isRefreshToken && user
			? createRefreshToken(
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
					authenticationContext,
					grantId,
				)
			: Promise.resolve(undefined);

	try {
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
							referenceId,
							signingAlgorithm: grantIssuance.signingAlgorithm,
							signingKeyId: grantIssuance.signingKeyId,
							accessTokenClaims,
							confirmation,
							act: params.act,
							// Only read back by the JWT revocation check.
							grantId: opts.revocableJwtAccessTokens ? grantId : undefined,
						},
					).then((token) => ({ token, id: undefined }))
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
						{
							confirmation,
							requestedUserInfoClaims,
							act: params.act,
							// Opaque rows carry the grant only with a refresh token, which
							// is what revokes them by grant.
							grantId: isRefreshToken ? grantId : undefined,
							accessTokenClaims: toStoredAccessTokenClaims(
								perRequestClaims,
								opts,
							),
						},
					),
			refreshTokenPromise,
		]);

		// A revocation of this grant marks it before deleting its tokens, so one
		// that raced this issuance either deleted the tokens stored above or left
		// the mark for this check. A grant ID generated by this issuance is not
		// known to any revocation yet. A revocation without a mark, such as a
		// logout, deletes the refresh token: adapters that do not enforce the
		// `refreshId` foreign key, such as the memory and MongoDB adapters, accept
		// the access token insert after it, and revocation deletes linked access
		// tokens again after the refresh rows, so an insert it misses sees the
		// refresh token gone here.
		const checksGrantMark = !!(
			(existingRefreshToken || params.authorizationCodeId) &&
			grantId
		);
		const [grantRevoked, refreshTokenGone] = await Promise.all([
			checksGrantMark && grantId ? isGrantRevoked(ctx, grantId) : false,
			refreshToken?.id
				? refreshTokenExists(ctx, refreshToken.id).then((exists) => !exists)
				: false,
		]);
		// A mark written after this issuance consumed its code or token outlives
		// that consume by `grantRevocationWindowMs`, so a check that finishes later
		// could miss it and fails instead. A mark written earlier, by
		// `/oauth2/revoke` or a replay of an older rotated token, can still expire
		// first: that takes the revocation stalling between its mark and its
		// delete, and this issuance stalling too.
		const markMayHaveExpired =
			checksGrantMark &&
			Date.now() - issuanceStartedAt >= grantRevocationWindowMs(opts);
		if (grantRevoked || refreshTokenGone || markMayHaveExpired) {
			const deleteToken = (
				model: "oauthAccessToken" | "oauthRefreshToken",
				id: string,
			) =>
				retryIdempotent(() =>
					ctx.context.adapter.delete({
						model,
						where: [{ field: "id", value: id }],
					}),
				);
			if (accessToken.id) {
				await deleteToken("oauthAccessToken", accessToken.id);
			}
			if (refreshToken?.id) {
				await deleteToken("oauthRefreshToken", refreshToken.id);
			}
			throw grantRevokedDuringIssuance();
		}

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
					accessToken.token,
					additionalIdTokenClaims,
					authenticationContext,
					grantId,
				)
			: undefined;

		const responseBody: OAuthTokenResponse = {
			...extensionFields,
			...customFields,
			...(params.tokenResponse ?? {}),
			...(issuedDetails?.length ? grantedClaims : {}),
			access_token: accessToken.token,
			expires_in: exp - iat,
			expires_at: exp,
			token_type: confirmationTokenType(confirmation),
			refresh_token: refreshToken?.token,
			scope: effectiveScopes.join(" "),
			id_token: idToken,
		};
		if (existingRefreshToken?.id && refreshToken?.id) {
			try {
				await storeRefreshTokenRotationReplay(
					ctx,
					opts,
					existingRefreshToken,
					buildRefreshTokenRotationReplayRequest({
						effectiveScopes,
						requestedResources: params.resources,
						confirmation,
					}),
					responseBody,
				);
			} catch (error) {
				ctx.context.logger.error(
					"failed to store refresh token rotation replay",
					error,
				);
				await markRefreshTokenRotationReplayUnavailable(
					ctx,
					existingRefreshToken,
				);
			}
		}
		return ctx.json(responseBody);
	} catch (error) {
		// A rotation that won the compare-and-swap and then failed leaves no
		// replay for a concurrent duplicate to wait on, so mark the parent
		// unavailable and let those duplicates fail now instead of polling. At the
		// default interval, `0`, no duplicate waits, so no state is written.
		if (
			existingRefreshToken?.id &&
			(opts.refreshTokenReuseInterval ?? 0) > 0 &&
			!isRefreshTokenRotationInFlightError(error)
		) {
			const created = await refreshTokenPromise.then(
				(token) => token,
				() => undefined,
			);
			if (created?.id) {
				await markRefreshTokenRotationReplayUnavailable(
					ctx,
					existingRefreshToken,
				);
			}
		}
		throw error;
	}
}

/**
 * Rejects an unknown, expired, or already-redeemed authorization code. A code
 * reused by the client it was issued to revokes the tokens it issued
 * (OAuth 2.1 §4.1.3); a reuse that fails that check revokes nothing (§7.5.3).
 */
async function rejectAuthorizationCode(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	authorizationCodeId: string,
	clientId: string,
	reuseByIssuingClient: boolean,
): Promise<never> {
	if (reuseByIssuingClient) {
		await revokeTokensIssuedForAuthorizationCode(
			ctx,
			opts,
			authorizationCodeId,
			clientId,
		);
	}
	throw new APIError("BAD_REQUEST", {
		error_description: "invalid code",
		error: "invalid_grant",
	});
}

/**
 * Reads and checks the verification value without consuming it. The caller
 * consumes the code only after every request-level check passes, so a rejected
 * verifier, binding, or DPoP proof leaves the code for a retry.
 */
async function checkVerificationValue(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	code: string,
	client_id: string,
	redirect_uri?: string,
	resource?: string[],
	code_verifier?: string,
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
		return rejectAuthorizationCode(
			ctx,
			opts,
			authorizationCodeId,
			client_id,
			await isReuseByIssuingClient(
				ctx,
				authorizationCodeId,
				client_id,
				code_verifier,
			),
		);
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
		code_verifier,
	);
	const scopes = verificationValue.query.scope?.split(" ").filter(Boolean);
	if (!scopes) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error_description: "verification scope unset",
			error: "invalid_scope",
		});
	}
	validateClientScopes(client, scopes);

	// Parse scopes from the authorization request
	const requestedScopes =
		(verificationValue.query?.scope as string)?.split(" ").filter(Boolean) ||
		[];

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
		const matched = await matchesCodeChallenge(
			code_verifier,
			verificationValue.query.code_challenge,
			verificationValue.query.code_challenge_method,
		);
		if (!matched) {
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
	await assertConsentStillCovers(ctx, client, {
		userId: user.id,
		referenceId: verificationValue.referenceId,
		scopes,
		resources: authorizedResources ?? [],
		userInfoClaims: requestedUserInfoClaims,
	});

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
	// The reuse record must exist before the code is consumed, or a concurrent
	// duplicate that loses the consume race could find neither and skip
	// revocation.
	await recordConsumedAuthorizationCode(
		ctx,
		opts,
		authorizationCodeId,
		verificationValue.query,
	);
	const issuanceStartedAt = Date.now();
	const consumed =
		await ctx.context.internalAdapter.consumeVerificationValue(
			authorizationCodeId,
		);
	if (!consumed || consumed.id !== verificationId) {
		// This request already passed the client and PKCE checks against this
		// code, so it is a reuse by the issuing client.
		return rejectAuthorizationCode(
			ctx,
			opts,
			authorizationCodeId,
			client_id,
			true,
		);
	}

	return createUserTokens(ctx, opts, {
		client,
		scopes: verificationValue.query.scope?.split(" ").filter(Boolean) ?? [],
		user,
		grantType: "authorization_code",
		referenceId: verificationValue.referenceId,
		sessionId: session.id,
		nonce: verificationValue.query?.nonce,
		authTime,
		acr: verificationValue.acr,
		amr: verificationValue.amr,
		verificationValue,
		authorizationCodeId,
		issuanceStartedAt,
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
		confirmation,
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
	if (isPublicClient(client)) {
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
		// A sender-constraint the client-authentication strategy proved, such as
		// an mTLS certificate. Without one, a DPoP proof on the request binds it.
		confirmation,
	});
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

	/** Verify Client (RFC 6749 §5.2: an unknown or unauthenticated client is
	 * `invalid_client`, so resolve it before the refresh token lookup can
	 * report `invalid_grant`). */
	const client = await validateClientCredentials(
		ctx,
		opts,
		client_id,
		client_secret, // Optional for refresh_grant but required on confidential clients
		undefined,
		preVerified,
		"refresh_token",
		authMethod,
	);

	const refreshToken = await findRefreshToken(ctx, opts, refresh_token);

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
			return replayRefreshTokenRotationOrThrow(ctx, opts, {
				client,
				refreshToken,
				scopes: requestedScopes ?? scopes,
				resources: resources ?? refreshToken.resources,
			});
		}
		// Resource policy is left out so a resource changed since issuance cannot
		// block reuse detection.
		await resolveDpopTokenBinding(ctx, opts, {
			client,
			grantIssuance: { dpopBoundAccessTokensRequired: false },
			refreshToken,
		});
		await invalidateRefreshFamily(
			ctx,
			opts,
			client_id,
			refreshToken,
			"reuse_detected",
		);
		throw new APIError("BAD_REQUEST", {
			error_description: "invalid refresh token",
			error: "invalid_grant",
		});
	}

	const user = await ctx.context.internalAdapter.findUserById(
		refreshToken.userId,
	);
	if (!user) {
		throw new APIError("BAD_REQUEST", {
			error_description: "user not found",
			error: "invalid_request",
		});
	}

	const authTime =
		refreshToken.authTime != null
			? normalizeTimestampValue(refreshToken.authTime)
			: undefined;

	// Generate new tokens
	try {
		return await createUserTokens(ctx, opts, {
			client,
			scopes: requestedScopes ?? scopes,
			user,
			grantType: "refresh_token",
			referenceId: refreshToken.referenceId,
			authorizationCodeId: refreshToken.authorizationCodeId,
			sessionId: session.sessionId,
			refreshToken,
			resources: resources ?? refreshToken.resources,
			authTime,
			acr: refreshToken.acr ?? undefined,
			amr: refreshToken.amr ?? undefined,
			requestedUserInfoClaims: refreshToken.requestedUserInfoClaims,
		});
	} catch (error) {
		if (
			(opts.refreshTokenReuseInterval ?? 0) <= 0 ||
			!isRefreshTokenRotationInFlightError(error)
		) {
			throw error;
		}
		const latest = await ctx.context.adapter.findOne<
			OAuthRefreshToken<Scope[]> & { id: string }
		>({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: refreshToken.id }],
		});
		if (!latest || !isWithinRefreshTokenReuseInterval(latest)) {
			throw error;
		}
		return replayRefreshTokenRotationOrThrow(ctx, opts, {
			client,
			refreshToken: latest,
			scopes: requestedScopes ?? scopes,
			resources: resources ?? latest.resources,
			verifiedConfirmation: getRefreshTokenRotationInFlightBinding(error),
			skipDpopVerification: true,
		});
	}
}
