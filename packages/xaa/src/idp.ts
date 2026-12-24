import type { GenericEndpointContext } from "@better-auth/core";
import type {
	Confirmation,
	OAuthExtensionGrantHandler,
	OAuthOptions,
	OAuthRefreshToken,
	OAuthTokenExchangeResponse,
	SchemaClient,
	Scope,
} from "@better-auth/oauth-provider";
import { getIssuer } from "@better-auth/oauth-provider";
import { getLocalJwksSource } from "@better-auth/oauth-provider/internal";
import { generateRandomString } from "better-auth/crypto";
import {
	createDpopReplayStore,
	getConfirmationJkt,
	getJwks,
	isDpopProofError,
	verifyDpopProof,
} from "better-auth/oauth2";
import type { JwtOptions } from "better-auth/plugins";
import { signJWT } from "better-auth/plugins";
import type { User } from "better-auth/types";
import type { JWTPayload } from "jose";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import {
	DEFAULT_CLOCK_TOLERANCE,
	DEFAULT_ID_JAG_EXPIRES_IN,
	XAA_ID_JAG_JWT_TYP,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_ID_TOKEN_TYPE,
	XAA_REFRESH_TOKEN_TYPE,
} from "./constants";
import type {
	XaaAuthorizationDetail,
	XaaIdJagClaims,
	XaaIdpAudienceConfig,
	XaaIdpOptions,
	XaaVerifiedSubjectToken,
} from "./types";
import {
	extractFormParamValues,
	formatResourceClaim,
	getConfirmationX5tS256,
	getDpopProofHeader,
	getTokenEndpointUrl,
	hasClientCredentialsInRequest,
	isNonIdTokenJwtType,
	normalizeResourceInput,
	oauthError,
	parseAuthorizationDetails,
	parseScopeString,
	validateSamlNameIdSubjectIdentifier,
} from "./utils";

const RESERVED_ID_JAG_CLAIMS = new Set([
	"iss",
	"sub",
	"aud",
	"client_id",
	"jti",
	"iat",
	"exp",
	"nbf",
	"resource",
	"scope",
	"authorization_details",
	"sub_id",
	"act",
	"tenant",
	"aud_tenant",
	"aud_sub",
	"email",
	"auth_time",
	"acr",
	"amr",
	"cnf",
]);

function getJwtPluginOptions(ctx: GenericEndpointContext): JwtOptions {
	const jwtPlugin = ctx.context.getPlugin("jwt") as
		| { options?: JwtOptions }
		| undefined;
	if (!jwtPlugin) {
		oauthError(
			"INTERNAL_SERVER_ERROR",
			"server_error",
			"XAA IdP requires the jwt plugin to sign and verify tokens",
		);
	}
	return jwtPlugin.options ?? {};
}

async function verifyLocalIdToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	idpOptions: XaaIdpOptions,
	subjectToken: string,
	client: SchemaClient<Scope[]>,
): Promise<XaaVerifiedSubjectToken> {
	let header: ReturnType<typeof decodeProtectedHeader>;
	try {
		header = decodeProtectedHeader(subjectToken);
	} catch {
		oauthError("BAD_REQUEST", "invalid_request", "Malformed subject_token JWT");
	}

	// §4.3.3: Reject JWTs explicitly typed as non-ID tokens (access tokens, ID-JAGs,
	// logout tokens, DPoP proofs, etc.).
	if (isNonIdTokenJwtType(header.typ)) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			`subject_token has disallowed typ "${String(header.typ)}"`,
		);
	}

	const jwtPluginOptions = getJwtPluginOptions(ctx);
	const expectedIssuer = getIssuer(ctx, opts);
	const clockTolerance = idpOptions.clockTolerance ?? DEFAULT_CLOCK_TOLERANCE;

	let payload: JWTPayload;
	try {
		const localSource = getLocalJwksSource(ctx.context, ctx.request);
		const remoteUrl = jwtPluginOptions.jwks?.remoteUrl;
		const jwksSource =
			localSource ?? (remoteUrl ? { jwksFetch: remoteUrl } : undefined);
		if (!jwksSource) {
			oauthError(
				"INTERNAL_SERVER_ERROR",
				"server_error",
				"No JWKS source available to verify subject_token",
			);
		}
		const jwks = await getJwks(subjectToken, jwksSource);
		const verified = await jwtVerify(subjectToken, createLocalJWKSet(jwks), {
			issuer: expectedIssuer,
			clockTolerance,
		});
		payload = verified.payload;
	} catch (error) {
		if (error && typeof error === "object" && "status" in error) {
			throw error;
		}
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"subject_token validation failed",
		);
	}

	// §4.3.3: Audience of the Identity Assertion MUST match the authenticated client_id.
	const audList =
		typeof payload.aud === "string"
			? [payload.aud]
			: Array.isArray(payload.aud)
				? payload.aud.filter((a): a is string => typeof a === "string")
				: [];
	const audMatches = audList.includes(client.clientId);
	const azpValid = payload.azp === undefined || payload.azp === client.clientId;
	if (!audMatches || !azpValid) {
		oauthError("BAD_REQUEST", "invalid_request", "Audience validation failed");
	}

	if (typeof payload.sub !== "string" || payload.sub.length === 0) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"subject_token is missing a valid sub claim",
		);
	}
	if (
		typeof payload.exp !== "number" ||
		!Number.isFinite(payload.exp) ||
		typeof payload.iat !== "number" ||
		!Number.isFinite(payload.iat)
	) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"subject_token is missing required exp or iat claim",
		);
	}

	const user = await ctx.context.adapter
		.findOne<User & Record<string, unknown>>({
			model: "user",
			where: [{ field: "id", value: payload.sub }],
		})
		.catch(() => null);

	return {
		sub: payload.sub,
		user: user ?? undefined,
		email:
			typeof payload.email === "string"
				? payload.email
				: typeof user?.email === "string"
					? user.email
					: undefined,
		authTime:
			typeof payload.auth_time === "number" ? payload.auth_time : undefined,
		acr: typeof payload.acr === "string" ? payload.acr : undefined,
		amr: Array.isArray(payload.amr)
			? payload.amr.filter((m): m is string => typeof m === "string")
			: undefined,
		tenant: typeof payload.tenant === "string" ? payload.tenant : undefined,
		claims: payload as Record<string, unknown>,
	};
}

async function isRefreshTokenSessionEnded(
	ctx: GenericEndpointContext,
	refreshToken: Pick<
		OAuthRefreshToken<Scope[]>,
		"scopes" | "sessionId" | "authorizationCodeId"
	>,
): Promise<boolean> {
	const isSessionBound =
		!refreshToken.scopes?.includes("offline_access") &&
		Boolean(refreshToken.sessionId || refreshToken.authorizationCodeId);
	if (!isSessionBound) {
		return false;
	}
	if (!refreshToken.sessionId) {
		// Code-issued refresh token whose session row was deleted (FK set null).
		return true;
	}
	const session = await ctx.context.adapter.findOne<{
		id: string;
		expiresAt: Date | string;
	}>({
		model: "session",
		where: [{ field: "id", value: refreshToken.sessionId }],
	});
	return !session || new Date(session.expiresAt).getTime() <= Date.now();
}

async function verifyLocalRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	subjectToken: string,
	client: SchemaClient<Scope[]>,
	hashToken: (token: string, type: "refresh_token") => Promise<string> | string,
	presentedDpopJkt: string | undefined,
	presentedCertThumbprint: string | undefined,
): Promise<XaaVerifiedSubjectToken> {
	let rawToken = subjectToken;
	if (opts.prefix?.refreshToken) {
		if (!rawToken.startsWith(opts.prefix.refreshToken)) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Invalid refresh_token subject_token",
			);
		}
		rawToken = rawToken.slice(opts.prefix.refreshToken.length);
	}

	let decodedToken = rawToken;
	if (opts.formatRefreshToken?.decrypt) {
		try {
			const decrypted = await opts.formatRefreshToken.decrypt(rawToken);
			decodedToken = decrypted.token;
		} catch {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Invalid refresh_token subject_token",
			);
		}
	}

	const hashed = await hashToken(decodedToken, "refresh_token");
	const refreshToken = await ctx.context.adapter.findOne<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({
		model: "oauthRefreshToken",
		where: [{ field: "token", value: hashed }],
	});

	if (!refreshToken) {
		oauthError("BAD_REQUEST", "invalid_request", "Refresh token not found");
	}
	if (refreshToken.clientId !== client.clientId) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"Refresh token is not bound to the authenticated client",
		);
	}
	if (refreshToken.revoked) {
		oauthError("BAD_REQUEST", "invalid_request", "Refresh token is revoked");
	}
	if (new Date(refreshToken.expiresAt).getTime() <= Date.now()) {
		oauthError("BAD_REQUEST", "invalid_request", "Refresh token is expired");
	}
	if (await isRefreshTokenSessionEnded(ctx, refreshToken)) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"Refresh token session has ended",
		);
	}

	// Ensure the refresh token represents an OIDC identity grant for this IdP
	// rather than a non-OIDC or external resource-scoped refresh token.
	const expectedIssuer = getIssuer(ctx, opts);
	if (!refreshToken.scopes?.includes("openid")) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"Refresh token is not an OpenID Connect identity grant",
		);
	}
	if (
		refreshToken.resources &&
		refreshToken.resources.length > 0 &&
		!refreshToken.resources.includes(expectedIssuer)
	) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"Refresh token is restricted to a different resource audience",
		);
	}

	// Enforce sender-constraint binding (DPoP or mTLS) if the refresh token was
	// sender-constrained; fail closed on unknown confirmation shapes.
	if (refreshToken.confirmation != null) {
		const boundJkt = getConfirmationJkt(refreshToken.confirmation);
		const boundX5tS256 = getConfirmationX5tS256(refreshToken.confirmation);
		if (!boundJkt && !boundX5tS256) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Unsupported refresh token confirmation binding",
			);
		}
		if (boundJkt && boundJkt !== presentedDpopJkt) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"DPoP proof does not match refresh token key binding",
			);
		}
		if (boundX5tS256 && boundX5tS256 !== presentedCertThumbprint) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Client certificate does not match refresh token certificate binding",
			);
		}
	}

	const user = await ctx.context.adapter.findOne<
		User & Record<string, unknown>
	>({
		model: "user",
		where: [{ field: "id", value: refreshToken.userId }],
	});
	if (!user) {
		oauthError(
			"BAD_REQUEST",
			"invalid_request",
			"Subject user for refresh token not found",
		);
	}

	const authTimeSeconds = refreshToken.authTime
		? Math.floor(new Date(refreshToken.authTime).getTime() / 1000)
		: undefined;

	return {
		sub: user.id,
		user,
		email: typeof user.email === "string" ? user.email : undefined,
		authTime: authTimeSeconds,
		claims: {
			scopes: refreshToken.scopes,
			...(refreshToken.resources ? { resources: refreshToken.resources } : {}),
			...(refreshToken.sessionId ? { sid: refreshToken.sessionId } : {}),
		},
	};
}

async function resolveIdpAudience(
	idpOptions: XaaIdpOptions,
	audience: string,
	client: SchemaClient<Scope[]>,
	ctx: GenericEndpointContext,
): Promise<XaaIdpAudienceConfig | null> {
	const staticMatch = idpOptions.audiences?.find(
		(entry) => entry.audience === audience || entry.issuer === audience,
	);
	if (staticMatch) return staticMatch;
	if (idpOptions.resolveAudience) {
		const resolved = await idpOptions.resolveAudience({
			audience,
			client,
			ctx,
		});
		return resolved ?? null;
	}
	return null;
}

/**
 * Builds the RFC 8693 Token Exchange grant handler for the XAA IdP role
 * (draft-ietf-oauth-identity-assertion-authz-grant §4.3).
 */
export function createIdpTokenExchangeHandler(
	idpOptions: XaaIdpOptions,
): OAuthExtensionGrantHandler {
	return async ({ ctx, opts, provider }) => {
		const body = ctx.body as Record<string, unknown>;

		// §4.3.3: The IdP MUST authenticate the Client and reject without client
		// authentication with `invalid_client`.
		if (!hasClientCredentialsInRequest(ctx)) {
			oauthError(
				"UNAUTHORIZED",
				"invalid_client",
				"Client authentication is required",
			);
		}
		const { client } = await provider.authenticateClient({
			requireCredentials: true,
		});

		const requestedTokenType = body.requested_token_type;
		if (
			typeof requestedTokenType !== "string" ||
			requestedTokenType.trim().length === 0
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"requested_token_type is required",
			);
		}
		if (requestedTokenType !== XAA_ID_JAG_TOKEN_TYPE) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				`Unsupported requested_token_type: ${requestedTokenType}`,
			);
		}

		// §4.3.3: Exactly one `audience` value is allowed.
		const rawAudienceValues = await extractFormParamValues(
			ctx.request,
			"audience",
		);
		if (rawAudienceValues && rawAudienceValues.length > 1) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Exactly one audience parameter is allowed",
			);
		}
		if (Array.isArray(body.audience)) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"Exactly one audience parameter is allowed",
			);
		}
		const audienceParam =
			typeof body.audience === "string" ? body.audience.trim() : "";
		if (!audienceParam) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"audience parameter is required",
			);
		}

		const subjectToken =
			typeof body.subject_token === "string" ? body.subject_token : "";
		const subjectTokenType =
			typeof body.subject_token_type === "string"
				? body.subject_token_type.trim()
				: "";
		if (!subjectToken || !subjectTokenType) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"subject_token and subject_token_type are required",
			);
		}

		const actorToken =
			typeof body.actor_token === "string" ? body.actor_token : undefined;
		const actorTokenType =
			typeof body.actor_token_type === "string"
				? body.actor_token_type.trim()
				: undefined;
		if (actorToken && !actorTokenType) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"actor_token_type is required when actor_token is present",
			);
		}

		// Validate optional DPoP proof per §9.11.1.1 before checking refresh token binding.
		let confirmation: Confirmation | undefined;
		let dpopJkt: string | undefined;
		const dpopProofJwt = getDpopProofHeader(ctx);
		if (dpopProofJwt) {
			try {
				const proof = await verifyDpopProof({
					proofJwt: dpopProofJwt,
					method: "POST",
					url: getTokenEndpointUrl(ctx),
					proofMaxAgeSeconds: opts.dpop?.proofMaxAgeSeconds,
					signingAlgorithms: opts.dpop?.signingAlgorithms,
					replayStore: createDpopReplayStore(ctx.context),
				});
				dpopJkt = proof.jkt;
				confirmation = { jkt: proof.jkt };
			} catch (error) {
				if (isDpopProofError(error)) {
					oauthError("BAD_REQUEST", "invalid_dpop_proof", error.message);
				}
				throw error;
			}
		}

		// Optional mTLS certificate binding (§9.11.2.1). Always resolve when a
		// thumbprint callback is configured so mTLS-bound refresh tokens can be
		// validated; §9.11 prefers DPoP for the issued ID-JAG `cnf` when both exist.
		const presentedCertThumbprint = idpOptions.getClientCertificateThumbprint
			? ((await idpOptions.getClientCertificateThumbprint(ctx)) ?? undefined)
			: undefined;
		if (!confirmation && presentedCertThumbprint) {
			confirmation = { "x5t#S256": presentedCertThumbprint };
		}

		// Validate subject_token (§4.3.3).
		let verifiedSubject: XaaVerifiedSubjectToken | null = null;
		if (idpOptions.verifySubjectToken) {
			verifiedSubject = await idpOptions.verifySubjectToken({
				subjectToken,
				subjectTokenType,
				client,
				ctx,
			});
			if (!verifiedSubject) {
				oauthError(
					"BAD_REQUEST",
					"invalid_request",
					"subject_token validation failed",
				);
			}
		} else if (subjectTokenType === XAA_ID_TOKEN_TYPE) {
			verifiedSubject = await verifyLocalIdToken(
				ctx,
				opts,
				idpOptions,
				subjectToken,
				client,
			);
		} else if (
			subjectTokenType === XAA_REFRESH_TOKEN_TYPE &&
			idpOptions.allowRefreshTokenSubject
		) {
			verifiedSubject = await verifyLocalRefreshToken(
				ctx,
				opts,
				subjectToken,
				client,
				provider.hashToken,
				dpopJkt,
				presentedCertThumbprint,
			);
		} else {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				`Unsupported subject_token_type: ${subjectTokenType}`,
			);
		}

		// Resolve trusted target Resource Authorization Server (§4.3.3).
		const audienceConfig = await resolveIdpAudience(
			idpOptions,
			audienceParam,
			client,
			ctx,
		);
		if (!audienceConfig) {
			oauthError(
				"BAD_REQUEST",
				"invalid_target",
				"Unknown or untrusted audience",
			);
		}
		const targetIssuer = audienceConfig.issuer ?? audienceConfig.audience;

		// Process RFC 8707 `resource` parameter (§4.3.3).
		const requestedResources = normalizeResourceInput(
			body.resource,
			"invalid_target",
		);
		const requireResource =
			audienceConfig.requireResource ?? idpOptions.requireResource ?? false;

		let resolvedResources: string[];
		if (requestedResources.length > 0) {
			if (audienceConfig.resources && audienceConfig.resources.length > 0) {
				const governed = new Set(audienceConfig.resources);
				for (const res of requestedResources) {
					if (!governed.has(res)) {
						oauthError(
							"BAD_REQUEST",
							"invalid_target",
							"Resource not governed by audience",
						);
					}
				}
			}
			resolvedResources = Array.from(new Set(requestedResources));
		} else if (requireResource) {
			oauthError(
				"BAD_REQUEST",
				"invalid_target",
				"resource parameter is required for this audience",
			);
		} else {
			resolvedResources = audienceConfig.defaultResources
				? Array.from(new Set(audienceConfig.defaultResources))
				: [];
		}

		// Process `scope` and `authorization_details` (§4.3.3).
		const requestedScopes = parseScopeString(body.scope);
		const requestedAuthorizationDetails = parseAuthorizationDetails(
			body.authorization_details,
			"invalid_request",
		);

		const hasAllowedScopes = audienceConfig.allowedScopes !== undefined;
		let grantedScopes: string[];
		if (requestedScopes.length > 0) {
			if (hasAllowedScopes) {
				const allowed = new Set(audienceConfig.allowedScopes);
				grantedScopes = requestedScopes.filter((sc) => allowed.has(sc));
			} else {
				grantedScopes = requestedScopes;
			}
		} else if (hasAllowedScopes) {
			// When an audience defines `allowedScopes` and the client omits `scope`,
			// stamp the allowlist onto the ID-JAG so redemption cannot escalate to
			// arbitrary Resource AS scopes.
			grantedScopes = Array.from(new Set(audienceConfig.allowedScopes));
		} else {
			grantedScopes = [];
		}
		let policySetScopes = false;

		let grantedResources = resolvedResources;
		let grantedAuthorizationDetails: XaaAuthorizationDetail[] | undefined =
			requestedAuthorizationDetails;
		let targetClientId =
			audienceConfig.clientIdMap?.[client.clientId] ?? client.clientId;
		let targetSub = verifiedSubject.sub;
		let subId: XaaIdJagClaims["sub_id"];
		let tenant =
			typeof idpOptions.tenant === "function"
				? await idpOptions.tenant({ subject: verifiedSubject, client, ctx })
				: (idpOptions.tenant ?? verifiedSubject.tenant);
		let audTenant = audienceConfig.audTenant;
		let audSub: string | undefined;
		let email: string | undefined = verifiedSubject.email;
		let act: Record<string, unknown> | undefined;
		let extraClaims: Record<string, unknown> | undefined;
		let expiresIn = idpOptions.expiresIn ?? DEFAULT_ID_JAG_EXPIRES_IN;

		// Administrator policy evaluation (§4.3.3).
		if (idpOptions.authorize) {
			const decision = await idpOptions.authorize({
				ctx,
				client,
				audience: audienceConfig,
				targetIssuer,
				targetClientId,
				subject: verifiedSubject,
				subjectTokenType,
				requestedScopes,
				requestedResources,
				resolvedResources,
				requestedAuthorizationDetails,
				actorToken,
				actorTokenType,
				confirmation,
			});
			if (!decision.allow) {
				const extra: Record<string, unknown> = {};
				if (decision.maxAge !== undefined) extra.max_age = decision.maxAge;
				if (decision.acrValues !== undefined) {
					extra.acr_values = decision.acrValues;
				}
				oauthError(
					"BAD_REQUEST",
					decision.error ?? "access_denied",
					decision.errorDescription ??
						"Client or subject is not authorized to obtain an ID-JAG for the target audience",
					extra,
				);
			}
			if (decision.clientId !== undefined) targetClientId = decision.clientId;
			if (decision.sub !== undefined) targetSub = decision.sub;
			if (decision.subId !== undefined) {
				if (
					decision.subId.format === "saml-nameid" &&
					!validateSamlNameIdSubjectIdentifier(decision.subId)
				) {
					oauthError(
						"INTERNAL_SERVER_ERROR",
						"server_error",
						"Invalid saml-nameid sub_id claim produced by policy",
					);
				}
				subId = decision.subId;
			}
			if (decision.scopes !== undefined) {
				policySetScopes = true;
				const allowed = audienceConfig.allowedScopes
					? new Set(audienceConfig.allowedScopes)
					: null;
				grantedScopes = Array.from(
					new Set(
						decision.scopes.filter((sc) => allowed === null || allowed.has(sc)),
					),
				);
			}
			if (decision.resources !== undefined) {
				grantedResources = Array.from(new Set(decision.resources));
			}
			if (decision.authorizationDetails !== undefined) {
				grantedAuthorizationDetails = decision.authorizationDetails;
			}
			if (decision.tenant !== undefined) tenant = decision.tenant;
			if (decision.audTenant !== undefined) audTenant = decision.audTenant;
			if (decision.audSub !== undefined) audSub = decision.audSub;
			if (decision.email === null) {
				email = undefined;
			} else if (decision.email !== undefined) {
				email = decision.email;
			}
			if (decision.act !== undefined) act = decision.act;
			if (decision.extraClaims !== undefined)
				extraClaims = decision.extraClaims;
			if (decision.expiresIn !== undefined) expiresIn = decision.expiresIn;
		}

		// §4.3.3: MUST respond with `invalid_target` if client requested resources and
		// policy granted none of them.
		if (requestedResources.length > 0 && grantedResources.length === 0) {
			oauthError(
				"BAD_REQUEST",
				"invalid_target",
				"None of the requested resources were granted",
			);
		}

		// Never drop scope restrictions by emitting a scope-less ID-JAG when
		// scopes were requested, configured via `allowedScopes`, or restricted by policy.
		if (
			(requestedScopes.length > 0 || policySetScopes || hasAllowedScopes) &&
			grantedScopes.length === 0
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_scope",
				"None of the requested scopes are permitted for this audience",
			);
		}

		const jwtPluginOptions = getJwtPluginOptions(ctx);
		const iss = getIssuer(ctx, opts);
		const iat = Math.floor(Date.now() / 1000);
		const exp = iat + expiresIn;
		const jti = generateRandomString(32);

		const resourceClaim = formatResourceClaim(grantedResources);
		const scopeClaim =
			grantedScopes.length > 0 ? grantedScopes.join(" ") : undefined;

		// Strip all reserved ID-JAG protocol claim names from policy `extraClaims`
		// so optional claims (such as `cnf`, `scope`, `resource`, `sub_id`, etc.)
		// can never be injected when omitted by the IdP.
		const sanitizedExtraClaims: Record<string, unknown> = {};
		if (extraClaims) {
			for (const [key, value] of Object.entries(extraClaims)) {
				if (!RESERVED_ID_JAG_CLAIMS.has(key)) {
					sanitizedExtraClaims[key] = value;
				}
			}
		}

		const claims: XaaIdJagClaims = {
			...sanitizedExtraClaims,
			iss,
			sub: targetSub,
			aud: targetIssuer,
			client_id: targetClientId,
			jti,
			iat,
			exp,
			...(resourceClaim !== undefined ? { resource: resourceClaim } : {}),
			...(scopeClaim !== undefined ? { scope: scopeClaim } : {}),
			...(grantedAuthorizationDetails && grantedAuthorizationDetails.length > 0
				? { authorization_details: grantedAuthorizationDetails }
				: {}),
			...(subId !== undefined ? { sub_id: subId } : {}),
			...(act !== undefined ? { act } : {}),
			...(tenant !== undefined ? { tenant } : {}),
			...(audTenant !== undefined ? { aud_tenant: audTenant } : {}),
			...(audSub !== undefined ? { aud_sub: audSub } : {}),
			...(email !== undefined ? { email } : {}),
			...(verifiedSubject.authTime !== undefined
				? { auth_time: verifiedSubject.authTime }
				: {}),
			...(verifiedSubject.acr !== undefined
				? { acr: verifiedSubject.acr }
				: {}),
			...(verifiedSubject.amr && verifiedSubject.amr.length > 0
				? { amr: verifiedSubject.amr }
				: {}),
			...(confirmation !== undefined ? { cnf: confirmation } : {}),
		};

		const idJag = await signJWT(ctx, {
			options: jwtPluginOptions,
			header: { typ: XAA_ID_JAG_JWT_TYP },
			signingAlgorithm: idpOptions.signingAlgorithm,
			signingKeyId: idpOptions.signingKeyId,
			payload: claims,
		});

		if (idpOptions.onIdJagIssued) {
			await idpOptions.onIdJagIssued({
				ctx,
				client,
				claims,
				subjectTokenType,
				requestedAudience: audienceParam,
			});
		}

		// §4.3.4: Token Exchange Response for ID-JAG.
		const responseBody: OAuthTokenExchangeResponse = {
			issued_token_type: XAA_ID_JAG_TOKEN_TYPE,
			access_token: idJag,
			token_type: "N_A",
			expires_in: expiresIn,
			...(scopeClaim !== undefined ? { scope: scopeClaim } : {}),
			...(grantedAuthorizationDetails && grantedAuthorizationDetails.length > 0
				? { authorization_details: grantedAuthorizationDetails }
				: {}),
		};

		return ctx.json(responseBody);
	};
}
