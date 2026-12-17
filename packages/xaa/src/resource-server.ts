import type { GenericEndpointContext } from "@better-auth/core";
import type {
	Confirmation,
	OAuthExtensionGrantHandler,
	SchemaClient,
	Scope,
} from "@better-auth/oauth-provider";
import { getIssuer } from "@better-auth/oauth-provider";
import {
	createDpopReplayStore,
	isDpopProofError,
	verifyDpopProof,
} from "better-auth/oauth2";
import type { User } from "better-auth/types";
import type { JWTPayload } from "jose";
import {
	base64url,
	createLocalJWKSet,
	decodeJwt,
	decodeProtectedHeader,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import {
	DEFAULT_CLOCK_TOLERANCE,
	DEFAULT_ID_JAG_ALGORITHMS,
	DEFAULT_ID_JAG_MAX_LIFETIME,
	XAA_ID_JAG_JWT_TYP,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_SAML_NAMEID_FORMAT,
} from "./constants";
import { createRemoteJwksResolver } from "./jwks";
import type {
	XaaAuthorizationDetail,
	XaaIdJagClaims,
	XaaResourceServerOptions,
	XaaTrustedIssuerConfig,
} from "./types";
import {
	getConfiguredOAuthResources,
	getDpopProofHeader,
	getTokenEndpointUrl,
	hasClientCredentialsInRequest,
	isAuthorizationDetailSubset,
	normalizeResourceInput,
	oauthError,
	parseAuthorizationDetails,
	parseScopeString,
	validateSamlNameIdSubjectIdentifier,
} from "./utils";

function clientRequiresDpopBoundAccessTokens(
	client: SchemaClient<Scope[]>,
): boolean {
	if (client.dpopBoundAccessTokens === true) {
		return true;
	}
	const rawMetadata = client.metadata as unknown;
	if (!rawMetadata) {
		return false;
	}
	if (typeof rawMetadata === "string") {
		try {
			const parsed = JSON.parse(rawMetadata) as Record<string, unknown>;
			return parsed?.dpop_bound_access_tokens === true;
		} catch {
			return false;
		}
	}
	if (typeof rawMetadata === "object" && !Array.isArray(rawMetadata)) {
		return (
			(rawMetadata as Record<string, unknown>).dpop_bound_access_tokens === true
		);
	}
	return false;
}

async function resolveTrustedIssuer(
	rsOptions: XaaResourceServerOptions,
	issuer: string,
	tenant: string | undefined,
	audTenant: string | undefined,
	ctx: GenericEndpointContext,
): Promise<XaaTrustedIssuerConfig | null> {
	const staticMatches = (rsOptions.trustedIssuers ?? []).filter(
		(entry) => entry.issuer === issuer,
	);
	if (staticMatches.length > 0) {
		for (const candidate of staticMatches) {
			if (candidate.multiTenant) {
				if (!tenant) continue;
				if (candidate.tenants && !candidate.tenants.includes(tenant)) {
					continue;
				}
			}
			if (candidate.audTenant && candidate.audTenant !== audTenant) {
				continue;
			}
			return candidate;
		}
		return null;
	}
	if (rsOptions.resolveTrustedIssuer) {
		const resolved = await rsOptions.resolveTrustedIssuer({
			issuer,
			tenant,
			audTenant,
			ctx,
		});
		return resolved ?? null;
	}
	return null;
}

function validateAudienceClaim(aud: unknown, expectedIssuer: string): boolean {
	// §4.4.1: `aud` MUST be a string matching the Resource AS issuer identifier,
	// or an array containing EXACTLY one element matching the issuer identifier.
	if (typeof aud === "string") {
		return aud === expectedIssuer;
	}
	if (Array.isArray(aud)) {
		return aud.length === 1 && aud[0] === expectedIssuer;
	}
	return false;
}

async function resolveDefaultSubject(
	ctx: GenericEndpointContext,
	claims: XaaIdJagClaims,
	trustedIssuer: XaaTrustedIssuerConfig,
): Promise<(User & Record<string, unknown>) | null> {
	if (trustedIssuer.providerId) {
		const account = await ctx.context.adapter
			.findOne<{ userId: string }>({
				model: "account",
				where: [
					{ field: "providerId", value: trustedIssuer.providerId },
					{ field: "accountId", value: claims.sub },
				],
			})
			.catch(() => null);
		if (account?.userId) {
			const user = await ctx.context.adapter
				.findOne<User & Record<string, unknown>>({
					model: "user",
					where: [{ field: "id", value: account.userId }],
				})
				.catch(() => null);
			if (user) return user;
		}
	}

	// §9.8: Only match by email when explicitly opted in for an authoritative issuer.
	if (
		trustedIssuer.matchUserByEmail === true &&
		typeof claims.email === "string" &&
		claims.email.length > 0
	) {
		const user = await ctx.context.adapter
			.findOne<User & Record<string, unknown>>({
				model: "user",
				where: [{ field: "email", value: claims.email.toLowerCase() }],
			})
			.catch(() => null);
		if (user) return user;
	}

	return null;
}

function extractConfirmationClaim(rawCnf: unknown): {
	hasCnf: boolean;
	jkt?: string | undefined;
	x5tS256?: string | undefined;
} {
	if (rawCnf === undefined) {
		return { hasCnf: false };
	}
	if (!rawCnf || typeof rawCnf !== "object" || Array.isArray(rawCnf)) {
		oauthError("BAD_REQUEST", "invalid_grant", "Malformed cnf claim in ID-JAG");
	}
	const cnf = rawCnf as Record<string, unknown>;
	const keys = Object.keys(cnf);
	if (keys.length === 0) {
		oauthError("BAD_REQUEST", "invalid_grant", "Empty cnf claim in ID-JAG");
	}
	const jkt =
		typeof cnf.jkt === "string" && cnf.jkt.length > 0 ? cnf.jkt : undefined;
	const x5tS256 =
		typeof cnf["x5t#S256"] === "string" && cnf["x5t#S256"].length > 0
			? cnf["x5t#S256"]
			: undefined;

	// §9.11: Reject unsupported confirmation methods or ambiguous dual bindings.
	if ((jkt && x5tS256) || (!jkt && !x5tS256)) {
		oauthError(
			"BAD_REQUEST",
			"invalid_grant",
			"Unsupported confirmation method in ID-JAG cnf claim",
		);
	}
	const unsupportedKeys = keys.filter((k) => k !== "jkt" && k !== "x5t#S256");
	if (unsupportedKeys.length > 0) {
		oauthError(
			"BAD_REQUEST",
			"invalid_grant",
			`Unsupported confirmation method in ID-JAG cnf claim: ${unsupportedKeys.join(", ")}`,
		);
	}
	return { hasCnf: true, jkt, x5tS256 };
}

async function sha256Base64Url(input: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(input),
	);
	return base64url.encode(new Uint8Array(digest));
}

async function consumeIdJagJti(
	ctx: GenericEndpointContext,
	issuer: string,
	jti: string,
	expiresAtSeconds: number,
	clockTolerance: number,
): Promise<void> {
	const digest = await sha256Base64Url(`${issuer}\0${jti}`);
	const identifier = `xaa:id-jag:jti:${digest}`;
	const reserved = await ctx.context.internalAdapter.reserveVerificationValue({
		identifier,
		value: "1",
		expiresAt: new Date((expiresAtSeconds + clockTolerance) * 1000),
	});
	if (!reserved) {
		oauthError(
			"BAD_REQUEST",
			"invalid_grant",
			"ID-JAG assertion has already been used",
		);
	}
}

/**
 * Builds the RFC 7523 JWT Bearer / JWT-DPoP grant handler for the XAA Resource
 * Authorization Server role (draft-ietf-oauth-identity-assertion-authz-grant §4.4).
 */
export function createResourceServerGrantHandler(
	rsOptions: XaaResourceServerOptions,
): OAuthExtensionGrantHandler {
	const jwksResolver = createRemoteJwksResolver({
		fetch: rsOptions.fetch,
		allowPrivateNetwork: rsOptions.allowPrivateNetwork,
	});

	return async ({ ctx, opts, grantType, provider }) => {
		const body = ctx.body as Record<string, unknown>;
		const assertion =
			typeof body.assertion === "string" ? body.assertion.trim() : "";
		if (!assertion) {
			oauthError(
				"BAD_REQUEST",
				"invalid_request",
				"assertion parameter is required",
			);
		}

		// Authenticate the client before any remote metadata/JWKS fetches when
		// client authentication is required or credentials were presented, so
		// unauthenticated invalid assertions cannot trigger outbound fetches.
		const requireClientAuth = rsOptions.requireClientAuthentication !== false;
		const clientPresentedCredentials = hasClientCredentialsInRequest(ctx);
		let authenticatedClient:
			| { clientId: string; client: SchemaClient<Scope[]> }
			| undefined;
		if (requireClientAuth || clientPresentedCredentials) {
			if (!clientPresentedCredentials) {
				oauthError(
					"UNAUTHORIZED",
					"invalid_client",
					"Client authentication is required",
				);
			}
			authenticatedClient = await provider.authenticateClient({
				requireCredentials: true,
			});
		}

		// 1. Validate JWS protected header (§4.4.1, RFC 8725 §3.11).
		let header: ReturnType<typeof decodeProtectedHeader>;
		try {
			header = decodeProtectedHeader(assertion);
		} catch {
			oauthError("BAD_REQUEST", "invalid_grant", "Malformed ID-JAG assertion");
		}

		if (header.typ !== XAA_ID_JAG_JWT_TYP) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				`Invalid ID-JAG typ header: expected "${XAA_ID_JAG_JWT_TYP}"`,
			);
		}
		if (
			typeof header.alg !== "string" ||
			header.alg.length === 0 ||
			header.alg.toLowerCase() === "none"
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"Disallowed ID-JAG signing algorithm",
			);
		}

		// 2. Peek unverified claims only to locate the trusted issuer config.
		let unverifiedPayload: JWTPayload;
		try {
			unverifiedPayload = decodeJwt(assertion);
		} catch {
			oauthError("BAD_REQUEST", "invalid_grant", "Malformed ID-JAG payload");
		}

		const claimedIssuer =
			typeof unverifiedPayload.iss === "string" ? unverifiedPayload.iss : "";
		if (!claimedIssuer) {
			oauthError("BAD_REQUEST", "invalid_grant", "ID-JAG is missing iss claim");
		}

		const expectedAudience = getIssuer(ctx, opts);

		// §9.4: An AS MUST NOT accept an ID-JAG it issued itself unless explicitly configured.
		if (
			claimedIssuer === expectedAudience &&
			rsOptions.allowSelfIssuedIdJag !== true
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"Self-issued ID-JAG assertions are not permitted",
			);
		}

		const claimedTenant =
			typeof unverifiedPayload.tenant === "string"
				? unverifiedPayload.tenant
				: undefined;
		const claimedAudTenant =
			typeof unverifiedPayload.aud_tenant === "string"
				? unverifiedPayload.aud_tenant
				: undefined;

		const trustedIssuer = await resolveTrustedIssuer(
			rsOptions,
			claimedIssuer,
			claimedTenant,
			claimedAudTenant,
			ctx,
		);
		if (!trustedIssuer) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG issuer is not trusted",
			);
		}

		// Enforce allowed algorithms per issuer (§3, §4.4.1).
		const allowedAlgorithms = trustedIssuer.algorithms ?? [
			...DEFAULT_ID_JAG_ALGORITHMS,
		];
		if (!allowedAlgorithms.includes(header.alg)) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				`ID-JAG signing algorithm "${header.alg}" is not permitted for issuer`,
			);
		}

		// 3. Verify cryptographic signature against trusted issuer JWKS (§4.4.1, §7.1).
		const clockTolerance = rsOptions.clockTolerance ?? DEFAULT_CLOCK_TOLERANCE;
		let verifiedPayload: JWTPayload;
		try {
			const verifyWithJwks = async (forceRefresh: boolean) => {
				const jwks =
					trustedIssuer.jwks ??
					(await jwksResolver.getJwks(
						trustedIssuer.issuer,
						trustedIssuer.jwksUri,
						{ forceRefresh },
					));
				if (!jwks) {
					oauthError(
						"BAD_REQUEST",
						"invalid_grant",
						"Unable to resolve verification keys for ID-JAG issuer",
					);
				}
				return jwtVerify(assertion, createLocalJWKSet(jwks), {
					issuer: trustedIssuer.issuer,
					algorithms: allowedAlgorithms,
					clockTolerance,
				});
			};

			try {
				const result = await verifyWithJwks(false);
				verifiedPayload = result.payload;
			} catch (err) {
				if (
					!trustedIssuer.jwks &&
					err instanceof joseErrors.JWKSNoMatchingKey
				) {
					const retried = await verifyWithJwks(true);
					verifiedPayload = retried.payload;
				} else {
					throw err;
				}
			}
		} catch (error) {
			if (error && typeof error === "object" && "status" in error) {
				throw error;
			}
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG signature or lifetime validation failed",
			);
		}

		// 4. Validate required claims & strict single-audience rule (§3.1, §4.4.1).
		if (!validateAudienceClaim(verifiedPayload.aud, expectedAudience)) {
			oauthError("BAD_REQUEST", "invalid_grant", "Audience validation failed");
		}

		const sub = verifiedPayload.sub;
		const clientIdClaim = verifiedPayload.client_id;
		const jti = verifiedPayload.jti;
		const iat = verifiedPayload.iat;
		const exp = verifiedPayload.exp;
		if (
			typeof sub !== "string" ||
			sub.length === 0 ||
			typeof clientIdClaim !== "string" ||
			clientIdClaim.length === 0 ||
			typeof jti !== "string" ||
			jti.length === 0 ||
			typeof iat !== "number" ||
			!Number.isFinite(iat) ||
			typeof exp !== "number" ||
			!Number.isFinite(exp)
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG is missing one or more required claims (sub, client_id, jti, iat, exp)",
			);
		}

		const nowSeconds = Math.floor(Date.now() / 1000);
		if (iat > nowSeconds + clockTolerance) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG iat claim is in the future",
			);
		}
		const maxLifetime =
			trustedIssuer.maxLifetimeSeconds ??
			rsOptions.maxLifetimeSeconds ??
			DEFAULT_ID_JAG_MAX_LIFETIME;
		if (exp <= iat || exp - iat > maxLifetime) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG lifetime exceeds policy limit",
			);
		}

		// Multi-tenant checks (§4.4.1, §6.1).
		const verifiedTenant =
			typeof verifiedPayload.tenant === "string"
				? verifiedPayload.tenant
				: undefined;
		if (trustedIssuer.multiTenant) {
			if (!verifiedTenant) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"Multi-tenant ID-JAG issuer requires a tenant claim",
				);
			}
			if (
				trustedIssuer.tenants &&
				!trustedIssuer.tenants.includes(verifiedTenant)
			) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"ID-JAG tenant is not authorized for this recipient",
				);
			}
		}
		if (
			trustedIssuer.audTenant &&
			verifiedPayload.aud_tenant !== trustedIssuer.audTenant
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG aud_tenant does not match recipient tenant",
			);
		}

		const claims = verifiedPayload as XaaIdJagClaims;

		// 5. Inspect sender-constraint `cnf` claim (§9.11).
		const cnf = extractConfirmationClaim(claims.cnf);
		if (grantType === XAA_JWT_DPOP_GRANT_TYPE && !cnf.jkt) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"jwt-dpop grant requires an ID-JAG bound to a DPoP key (cnf.jkt)",
			);
		}

		// 6. Client authentication & client_id continuity (§4.4, §4.4.1, §9.1).
		let client: SchemaClient<Scope[]>;

		if (authenticatedClient) {
			// §4.4.1: `client_id` claim MUST identify the authenticated client.
			if (authenticatedClient.clientId !== clientIdClaim) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"ID-JAG client_id does not match the authenticated client",
				);
			}
			client = authenticatedClient.client;
		} else {
			// §4.4: MUST reject a request that has neither client authentication
			// nor a sender-constrained ID-JAG with `invalid_client`.
			if (!cnf.hasCnf) {
				oauthError(
					"BAD_REQUEST",
					"invalid_client",
					"Client authentication or sender-constrained ID-JAG is required",
				);
			}
			if (
				typeof body.client_id === "string" &&
				body.client_id.length > 0 &&
				body.client_id !== clientIdClaim
			) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"client_id parameter does not match ID-JAG client_id claim",
				);
			}
			const resolvedClient = await provider.getClient(clientIdClaim);
			if (!resolvedClient || resolvedClient.disabled) {
				oauthError(
					"BAD_REQUEST",
					"invalid_client",
					"Client not found or disabled",
				);
			}
			if (
				resolvedClient.grantTypes &&
				resolvedClient.grantTypes.length > 0 &&
				!resolvedClient.grantTypes.includes(grantType)
			) {
				oauthError(
					"BAD_REQUEST",
					"unauthorized_client",
					`Client is not authorized for grant_type ${grantType}`,
				);
			}
			client = resolvedClient;
		}

		if (
			trustedIssuer.allowedClientIds &&
			!trustedIssuer.allowedClientIds.includes(client.clientId)
		) {
			oauthError(
				"BAD_REQUEST",
				"access_denied",
				"Client is not permitted for this trusted issuer",
			);
		}

		// 7. Verify proof of possession for sender-constrained tokens (§9.11).
		let confirmation: Confirmation | undefined;
		const dpopProofJwt = getDpopProofHeader(ctx);

		if (cnf.jkt) {
			// §9.11.1.2.1 & §9.11.1.2.2
			if (!dpopProofJwt) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"Proof of possession required for this authorization grant",
				);
			}
			try {
				const proof = await verifyDpopProof({
					proofJwt: dpopProofJwt,
					method: "POST",
					url: getTokenEndpointUrl(ctx),
					expectedJkt: cnf.jkt,
					proofMaxAgeSeconds: opts.dpop?.proofMaxAgeSeconds,
					signingAlgorithms: opts.dpop?.signingAlgorithms,
					replayStore: createDpopReplayStore(ctx.context),
				});
				confirmation = { jkt: proof.jkt };
			} catch (error) {
				if (isDpopProofError(error)) {
					oauthError("BAD_REQUEST", "invalid_grant", error.message);
				}
				throw error;
			}
		} else if (cnf.x5tS256) {
			// §9.11.2.2
			const certThumbprint = rsOptions.getClientCertificateThumbprint
				? await rsOptions.getClientCertificateThumbprint(ctx)
				: undefined;
			if (!certThumbprint || certThumbprint !== cnf.x5tS256) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"Client certificate does not match ID-JAG cnf.x5t#S256 binding",
				);
			}
			confirmation = { "x5t#S256": certThumbprint };
		} else if (dpopProofJwt) {
			// §9.11.1.2.3: ID-JAG has no cnf, but client presented a DPoP proof.
			try {
				const proof = await verifyDpopProof({
					proofJwt: dpopProofJwt,
					method: "POST",
					url: getTokenEndpointUrl(ctx),
					proofMaxAgeSeconds: opts.dpop?.proofMaxAgeSeconds,
					signingAlgorithms: opts.dpop?.signingAlgorithms,
					replayStore: createDpopReplayStore(ctx.context),
				});
				confirmation = { jkt: proof.jkt };
			} catch (error) {
				if (isDpopProofError(error)) {
					oauthError("BAD_REQUEST", "invalid_dpop_proof", error.message);
				}
				throw error;
			}
		} else if (rsOptions.getClientCertificateThumbprint) {
			const certThumbprint =
				await rsOptions.getClientCertificateThumbprint(ctx);
			if (certThumbprint) {
				confirmation = { "x5t#S256": certThumbprint };
			}
		}

		// §9.11.1.2.4 / RFC 9449 §5.2: Clients requiring DPoP-bound access tokens
		// must receive a DPoP (`jkt`) confirmation — mTLS binding cannot satisfy it.
		if (
			clientRequiresDpopBoundAccessTokens(client) &&
			(!confirmation || !("jkt" in confirmation))
		) {
			oauthError(
				"BAD_REQUEST",
				"invalid_dpop_proof",
				"DPoP proof header is required for this client",
			);
		}

		// §9.11.1.2.4 / §9.11.2.2: Reject unconstrained tokens when sender-constrained
		// tokens are required by Resource AS policy.
		if (rsOptions.requireSenderConstrained === true && !confirmation) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"Sender-constrained tokens required for this resource server",
			);
		}

		// 8. Validate SAML NameID `sub_id` when present or required (§3.2.2, §9.8).
		if (claims.sub_id !== undefined) {
			const format =
				claims.sub_id && typeof claims.sub_id === "object"
					? (claims.sub_id as { format?: unknown }).format
					: undefined;
			if (format === XAA_SAML_NAMEID_FORMAT) {
				const samlSubId = validateSamlNameIdSubjectIdentifier(claims.sub_id);
				if (!samlSubId) {
					oauthError(
						"BAD_REQUEST",
						"invalid_grant",
						"Malformed or prohibited saml-nameid sub_id claim",
					);
				}
				if (
					trustedIssuer.samlIssuers &&
					!trustedIssuer.samlIssuers.includes(samlSubId.issuer)
				) {
					oauthError(
						"BAD_REQUEST",
						"invalid_grant",
						"sub_id SAML issuer is not authorized for the ID-JAG issuer",
					);
				}
			} else if (trustedIssuer.requireSamlNameId) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"ID-JAG sub_id must use the saml-nameid format",
				);
			}
		} else if (trustedIssuer.requireSamlNameId) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG must include a saml-nameid sub_id claim",
			);
		}

		// 9. Validate `resource` claim against governed resources (§4.4.1).
		const governedResources =
			trustedIssuer.allowedResources ??
			rsOptions.allowedResources ??
			getConfiguredOAuthResources(opts);

		const claimResources =
			claims.resource !== undefined
				? normalizeResourceInput(claims.resource, "invalid_grant")
				: [];
		if (claims.resource !== undefined && claimResources.length === 0) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG resource claim cannot be empty",
			);
		}
		if (claims.resource !== undefined && governedResources.length > 0) {
			const governedSet = new Set(governedResources);
			for (const res of claimResources) {
				if (!governedSet.has(res)) {
					oauthError(
						"BAD_REQUEST",
						"invalid_grant",
						"ID-JAG contains a resource not governed by this authorization server",
					);
				}
			}
		}

		let resolvedResources: string[];
		if (claimResources.length > 0) {
			// If the client also sent `resource` in the token request body, allow
			// down-scoping only — never widening beyond the ID-JAG.
			const bodyResources =
				body.resource !== undefined
					? normalizeResourceInput(body.resource, "invalid_target")
					: [];
			if (bodyResources.length > 0) {
				const claimSet = new Set(claimResources);
				for (const res of bodyResources) {
					if (!claimSet.has(res)) {
						oauthError(
							"BAD_REQUEST",
							"invalid_grant",
							"Requested resource is not authorized by the ID-JAG",
						);
					}
				}
				resolvedResources = Array.from(new Set(bodyResources));
			} else {
				resolvedResources = Array.from(new Set(claimResources));
			}
		} else if (rsOptions.requireResource) {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"ID-JAG must include a resource claim",
			);
		} else {
			resolvedResources = rsOptions.defaultResources
				? Array.from(new Set(rsOptions.defaultResources))
				: [];
		}

		// 10. Validate `scope` and `authorization_details` (§4.4.1, §4.4.4).
		if (claims.scope !== undefined && typeof claims.scope !== "string") {
			oauthError(
				"BAD_REQUEST",
				"invalid_grant",
				"Malformed scope claim in ID-JAG",
			);
		}
		const hasClaimScope = claims.scope !== undefined;
		const claimScopes = parseScopeString(claims.scope).filter(
			(s) => s !== "offline_access",
		);
		const bodyScopes = parseScopeString(body.scope).filter(
			(s) => s !== "offline_access",
		);

		let requestedScopes: string[];
		if (hasClaimScope) {
			const claimScopeSet = new Set(claimScopes);
			if (bodyScopes.length > 0) {
				for (const sc of bodyScopes) {
					if (!claimScopeSet.has(sc)) {
						oauthError(
							"BAD_REQUEST",
							"invalid_scope",
							`Requested scope "${sc}" is not granted in the ID-JAG`,
						);
					}
				}
				requestedScopes = bodyScopes;
			} else {
				requestedScopes = claimScopes;
			}
		} else {
			requestedScopes = bodyScopes;
		}

		if (trustedIssuer.allowedScopes) {
			const issuerAllowed = new Set(trustedIssuer.allowedScopes);
			requestedScopes = requestedScopes.filter((s) => issuerAllowed.has(s));
		}
		if (client.scopes && client.scopes.length > 0) {
			const clientAllowed = new Set(client.scopes);
			requestedScopes = requestedScopes.filter((s) => clientAllowed.has(s));
		}

		const claimAuthorizationDetails = parseAuthorizationDetails(
			claims.authorization_details,
			"invalid_grant",
		);
		const bodyAuthorizationDetails = parseAuthorizationDetails(
			body.authorization_details,
			"invalid_request",
		);
		let resolvedAuthorizationDetails = claimAuthorizationDetails;
		if (bodyAuthorizationDetails !== undefined) {
			if (claimAuthorizationDetails !== undefined) {
				if (
					!isAuthorizationDetailSubset(
						bodyAuthorizationDetails,
						claimAuthorizationDetails,
					)
				) {
					oauthError(
						"BAD_REQUEST",
						"invalid_authorization_details",
						"Requested authorization_details are not authorized by the ID-JAG",
					);
				}
				resolvedAuthorizationDetails = bodyAuthorizationDetails;
			} else {
				resolvedAuthorizationDetails = bodyAuthorizationDetails;
			}
		}

		// 11. Subject resolution (§2.2, §4.4.3).
		const user = rsOptions.resolveSubject
			? await rsOptions.resolveSubject({
					claims,
					trustedIssuer,
					client,
					ctx,
				})
			: await resolveDefaultSubject(ctx, claims, trustedIssuer);
		if (!user) {
			oauthError(
				"BAD_REQUEST",
				"access_denied",
				"Subject could not be resolved or is not authorized for this resource",
			);
		}

		// 12. Local policy evaluation (§4.4.1, §4.4.3).
		let grantedScopes = requestedScopes;
		let grantedResources = resolvedResources;
		let grantedAuthorizationDetails: XaaAuthorizationDetail[] | undefined =
			resolvedAuthorizationDetails;
		let extraAccessTokenClaims: Record<string, unknown> | undefined;

		if (rsOptions.authorize) {
			const decision = await rsOptions.authorize({
				ctx,
				claims,
				trustedIssuer,
				client,
				user,
				requestedScopes,
				requestedResources: resolvedResources,
				requestedAuthorizationDetails: resolvedAuthorizationDetails,
				confirmation,
			});
			if (!decision.allow) {
				oauthError(
					"BAD_REQUEST",
					decision.error ?? "access_denied",
					decision.errorDescription ??
						"Authorization denied by resource server policy",
				);
			}
			if (decision.scopes !== undefined) {
				// Prevent widening beyond ID-JAG scopes when the ID-JAG carried scopes.
				const allowedByJag = hasClaimScope ? new Set(claimScopes) : null;
				grantedScopes = Array.from(
					new Set(
						decision.scopes.filter(
							(s) =>
								s !== "offline_access" &&
								(allowedByJag === null || allowedByJag.has(s)),
						),
					),
				);
			}
			if (decision.resources !== undefined) {
				// §4.4.1: Any derived/narrowed resource MUST be among ID-JAG resources.
				const allowedByJag =
					claimResources.length > 0 ? new Set(claimResources) : null;
				const uniqueNext = Array.from(new Set(decision.resources));
				if (allowedByJag) {
					for (const res of uniqueNext) {
						if (!allowedByJag.has(res)) {
							oauthError(
								"BAD_REQUEST",
								"access_denied",
								"Policy attempted to grant a resource not present in the ID-JAG",
							);
						}
					}
				}
				grantedResources = uniqueNext;
			}
			if (decision.authorizationDetails !== undefined) {
				grantedAuthorizationDetails = decision.authorizationDetails;
			}
			extraAccessTokenClaims = decision.accessTokenClaims;
		}

		// §4.4.1: MUST reject with `access_denied` if ID-JAG had resources and policy
		// accepted none of them.
		if (claimResources.length > 0 && grantedResources.length === 0) {
			oauthError(
				"BAD_REQUEST",
				"access_denied",
				"None of the ID-JAG resources are permitted by local policy",
			);
		}

		// §4.4.4: Never issue a refresh token from an ID-JAG exchange.
		grantedScopes = grantedScopes.filter((s) => s !== "offline_access");

		// 13. Consume `jti` for single-use replay protection (§4.4.4, RFC 7523 §3).
		if (rsOptions.replayProtection !== false) {
			await consumeIdJagJti(
				ctx,
				trustedIssuer.issuer,
				jti,
				exp,
				clockTolerance,
			);
		}

		const accessTokenClaims: Record<string, unknown> = {
			...(extraAccessTokenClaims ?? {}),
			...(claims.act ? { act: claims.act } : {}),
			...(grantedAuthorizationDetails && grantedAuthorizationDetails.length > 0
				? { authorization_details: grantedAuthorizationDetails }
				: {}),
		};

		const tokenResponse: Record<string, unknown> = {
			...(grantedAuthorizationDetails && grantedAuthorizationDetails.length > 0
				? { authorization_details: grantedAuthorizationDetails }
				: {}),
		};

		// 14. Mint the access token through `@better-auth/oauth-provider`.
		const response = await provider.issueTokens({
			client,
			user,
			scopes: grantedScopes,
			resources: grantedResources.length > 0 ? grantedResources : undefined,
			confirmation,
			accessTokenClaims:
				Object.keys(accessTokenClaims).length > 0
					? accessTokenClaims
					: undefined,
			tokenResponse:
				Object.keys(tokenResponse).length > 0 ? tokenResponse : undefined,
		});

		if (rsOptions.onAccessTokenIssued) {
			await rsOptions.onAccessTokenIssued({
				ctx,
				claims,
				trustedIssuer,
				client,
				user,
				scopes: grantedScopes,
				resources: grantedResources,
				confirmation,
			});
		}

		return response;
	};
}
