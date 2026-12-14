import { createAuthClient } from "better-auth/client";
import { generateRandomString, makeSignature } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { APIError } from "better-call";
import { decodeJwt } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { SchemaClient, Scope } from "./types";
import type { OAuthClient } from "./types/oauth";

describe("pairwise subject identifiers", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "https://rp-a.example.com";
	const rpBaseUrl2 = "https://rp-b.example.com";
	const validResource = "https://myapi.example.com";

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({
				jwt: {
					issuer: authServerBaseUrl,
				},
			}),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "test-pairwise-secret-key-32chars!!",
				resources: [validResource],
				enforcePerClientResources: false,
				allowDynamicClientRegistration: true,
			}),
		],
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
			headers,
		},
	});

	let pairwiseClientA: OAuthClient | null;
	let pairwiseClientB: OAuthClient | null;
	let publicClient: OAuthClient | null;
	let sameHostClientA: OAuthClient | null;

	const redirectUriA = `${rpBaseUrl}/api/auth/callback/test-a`;
	const redirectUriB = `${rpBaseUrl2}/api/auth/callback/test-b`;
	const redirectUriSameHost = `${rpBaseUrl}/api/auth/callback/test-same`;
	const redirectUriPublic = `${rpBaseUrl}/api/auth/callback/test-public`;

	beforeAll(async () => {
		pairwiseClientA = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUriA],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
				subject_type: "pairwise",
			},
		});
		expect(pairwiseClientA?.client_id).toBeDefined();

		pairwiseClientB = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUriB],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
				subject_type: "pairwise",
			},
		});
		expect(pairwiseClientB?.client_id).toBeDefined();

		publicClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUriPublic],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
			},
		});
		expect(publicClient?.client_id).toBeDefined();

		sameHostClientA = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUriSameHost],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
				subject_type: "pairwise",
			},
		});
		expect(sameHostClientA?.client_id).toBeDefined();
	});

	async function getTokensForClient(
		oauthClient: OAuthClient,
		redirectUri: string,
		overrides?: {
			resource?: string;
		},
	) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "test-state",
			scopes: ["openid", "profile", "email", "offline_access"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const callbackUrl = new URL(callbackRedirectUrl);
		const code = callbackUrl.searchParams.get("code")!;

		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret!,
				redirectURI: redirectUri,
			},
			resource: overrides?.resource,
		});

		const tokens = await client.$fetch<{
			access_token?: string;
			id_token?: string;
			refresh_token?: string;
			expires_in?: number;
			token_type?: string;
			scope?: string;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});

		return tokens;
	}

	it("should produce different sub across pairwise clients (cross-RP unlinkability)", async () => {
		const tokensA = await getTokensForClient(pairwiseClientA!, redirectUriA);
		const tokensB = await getTokensForClient(pairwiseClientB!, redirectUriB);

		const idTokenA = decodeJwt(tokensA.data!.id_token!);
		const idTokenB = decodeJwt(tokensB.data!.id_token!);

		expect(idTokenA.sub).toBeDefined();
		expect(idTokenB.sub).toBeDefined();
		// Different sectors → different pairwise sub
		expect(idTokenA.sub).not.toBe(idTokenB.sub);
	});

	it("should produce same sub for same pairwise client (determinism)", async () => {
		const tokens1 = await getTokensForClient(pairwiseClientA!, redirectUriA);
		const tokens2 = await getTokensForClient(pairwiseClientA!, redirectUriA);

		const idToken1 = decodeJwt(tokens1.data!.id_token!);
		const idToken2 = decodeJwt(tokens2.data!.id_token!);

		expect(idToken1.sub).toBe(idToken2.sub);
	});

	it("should return user.id as sub for public client (fallback)", async () => {
		const publicTokens = await getTokensForClient(
			publicClient!,
			redirectUriPublic,
		);
		const pairwiseTokens = await getTokensForClient(
			pairwiseClientA!,
			redirectUriA,
		);

		const publicIdToken = decodeJwt(publicTokens.data!.id_token!);
		const pairwiseIdToken = decodeJwt(pairwiseTokens.data!.id_token!);

		expect(publicIdToken.sub).toBeDefined();
		// Public sub differs from pairwise sub for same user
		expect(publicIdToken.sub).not.toBe(pairwiseIdToken.sub);
	});

	it("should produce same pairwise sub for clients on same host (sector isolation)", async () => {
		const tokensA = await getTokensForClient(pairwiseClientA!, redirectUriA);
		const tokensSameHost = await getTokensForClient(
			sameHostClientA!,
			redirectUriSameHost,
		);

		const idTokenA = decodeJwt(tokensA.data!.id_token!);
		const idTokenSameHost = decodeJwt(tokensSameHost.data!.id_token!);

		// Same host (localhost) → same sector → same pairwise sub
		expect(idTokenA.sub).toBe(idTokenSameHost.sub);
	});

	it("should have consistent sub between id_token and userinfo", async () => {
		const tokens = await getTokensForClient(pairwiseClientA!, redirectUriA);
		const idToken = decodeJwt(tokens.data!.id_token!);

		const userinfo = await client.$fetch<{ sub?: string }>("/oauth2/userinfo", {
			method: "GET",
			headers: {
				authorization: `Bearer ${tokens.data!.access_token}`,
			},
		});

		expect(userinfo.data?.sub).toBe(idToken.sub);
	});

	it("should return pairwise sub in opaque access token introspection", async () => {
		const tokens = await getTokensForClient(pairwiseClientA!, redirectUriA);

		const introspection = await client.oauth2.introspect(
			{
				client_id: pairwiseClientA!.client_id,
				client_secret: pairwiseClientA!.client_secret,
				token: tokens.data!.access_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		const idToken = decodeJwt(tokens.data!.id_token!);
		expect(introspection.data?.active).toBe(true);
		expect(introspection.data?.sub).toBe(idToken.sub);
	});

	it("should preserve pairwise sub after token refresh", async () => {
		const tokens = await getTokensForClient(pairwiseClientA!, redirectUriA);
		const originalIdToken = decodeJwt(tokens.data!.id_token!);

		const refreshBody = new URLSearchParams({
			grant_type: "refresh_token",
			client_id: pairwiseClientA!.client_id,
			client_secret: pairwiseClientA!.client_secret!,
			refresh_token: tokens.data!.refresh_token!,
		});

		const refreshResponse = await client.$fetch<{
			access_token?: string;
			id_token?: string;
			refresh_token?: string;
		}>("/oauth2/token", {
			method: "POST",
			body: refreshBody,
			headers: {
				"content-type": "application/x-www-form-urlencoded",
			},
		});

		expect(refreshResponse.data?.id_token).toBeDefined();
		const refreshedIdToken = decodeJwt(refreshResponse.data!.id_token!);
		expect(refreshedIdToken.sub).toBe(originalIdToken.sub);
	});

	it("should keep user.id in JWT access token sub (not pairwise)", async () => {
		const tokens = await getTokensForClient(pairwiseClientA!, redirectUriA, {
			resource: validResource,
		});

		const accessToken = decodeJwt(tokens.data!.access_token!);
		const idToken = decodeJwt(tokens.data!.id_token!);

		// JWT access token uses real user.id for user lookup
		expect(accessToken.sub).toBeDefined();
		expect(accessToken.sub).not.toBe(idToken.sub);
	});
});

describe("pairwise DCR validation", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "https://rp.example.com";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/test`;

	it("should reject pairwise subject_type when pairwiseSecret not configured", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		await expect(
			auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					subject_type: "pairwise",
				},
			}),
		).rejects.toThrow(APIError);
	});

	it("should accept pairwise subject_type when pairwiseSecret is configured", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-secret-for-dcr-test-32chars!",
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				subject_type: "pairwise",
				skip_consent: true,
			},
		});

		expect(response?.client_id).toBeDefined();
		expect(response?.subject_type).toBe("pairwise");
	});

	it("should default to public when no subject_type specified", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-secret-for-dcr-test-32chars!",
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		expect(response?.client_id).toBeDefined();
		expect(response?.subject_type).toBeUndefined();
	});

	it("should reject pairwise client with redirect_uris on different hosts", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-secret-for-dcr-test-32chars!",
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		await expect(
			auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [
						"https://app-a.example.com/callback",
						"https://app-b.example.com/callback",
					],
					subject_type: "pairwise",
				},
			}),
		).rejects.toThrow(APIError);
	});

	it("should accept pairwise client with redirect_uris on the same host", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-secret-for-dcr-test-32chars!",
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [
					"https://app.example.com/callback-a",
					"https://app.example.com/callback-b",
				],
				subject_type: "pairwise",
				skip_consent: true,
			},
		});

		expect(response?.client_id).toBeDefined();
		expect(response?.subject_type).toBe("pairwise");
	});

	it("should round-trip subject_type through DCR", async () => {
		const { signInWithTestUser, customFetchImpl } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-secret-for-dcr-test-32chars!",
					allowDynamicClientRegistration: true,
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const dcrClient = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl,
			fetchOptions: {
				customFetchImpl,
				headers,
			},
		});

		const response = await dcrClient.$fetch<OAuthClient>("/oauth2/register", {
			method: "POST",
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				subject_type: "pairwise",
				token_endpoint_auth_method: "none",
			},
		});

		expect(response.data?.subject_type).toBe("pairwise");
	});
});

/**
 * A custom URI scheme is not bound to the host in its authority, so that host
 * cannot identify a pairwise sector.
 *
 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
 */
describe("pairwise with custom-scheme redirect URIs", async () => {
	const { auth, signInWithTestUser } = await getTestInstance({
		baseURL: "http://localhost:3000",
		plugins: [
			jwt(),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "test-pairwise-secret-key-32chars!!",
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const customSchemeRedirect = "app://rp.example.com/callback";

	const errorCode = (error: unknown) =>
		error instanceof APIError
			? (error.body as { error?: string } | undefined)?.error
			: undefined;

	it("rejects a pairwise client with a custom-scheme redirect URI that includes a host", async () => {
		const error = await auth.api
			.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [customSchemeRedirect],
					application_type: "native",
					token_endpoint_auth_method: "none",
					subject_type: "pairwise",
				},
			})
			.catch((e: unknown) => e);
		expect(errorCode(error)).toBe("invalid_client_metadata");
	});

	it("accepts the same client without pairwise", async () => {
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [customSchemeRedirect],
				application_type: "native",
				token_endpoint_auth_method: "none",
			},
		});
		expect(client.client_id).toEqual(expect.any(String));
	});

	it("rejects moving a pairwise client to a custom-scheme redirect URI with a host", async () => {
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: ["https://rp.example.com/callback"],
				subject_type: "pairwise",
			},
		});
		const error = await auth.api
			.adminUpdateOAuthClient({
				headers,
				body: {
					client_id: client.client_id,
					update: {
						application_type: "native",
						redirect_uris: [customSchemeRedirect],
					},
				},
			})
			.catch((e: unknown) => e);
		expect(errorCode(error)).toBe("invalid_client_metadata");
	});
});

describe("pairwise configuration validation", () => {
	it("should reject pairwiseSecret shorter than 32 characters", () => {
		expect(() =>
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "too-short",
			}),
		).toThrow("pairwiseSecret must be at least 32 characters");
	});

	it("should accept pairwiseSecret of 32+ characters", () => {
		expect(() =>
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "a-valid-secret-that-is-32-chars!",
			}),
		).not.toThrow();
	});
});

describe("pairwise metadata", async () => {
	const authServerBaseUrl = "http://localhost:3000";

	it("should include pairwise in subject_types_supported when secret configured", async () => {
		const { auth } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					pairwiseSecret: "test-pairwise-metadata-secret!!!",
				}),
			],
		});

		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.subject_types_supported).toEqual(["public", "pairwise"]);
	});

	it("should only include public when no pairwise secret", async () => {
		const { auth } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
				}),
			],
		});

		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.subject_types_supported).toEqual(["public"]);
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc9068#section-2.2
 * @see https://www.rfc-editor.org/rfc/rfc7662#section-2.2
 */
describe("pairwise client credentials introspection", async () => {
	const baseURL = "http://localhost:4127";
	const resource = "https://api.example.com";
	const { auth, signInWithTestUser } = await getTestInstance({
		baseURL,
		plugins: [
			jwt(),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "test-pairwise-secret-key-32chars!!",
				resources: [resource],
				enforcePerClientResources: false,
				scopes: ["read:posts"],
				clientPrivileges: () => true,
			}),
		],
	});

	it("keeps the client ID as the sub of a pairwise client's own token", async () => {
		const { headers } = await signInWithTestUser();
		const machine = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: ["https://machine.example.com/callback"],
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:posts"],
				subject_type: "pairwise",
			},
		});
		const { access_token: accessToken } = await auth.api.oauth2Token({
			body: {
				grant_type: "client_credentials",
				client_id: machine.client_id,
				client_secret: machine.client_secret,
				scope: "read:posts",
				resource,
			},
		});
		expect(decodeJwt(accessToken).sub).toBe(machine.client_id);

		const introspection = await auth.api.oauth2Introspect({
			body: {
				token: accessToken,
				client_id: machine.client_id,
				client_secret: machine.client_secret,
			},
		});

		expect(introspection).toMatchObject({
			active: true,
			sub: machine.client_id,
			client_id: machine.client_id,
		});
	});

	it("introspects the token of a pairwise client registered without redirect URIs", async () => {
		const { headers } = await signInWithTestUser();
		const machine = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:posts"],
				subject_type: "pairwise",
			},
		});
		const { access_token: accessToken } = await auth.api.oauth2Token({
			body: {
				grant_type: "client_credentials",
				client_id: machine.client_id,
				client_secret: machine.client_secret,
				scope: "read:posts",
				resource,
			},
		});

		const response = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/introspect`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token: accessToken,
					client_id: machine.client_id,
					client_secret: machine.client_secret!,
				}),
			}),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			active: true,
			sub: machine.client_id,
			client_id: machine.client_id,
		});
	});
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
 */
describe("pairwise sector host validation", async () => {
	const baseURL = "http://localhost:4128";
	const pairwiseSecret = "test-pairwise-secret-key-32chars!!";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL,
		plugins: [
			jwt(),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret,
				allowDynamicClientRegistration: true,
				clientPrivileges: () => true,
			}),
		],
	});
	const { headers, user } = await signInWithTestUser();
	const dcrClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL,
		fetchOptions: { customFetchImpl, headers },
	});

	it.each([
		[
			"empty host (authority-free private-use URI)",
			"com.example.app:/callback",
		],
		["localhost", "http://localhost:3000/callback"],
		["IPv4 loopback", "http://127.0.0.1:8080/callback"],
		["IPv6 loopback", "http://[::1]:8080/callback"],
	])(
		"rejects pairwise registration when redirect_uri has %s",
		async (_label, badRedirectUri) => {
			const dcrRes = await dcrClient.$fetch<OAuthClient>("/oauth2/register", {
				method: "POST",
				body: {
					redirect_uris: [badRedirectUri],
					application_type: "native",
					subject_type: "pairwise",
					token_endpoint_auth_method: "none",
				},
			});
			expect(dcrRes.error?.status).toBe(400);
			expect(dcrRes.error).toMatchObject({ error: "invalid_client_metadata" });

			await expect(
				auth.api.adminCreateOAuthClient({
					headers,
					body: {
						redirect_uris: [badRedirectUri],
						application_type: "native",
						subject_type: "pairwise",
					},
				}),
			).rejects.toMatchObject({
				statusCode: 400,
				body: expect.objectContaining({
					error: "invalid_client_metadata",
					error_description: expect.stringContaining("non-loopback host"),
				}),
			});
		},
	);

	it("rejects updating a pairwise client to a loopback or empty-host redirect URI", async () => {
		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: ["https://rp.example.com/callback"],
				application_type: "native",
				subject_type: "pairwise",
			},
		});

		await expect(
			auth.api.updateOAuthClient({
				headers,
				body: {
					client_id: created.client_id,
					update: {
						redirect_uris: ["http://127.0.0.1:8080/callback"],
					},
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: expect.objectContaining({
				error: "invalid_client_metadata",
				error_description: expect.stringContaining("non-loopback host"),
			}),
		});

		await expect(
			auth.api.updateOAuthClient({
				headers,
				body: {
					client_id: created.client_id,
					update: {
						redirect_uris: ["com.example.app:/callback"],
					},
				},
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: expect.objectContaining({
				error: "invalid_client_metadata",
				error_description: expect.stringContaining("non-loopback host"),
			}),
		});
	});

	it("allows unrelated updates on a legacy loopback pairwise client without rotating its subject", async () => {
		const { adapter } = await auth.$context;
		const legacyClientId = `legacy-loopback-${generateRandomString(8)}`;
		await adapter.create({
			model: "oauthClient",
			data: {
				clientId: legacyClientId,
				userId: user.id,
				redirectUris: ["http://localhost:5000/callback"],
				applicationType: "native",
				tokenEndpointAuthMethod: "none",
				grantTypes: ["authorization_code"],
				responseTypes: ["code"],
				subjectType: "pairwise",
				skipConsent: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const partialUpdated = await auth.api.updateOAuthClient({
			headers,
			body: {
				client_id: legacyClientId,
				update: { client_name: "Renamed Legacy Client" },
			},
		});
		expect(partialUpdated.client_name).toBe("Renamed Legacy Client");

		const fullUpdated = await auth.api.updateOAuthClient({
			headers,
			body: {
				client_id: legacyClientId,
				update: {
					client_name: "Renamed Legacy Client Again",
					redirect_uris: ["http://localhost:5000/callback"],
				},
			},
		});
		expect(fullUpdated.client_name).toBe("Renamed Legacy Client Again");

		const stored = await adapter.findOne<SchemaClient<Scope[]>>({
			model: "oauthClient",
			where: [{ field: "clientId", value: legacyClientId }],
		});
		expect(stored).not.toBeNull();
		if (!stored) {
			throw new Error("expected stored oauthClient row");
		}
		expect(stored.redirectUris).toEqual(["http://localhost:5000/callback"]);
		expect(stored.subjectType).toBe("pairwise");

		const { resolveSubjectIdentifier } = await import("./utils");
		const sub = await resolveSubjectIdentifier(user.id, stored, {
			loginPage: "/login",
			consentPage: "/consent",
			pairwiseSecret,
		});
		expect(sub).toBe(
			await makeSignature(`localhost:5000.${user.id}`, pairwiseSecret),
		);
	});

	it("reports a missing sector before issuing an OpenID code to a legacy client", async () => {
		const { adapter } = await auth.$context;
		const clientId = generateRandomString(20);
		const redirect = "com.example.app:/callback";
		await adapter.create({
			model: "oauthClient",
			data: {
				clientId,
				userId: user.id,
				redirectUris: [redirect],
				applicationType: "native",
				tokenEndpointAuthMethod: "none",
				grantTypes: ["authorization_code"],
				responseTypes: ["code"],
				subjectType: "pairwise",
				skipConsent: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const authorize = async (scope: string) => {
			const query = new URLSearchParams({
				client_id: clientId,
				response_type: "code",
				redirect_uri: redirect,
				scope,
				state: "state-1",
				code_challenge: "a".repeat(43),
				code_challenge_method: "S256",
			});
			const response = await auth.handler(
				new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
					headers,
				}),
			);
			return new URL(response.headers.get("location")!);
		};

		const callback = await authorize("openid");
		expect(callback.href.split("?")[0]).toBe(redirect);
		expect(callback.searchParams.get("error")).toBe("invalid_request");
		expect(callback.searchParams.get("error_description")).toContain(
			"first registered redirect URI",
		);
		expect(callback.searchParams.get("state")).toBe("state-1");
		expect(callback.searchParams.get("iss")).toBe(`${baseURL}/api/auth`);
		expect(callback.searchParams.has("code")).toBe(false);

		const oauthOnly = await authorize("profile");
		expect(oauthOnly.searchParams.get("code")).toBeTruthy();
	});

	it("keeps the redirect port in the subject without URL.canParse", async () => {
		const { resolveSubjectIdentifier } = await import("./utils");
		const descriptor = Object.getOwnPropertyDescriptor(URL, "canParse");
		try {
			Reflect.deleteProperty(URL, "canParse");
			const sub = await resolveSubjectIdentifier(
				user.id,
				{
					clientId: "legacy-host",
					redirectUris: ["https://rp.example.com:8443/callback"],
					subjectType: "pairwise",
				},
				{ loginPage: "/login", consentPage: "/consent", pairwiseSecret },
			);
			expect(sub).toBe(
				await makeSignature(`rp.example.com:8443.${user.id}`, pairwiseSecret),
			);
		} finally {
			if (descriptor) Object.defineProperty(URL, "canParse", descriptor);
		}
	});

	it("returns an OAuth client error if a stored redirect has no host at subject resolution", async () => {
		const { resolveSubjectIdentifier } = await import("./utils");
		await expect(
			resolveSubjectIdentifier(
				user.id,
				{
					clientId: "legacy-empty-host",
					redirectUris: ["com.example.app:/callback"],
					subjectType: "pairwise",
				},
				{ loginPage: "/login", consentPage: "/consent", pairwiseSecret },
			),
		).rejects.toMatchObject({
			statusCode: 400,
			body: {
				error: "invalid_request",
				error_description: expect.stringContaining(
					"first registered redirect URI",
				),
			},
		});
	});

	async function authorizeCode(
		clientId: string,
		redirectUri: string,
		scopes: string[],
		clientSecret?: string,
	) {
		const verifier = generateRandomString(43);
		const url = await createAuthorizationURL({
			id: "test",
			options: { clientId, clientSecret, redirectURI: redirectUri },
			redirectURI: "",
			authorizationEndpoint: `${baseURL}/api/auth/oauth2/authorize`,
			state: "state-1",
			scopes,
			codeVerifier: verifier,
		});
		const response = await auth.handler(
			new Request(url.toString(), { headers }),
		);
		return {
			location: new URL(response.headers.get("location")!),
			verifier,
		};
	}

	async function exchangeCode(
		clientId: string,
		redirectUri: string,
		code: string,
		verifier: string,
		clientSecret?: string,
	) {
		const req = await authorizationCodeRequest({
			code,
			codeVerifier: verifier,
			redirectURI: redirectUri,
			options: { clientId, clientSecret, redirectURI: redirectUri },
		});
		return auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/token`, {
				method: "POST",
				headers: req.headers,
				body: req.body,
			}),
		);
	}

	async function createConfidentialLegacyHostlessClient(
		initialRedirect: string,
		hostlessRedirect = "com.example.app:/callback",
	) {
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [initialRedirect],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code", "refresh_token"],
				scope: "openid profile offline_access",
				skip_consent: true,
				subject_type: "pairwise",
			},
		});
		return {
			client,
			downgradeRedirect: async () => {
				const { adapter } = await auth.$context;
				await adapter.update({
					model: "oauthClient",
					where: [{ field: "clientId", value: client.client_id }],
					update: { redirectUris: [hostlessRedirect] },
				});
			},
		};
	}

	it("allows non-openid authorization and token issuance for hostless pairwise clients while failing introspection", async () => {
		const hostlessRedirect = "com.example.app:/callback";
		const { client, downgradeRedirect } =
			await createConfidentialLegacyHostlessClient(
				"https://placeholder.example.com/callback",
				hostlessRedirect,
			);
		await downgradeRedirect();

		const { location, verifier } = await authorizeCode(
			client.client_id,
			hostlessRedirect,
			["profile", "offline_access"],
			client.client_secret,
		);
		const code = location.searchParams.get("code");
		expect(code).toBeTruthy();

		const tokenRes = await exchangeCode(
			client.client_id,
			hostlessRedirect,
			code!,
			verifier,
			client.client_secret,
		);
		expect(tokenRes.status).toBe(200);
		const tokens = (await tokenRes.json()) as {
			access_token: string;
			refresh_token: string;
			id_token?: string;
		};
		expect(tokens.access_token).toBeTruthy();
		expect(tokens.refresh_token).toBeTruthy();
		expect(tokens.id_token).toBeUndefined();

		for (const token of [tokens.access_token, tokens.refresh_token]) {
			const introspectRes = await auth.handler(
				new Request(`${baseURL}/api/auth/oauth2/introspect`, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						token,
						client_id: client.client_id,
						client_secret: client.client_secret!,
					}),
				}),
			);
			expect(introspectRes.status).toBe(400);
			expect(await introspectRes.json()).toMatchObject({
				error: "invalid_request",
				error_description: expect.stringContaining(
					"first registered redirect URI",
				),
			});
		}
	});

	it("rejects pre-upgrade OpenID token, userinfo, and refresh requests without revoking the refresh grant", async () => {
		const httpsRedirect = "https://rp-preupgrade.example.com/callback";
		const { client, downgradeRedirect } =
			await createConfidentialLegacyHostlessClient(httpsRedirect);

		const firstAuth = await authorizeCode(
			client.client_id,
			httpsRedirect,
			["openid", "profile", "offline_access"],
			client.client_secret,
		);
		const firstTokenRes = await exchangeCode(
			client.client_id,
			httpsRedirect,
			firstAuth.location.searchParams.get("code")!,
			firstAuth.verifier,
			client.client_secret,
		);
		expect(firstTokenRes.status).toBe(200);
		const preUpgradeTokens = (await firstTokenRes.json()) as {
			access_token: string;
			refresh_token: string;
		};

		const pendingAuth = await authorizeCode(
			client.client_id,
			httpsRedirect,
			["openid", "profile"],
			client.client_secret,
		);
		await downgradeRedirect();

		const codeExchangeRes = await exchangeCode(
			client.client_id,
			httpsRedirect,
			pendingAuth.location.searchParams.get("code")!,
			pendingAuth.verifier,
			client.client_secret,
		);
		expect(codeExchangeRes.status).toBe(400);
		expect(await codeExchangeRes.json()).toMatchObject({
			error: "invalid_request",
			error_description: expect.stringContaining(
				"first registered redirect URI",
			),
		});

		const userinfoRes = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/userinfo`, {
				headers: {
					authorization: `Bearer ${preUpgradeTokens.access_token}`,
				},
			}),
		);
		expect(userinfoRes.status).toBe(400);
		expect(await userinfoRes.json()).toMatchObject({
			error: "invalid_request",
			error_description: expect.stringContaining(
				"first registered redirect URI",
			),
		});

		const openidRefreshRes = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: client.client_id,
					client_secret: client.client_secret!,
					refresh_token: preUpgradeTokens.refresh_token,
				}),
			}),
		);
		expect(openidRefreshRes.status).toBe(400);
		expect(await openidRefreshRes.json()).toMatchObject({
			error: "invalid_request",
			error_description: expect.stringContaining(
				"first registered redirect URI",
			),
		});

		const narrowedRefreshRes = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: client.client_id,
					client_secret: client.client_secret!,
					refresh_token: preUpgradeTokens.refresh_token,
					scope: "profile offline_access",
				}),
			}),
		);
		expect(narrowedRefreshRes.status).toBe(200);
		const narrowedTokens = (await narrowedRefreshRes.json()) as {
			access_token?: string;
			id_token?: string;
		};
		expect(narrowedTokens.access_token).toBeTruthy();
		expect(narrowedTokens.id_token).toBeUndefined();
	});
});
