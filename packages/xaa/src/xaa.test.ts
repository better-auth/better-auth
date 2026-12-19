import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { JSONWebKeySet, JWK } from "jose";
import {
	base64url,
	calculateJwkThumbprint,
	decodeJwt,
	decodeProtectedHeader,
	exportJWK,
	generateKeyPair,
	SignJWT,
} from "jose";
import { describe, expect, it, vi } from "vitest";
import {
	discoverXaaMetadata,
	exchangeForIdJag,
	exchangeIdJagForAccessToken,
	requestCrossAppAccess,
} from "./client";
import {
	SAML_TRANSIENT_NAMEID_FORMAT,
	XAA_ID_JAG_JWT_TYP,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_ID_TOKEN_TYPE,
	XAA_JWT_BEARER_GRANT_TYPE,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_REFRESH_TOKEN_TYPE,
	XAA_TOKEN_EXCHANGE_GRANT_TYPE,
} from "./constants";
import { createXaaOAuthExtension, xaa } from "./index";
import { createRemoteJwksResolver } from "./jwks";
import type { XaaFetch, XaaIdJagClaims, XaaIdJagIssuedEvent } from "./types";

function basicAuthHeader(clientId: string, clientSecret: string): string {
	return `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
}

async function createDpopProof(params: {
	privateKey: CryptoKey;
	publicJwk: JWK;
	htm: string;
	htu: string;
	jti?: string;
}) {
	return new SignJWT({
		htm: params.htm,
		htu: params.htu,
		jti: params.jti ?? `dpop-${Math.random().toString(36).slice(2)}`,
	})
		.setProtectedHeader({
			alg: "ES256",
			typ: "dpop+jwt",
			jwk: params.publicJwk,
		})
		.setIssuedAt()
		.sign(params.privateKey);
}

async function postToken(
	customFetchImpl: XaaFetch,
	url: string,
	params: Record<string, string | string[]>,
	headers?: Record<string, string>,
) {
	const form = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (Array.isArray(value)) {
			for (const item of value) form.append(key, item);
		} else {
			form.set(key, value);
		}
	}
	const res = await customFetchImpl(url, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...(headers ?? {}),
		},
		body: form.toString(),
	});
	const body = (await res.json()) as Record<string, unknown>;
	return { status: res.status, body };
}

async function registerConfidentialClient(
	auth: { api: Record<string, unknown> },
	headers: Headers,
	options: {
		grantTypes: string[];
		scopes?: string[];
		resources?: string[];
		name?: string;
	},
) {
	const created = await (
		auth.api as unknown as {
			adminCreateOAuthClient: (input: {
				headers: Headers;
				body: Record<string, unknown>;
			}) => Promise<{ client_id: string; client_secret?: string }>;
		}
	).adminCreateOAuthClient({
		headers,
		body: {
			client_name: options.name ?? "XAA Test Client",
			redirect_uris: ["https://wiki.example.com/callback"],
			grant_types: options.grantTypes,
			scope: (options.scopes ?? ["openid", "email"]).join(" "),
			...(options.resources ? { resources: options.resources } : {}),
		},
	});
	return {
		clientId: created.client_id,
		clientSecret: created.client_secret!,
	};
}

describe("XAA (Cross-App Access / ID-JAG) plugin", () => {
	const idpBaseUrl = "https://idp.example.com";
	const resourceAsBaseUrl = "https://chat.example.com";
	const resourceIdentifier = "https://api.chat.example.com";

	it("validates plugin configuration at setup", () => {
		expect(() => createXaaOAuthExtension({})).toThrow(
			/at least one of `idp` or `resourceServer`/i,
		);
		expect(() =>
			createXaaOAuthExtension({
				idp: {
					signingAlgorithmsSupported: ["ES256"],
				},
			}),
		).toThrow(/RS256/);
	});

	it("executes the full two-hop XAA flow (IdP Token Exchange -> ID-JAG -> Resource AS Access Token) and exposes discovery metadata", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-rs256-1",
			alg: "RS256",
			use: "sig",
		};
		const idpJwks: JSONWebKeySet = { keys: [idpPublicJwk] };
		const issuedEvents: XaaIdJagIssuedEvent[] = [];

		// 1. Create IdP Better Auth instance
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: {
						issuer: idpBaseUrl,
						sign: async (payload, header) => {
							return new SignJWT(payload)
								.setProtectedHeader({
									alg: "RS256",
									kid: "idp-rs256-1",
									...(header?.typ ? { typ: header.typ } : {}),
								})
								.sign(idpKeyPair.privateKey);
						},
					},
					jwks: {
						keyPairConfig: { alg: "RS256" },
						remoteUrl: `${idpBaseUrl}/api/auth/jwks`,
					},
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					scopes: ["openid", "profile", "email", "offline_access"],
				}),
				xaa({
					idp: {
						signingAlgorithm: "RS256",
						signingAlgorithmsSupported: ["RS256"],
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read", "chat.write"],
							},
						],
						verifySubjectToken: async ({ subjectToken, client }) => {
							// Verify an ID Token signed by the IdP keypair for the authenticated client.
							const payload = decodeJwt(subjectToken);
							if (
								payload.iss !== idpBaseUrl ||
								payload.aud !== client.clientId ||
								typeof payload.sub !== "string"
							) {
								return null;
							}
							return {
								sub: payload.sub,
								email:
									typeof payload.email === "string" ? payload.email : undefined,
								authTime:
									typeof payload.auth_time === "number"
										? payload.auth_time
										: undefined,
								amr: ["pwd", "mfa"],
							};
						},
						authorize: async ({ subject, requestedScopes }) => ({
							allow: true,
							clientId: rsClient.clientId,
							scopes: requestedScopes,
							email: subject.email,
						}),
						onIdJagIssued: (event) => {
							issuedEvents.push(event);
						},
					},
				}),
			],
		});

		const { user: idpUser, headers: idpHeaders } =
			await idp.signInWithTestUser();

		// 2. Create Resource Authorization Server Better Auth instance
		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: { issuer: resourceAsBaseUrl },
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "email", "chat.read", "chat.write"],
				}),
				xaa({
					resourceServer: {
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: idpJwks,
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { user: rsUser, headers: rsHeaders } =
			await resourceAs.signInWithTestUser();

		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			name: "Wiki Client at IdP",
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				name: "Wiki Client at Chat AS",
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE, XAA_JWT_DPOP_GRANT_TYPE],
				scopes: ["chat.read", "chat.write"],
				resources: [resourceIdentifier],
			},
		);

		// Verify discovery metadata on both servers (§7.1, §7.2, §9.7)
		const idpMeta = await discoverXaaMetadata({
			issuer: idpBaseUrl,
			fetch: idp.customFetchImpl,
		});
		expect(idpMeta.supportsIdJagIssuance).toBe(true);
		expect(idpMeta.supportsIdJagConsumption).toBe(false);
		expect(idpMeta.idJagSigningAlgorithms).toEqual(["RS256"]);

		const rsMeta = await discoverXaaMetadata({
			issuer: resourceAsBaseUrl,
			fetch: resourceAs.customFetchImpl,
		});
		expect(rsMeta.supportsIdJagIssuance).toBe(false);
		expect(rsMeta.supportsIdJagConsumption).toBe(true);
		expect(rsMeta.supportsDpopGrant).toBe(true);
		// §9.7: Public metadata MUST NOT disclose trusted issuer allowlists
		expect(JSON.stringify(rsMeta.raw)).not.toContain(idpBaseUrl);

		// Mint an ID Token from the IdP for the Wiki client
		const idToken = await new SignJWT({
			iss: idpBaseUrl,
			sub: idpUser.id,
			aud: idpClient.clientId,
			email: rsUser.email,
			auth_time: Math.floor(Date.now() / 1000) - 30,
		})
			.setProtectedHeader({ alg: "RS256", kid: "idp-rs256-1" })
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(idpKeyPair.privateKey);

		// Route fetch between the two Better Auth test instances
		const idpOrigin = new URL(idpBaseUrl).origin;
		const routedFetch: XaaFetch = async (input, init) => {
			const requestUrl =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url;
			if (new URL(requestUrl).origin === idpOrigin) {
				return idp.customFetchImpl(input, init);
			}
			return resourceAs.customFetchImpl(input, init);
		};

		// Execute the full two-hop flow using `@better-auth/xaa/client`
		const { idJagResult, accessTokenResult } = await requestCrossAppAccess({
			idpTokenEndpoint: idpMeta.tokenEndpoint,
			resourceAsTokenEndpoint: rsMeta.tokenEndpoint,
			audience: resourceAsBaseUrl,
			resource: resourceIdentifier,
			scope: ["chat.read"],
			subjectToken: idToken,
			idpClientAuth: {
				method: "client_secret_basic",
				clientId: idpClient.clientId,
				clientSecret: idpClient.clientSecret,
			},
			resourceAsClientAuth: {
				method: "client_secret_basic",
				clientId: rsClient.clientId,
				clientSecret: rsClient.clientSecret,
			},
			fetch: routedFetch,
		});

		// Validate Hop 1 (IdP -> ID-JAG)
		expect(idJagResult.issuedTokenType).toBe(XAA_ID_JAG_TOKEN_TYPE);
		expect(idJagResult.tokenType).toBe("N_A");
		expect(idJagResult.scope).toBe("chat.read");
		expect(decodeProtectedHeader(idJagResult.idJag).typ).toBe(
			XAA_ID_JAG_JWT_TYP,
		);
		expect(idJagResult.claims.iss).toBe(idpBaseUrl);
		expect(idJagResult.claims.aud).toBe(resourceAsBaseUrl);
		expect(idJagResult.claims.client_id).toBe(rsClient.clientId);
		expect(idJagResult.claims.resource).toBe(resourceIdentifier);
		expect(idJagResult.claims.scope).toBe("chat.read");
		expect(idJagResult.claims.amr).toEqual(["pwd", "mfa"]);
		expect(issuedEvents).toHaveLength(1);

		// Validate Hop 2 (Resource AS -> Access Token)
		expect(accessTokenResult.tokenType).toBe("Bearer");
		expect(accessTokenResult.scope).toBe("chat.read");
		expect(accessTokenResult.raw.refresh_token).toBeUndefined(); // §4.4.4

		const accessTokenHeader = decodeProtectedHeader(
			accessTokenResult.accessToken,
		);
		const accessTokenPayload = decodeJwt(accessTokenResult.accessToken);
		expect(accessTokenHeader.typ).toBe("at+jwt");
		expect(accessTokenPayload.iss).toBe(resourceAsBaseUrl);
		expect(accessTokenPayload.sub).toBe(rsUser.id);
		expect(accessTokenPayload.aud).toBe(resourceIdentifier);
		expect(accessTokenPayload.client_id).toBe(rsClient.clientId);
		expect(accessTokenPayload.scope).toBe("chat.read");

		// Replay protection (§4.4.4): re-submitting the same ID-JAG MUST fail with invalid_grant
		const replay = await postToken(
			resourceAs.customFetchImpl,
			rsMeta.tokenEndpoint,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: idJagResult.idJag,
			},
			{
				authorization: basicAuthHeader(
					rsClient.clientId,
					rsClient.clientSecret,
				),
			},
		);
		expect(replay.status).toBe(400);
		expect(replay.body.error).toBe("invalid_grant");
	});

	it("enforces IdP Token Exchange validation rules (auth, typ, aud, multi-audience, invalid_target, RAR, step-up)", async () => {
		const stepUpTrigger = vi.fn(() => false);
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: { issuer: idpBaseUrl },
					jwks: { keyPairConfig: { alg: "RS256" } },
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "profile", "email", "offline_access"],
				}),
				xaa({
					idp: {
						signingAlgorithm: "RS256",
						audiences: [
							{
								audience: "urn:example:idp:chat-service",
								issuer: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
								clientIdMap: {
									// mapped dynamically below via authorize if needed
								},
							},
						],
						authorize: async ({
							requestedScopes,
							requestedAuthorizationDetails,
						}) => {
							if (stepUpTrigger()) {
								return {
									allow: false,
									error: "insufficient_user_authentication",
									errorDescription: "MFA required",
									maxAge: 60,
									acrValues: "urn:mace:incommon:iap:silver",
								};
							}
							return {
								allow: true,
								scopes: requestedScopes,
								authorizationDetails: requestedAuthorizationDetails,
							};
						},
					},
				}),
			],
		});

		const { user, headers: idpHeaders } = await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});
		const otherClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			name: "Other Client",
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});

		// Sign a genuine local ID Token using the Better Auth JWT plugin's JWKS key
		const { signJWT } = await import("better-auth/plugins");
		const ctx = await idp.auth.$context;
		const jwtPlugin = ctx.getPlugin("jwt");
		const fakeEndpointCtx = {
			context: ctx,
			headers: new Headers(),
		} as never;

		const validIdToken = await signJWT(fakeEndpointCtx, {
			options: jwtPlugin?.options,
			signingAlgorithm: "RS256",
			payload: {
				iss: idpBaseUrl,
				sub: user.id,
				aud: idpClient.clientId,
				email: user.email,
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 300,
			},
		});

		const accessTokenUsedAsSubject = await signJWT(fakeEndpointCtx, {
			options: jwtPlugin?.options,
			signingAlgorithm: "RS256",
			header: { typ: "at+jwt" },
			payload: {
				iss: idpBaseUrl,
				sub: user.id,
				aud: idpClient.clientId,
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 300,
			},
		});

		const wrongAudIdToken = await signJWT(fakeEndpointCtx, {
			options: jwtPlugin?.options,
			signingAlgorithm: "RS256",
			payload: {
				iss: idpBaseUrl,
				sub: user.id,
				aud: otherClient.clientId,
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 300,
			},
		});

		const tokenUrl = `${idpBaseUrl}/api/auth/oauth2/token`;
		const authHeaders = {
			authorization: basicAuthHeader(
				idpClient.clientId,
				idpClient.clientSecret,
			),
		};

		// 1. Missing client auth -> invalid_client (§4.3.3)
		const noAuth = await postToken(idp.customFetchImpl, tokenUrl, {
			grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
			requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
			audience: resourceAsBaseUrl,
			subject_token: validIdToken,
			subject_token_type: XAA_ID_TOKEN_TYPE,
		});
		expect(noAuth.body.error).toBe("invalid_client");

		const noSecretWithClientId = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				client_id: idpClient.clientId,
				audience: resourceAsBaseUrl,
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
		);
		expect(noSecretWithClientId.body.error).toBe("invalid_client");

		const badAuth = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			{
				authorization: basicAuthHeader(idpClient.clientId, "wrong-secret"),
			},
		);
		expect(badAuth.body.error).toBe("invalid_client");

		// 2. Non-ID-Token typ (`at+jwt`) -> invalid_request (§4.3.3)
		const wrongTyp = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: accessTokenUsedAsSubject,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(wrongTyp.status).toBe(400);
		expect(wrongTyp.body.error).toBe("invalid_request");

		// 3. ID Token minted for a different client (`aud` mismatch) -> invalid_request (§4.3.3)
		const wrongAud = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: wrongAudIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(wrongAud.status).toBe(400);
		expect(wrongAud.body.error).toBe("invalid_request");

		// 4. Multiple audience values -> invalid_request (§4.3.3)
		const multiAud = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: [resourceAsBaseUrl, "https://other.example.com"],
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(multiAud.status).toBe(400);
		expect(multiAud.body.error).toBe("invalid_request");

		// 5. Untrusted audience -> invalid_target (§4.3.3)
		const unknownAud = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: "https://untrusted.example.com",
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(unknownAud.status).toBe(400);
		expect(unknownAud.body.error).toBe("invalid_target");

		// 6. Resource not governed by audience -> invalid_target (§4.3.3)
		const wrongRes = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: "urn:example:idp:chat-service",
				resource: "https://api.other.example.com",
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(wrongRes.status).toBe(400);
		expect(wrongRes.body.error).toBe("invalid_target");

		// 7. URN audience resolves to issuer `aud` + RAR authorization_details (§4.3, §4.3.4.2)
		const rarDetails = [
			{
				type: "chat_read",
				actions: ["read"],
				locations: [`${resourceIdentifier}/channels`],
			},
		];
		const ok = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: "urn:example:idp:chat-service",
				resource: resourceIdentifier,
				scope: "chat.read chat.admin",
				authorization_details: JSON.stringify(rarDetails),
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(ok.status).toBe(200);
		expect(ok.body.issued_token_type).toBe(XAA_ID_JAG_TOKEN_TYPE);
		expect(ok.body.token_type).toBe("N_A");
		expect(ok.body.scope).toBe("chat.read"); // chat.admin narrowed out by allowedScopes
		expect(ok.body.authorization_details).toEqual(rarDetails);
		const issuedClaims = decodeJwt(
			String(ok.body.access_token),
		) as XaaIdJagClaims;
		expect(issuedClaims.aud).toBe(resourceAsBaseUrl);
		expect(issuedClaims.authorization_details).toEqual(rarDetails);

		// 8. Step-up authentication challenge (§9.3)
		stepUpTrigger.mockReturnValueOnce(true);
		const stepUp = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: "urn:example:idp:chat-service",
				resource: resourceIdentifier,
				subject_token: validIdToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(stepUp.status).toBe(400);
		expect(stepUp.body.error).toBe("insufficient_user_authentication");
		expect(stepUp.body.max_age).toBe(60);
		expect(stepUp.body.acr_values).toBe("urn:mace:incommon:iap:silver");
	});

	it("supports DPoP key binding across both hops and unauthenticated client with sender-constrained ID-JAG (§9.11.1)", async () => {
		const idpKeyPair = await generateKeyPair("ES256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-es256-1",
			alg: "ES256",
			use: "sig",
		};
		const dpopKeyPair = await generateKeyPair("ES256");
		const dpopPublicJwk = await exportJWK(dpopKeyPair.publicKey);
		const dpopJkt = await calculateJwkThumbprint(dpopPublicJwk);

		const wrongDpopKeyPair = await generateKeyPair("ES256");
		const wrongDpopPublicJwk = await exportJWK(wrongDpopKeyPair.publicKey);

		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: {
						issuer: idpBaseUrl,
						sign: async (payload, header) =>
							new SignJWT(payload)
								.setProtectedHeader({
									alg: "ES256",
									kid: "idp-es256-1",
									...(header?.typ ? { typ: header.typ } : {}),
								})
								.sign(idpKeyPair.privateKey),
					},
					jwks: {
						keyPairConfig: { alg: "ES256" },
						remoteUrl: `${idpBaseUrl}/api/auth/jwks`,
					},
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email"],
				}),
				xaa({
					idp: {
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
						verifySubjectToken: async () => ({
							sub: "user-sub-1",
							email: rsUserEmail,
						}),
						authorize: async ({ requestedScopes }) => ({
							allow: true,
							clientId: rsClient.clientId,
							scopes: requestedScopes,
						}),
					},
				}),
			],
		});

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "email", "chat.read"],
				}),
				xaa({
					resourceServer: {
						requireClientAuthentication: false,
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: { keys: [idpPublicJwk] },
								algorithms: ["ES256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { headers: idpHeaders } = await idp.signInWithTestUser();
		const { user: rsUser, headers: rsHeaders } =
			await resourceAs.signInWithTestUser();
		const rsUserEmail = rsUser.email;

		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: [XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE, XAA_JWT_DPOP_GRANT_TYPE],
				scopes: ["chat.read"],
				resources: [resourceIdentifier],
			},
		);

		const idpTokenUrl = `${idpBaseUrl}/api/auth/oauth2/token`;
		const rsTokenUrl = `${resourceAsBaseUrl}/api/auth/oauth2/token`;

		// Hop 1: Request DPoP-bound ID-JAG from IdP
		const idpProof = await createDpopProof({
			privateKey: dpopKeyPair.privateKey,
			publicJwk: dpopPublicJwk,
			htm: "POST",
			htu: idpTokenUrl,
		});

		const idJagRes = await exchangeForIdJag({
			tokenEndpoint: idpTokenUrl,
			audience: resourceAsBaseUrl,
			resource: resourceIdentifier,
			scope: "chat.read",
			subjectToken: "opaque-subject-assertion",
			clientAuth: {
				method: "client_secret_basic",
				clientId: idpClient.clientId,
				clientSecret: idpClient.clientSecret,
			},
			dpopProof: idpProof,
			expectedDpopJkt: dpopJkt,
			fetch: idp.customFetchImpl,
		});
		expect(idJagRes.claims.cnf).toEqual({ jkt: dpopJkt });

		// Hop 2a: Missing DPoP proof MUST fail with invalid_grant (§9.11.1.2.2)
		const missingProof = await postToken(
			resourceAs.customFetchImpl,
			rsTokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: idJagRes.idJag,
			},
		);
		expect(missingProof.status).toBe(400);
		expect(missingProof.body.error).toBe("invalid_grant");

		// Hop 2b: Wrong DPoP key MUST fail with invalid_grant (§9.11.1.2.1)
		const wrongKeyProof = await createDpopProof({
			privateKey: wrongDpopKeyPair.privateKey,
			publicJwk: wrongDpopPublicJwk,
			htm: "POST",
			htu: rsTokenUrl,
		});
		const wrongKey = await postToken(
			resourceAs.customFetchImpl,
			rsTokenUrl,
			{
				grant_type: XAA_JWT_DPOP_GRANT_TYPE,
				assertion: idJagRes.idJag,
			},
			{ dpop: wrongKeyProof },
		);
		expect(wrongKey.status).toBe(400);
		expect(wrongKey.body.error).toBe("invalid_grant");

		// Hop 2c: Valid matching DPoP proof succeeds WITHOUT client auth (§4.4, §9.1)
		const validRsProof = await createDpopProof({
			privateKey: dpopKeyPair.privateKey,
			publicJwk: dpopPublicJwk,
			htm: "POST",
			htu: rsTokenUrl,
		});
		const tokenRes = await exchangeIdJagForAccessToken({
			tokenEndpoint: rsTokenUrl,
			idJag: idJagRes.idJag,
			dpopProof: validRsProof,
			clientAuth: { method: "none" },
			fetch: resourceAs.customFetchImpl,
		});
		expect(tokenRes.tokenType).toBe("DPoP");
		const atPayload = decodeJwt(tokenRes.accessToken);
		expect(atPayload.cnf).toEqual({ jkt: dpopJkt });
		expect(atPayload.sub).toBe(rsUser.id);

		// Hop 2d: Unbound ID-JAG WITHOUT client auth MUST fail with invalid_client (§4.4)
		const unboundIdJag = await new SignJWT({
			iss: idpBaseUrl,
			sub: "user-sub-1",
			aud: resourceAsBaseUrl,
			client_id: rsClient.clientId,
			jti: "unbound-jti-1",
			resource: resourceIdentifier,
			scope: "chat.read",
			email: rsUserEmail,
		})
			.setProtectedHeader({
				alg: "ES256",
				kid: "idp-es256-1",
				typ: XAA_ID_JAG_JWT_TYP,
			})
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(idpKeyPair.privateKey);

		const unauthUnbound = await postToken(
			resourceAs.customFetchImpl,
			rsTokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: unboundIdJag,
			},
		);
		expect(unauthUnbound.status).toBe(400);
		expect(unauthUnbound.body.error).toBe("invalid_client");
	});

	it("enforces Resource AS security checks: aud substitution, self-issuance, multi-tenant, SAML NameID, scope widening, mTLS", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-sec-1",
			alg: "RS256",
			use: "sig",
		};
		const selfKeyPair = await generateKeyPair("RS256");
		const selfPublicJwk = {
			...(await exportJWK(selfKeyPair.publicKey)),
			kid: "self-sec-1",
			alg: "RS256",
			use: "sig",
		};

		let currentCertThumbprint: string | null = null;

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: [
						"openid",
						"email",
						"chat.read",
						"chat.write",
						"offline_access",
					],
				}),
				xaa({
					resourceServer: {
						maxLifetimeSeconds: 300,
						getClientCertificateThumbprint: () => currentCertThumbprint,
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: { keys: [idpPublicJwk] },
								algorithms: ["RS256"],
								multiTenant: true,
								tenants: ["tenant-acme"],
								audTenant: "chat-acme",
								requireSamlNameId: true,
								samlIssuers: ["https://idp.example.com/saml"],
								matchUserByEmail: true,
							},
							{
								issuer: resourceAsBaseUrl,
								jwks: { keys: [selfPublicJwk] },
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { user, headers: rsHeaders } = await resourceAs.signInWithTestUser();
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
				scopes: ["chat.read", "chat.write", "offline_access"],
				resources: [resourceIdentifier],
			},
		);
		const tokenUrl = `${resourceAsBaseUrl}/api/auth/oauth2/token`;
		const authHeaders = {
			authorization: basicAuthHeader(rsClient.clientId, rsClient.clientSecret),
		};

		const signJag = async (
			payload: Record<string, unknown>,
			overrides?: {
				typ?: string;
				key?: CryptoKey;
				kid?: string;
				expOffsetSec?: number;
			},
		) => {
			const now = Math.floor(Date.now() / 1000);
			return new SignJWT({
				iss: idpBaseUrl,
				sub: "ext-user-1",
				aud: resourceAsBaseUrl,
				client_id: rsClient.clientId,
				jti: `jti-${Math.random().toString(36).slice(2)}`,
				iat: now,
				exp: now + (overrides?.expOffsetSec ?? 120),
				tenant: "tenant-acme",
				aud_tenant: "chat-acme",
				resource: resourceIdentifier,
				scope: "chat.read offline_access",
				email: user.email,
				sub_id: {
					format: "saml-nameid",
					issuer: "https://idp.example.com/saml",
					nameid: user.email,
					nameid_format:
						"urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
				},
				...payload,
			})
				.setProtectedHeader({
					alg: "RS256",
					kid: overrides?.kid ?? "idp-sec-1",
					typ: overrides?.typ ?? XAA_ID_JAG_JWT_TYP,
				})
				.sign(overrides?.key ?? idpKeyPair.privateKey);
		};

		// 1. Wrong typ -> invalid_grant
		const badTyp = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({}, { typ: "JWT" }),
			},
			authHeaders,
		);
		expect(badTyp.body.error).toBe("invalid_grant");

		// 2. Multi-element aud array -> invalid_grant (§4.4.1)
		const multiAud = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					aud: [resourceAsBaseUrl, "https://other.example.com"],
				}),
			},
			authHeaders,
		);
		expect(multiAud.body.error).toBe("invalid_grant");

		// 3. Self-issued ID-JAG rejected by default -> invalid_grant (§9.4)
		const selfIssued = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag(
					{ iss: resourceAsBaseUrl },
					{ key: selfKeyPair.privateKey, kid: "self-sec-1" },
				),
			},
			authHeaders,
		);
		expect(selfIssued.body.error).toBe("invalid_grant");

		// 4. Missing tenant for multi-tenant issuer -> invalid_grant (§4.4.1, §6.1)
		const missingTenant = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({ tenant: undefined }),
			},
			authHeaders,
		);
		expect(missingTenant.body.error).toBe("invalid_grant");

		// 5. Transient SAML NameID format -> invalid_grant (§3.2.2)
		const transientSaml = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					sub_id: {
						format: "saml-nameid",
						issuer: "https://idp.example.com/saml",
						nameid: "transient-123",
						nameid_format: SAML_TRANSIENT_NAMEID_FORMAT,
					},
				}),
			},
			authHeaders,
		);
		expect(transientSaml.body.error).toBe("invalid_grant");

		// 6. Unauthorized SAML issuer in sub_id -> invalid_grant (§9.8)
		const wrongSamlIssuer = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					sub_id: {
						format: "saml-nameid",
						issuer: "https://rogue-saml.example.com",
						nameid: user.email,
					},
				}),
			},
			authHeaders,
		);
		expect(wrongSamlIssuer.body.error).toBe("invalid_grant");

		// 7. Excessive lifetime (> maxLifetimeSeconds) -> invalid_grant (§4.4.4)
		const tooLong = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({}, { expOffsetSec: 900 }),
			},
			authHeaders,
		);
		expect(tooLong.body.error).toBe("invalid_grant");

		// 8. Scope widening attempt in request body -> invalid_scope
		const widenScope = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({}),
				scope: "chat.write",
			},
			authHeaders,
		);
		expect(widenScope.body.error).toBe("invalid_scope");

		// 9. mTLS cnf.x5t#S256 mismatch -> invalid_grant; match -> 200 with cnf & no refresh_token
		currentCertThumbprint = "wrong-thumbprint";
		const badMtls = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					cnf: { "x5t#S256": "expected-cert-thumbprint" },
				}),
			},
			authHeaders,
		);
		expect(badMtls.body.error).toBe("invalid_grant");

		currentCertThumbprint = "expected-cert-thumbprint";
		const okMtls = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					cnf: { "x5t#S256": "expected-cert-thumbprint" },
				}),
			},
			authHeaders,
		);
		expect(okMtls.status).toBe(200);
		expect(okMtls.body.token_type).toBe("Bearer");
		expect(okMtls.body.scope).toBe("chat.read"); // offline_access stripped per §4.4.4
		expect(okMtls.body.refresh_token).toBeUndefined();
		expect(decodeJwt(String(okMtls.body.access_token)).cnf).toEqual({
			"x5t#S256": "expected-cert-thumbprint",
		});
	});

	it("discovers remote IdP JWKS via RFC 8414 metadata and enforces issuer match (§7.1, §9.5)", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "remote-idp-1",
			alg: "RS256",
			use: "sig",
		};

		const mockRemoteFetch: XaaFetch = async (input) => {
			const url = String(input);
			if (url === `${idpBaseUrl}/.well-known/oauth-authorization-server`) {
				return new Response(
					JSON.stringify({
						issuer: idpBaseUrl,
						jwks_uri: `${idpBaseUrl}/jwks`,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === `${idpBaseUrl}/jwks`) {
				return new Response(JSON.stringify({ keys: [idpPublicJwk] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("Not Found", { status: 404 });
		};

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["chat.read"],
				}),
				xaa({
					resourceServer: {
						fetch: mockRemoteFetch,
						allowPrivateNetwork: true,
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { user, headers: rsHeaders } = await resourceAs.signInWithTestUser();
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
				scopes: ["chat.read"],
				resources: [resourceIdentifier],
			},
		);

		const assertion = await new SignJWT({
			iss: idpBaseUrl,
			sub: "remote-user-1",
			aud: [resourceAsBaseUrl], // single-element array allowed by §4.4.1
			client_id: rsClient.clientId,
			jti: "remote-jti-1",
			resource: resourceIdentifier,
			scope: "chat.read",
			email: user.email,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: "remote-idp-1",
				typ: XAA_ID_JAG_JWT_TYP,
			})
			.setIssuedAt()
			.setExpirationTime("2m")
			.sign(idpKeyPair.privateKey);

		const res = await postToken(
			resourceAs.customFetchImpl,
			`${resourceAsBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion,
			},
			{
				authorization: basicAuthHeader(
					rsClient.clientId,
					rsClient.clientSecret,
				),
			},
		);
		expect(res.status).toBe(200);
		expect(res.body.token_type).toBe("Bearer");
		expect(decodeJwt(String(res.body.access_token)).sub).toBe(user.id);
	});

	it("supports Refresh Token as subject_token on IdP when allowRefreshTokenSubject is enabled (§4.3.2)", async () => {
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: { issuer: idpBaseUrl },
					jwks: { keyPairConfig: { alg: "RS256" } },
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email", "offline_access"],
				}),
				xaa({
					idp: {
						allowRefreshTokenSubject: true,
						signingAlgorithm: "RS256",
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
					},
				}),
			],
		});

		const { user, headers: idpHeaders } = await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: [
				"authorization_code",
				"refresh_token",
				XAA_TOKEN_EXCHANGE_GRANT_TYPE,
			],
		});

		// Insert a stored refresh token directly in the oauthRefreshToken table
		const ctx = await idp.auth.$context;
		const rawRefreshToken = "xaa-test-refresh-token-value";
		const hashedRefreshToken = base64url.encode(
			new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(rawRefreshToken),
				),
			),
		);
		await ctx.adapter.create({
			model: "oauthRefreshToken",
			data: {
				token: hashedRefreshToken,
				clientId: idpClient.clientId,
				userId: user.id,
				scopes: ["openid", "email", "offline_access"],
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});

		const res = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: rawRefreshToken,
				subject_token_type: XAA_REFRESH_TOKEN_TYPE,
			},
			{
				authorization: basicAuthHeader(
					idpClient.clientId,
					idpClient.clientSecret,
				),
			},
		);

		expect(res.status).toBe(200);
		expect(res.body.issued_token_type).toBe(XAA_ID_JAG_TOKEN_TYPE);
		expect(res.body.token_type).toBe("N_A");
		const claims = decodeJwt(String(res.body.access_token)) as XaaIdJagClaims;
		expect(claims.sub).toBe(user.id);
		expect(claims.email).toBe(user.email);
		expect(claims.aud).toBe(resourceAsBaseUrl);
		expect(claims.resource).toBe(resourceIdentifier);
	});

	it("rejects signingAlgorithm absent from signingAlgorithmsSupported", () => {
		expect(() =>
			createXaaOAuthExtension({
				idp: {
					signingAlgorithm: "ES256",
					signingAlgorithmsSupported: ["RS256"],
				},
			}),
		).toThrow(/signingAlgorithmsSupported/);
	});

	it("interoperates when both IdP and Resource AS use default signing algorithms (jwt() EdDSA)", async () => {
		let targetRsClientId = "";
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: idpBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email"],
				}),
				xaa({
					idp: {
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
						verifySubjectToken: async () => ({
							sub: "user-eddsa",
							email: "test@test.com",
						}),
						authorize: async () => ({
							allow: true,
							clientId: targetRsClientId,
						}),
					},
				}),
			],
		});

		const { headers: idpHeaders } = await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "chat.read"],
				}),
				xaa({
					resourceServer: {
						fetch: idp.customFetchImpl,
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwksUri: `${idpBaseUrl}/api/auth/jwks`,
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { headers: rsHeaders } = await resourceAs.signInWithTestUser();
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
				scopes: ["chat.read"],
				resources: [resourceIdentifier],
			},
		);
		targetRsClientId = rsClient.clientId;

		const issued = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: "verified-by-callback",
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			{
				authorization: basicAuthHeader(
					idpClient.clientId,
					idpClient.clientSecret,
				),
			},
		);
		expect(issued.status).toBe(200);
		const idJag = String(issued.body.access_token);
		expect(decodeProtectedHeader(idJag).alg).toBe("EdDSA");

		const redeemed = await postToken(
			resourceAs.customFetchImpl,
			`${resourceAsBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: idJag,
			},
			{
				authorization: basicAuthHeader(
					rsClient.clientId,
					rsClient.clientSecret,
				),
			},
		);
		expect(redeemed.status).toBe(200);
		expect(redeemed.body.scope).toBe("chat.read");
	});

	it("prevents scope allowlist bypass on both IdP issuance and Resource AS redemption", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-scope-1",
			alg: "RS256",
			use: "sig",
		};
		let policyReturnEmptyScopes = false;
		let capturedRequestedResources: string[] | undefined;
		let capturedResolvedResources: string[] | undefined;

		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: {
						issuer: idpBaseUrl,
						sign: async (payload, header) =>
							new SignJWT(payload)
								.setProtectedHeader({
									alg: "RS256",
									kid: "idp-scope-1",
									...(header?.typ ? { typ: header.typ } : {}),
								})
								.sign(idpKeyPair.privateKey),
					},
					jwks: {
						keyPairConfig: { alg: "RS256" },
						remoteUrl: `${idpBaseUrl}/api/auth/jwks`,
					},
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email"],
				}),
				xaa({
					idp: {
						signingAlgorithm: "RS256",
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								defaultResources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
						verifySubjectToken: async () => ({
							sub: "user-1",
							email: "test@test.com",
						}),
						authorize: async ({ requestedResources, resolvedResources }) => {
							capturedRequestedResources = requestedResources;
							capturedResolvedResources = resolvedResources;
							return {
								allow: true,
								clientId: rsClient.clientId,
								...(policyReturnEmptyScopes ? { scopes: [] } : {}),
								extraClaims: {
									custom_claim: "kept",
									cnf: { jkt: "spoofed-jkt" },
									aud_tenant: "spoofed-tenant",
								},
							};
						},
					},
				}),
			],
		});

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "chat.read", "chat.admin"],
				}),
				xaa({
					resourceServer: {
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: { keys: [idpPublicJwk] },
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { headers: idpHeaders } = await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});
		const { user: rsUser, headers: rsHeaders } =
			await resourceAs.signInWithTestUser();
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
				scopes: ["chat.read", "chat.admin"],
				resources: [resourceIdentifier],
			},
		);
		const idpAuth = {
			authorization: basicAuthHeader(
				idpClient.clientId,
				idpClient.clientSecret,
			),
		};
		const rsAuth = {
			authorization: basicAuthHeader(rsClient.clientId, rsClient.clientSecret),
		};

		// 1. Requesting ONLY disallowed scope must fail with invalid_scope (never emit scope-less ID-JAG)
		const disallowedOnly = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				scope: "chat.admin",
				subject_token: "id-tok",
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			idpAuth,
		);
		expect(disallowedOnly.status).toBe(400);
		expect(disallowedOnly.body.error).toBe("invalid_scope");

		// 2. Policy explicitly returning scopes: [] must fail with invalid_scope
		policyReturnEmptyScopes = true;
		const emptyPolicyScopes = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				scope: "chat.read",
				subject_token: "id-tok",
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			idpAuth,
		);
		expect(emptyPolicyScopes.status).toBe(400);
		expect(emptyPolicyScopes.body.error).toBe("invalid_scope");
		policyReturnEmptyScopes = false;

		// 3. Omitting scope when allowedScopes is configured stamps allowedScopes on the ID-JAG,
		// so Hop 2 cannot escalate to chat.admin; also verify requestedResources vs resolvedResources
		// and extraClaims reserved-claim stripping.
		const omittedScope = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: "id-tok",
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			idpAuth,
		);
		expect(omittedScope.status).toBe(200);
		expect(capturedRequestedResources).toEqual([]);
		expect(capturedResolvedResources).toEqual([resourceIdentifier]);
		const issuedClaims = decodeJwt(
			String(omittedScope.body.access_token),
		) as XaaIdJagClaims;
		expect(issuedClaims.scope).toBe("chat.read");
		expect(issuedClaims.custom_claim).toBe("kept");
		expect(issuedClaims.cnf).toBeUndefined();
		expect(issuedClaims.aud_tenant).toBeUndefined();

		const escalateAtRs = await postToken(
			resourceAs.customFetchImpl,
			`${resourceAsBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: String(omittedScope.body.access_token),
				scope: "chat.admin",
			},
			rsAuth,
		);
		expect(escalateAtRs.status).toBe(400);
		expect(escalateAtRs.body.error).toBe("invalid_scope");

		// 4. Redemption of an external ID-JAG with explicitly empty `scope: ""` must NOT fall back to body.scope
		const now = Math.floor(Date.now() / 1000);
		const emptyScopeJag = await new SignJWT({
			iss: idpBaseUrl,
			sub: "user-1",
			aud: resourceAsBaseUrl,
			client_id: rsClient.clientId,
			jti: "jti-empty-scope",
			iat: now,
			exp: now + 120,
			resource: resourceIdentifier,
			scope: "",
			email: rsUser.email,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: "idp-scope-1",
				typ: XAA_ID_JAG_JWT_TYP,
			})
			.sign(idpKeyPair.privateKey);

		const emptyScopeRedeem = await postToken(
			resourceAs.customFetchImpl,
			`${resourceAsBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: emptyScopeJag,
				scope: "chat.admin",
			},
			rsAuth,
		);
		expect(emptyScopeRedeem.status).toBe(400);
		expect(emptyScopeRedeem.body.error).toBe("invalid_scope");
	});

	it("enforces atomic single-use ID-JAG replay protection across concurrent independent workers", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-race-1",
			alg: "RS256",
			use: "sig",
		};

		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "chat.read"],
				}),
				xaa({
					resourceServer: {
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: { keys: [idpPublicJwk] },
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { user, headers: rsHeaders } = await resourceAs.signInWithTestUser();
		const rsClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
				scopes: ["chat.read"],
				resources: [resourceIdentifier],
			},
		);
		const rsCtx = await resourceAs.auth.$context;

		// Build a second independent Better Auth instance sharing the exact same database
		// (simulating two separate worker processes with zero shared in-memory state).
		const sharedDatabase = (rsCtx.options as BetterAuthOptions).database;
		const worker2 = await getTestInstance(
			{
				baseURL: resourceAsBaseUrl,
				database: sharedDatabase,
				advanced: { useSecureCookies: false },
				plugins: [
					jwt({ jwt: { issuer: resourceAsBaseUrl } }),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [resourceIdentifier],
						enforcePerClientResources: false,
						scopes: ["openid", "chat.read"],
					}),
					xaa({
						resourceServer: {
							trustedIssuers: [
								{
									issuer: idpBaseUrl,
									jwks: { keys: [idpPublicJwk] },
									algorithms: ["RS256"],
									matchUserByEmail: true,
								},
							],
						},
					}),
				],
			},
			{ disableTestUser: true },
		);

		const now = Math.floor(Date.now() / 1000);
		const singleUseJag = await new SignJWT({
			iss: idpBaseUrl,
			sub: "race-user",
			aud: resourceAsBaseUrl,
			client_id: rsClient.clientId,
			jti: "jti-cross-worker-race",
			iat: now,
			exp: now + 120,
			resource: resourceIdentifier,
			scope: "chat.read",
			email: user.email,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: "idp-race-1",
				typ: XAA_ID_JAG_JWT_TYP,
			})
			.sign(idpKeyPair.privateKey);

		const tokenUrl = `${resourceAsBaseUrl}/api/auth/oauth2/token`;
		const authHeaders = {
			authorization: basicAuthHeader(rsClient.clientId, rsClient.clientSecret),
		};

		const [res1, res2] = await Promise.all([
			postToken(
				resourceAs.customFetchImpl,
				tokenUrl,
				{ grant_type: XAA_JWT_BEARER_GRANT_TYPE, assertion: singleUseJag },
				authHeaders,
			),
			postToken(
				worker2.customFetchImpl,
				tokenUrl,
				{ grant_type: XAA_JWT_BEARER_GRANT_TYPE, assertion: singleUseJag },
				authHeaders,
			),
		]);

		const statuses = [res1.status, res2.status].sort((a, b) => a - b);
		expect(statuses).toEqual([200, 400]);
		const failed = res1.status === 400 ? res1 : res2;
		expect(failed.body.error).toBe("invalid_grant");
	});

	it("enforces session expiry and mTLS certificate binding on refresh token subject exchanges", async () => {
		let presentedCert: string | undefined;
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: { issuer: idpBaseUrl },
					jwks: { keyPairConfig: { alg: "RS256" } },
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email", "offline_access"],
				}),
				xaa({
					idp: {
						allowRefreshTokenSubject: true,
						signingAlgorithm: "RS256",
						getClientCertificateThumbprint: () => presentedCert,
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
					},
				}),
			],
		});

		const { user, headers: idpHeaders } = await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: [
				"authorization_code",
				"refresh_token",
				XAA_TOKEN_EXCHANGE_GRANT_TYPE,
			],
		});
		const ctx = await idp.auth.$context;
		const hash = async (raw: string) =>
			base64url.encode(
				new Uint8Array(
					await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
				),
			);

		// Create an expired session
		const expiredSession = await ctx.adapter.create<{ id: string }>({
			model: "session",
			data: {
				userId: user.id,
				token: "expired-session-tok",
				expiresAt: new Date(Date.now() - 60_000),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		// 1. Session-bound refresh token (no offline_access) bound to expired session -> MUST fail
		const sessionBoundRaw = "rt-session-bound-expired";
		await ctx.adapter.create({
			model: "oauthRefreshToken",
			data: {
				token: await hash(sessionBoundRaw),
				clientId: idpClient.clientId,
				userId: user.id,
				sessionId: expiredSession.id,
				scopes: ["openid", "email"],
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});

		const authHeaders = {
			authorization: basicAuthHeader(
				idpClient.clientId,
				idpClient.clientSecret,
			),
		};
		const tokenUrl = `${idpBaseUrl}/api/auth/oauth2/token`;

		const expiredSessionRes = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: sessionBoundRaw,
				subject_token_type: XAA_REFRESH_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(expiredSessionRes.status).toBe(400);
		expect(expiredSessionRes.body.error).toBe("invalid_request");

		// 2. offline_access refresh token bound to expired session -> MUST still succeed
		const offlineRaw = "rt-offline-expired-session";
		await ctx.adapter.create({
			model: "oauthRefreshToken",
			data: {
				token: await hash(offlineRaw),
				clientId: idpClient.clientId,
				userId: user.id,
				sessionId: expiredSession.id,
				scopes: ["openid", "email", "offline_access"],
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});

		const offlineRes = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: offlineRaw,
				subject_token_type: XAA_REFRESH_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(offlineRes.status).toBe(200);

		// 3. mTLS-bound refresh token -> rejected without matching cert, accepted with matching cert
		const mtlsRaw = "rt-mtls-bound";
		await ctx.adapter.create({
			model: "oauthRefreshToken",
			data: {
				token: await hash(mtlsRaw),
				clientId: idpClient.clientId,
				userId: user.id,
				scopes: ["openid", "email", "offline_access"],
				confirmation: { "x5t#S256": "bound-cert-thumbprint" },
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000),
			},
		});

		presentedCert = undefined;
		const noCertRes = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: mtlsRaw,
				subject_token_type: XAA_REFRESH_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(noCertRes.status).toBe(400);
		expect(noCertRes.body.error).toBe("invalid_request");

		presentedCert = "bound-cert-thumbprint";
		const matchingCertRes = await postToken(
			idp.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				resource: resourceIdentifier,
				scope: "chat.read",
				subject_token: mtlsRaw,
				subject_token_type: XAA_REFRESH_TOKEN_TYPE,
			},
			authHeaders,
		);
		expect(matchingCertRes.status).toBe(200);
	});

	it("enforces audTenant presence, dpopBoundAccessTokens vs mTLS, RAR subsetting, RFC 8707 URIs, and strict ID-token validation", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-strict-1",
			alg: "RS256",
			use: "sig",
		};
		const dpopKeyPair = await generateKeyPair("ES256");
		const dpopPublicJwk = await exportJWK(dpopKeyPair.publicKey);
		const dpopJkt = await calculateJwkThumbprint(dpopPublicJwk);

		// IdP with local ID token verification
		const idp = await getTestInstance({
			baseURL: idpBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({
					jwt: { issuer: idpBaseUrl },
					jwks: {
						disablePrivateKeyEncryption: true,
						keyPairConfig: { alg: "RS256" },
					},
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "email"],
				}),
				xaa({
					idp: {
						signingAlgorithm: "RS256",
						audiences: [
							{
								audience: resourceAsBaseUrl,
								resources: [resourceIdentifier],
								allowedScopes: ["chat.read"],
							},
						],
					},
				}),
			],
		});
		const { user: idpUser, headers: idpHeaders } =
			await idp.signInWithTestUser();
		const idpClient = await registerConfidentialClient(idp.auth, idpHeaders, {
			grantTypes: ["authorization_code", XAA_TOKEN_EXCHANGE_GRANT_TYPE],
		});
		const { signJWT } = await import("better-auth/plugins");
		const idpCtx = await idp.auth.$context;
		const jwtPlugin = idpCtx.getPlugin("jwt");

		// Non-ID-token arbitrary explicit typ (`custom+jwt`) must be rejected
		const customTypToken = await signJWT(
			{ context: idpCtx } as Parameters<typeof signJWT>[0],
			{
				options: jwtPlugin?.options ?? {},
				header: { typ: "custom+jwt" },
				signingAlgorithm: "RS256",
				payload: {
					iss: idpBaseUrl,
					sub: idpUser.id,
					aud: idpClient.clientId,
					iat: Math.floor(Date.now() / 1000),
					exp: Math.floor(Date.now() / 1000) + 300,
				},
			},
		);
		const customTypRes = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: customTypToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			{
				authorization: basicAuthHeader(
					idpClient.clientId,
					idpClient.clientSecret,
				),
			},
		);
		expect(customTypRes.status).toBe(400);
		expect(customTypRes.body.error).toBe("invalid_request");

		// ID token missing `exp` must be rejected — sign directly with the stored
		// JWKS private key so `signJWT` does not inject a default `exp`.
		const { importJWK } = await import("jose");
		const storedKey = await idpCtx.adapter.findOne<{
			id: string;
			privateKey: string;
		}>({
			model: "jwks",
			where: [],
		});
		const privateJwk = JSON.parse(storedKey!.privateKey) as JWK;
		const signingKey = await importJWK(privateJwk, "RS256");
		const noExpToken = await new SignJWT({
			iss: idpBaseUrl,
			sub: idpUser.id,
			aud: idpClient.clientId,
			iat: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({ alg: "RS256", kid: storedKey!.id })
			.sign(signingKey);
		const noExpRes = await postToken(
			idp.customFetchImpl,
			`${idpBaseUrl}/api/auth/oauth2/token`,
			{
				grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
				requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
				audience: resourceAsBaseUrl,
				subject_token: noExpToken,
				subject_token_type: XAA_ID_TOKEN_TYPE,
			},
			{
				authorization: basicAuthHeader(
					idpClient.clientId,
					idpClient.clientSecret,
				),
			},
		);
		expect(noExpRes.status).toBe(400);
		expect(noExpRes.body.error).toBe("invalid_request");

		// Resource AS checking audTenant, dpopBoundAccessTokens vs mTLS, RAR subsetting, RFC 8707 URIs
		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "chat.read"],
				}),
				xaa({
					resourceServer: {
						getClientCertificateThumbprint: () => "client-mtls-cert",
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								jwks: { keys: [idpPublicJwk] },
								algorithms: ["RS256"],
								audTenant: "required-tenant",
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});

		const { user: rsUser, headers: rsHeaders } =
			await resourceAs.signInWithTestUser();
		const dpopClient = await registerConfidentialClient(
			resourceAs.auth,
			rsHeaders,
			{
				grantTypes: [XAA_JWT_BEARER_GRANT_TYPE, XAA_JWT_DPOP_GRANT_TYPE],
				scopes: ["chat.read"],
				resources: [resourceIdentifier],
			},
		);
		const rsCtx = await resourceAs.auth.$context;
		await rsCtx.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: dpopClient.clientId }],
			update: { dpopBoundAccessTokens: true },
		});

		const tokenUrl = `${resourceAsBaseUrl}/api/auth/oauth2/token`;
		const rsAuth = {
			authorization: basicAuthHeader(
				dpopClient.clientId,
				dpopClient.clientSecret,
			),
		};

		const signJag = async (extra: Record<string, unknown>) => {
			const now = Math.floor(Date.now() / 1000);
			return new SignJWT({
				iss: idpBaseUrl,
				sub: "sub-1",
				aud: resourceAsBaseUrl,
				client_id: dpopClient.clientId,
				jti: `jti-${Math.random().toString(36).slice(2)}`,
				iat: now,
				exp: now + 120,
				aud_tenant: "required-tenant",
				resource: resourceIdentifier,
				scope: "chat.read",
				email: rsUser.email,
				...extra,
			})
				.setProtectedHeader({
					alg: "RS256",
					kid: "idp-strict-1",
					typ: XAA_ID_JAG_JWT_TYP,
				})
				.sign(idpKeyPair.privateKey);
		};

		// 1. Missing aud_tenant when audTenant is configured -> invalid_grant
		const missingAudTenant = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({ aud_tenant: undefined }),
			},
			rsAuth,
		);
		expect(missingAudTenant.status).toBe(400);
		expect(missingAudTenant.body.error).toBe("invalid_grant");

		// 2. mTLS certificate MUST NOT bypass client.dpopBoundAccessTokens
		const mtlsBypass = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					cnf: { "x5t#S256": "client-mtls-cert" },
				}),
			},
			rsAuth,
		);
		expect(mtlsBypass.status).toBe(400);
		expect(mtlsBypass.body.error).toBe("invalid_dpop_proof");

		// 3. Invalid RFC 8707 resource URI (fragment) -> invalid_grant
		const fragmentResource = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_BEARER_GRANT_TYPE,
				assertion: await signJag({
					resource: `${resourceIdentifier}#frag`,
					cnf: { jkt: dpopJkt },
				}),
			},
			{
				...rsAuth,
				DPoP: await createDpopProof({
					privateKey: dpopKeyPair.privateKey,
					publicJwk: dpopPublicJwk,
					htm: "POST",
					htu: tokenUrl,
				}),
			},
		);
		expect(fragmentResource.status).toBe(400);
		expect(fragmentResource.body.error).toBe("invalid_grant");

		// 4. RAR authorization_details widening on redemption -> invalid_authorization_details; narrowing -> 200
		const rarJag = await signJag({
			cnf: { jkt: dpopJkt },
			authorization_details: [{ type: "mcp_tool", actions: ["read", "list"] }],
		});
		const rarWiden = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_DPOP_GRANT_TYPE,
				assertion: rarJag,
				authorization_details: JSON.stringify([
					{ type: "mcp_tool", actions: ["delete"] },
				]),
			},
			{
				...rsAuth,
				DPoP: await createDpopProof({
					privateKey: dpopKeyPair.privateKey,
					publicJwk: dpopPublicJwk,
					htm: "POST",
					htu: tokenUrl,
				}),
			},
		);
		expect(rarWiden.status).toBe(400);
		expect(rarWiden.body.error).toBe("invalid_authorization_details");

		const rarNarrow = await postToken(
			resourceAs.customFetchImpl,
			tokenUrl,
			{
				grant_type: XAA_JWT_DPOP_GRANT_TYPE,
				assertion: rarJag,
				authorization_details: JSON.stringify([
					{ type: "mcp_tool", actions: ["read"] },
				]),
			},
			{
				...rsAuth,
				DPoP: await createDpopProof({
					privateKey: dpopKeyPair.privateKey,
					publicJwk: dpopPublicJwk,
					htm: "POST",
					htu: tokenUrl,
				}),
			},
		);
		expect(rarNarrow.status).toBe(200);
		expect(rarNarrow.body.token_type).toBe("DPoP");
		expect(rarNarrow.body.authorization_details).toEqual([
			{ type: "mcp_tool", actions: ["read"] },
		]);
	});

	it("rejects mismatched metadata issuer, enforces streaming size cap, deduplicates concurrent fetches, and rate-limits forceRefresh", async () => {
		const idpKeyPair = await generateKeyPair("RS256");
		const idpPublicJwk = {
			...(await exportJWK(idpKeyPair.publicKey)),
			kid: "idp-jwks-1",
			alg: "RS256",
			use: "sig",
		};

		// 1. Mismatched metadata issuer -> returns null and ID-JAG exchange fails with invalid_grant
		const mismatchedFetch: XaaFetch = async () =>
			new Response(
				JSON.stringify({
					issuer: "https://evil-idp.example.com",
					jwks_uri: "https://idp.example.com/jwks",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		const resourceAs = await getTestInstance({
			baseURL: resourceAsBaseUrl,
			advanced: { useSecureCookies: false },
			plugins: [
				jwt({ jwt: { issuer: resourceAsBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resourceIdentifier],
					enforcePerClientResources: false,
					scopes: ["openid", "chat.read"],
				}),
				xaa({
					resourceServer: {
						fetch: mismatchedFetch,
						trustedIssuers: [
							{
								issuer: idpBaseUrl,
								algorithms: ["RS256"],
								matchUserByEmail: true,
							},
						],
					},
				}),
			],
		});
		const { user, headers } = await resourceAs.signInWithTestUser();
		const client = await registerConfidentialClient(resourceAs.auth, headers, {
			grantTypes: [XAA_JWT_BEARER_GRANT_TYPE],
			scopes: ["chat.read"],
			resources: [resourceIdentifier],
		});
		const now = Math.floor(Date.now() / 1000);
		const jag = await new SignJWT({
			iss: idpBaseUrl,
			sub: "user-1",
			aud: resourceAsBaseUrl,
			client_id: client.clientId,
			jti: "jti-mismatch-meta",
			iat: now,
			exp: now + 120,
			resource: resourceIdentifier,
			scope: "chat.read",
			email: user.email,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: "idp-jwks-1",
				typ: XAA_ID_JAG_JWT_TYP,
			})
			.sign(idpKeyPair.privateKey);

		const mismatchRes = await postToken(
			resourceAs.customFetchImpl,
			`${resourceAsBaseUrl}/api/auth/oauth2/token`,
			{ grant_type: XAA_JWT_BEARER_GRANT_TYPE, assertion: jag },
			{
				authorization: basicAuthHeader(client.clientId, client.clientSecret),
			},
		);
		expect(mismatchRes.status).toBe(400);
		expect(mismatchRes.body.error).toBe("invalid_grant");

		// 2. Streaming byte limit cancels oversized stream before consuming all chunks
		let chunksPulled = 0;
		const oversizedFetch: XaaFetch = async () => {
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					chunksPulled++;
					if (chunksPulled > 20) {
						controller.close();
						return;
					}
					controller.enqueue(new Uint8Array(16 * 1024).fill(65));
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const oversizedResolver = createRemoteJwksResolver({
			fetch: oversizedFetch,
		});
		const oversizedResult = await oversizedResolver.getJwks(
			idpBaseUrl,
			`${idpBaseUrl}/jwks`,
		);
		expect(oversizedResult).toBeNull();
		// 64 KiB limit hit on the 5th 16 KiB chunk — stream cancelled well before 20 chunks
		expect(chunksPulled).toBeLessThan(10);

		// 3. Concurrent in-flight deduplication and forceRefresh cooldown
		let fetchCount = 0;
		const countingFetch: XaaFetch = async () => {
			fetchCount++;
			await new Promise((resolve) => setTimeout(resolve, 25));
			return new Response(JSON.stringify({ keys: [idpPublicJwk] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		const resolver = createRemoteJwksResolver({
			fetch: countingFetch,
			forceRefreshCooldownMs: 60_000,
		});
		// 3 concurrent calls share a single outbound request
		const [a, b, c] = await Promise.all([
			resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`),
			resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`),
			resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`),
		]);
		expect(a).not.toBeNull();
		expect(b).not.toBeNull();
		expect(c).not.toBeNull();
		expect(fetchCount).toBe(1);

		// First forceRefresh hits network (count -> 2); subsequent forceRefreshes within cooldown use cache
		await resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`, {
			forceRefresh: true,
		});
		expect(fetchCount).toBe(2);
		await resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`, {
			forceRefresh: true,
		});
		await resolver.getJwks(idpBaseUrl, `${idpBaseUrl}/jwks`, {
			forceRefresh: true,
		});
		expect(fetchCount).toBe(2);
	});
});
