import { oauthProvider } from "@better-auth/oauth-provider";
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
		const routedFetch: XaaFetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith(idpBaseUrl)) {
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

		// 1. Missing client auth -> invalid_client
		const noAuth = await postToken(idp.customFetchImpl, tokenUrl, {
			grant_type: XAA_TOKEN_EXCHANGE_GRANT_TYPE,
			requested_token_type: XAA_ID_JAG_TOKEN_TYPE,
			audience: resourceAsBaseUrl,
			subject_token: validIdToken,
			subject_token_type: XAA_ID_TOKEN_TYPE,
		});
		expect(noAuth.body.error).toBe("invalid_request");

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
});
