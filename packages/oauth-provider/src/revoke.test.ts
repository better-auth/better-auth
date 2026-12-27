import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	deriveDpopJkt,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { JWK } from "jose";
import {
	CompactEncrypt,
	compactDecrypt,
	exportJWK,
	generateKeyPair,
	errors as joseErrors,
	SignJWT,
} from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";
import type { OAuthClient } from "./types/oauth";

type MakeRequired<T, K extends keyof T> = Omit<T, K> & Required<Pick<T, K>>;

describe("oauth revoke", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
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
				resources: [validResource],
				enforcePerClientResources: false,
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

	let oauthClient: OAuthClient | null;

	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const state = "123";

	async function createAuthUrl(
		overrides?: Partial<Parameters<typeof createAuthorizationURL>[0]>,
		targetClient: OAuthClient | null = oauthClient,
	) {
		if (!targetClient?.client_id || !targetClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: targetClient?.client_id,
				clientSecret: targetClient?.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid", "profile", "email", "offline_access"],
			codeVerifier,
			...overrides,
		});
		return {
			url,
			codeVerifier,
		};
	}

	async function validateAuthCode(
		overrides: MakeRequired<
			Partial<Parameters<typeof authorizationCodeRequest>[0]>,
			"code"
		>,
		targetClient: OAuthClient | null = oauthClient,
	) {
		if (!targetClient?.client_id || !targetClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { body, headers } = await authorizationCodeRequest({
			...overrides,
			redirectURI: redirectUri,
			options: {
				clientId: targetClient.client_id,
				clientSecret: targetClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<{
			access_token?: string;
			id_token?: string;
			refresh_token?: string;
			expires_in?: number;
			expires_at?: number;
			token_type?: string;
			scope?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body: body,
			headers: headers,
		});

		return tokens;
	}

	async function getTokens(
		overrides?: Partial<Parameters<typeof createAuthUrl>[0]>,
		resource?: string,
		targetClient: OAuthClient | null = oauthClient,
	) {
		const { url: authUrl, codeVerifier } = await createAuthUrl(
			overrides,
			targetClient,
		);
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const url = new URL(callbackRedirectUrl);
		return await validateAuthCode(
			{
				code: url.searchParams.get("code")!,
				codeVerifier,
				resource,
			},
			targetClient,
		);
	}

	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		oauthClient = response;
	});

	/**
	 * A 401 must carry a challenge, and a browser client must be able to read it.
	 * @see https://www.rfc-editor.org/rfc/rfc9110#section-15.5.2
	 */
	it("should fail unauthenticated request", async () => {
		const tokens = await getTokens();
		let responseHeaders: Headers | undefined;
		const revocation = await client.oauth2.revoke(
			{
				token: tokens.data?.access_token!,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				onError(context) {
					responseHeaders = context.response.headers;
				},
			},
		);
		expect(revocation.error?.status).toBe(401);
		expect(responseHeaders?.get("WWW-Authenticate")).toBe(
			'Basic realm="oauth"',
		);
		expect(responseHeaders?.get("Access-Control-Expose-Headers")).toBe(
			"WWW-Authenticate",
		);
	});

	it("reports unsupported_token_type for a jwt access_token with token_type_hint access_token", async () => {
		const tokens = await getTokens(undefined, validResource);
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);
		expect(revocation.error).toMatchObject({
			error: "unsupported_token_type",
		});
	});

	it("should pass verification with token_type_hint access_token and sent opaque access_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	it("should fail with token_type_hint access_token and sent refresh_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.refresh_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);
	});

	it("should pass verification with token_type_hint refresh_token and sent refresh_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.refresh_token!,
				token_type_hint: "refresh_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	it("should fail verification with token_type_hint refresh_token and sent access_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token!,
				token_type_hint: "refresh_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);
	});

	it("reports unsupported_token_type for a jwt access_token without token_type_hint", async () => {
		const tokens = await getTokens(undefined, validResource);
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token!,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);
		expect(revocation.error).toMatchObject({
			error: "unsupported_token_type",
		});
	});

	it("should pass verification without token_type_hint and sent opaque access_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token!,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	it("should pass verification without token_type_hint and sent refresh_token", async () => {
		const tokens = await getTokens();
		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.refresh_token!,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12679
	 */
	it("does not invalidate presenting client's refresh family when revoking a foreign revoked token", async () => {
		const clientBResponse = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
			},
		});
		expect(clientBResponse?.client_id).toBeDefined();

		const tokensA = await getTokens();
		const tokensB = await getTokens(undefined, undefined, clientBResponse);

		const firstRefreshTokenA = tokensA.data?.refresh_token;
		const refreshTokenB = tokensB.data?.refresh_token;
		expect(firstRefreshTokenA).toBeDefined();
		expect(refreshTokenB).toBeDefined();

		// Client A rotates its refresh token, marking firstRefreshTokenA as revoked
		const refreshedA = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: firstRefreshTokenA!,
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(refreshedA.data?.refresh_token).toBeDefined();
		expect(refreshedA.data?.refresh_token).not.toBe(firstRefreshTokenA);

		// Client B attempts to revoke Client A's already-revoked refresh token
		const revocation = await client.oauth2.revoke(
			{
				client_id: clientBResponse?.client_id,
				client_secret: clientBResponse?.client_secret,
				token: firstRefreshTokenA!,
				token_type_hint: "refresh_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);
		expect(revocation.error).toMatchObject({
			error: "invalid_request",
			error_description: "refresh token revoked",
		});

		// Client B's own refresh token family must NOT have been invalidated
		const refreshedB = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: refreshTokenB!,
				client_id: clientBResponse?.client_id,
				client_secret: clientBResponse?.client_secret,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(refreshedB.data?.refresh_token).toBeDefined();
		expect(refreshedB.error).toBe(null);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
	 */
	it("invalidates the refresh family when the owning client presents its own revoked token", async () => {
		const tokens = await getTokens();
		const firstRefreshToken = tokens.data?.refresh_token;
		expect(firstRefreshToken).toBeDefined();

		const refreshed = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: firstRefreshToken!,
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		const currentRefreshToken = refreshed.data?.refresh_token;
		expect(currentRefreshToken).toBeDefined();

		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: firstRefreshToken!,
				token_type_hint: "refresh_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.error?.status).toBe(400);

		const reused = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: currentRefreshToken!,
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(reused.error?.status).toBe(400);
	});
});

describe("oauth revoke - config", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const scopes = [
		"openid",
		"email",
		"profile",
		"offline_access",
		"read:profile",
	];

	async function createTestInstance(opts?: {
		oauthProviderConfig?: Omit<
			OAuthOptions<Scope[]>,
			"loginPage" | "consentPage"
		>;
	}) {
		const clientCredentialsScopes = (
			opts?.oauthProviderConfig?.scopes ?? scopes
		).filter(
			(scope) =>
				!["openid", "profile", "email", "offline_access"].includes(scope),
		);
		const { auth, customFetchImpl, signInWithTestUser } = await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [validResource],
						enforcePerClientResources: false,
						scopes,
						clientPrivileges: ({ action }) =>
							action === "create" ||
							action === "configure-client-credentials-scopes",
						...opts?.oauthProviderConfig,
					}),
					...(opts?.oauthProviderConfig?.disableJwtPlugin
						? []
						: [
								jwt({
									jwt: {
										issuer: authServerBaseUrl,
									},
								}),
							]),
				],
			},
		);
		const { headers } = await signInWithTestUser();
		const client = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl,
			fetchOptions: {
				customFetchImpl,
				headers,
			},
		});

		const registeredClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				client_credentials_scopes: clientCredentialsScopes,
			},
		});

		return {
			client,
			oauthClient: registeredClient,
		};
	}

	async function createAuthUrl(
		oauthClient: OAuthClient,
		overrides?: Partial<Parameters<typeof createAuthorizationURL>[0]>,
	) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient?.client_id,
				clientSecret: oauthClient?.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "profile", "email", "offline_access"],
			codeVerifier,
			...overrides,
		});
		return {
			url,
			codeVerifier,
		};
	}

	it("should pass with the correct opaqueAccessTokenPrefix", async () => {
		const prefix = "hello_";
		const testScopes = ["read:profile"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					opaqueAccessToken: prefix,
				},
				scopes: testScopes,
			},
		});
		const tokens = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				scope: testScopes.join(" "),
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(tokens.data?.access_token?.startsWith(prefix)).toBeTruthy();

		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: tokens.data?.access_token ?? "",
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	it("should pass with the correct refreshTokenPrefix", async () => {
		const refreshTokenPrefix = "hello_rt_";
		const testScopes = ["openid", "offline_access"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					refreshToken: refreshTokenPrefix,
				},
				scopes: testScopes,
			},
		});
		if (!oauthClient) expect.unreachable();

		const { url: authUrl, codeVerifier } = await createAuthUrl(oauthClient, {
			scopes: testScopes,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const url = new URL(callbackRedirectUrl);
		const tokens = await client.oauth2.token(
			{
				grant_type: "authorization_code",
				code: url.searchParams.get("code") ?? undefined,
				code_verifier: codeVerifier,
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				scope: testScopes.join(" "),
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		if ("refresh_token" in (tokens.data ?? {})) {
			expect(
				(tokens.data as { refresh_token?: string }).refresh_token?.startsWith(
					refreshTokenPrefix,
				),
			).toBeTruthy();
		} else {
			expect.unreachable();
		}

		const revocation = await client.oauth2.revoke(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				// @ts-expect-error refresh token sent
				token: tokens.data?.refresh_token,
				token_type_hint: "refresh_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(revocation.data).toBe(null);
		expect(revocation.error).toBe(null);
	});

	/**
	 * A `formatRefreshToken` built on JWE rejects any value that is not a
	 * compact JWE with a jose error. That rejection means the value is not a
	 * refresh token, so revocation answers as it does for any unknown token
	 * instead of failing with a server error.
	 * @see https://datatracker.ietf.org/doc/html/rfc7009#section-2.2
	 */
	describe("formatRefreshToken rejects a value it cannot decode", async () => {
		const key = new Uint8Array(32).fill(7);
		const testScopes = ["openid", "offline_access"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				scopes: testScopes,
				formatRefreshToken: {
					encrypt: async (token, sessionId) =>
						new CompactEncrypt(
							new TextEncoder().encode(JSON.stringify({ token, sessionId })),
						)
							.setProtectedHeader({ alg: "A256KW", enc: "A256GCM" })
							.encrypt(key),
					decrypt: async (token) => {
						const { plaintext } = await compactDecrypt(token, key);
						return JSON.parse(new TextDecoder().decode(plaintext));
					},
				},
			},
		});
		if (!oauthClient) expect.unreachable();

		const formHeaders = {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		};

		async function getTokens() {
			const { url: authUrl, codeVerifier } = await createAuthUrl(oauthClient!, {
				scopes: testScopes,
			});
			let callbackRedirectUrl = "";
			await client.$fetch(authUrl.toString(), {
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			const url = new URL(callbackRedirectUrl);
			const tokens = await client.oauth2.token(
				{
					grant_type: "authorization_code",
					code: url.searchParams.get("code") ?? undefined,
					code_verifier: codeVerifier,
					client_id: oauthClient?.client_id,
					client_secret: oauthClient?.client_secret,
					scope: testScopes.join(" "),
					redirect_uri: redirectUri,
				},
				{ headers: formHeaders },
			);
			return tokens.data as { access_token?: string; refresh_token?: string };
		}

		function revoke(
			token: string,
			token_type_hint?: "access_token" | "refresh_token",
		) {
			return client.oauth2.revoke(
				{
					client_id: oauthClient?.client_id,
					client_secret: oauthClient?.client_secret,
					token,
					token_type_hint,
				},
				{ headers: formHeaders },
			);
		}

		it.each([undefined, "refresh_token"] as const)(
			"answers an unknown token with token_type_hint %s as it does without a format",
			async (token_type_hint) => {
				const revocation = await revoke("bogus", token_type_hint);
				expect(revocation.error?.status).toBe(400);
			},
		);

		it("answers an access_token sent with token_type_hint refresh_token as a wrong hint", async () => {
			const tokens = await getTokens();
			const revocation = await revoke(tokens.access_token!, "refresh_token");
			expect(revocation.error?.status).toBe(400);
		});

		it("still revokes a valid refresh_token", async () => {
			const tokens = await getTokens();
			expect(tokens.refresh_token?.split(".")).toHaveLength(5);
			const revocation = await revoke(tokens.refresh_token!);
			expect(revocation.error).toBe(null);
		});
	});

	/**
	 * Only a value the format rejects is "not a refresh token". A failure of the
	 * decoder itself, such as an unreachable key service, is a server error.
	 */
	describe("formatRefreshToken fails for another reason", async () => {
		let failure: Error = new Error("key service unavailable");
		const testScopes = ["openid", "offline_access"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				scopes: testScopes,
				formatRefreshToken: {
					encrypt: (token) => `enc.${token}`,
					decrypt: () => {
						throw failure;
					},
				},
			},
		});

		it.each([
			[undefined, "a plain error"],
			["refresh_token", "a plain error"],
			[undefined, "a key set timeout"],
			["refresh_token", "a key set timeout"],
		] as const)(
			"returns a server error for token_type_hint %s and %s",
			async (token_type_hint, kind) => {
				failure =
					kind === "a key set timeout"
						? new joseErrors.JWKSTimeout()
						: new Error("key service unavailable");
				const revocation = await client.oauth2.revoke(
					{
						client_id: oauthClient?.client_id,
						client_secret: oauthClient?.client_secret,
						token: "bogus",
						token_type_hint,
					},
					{
						headers: {
							accept: "application/json",
							"content-type": "application/x-www-form-urlencoded",
						},
					},
				);
				expect(revocation.error?.status).toBe(500);
			},
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13624
	 */
	describe("DPoP proof verification on revocation", async () => {
		const tokenEndpoint = `${authServerBaseUrl}/api/auth/oauth2/token`;
		const revokeEndpointUrl = `${authServerBaseUrl}/api/auth/oauth2/revoke`;
		const formHeaders = {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		};

		async function createDpopKey() {
			const { privateKey, publicKey } = await generateKeyPair("ES256", {
				extractable: true,
			});
			const publicJwk = await exportJWK(publicKey);
			const jkt = await deriveDpopJkt(publicJwk);
			return { privateKey, publicJwk, jkt };
		}

		async function createDpopProof(params: {
			privateKey: CryptoKey;
			publicJwk: JWK;
			method: string;
			url: string;
			jti?: string;
		}) {
			return new SignJWT({
				htm: params.method,
				htu: params.url,
				jti: params.jti ?? generateRandomString(16),
			})
				.setProtectedHeader({
					typ: "dpop+jwt",
					alg: "ES256",
					jwk: params.publicJwk,
				})
				.setIssuedAt()
				.sign(params.privateKey);
		}

		async function setupDpopRevokeHarness(
			dpop?: OAuthOptions<Scope[]>["dpop"],
		) {
			const testScopes = ["openid", "offline_access"];
			const { auth, customFetchImpl, signInWithTestUser } =
				await getTestInstance({
					baseURL: authServerBaseUrl,
					plugins: [
						jwt({ jwt: { issuer: authServerBaseUrl } }),
						oauthProvider({
							loginPage: "/login",
							consentPage: "/consent",
							scopes: testScopes,
							dpop,
						}),
					],
				});
			const { headers: userHeaders } = await signInWithTestUser();
			const authClient = createAuthClient({
				plugins: [oauthProviderClient()],
				baseURL: authServerBaseUrl,
				fetchOptions: {
					customFetchImpl,
					headers: userHeaders,
				},
			});

			const dpopPublicClient = await auth.api.adminCreateOAuthClient({
				headers: userHeaders,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					token_endpoint_auth_method: "none",
					dpop_bound_access_tokens: true,
					skip_consent: true,
				},
			});
			const otherPublicClient = await auth.api.adminCreateOAuthClient({
				headers: userHeaders,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					token_endpoint_auth_method: "none",
					dpop_bound_access_tokens: true,
					skip_consent: true,
				},
			});
			const bearerPublicClient = await auth.api.adminCreateOAuthClient({
				headers: userHeaders,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					token_endpoint_auth_method: "none",
					skip_consent: true,
				},
			});

			async function issueGrant(params: {
				targetClient: OAuthClient;
				dpopKey?: Awaited<ReturnType<typeof createDpopKey>>;
			}) {
				const codeVerifier = generateRandomString(32);
				const authUrl = await createAuthorizationURL({
					id: providerId,
					options: {
						clientId: params.targetClient.client_id,
						clientSecret: "",
						redirectURI: redirectUri,
					},
					redirectURI: "",
					authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
					state: generateRandomString(12),
					scopes: testScopes,
					codeVerifier,
				});
				let location = "";
				await authClient.$fetch(authUrl.toString(), {
					onError(context) {
						location = context.response.headers.get("Location") || "";
					},
				});
				const code = new URL(location).searchParams.get("code")!;
				const headers: Record<string, string> = { ...formHeaders };
				if (params.dpopKey) {
					headers.DPoP = await createDpopProof({
						privateKey: params.dpopKey.privateKey,
						publicJwk: params.dpopKey.publicJwk,
						method: "POST",
						url: tokenEndpoint,
					});
				}
				const res = await authClient.oauth2.token(
					{
						grant_type: "authorization_code",
						code,
						code_verifier: codeVerifier,
						client_id: params.targetClient.client_id,
						redirect_uri: redirectUri,
					},
					{ headers },
				);
				expect(res.error).toBeNull();
				return res.data as {
					access_token: string;
					refresh_token: string;
					token_type: string;
				};
			}

			async function refreshGrant(params: {
				targetClient: OAuthClient;
				refreshToken: string;
				dpopKey?: Awaited<ReturnType<typeof createDpopKey>>;
			}) {
				const headers: Record<string, string> = { ...formHeaders };
				if (params.dpopKey) {
					headers.DPoP = await createDpopProof({
						privateKey: params.dpopKey.privateKey,
						publicJwk: params.dpopKey.publicJwk,
						method: "POST",
						url: tokenEndpoint,
					});
				}
				return authClient.oauth2.token(
					{
						grant_type: "refresh_token",
						refresh_token: params.refreshToken,
						client_id: params.targetClient.client_id,
					},
					{ headers },
				);
			}

			async function revokeToken(params: {
				targetClient: OAuthClient;
				token: string;
				tokenTypeHint?: "access_token" | "refresh_token";
				dpopProof?: string;
			}) {
				const headers: Record<string, string> = { ...formHeaders };
				if (params.dpopProof) {
					headers.DPoP = params.dpopProof;
				}
				return authClient.oauth2.revoke(
					{
						client_id: params.targetClient.client_id,
						token: params.token,
						token_type_hint: params.tokenTypeHint,
					},
					{ headers },
				);
			}

			return {
				auth,
				authClient,
				dpopPublicClient,
				otherPublicClient,
				bearerPublicClient,
				issueGrant,
				refreshGrant,
				revokeToken,
			};
		}

		it("requires a matching DPoP proof before invalidating the family for a rotated refresh token", async () => {
			const harness = await setupDpopRevokeHarness();
			const keyA = await createDpopKey();
			const keyB = await createDpopKey();

			const grantA1 = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyA,
			});
			const grantB1 = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyB,
			});

			// Rotate A once so grantA1.refresh_token is now revoked
			const grantA2 = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantA1.refresh_token,
				dpopKey: keyA,
			});
			expect(grantA2.error).toBeNull();
			const currentRefreshA = grantA2.data!.refresh_token!;

			// 1. Replaying rotated token without a DPoP proof is rejected and leaves A & B alive
			for (const hint of [undefined, "refresh_token"] as const) {
				const noProof = await harness.revokeToken({
					targetClient: harness.dpopPublicClient,
					token: grantA1.refresh_token,
					tokenTypeHint: hint,
				});
				expect(noProof.error?.status).toBe(400);
				expect(noProof.error).toMatchObject({ error: "invalid_dpop_proof" });
			}

			// 2. Replaying rotated token with a proof from another key (keyB) is rejected and leaves A & B alive
			const wrongKeyProof = await createDpopProof({
				privateKey: keyB.privateKey,
				publicJwk: keyB.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const wrongKeyRes = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantA1.refresh_token,
				tokenTypeHint: "refresh_token",
				dpopProof: wrongKeyProof,
			});
			expect(wrongKeyRes.error?.status).toBe(400);
			expect(wrongKeyRes.error).toMatchObject({ error: "invalid_dpop_proof" });

			// 3. Another client presenting A's rotated token does not leak invalid_dpop_proof
			const crossClient = await harness.revokeToken({
				targetClient: harness.otherPublicClient,
				token: grantA1.refresh_token,
				tokenTypeHint: "refresh_token",
			});
			expect(crossClient.error).not.toMatchObject({
				error: "invalid_dpop_proof",
			});

			// Both A and B still refresh cleanly with their current tokens and keys
			const grantA3 = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: currentRefreshA,
				dpopKey: keyA,
			});
			expect(grantA3.error).toBeNull();
			const grantB2 = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantB1.refresh_token,
				dpopKey: keyB,
			});
			expect(grantB2.error).toBeNull();

			// 4. Presenting A's rotated token with A's matching DPoP proof invalidates the family
			const validKeyAProof = await createDpopProof({
				privateKey: keyA.privateKey,
				publicJwk: keyA.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const validReplayRes = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantA1.refresh_token,
				tokenTypeHint: "refresh_token",
				dpopProof: validKeyAProof,
			});
			expect(validReplayRes.error?.status).toBe(400);
			expect(validReplayRes.error).toMatchObject({ error: "invalid_request" });

			// Family invalidation revoked both A's and B's current refresh tokens
			const afterA = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantA3.data!.refresh_token!,
				dpopKey: keyA,
			});
			expect(afterA.error).toMatchObject({ error: "invalid_grant" });
			const afterB = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantB2.data!.refresh_token!,
				dpopKey: keyB,
			});
			expect(afterB.error).toMatchObject({ error: "invalid_grant" });
		});

		it("still allows revoking active DPoP-bound tokens without a proof by default", async () => {
			const harness = await setupDpopRevokeHarness();
			const key = await createDpopKey();
			const grant1 = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: key,
			});
			const revokeAccess = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grant1.access_token,
				tokenTypeHint: "access_token",
			});
			expect(revokeAccess.error).toBeNull();

			const revokeRefresh = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grant1.refresh_token,
				tokenTypeHint: "refresh_token",
			});
			expect(revokeRefresh.error).toBeNull();
		});

		it("requires a matching DPoP proof for active DPoP-bound tokens when requireProofForRevocation is true", async () => {
			const harness = await setupDpopRevokeHarness({
				requireProofForRevocation: true,
			});
			const keyA = await createDpopKey();
			const keyB = await createDpopKey();

			// --- Opaque access token ---
			const grantForAccess = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyA,
			});
			for (const hint of [undefined, "access_token"] as const) {
				const noProof = await harness.revokeToken({
					targetClient: harness.dpopPublicClient,
					token: grantForAccess.access_token,
					tokenTypeHint: hint,
				});
				expect(noProof.error?.status).toBe(400);
				expect(noProof.error).toMatchObject({ error: "invalid_dpop_proof" });
			}
			const wrongAccessProof = await createDpopProof({
				privateKey: keyB.privateKey,
				publicJwk: keyB.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const wrongAccessRes = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantForAccess.access_token,
				tokenTypeHint: "access_token",
				dpopProof: wrongAccessProof,
			});
			expect(wrongAccessRes.error?.status).toBe(400);
			expect(wrongAccessRes.error).toMatchObject({
				error: "invalid_dpop_proof",
			});

			// Another client attempting to revoke does not leak invalid_dpop_proof
			const crossClientAccess = await harness.revokeToken({
				targetClient: harness.otherPublicClient,
				token: grantForAccess.access_token,
				tokenTypeHint: "access_token",
			});
			expect(crossClientAccess.error).toBeNull();

			// Valid matching DPoP proof revokes the opaque access token
			const validAccessProof = await createDpopProof({
				privateKey: keyA.privateKey,
				publicJwk: keyA.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const okAccess = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantForAccess.access_token,
				tokenTypeHint: "access_token",
				dpopProof: validAccessProof,
			});
			expect(okAccess.error).toBeNull();

			// --- Active refresh token ---
			const grantForRefresh = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyA,
			});
			for (const hint of [undefined, "refresh_token"] as const) {
				const noProof = await harness.revokeToken({
					targetClient: harness.dpopPublicClient,
					token: grantForRefresh.refresh_token,
					tokenTypeHint: hint,
				});
				expect(noProof.error?.status).toBe(400);
				expect(noProof.error).toMatchObject({ error: "invalid_dpop_proof" });
			}

			// Replaying the already-used DPoP proof jti is rejected
			const replayedRes = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantForRefresh.refresh_token,
				tokenTypeHint: "refresh_token",
				dpopProof: validAccessProof,
			});
			expect(replayedRes.error?.status).toBe(400);
			expect(replayedRes.error).toMatchObject({ error: "invalid_dpop_proof" });

			// Valid fresh DPoP proof revokes the active refresh token
			const validRefreshProof = await createDpopProof({
				privateKey: keyA.privateKey,
				publicJwk: keyA.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const okRefresh = await harness.revokeToken({
				targetClient: harness.dpopPublicClient,
				token: grantForRefresh.refresh_token,
				tokenTypeHint: "refresh_token",
				dpopProof: validRefreshProof,
			});
			expect(okRefresh.error).toBeNull();

			// Revoked refresh token can no longer be used
			const afterRevoke = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantForRefresh.refresh_token,
				dpopKey: keyA,
			});
			expect(afterRevoke.error).toMatchObject({ error: "invalid_grant" });

			// --- Non-DPoP-bound (Bearer) tokens continue working without a proof ---
			const bearerGrant = await harness.issueGrant({
				targetClient: harness.bearerPublicClient,
			});
			expect(bearerGrant.token_type).toBe("Bearer");
			const revokeBearerAccess = await harness.revokeToken({
				targetClient: harness.bearerPublicClient,
				token: bearerGrant.access_token,
				tokenTypeHint: "access_token",
			});
			expect(revokeBearerAccess.error).toBeNull();
			const revokeBearerRefresh = await harness.revokeToken({
				targetClient: harness.bearerPublicClient,
				token: bearerGrant.refresh_token,
				tokenTypeHint: "refresh_token",
			});
			expect(revokeBearerRefresh.error).toBeNull();
		});

		it("verifies DPoP proof before family invalidation after losing a concurrent rotation CAS race", async () => {
			// 1. With requireProofForRevocation off: missing or wrong-key proof on a racing
			//    revocation returns invalid_dpop_proof and preserves both rotated & sibling grants.
			const harness = await setupDpopRevokeHarness();
			const adapter = (await harness.auth.$context).adapter;
			const keyA = await createDpopKey();
			const keyB = await createDpopKey();

			const grantA1 = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyA,
			});
			const grantB1 = await harness.issueGrant({
				targetClient: harness.dpopPublicClient,
				dpopKey: keyB,
			});

			let currentRefreshA = grantA1.refresh_token;
			const raceOnceWithRotation = async (dpopProof?: string) => {
				const originalIncrementOne = adapter.incrementOne.bind(adapter);
				let intercepted = false;
				const spy = vi
					.spyOn(adapter, "incrementOne")
					.mockImplementation(async (params) => {
						if (!intercepted && params.model === "oauthRefreshToken") {
							intercepted = true;
							// Let a concurrent rotation win before revocation's CAS executes
							const rotated = await harness.refreshGrant({
								targetClient: harness.dpopPublicClient,
								refreshToken: currentRefreshA,
								dpopKey: keyA,
							});
							expect(rotated.error).toBeNull();
							currentRefreshA = rotated.data!.refresh_token!;
						}
						return originalIncrementOne(params);
					});
				try {
					return await harness.revokeToken({
						targetClient: harness.dpopPublicClient,
						token: currentRefreshA,
						tokenTypeHint: "refresh_token",
						dpopProof,
					});
				} finally {
					spy.mockRestore();
				}
			};

			// Missing proof loses CAS race -> invalid_dpop_proof, grants preserved
			const missingProofRace = await raceOnceWithRotation();
			expect(missingProofRace.error?.status).toBe(400);
			expect(missingProofRace.error).toMatchObject({
				error: "invalid_dpop_proof",
			});

			// Wrong-key proof loses CAS race -> invalid_dpop_proof, grants preserved
			const wrongKeyProof = await createDpopProof({
				privateKey: keyB.privateKey,
				publicJwk: keyB.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			const wrongKeyRace = await raceOnceWithRotation(wrongKeyProof);
			expect(wrongKeyRace.error?.status).toBe(400);
			expect(wrongKeyRace.error).toMatchObject({ error: "invalid_dpop_proof" });

			// Both the newly rotated grant A and sibling grant B are still alive
			const verifyA = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: currentRefreshA,
				dpopKey: keyA,
			});
			expect(verifyA.error).toBeNull();
			const verifyB = await harness.refreshGrant({
				targetClient: harness.dpopPublicClient,
				refreshToken: grantB1.refresh_token,
				dpopKey: keyB,
			});
			expect(verifyB.error).toBeNull();

			// 2. With requireProofForRevocation on: a valid proof verified before CAS must NOT
			//    be re-verified as a replay after losing the CAS race; it tears down the family.
			const strictHarness = await setupDpopRevokeHarness({
				requireProofForRevocation: true,
			});
			const strictAdapter = (await strictHarness.auth.$context).adapter;
			const strictKey = await createDpopKey();
			const strictGrant1 = await strictHarness.issueGrant({
				targetClient: strictHarness.dpopPublicClient,
				dpopKey: strictKey,
			});

			let strictRotatedRefresh = "";
			const origStrictInc = strictAdapter.incrementOne.bind(strictAdapter);
			let strictIntercepted = false;
			const strictSpy = vi
				.spyOn(strictAdapter, "incrementOne")
				.mockImplementation(async (params) => {
					if (!strictIntercepted && params.model === "oauthRefreshToken") {
						strictIntercepted = true;
						const rotated = await strictHarness.refreshGrant({
							targetClient: strictHarness.dpopPublicClient,
							refreshToken: strictGrant1.refresh_token,
							dpopKey: strictKey,
						});
						expect(rotated.error).toBeNull();
						strictRotatedRefresh = rotated.data!.refresh_token!;
					}
					return origStrictInc(params);
				});

			const validProof = await createDpopProof({
				privateKey: strictKey.privateKey,
				publicJwk: strictKey.publicJwk,
				method: "POST",
				url: revokeEndpointUrl,
			});
			let strictRaceRes: Awaited<ReturnType<typeof strictHarness.revokeToken>>;
			try {
				strictRaceRes = await strictHarness.revokeToken({
					targetClient: strictHarness.dpopPublicClient,
					token: strictGrant1.refresh_token,
					tokenTypeHint: "refresh_token",
					dpopProof: validProof,
				});
			} finally {
				strictSpy.mockRestore();
			}

			// Not rejected as invalid_dpop_proof (no double-check replay) — invalidates family
			expect(strictRaceRes.error?.status).toBe(400);
			expect(strictRaceRes.error).toMatchObject({ error: "invalid_request" });

			const afterStrictRace = await strictHarness.refreshGrant({
				targetClient: strictHarness.dpopPublicClient,
				refreshToken: strictRotatedRefresh,
				dpopKey: strictKey,
			});
			expect(afterStrictRace.error).toMatchObject({ error: "invalid_grant" });
		});
	});
});
