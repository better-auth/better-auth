import { isAPIError } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
	verifyAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { APIError } from "better-call";
import { CompactEncrypt, compactDecrypt, errors as joseErrors } from "jose";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";
import type { OAuthClient } from "./types/oauth";

type MakeRequired<T, K extends keyof T> = Omit<T, K> & Required<Pick<T, K>>;

describe("oauth introspect", async () => {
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
	) {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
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
	) {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { body, headers } = await authorizationCodeRequest({
			...overrides,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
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
		authCodeOverrides?: Partial<Parameters<typeof authorizationCodeRequest>[0]>,
		authorizeHeaders?: Headers,
	) {
		const { url: authUrl, codeVerifier } = await createAuthUrl(overrides);
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers: authorizeHeaders ?? headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const url = new URL(callbackRedirectUrl);
		return await validateAuthCode({
			...authCodeOverrides,
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
	}

	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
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
	it("should fail unauthenticated request - no client_id or client_secret", async () => {
		const tokens = await getTokens();
		let responseHeaders: Headers | undefined;
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.error?.status).toBe(401);
		expect(responseHeaders?.get("WWW-Authenticate")).toBe(
			'Basic realm="oauth"',
		);
		expect(responseHeaders?.get("Access-Control-Expose-Headers")).toBe(
			"WWW-Authenticate",
		);
	});

	it("should pass with token_type_hint access_token and sent jwt access_token", async () => {
		const tokens = await getTokens(undefined, {
			resource: validResource,
		});
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("should pass with token_type_hint access_token and sent opaque access_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("should fail with token_type_hint access_token and sent refresh_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toEqual({ active: false });
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9949
	 */
	it("should return inactive for an unknown access token", async () => {
		const introspection = await client.oauth2.introspect(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: "this-is-not-a-valid-access-token",
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(introspection.data).toEqual({ active: false });
	});

	it("should pass with token_type_hint refresh_token and sent refresh_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("should fail with token_type_hint refresh_token and sent access_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data?.active).toBeFalsy();
	});

	it("should pass without token_type_hint and sent jwt access_token", async () => {
		const tokens = await getTokens(undefined, {
			resource: validResource,
		});
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("should read the signing keys once across repeated jwt introspections", async () => {
		const tokens = await getTokens(undefined, {
			resource: validResource,
		});
		const ctx = await auth.$context;
		const findMany = vi.spyOn(ctx.adapter, "findMany");
		// Shift only Date past the JWKS cache TTL so any entry cached by earlier
		// introspections is stale and exactly one fresh read is expected.
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60 * 1000 });
		try {
			for (let i = 0; i < 2; i++) {
				const introspection = await client.oauth2.introspect(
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
				expect(introspection.data).toMatchObject({ active: true });
			}
			const jwksReads = findMany.mock.calls.filter(
				([args]) => args.model === "jwks",
			);
			expect(jwksReads).toHaveLength(1);
		} finally {
			vi.useRealTimers();
			findMany.mockRestore();
		}
	});

	it("should pass without token_type_hint and sent opaque access_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("should pass without token_type_hint and sent refresh_token", async () => {
		const tokens = await getTokens();
		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
			sid: expect.any(String),
		});
	});

	it("reports opaque access_token as inactive after the user signs out", async () => {
		// Per OIDC Back-Channel Logout §2.7: access tokens bound to a session
		// are revoked when the session ends, even if they have not yet
		// reached their TTL.
		const { headers: testHeaders } = await signInWithTestUser();
		const tokens = await getTokens(undefined, undefined, testHeaders);
		const signOut = await auth.api.signOut({
			headers: testHeaders,
		});
		expect(signOut.success).toBe(true);

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toEqual({ active: false });
	});

	it("reports opaque access_token as inactive when its bound session has expired, without a revoked flag", async () => {
		// Parity with the JWT path: revocation is a function of session state,
		// not only the stored `revoked` flag the session-delete hook writes. Here
		// the session is expired in place (no delete, no hook), so the token is
		// rejected purely on session liveness.
		const { headers: testHeaders } = await signInWithTestUser();
		const session = await auth.api.getSession({ headers: testHeaders });
		const sessionId = session!.session.id;
		const tokens = await getTokens(undefined, undefined, testHeaders);

		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "session",
			where: [{ field: "id", value: sessionId }],
			update: { expiresAt: new Date(Date.now() - 60_000) },
		});
		const rows = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "sessionId", value: sessionId }],
		});
		expect(rows.length).toBeGreaterThan(0);
		for (const r of rows) expect(r.revoked ?? null).toBeNull();

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toEqual({ active: false });
	});

	it("reports opaque access_token as inactive when the revoked flag is set while the session is live", async () => {
		// Isolates the stored-flag path: the session is untouched, only `revoked`
		// is set, and introspection must still report the token inactive.
		const { headers: testHeaders } = await signInWithTestUser();
		const session = await auth.api.getSession({ headers: testHeaders });
		const sessionId = session!.session.id;
		const tokens = await getTokens(undefined, undefined, testHeaders);

		const ctx = await auth.$context;
		await ctx.adapter.updateMany({
			model: "oauthAccessToken",
			where: [{ field: "sessionId", value: sessionId }],
			update: { revoked: new Date() },
		});

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toEqual({ active: false });
	});

	it("reports jwt access_token as inactive after the user signs out", async () => {
		// JWT access tokens that carry `sid` are bound to the OP session and
		// become inactive when the session ends, per OIDC Back-Channel Logout
		// §2.7, regardless of their own TTL.
		const { headers: testHeaders } = await signInWithTestUser();
		const tokens = await getTokens(
			undefined,
			{
				resource: validResource,
			},
			testHeaders,
		);
		const signOut = await auth.api.signOut({
			headers: testHeaders,
		});
		expect(signOut.success).toBe(true);

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toEqual({ active: false });
	});

	it("should pass refresh_token introspection with logged out user", async () => {
		const { headers: testHeaders } = await signInWithTestUser();
		const tokens = await getTokens(undefined, undefined, testHeaders);
		const signOut = await auth.api.signOut({
			headers: testHeaders,
		});
		expect(signOut.success).toBe(true);

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: "openid profile email offline_access",
			sub: expect.any(String),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
		});
		expect(introspection.data?.sid).toBeUndefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11132
	 * @see https://github.com/better-auth/better-auth/issues/12222
	 */
	it("reports a jwt access_token refreshed after the session expired as active", async () => {
		const { headers: testHeaders } = await signInWithTestUser();
		const tokens = await getTokens(
			undefined,
			{ resource: validResource },
			testHeaders,
		);
		const session = await auth.api.getSession({ headers: testHeaders });
		const context = await auth.$context;
		await context.internalAdapter.updateSession(session!.session.token, {
			expiresAt: new Date(Date.now() - 1000),
		});

		const refresh = await refreshAccessTokenRequest({
			refreshToken: tokens.data?.refresh_token!,
			options: {
				clientId: oauthClient?.client_id!,
				clientSecret: oauthClient?.client_secret!,
				redirectURI: redirectUri,
			},
			resource: validResource,
		});
		const refreshed = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body: refresh.body, headers: refresh.headers },
		);
		expect(refreshed.data?.access_token).toBeDefined();
		// The rotated refresh token stays bound to the session, so back-channel
		// logout still finds it when the session is deleted.
		const bound = await context.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthRefreshToken",
			where: [{ field: "sessionId", value: session!.session.id }],
		});
		expect(bound.filter((token) => !token.revoked)).toHaveLength(1);

		const introspection = await client.oauth2.introspect(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token: refreshed.data?.access_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
		});
		expect(introspection.data?.sid).toBeUndefined();
	});
});

describe("oauth introspect - config", async () => {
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

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: testScopes.join(" "),
			iss: authServerBaseUrl,
			exp: expect.any(Number),
			iat: expect.any(Number),
		});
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

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			scope: testScopes.join(" "),
			iss: authServerBaseUrl,
			sub: expect.any(String),
			exp: expect.any(Number),
			iat: expect.any(Number),
		});
	});

	it("should include aud in opaque access token introspection response", async () => {
		const testScopes = ["openid", "profile", "email", "offline_access"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				disableJwtPlugin: true,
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
				resource: validResource,
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		const introspection = await client.oauth2.introspect(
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
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient?.client_id,
			aud: [validResource, `${authServerBaseUrl}/api/auth/oauth2/userinfo`],
		});
	});

	it("should pass resources to customAccessTokenClaims for jwt and opaque introspection", async () => {
		const testScopes = ["openid", "profile", "email", "offline_access"];
		const customAccessTokenClaims = ({
			resources,
		}: {
			resources?: string[];
		}) => ({
			resource_count: resources?.length ?? 0,
			first_resource: resources?.[0],
		});

		const jwtInstance = await createTestInstance({
			oauthProviderConfig: {
				scopes: testScopes,
				customAccessTokenClaims,
			},
		});
		if (!jwtInstance.oauthClient) expect.unreachable();

		const { url: jwtAuthUrl, codeVerifier: jwtCodeVerifier } =
			await createAuthUrl(jwtInstance.oauthClient, {
				scopes: testScopes,
			});
		let jwtCallbackRedirectUrl = "";
		await jwtInstance.client.$fetch(jwtAuthUrl.toString(), {
			onError(context) {
				jwtCallbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const jwtCallbackUrl = new URL(jwtCallbackRedirectUrl);
		const jwtTokens = await jwtInstance.client.oauth2.token(
			{
				grant_type: "authorization_code",
				code: jwtCallbackUrl.searchParams.get("code") ?? undefined,
				code_verifier: jwtCodeVerifier,
				client_id: jwtInstance.oauthClient?.client_id,
				client_secret: jwtInstance.oauthClient?.client_secret,
				scope: testScopes.join(" "),
				resource: validResource,
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		const jwtIntrospection = await jwtInstance.client.oauth2.introspect(
			{
				client_id: jwtInstance.oauthClient?.client_id,
				client_secret: jwtInstance.oauthClient?.client_secret,
				token: jwtTokens.data?.access_token ?? "",
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(jwtIntrospection.data).toMatchObject({
			active: true,
			resource_count: 1,
			first_resource: validResource,
		});

		const opaqueInstance = await createTestInstance({
			oauthProviderConfig: {
				disableJwtPlugin: true,
				scopes: testScopes,
				customAccessTokenClaims,
			},
		});
		if (!opaqueInstance.oauthClient) expect.unreachable();

		const { url: opaqueAuthUrl, codeVerifier: opaqueCodeVerifier } =
			await createAuthUrl(opaqueInstance.oauthClient, {
				scopes: testScopes,
			});
		let opaqueCallbackRedirectUrl = "";
		await opaqueInstance.client.$fetch(opaqueAuthUrl.toString(), {
			onError(context) {
				opaqueCallbackRedirectUrl =
					context.response.headers.get("Location") || "";
			},
		});
		const opaqueCallbackUrl = new URL(opaqueCallbackRedirectUrl);
		const opaqueTokens = await opaqueInstance.client.oauth2.token(
			{
				grant_type: "authorization_code",
				code: opaqueCallbackUrl.searchParams.get("code") ?? undefined,
				code_verifier: opaqueCodeVerifier,
				client_id: opaqueInstance.oauthClient?.client_id,
				client_secret: opaqueInstance.oauthClient?.client_secret,
				scope: testScopes.join(" "),
				resource: validResource,
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		const opaqueIntrospection = await opaqueInstance.client.oauth2.introspect(
			{
				client_id: opaqueInstance.oauthClient?.client_id,
				client_secret: opaqueInstance.oauthClient?.client_secret,
				token: opaqueTokens.data?.access_token ?? "",
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(opaqueIntrospection.data).toMatchObject({
			active: true,
			resource_count: 1,
			first_resource: validResource,
		});
	});

	/**
	 * A `formatRefreshToken` built on JWE rejects any value that is not a
	 * compact JWE, such as an unknown token or an access token sent with the
	 * wrong hint, with a jose error. That rejection means the value is not a
	 * refresh token, so the endpoint reports it inactive instead of failing.
	 * @see https://datatracker.ietf.org/doc/html/rfc7662#section-2.2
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

		function introspect(
			token: string,
			token_type_hint?: "access_token" | "refresh_token",
		) {
			return client.oauth2.introspect(
				{
					client_id: oauthClient?.client_id,
					client_secret: oauthClient?.client_secret,
					token,
					token_type_hint,
				},
				{ headers: formHeaders },
			);
		}

		it.each([undefined, "access_token", "refresh_token"] as const)(
			"reports an unknown token with token_type_hint %s as inactive",
			async (token_type_hint) => {
				const introspection = await introspect("bogus", token_type_hint);
				expect(introspection.error).toBe(null);
				expect(introspection.data).toEqual({ active: false });
			},
		);

		it("reports an access_token sent with token_type_hint refresh_token as inactive", async () => {
			const tokens = await getTokens();
			const introspection = await introspect(
				tokens.access_token!,
				"refresh_token",
			);
			expect(introspection.error).toBe(null);
			expect(introspection.data).toEqual({ active: false });
		});

		it("still finds a valid refresh_token", async () => {
			const tokens = await getTokens();
			expect(tokens.refresh_token?.split(".")).toHaveLength(5);
			const introspection = await introspect(tokens.refresh_token!);
			expect(introspection.data).toMatchObject({ active: true });
		});
	});

	/**
	 * Only a value the format rejects is "not a refresh token". A failure of the
	 * decoder itself, such as an unreachable key service, is a server error and
	 * must not read as an inactive token.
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
				const introspection = await client.oauth2.introspect(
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
				expect(introspection.error?.status).toBe(500);
			},
		);
	});
});

describe("oauth introspect - rejects non-OAuth same-issuer JWTs", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;

	// The JWT plugin shares issuer, `aud` verifier value, and signing keys with
	// the OAuth provider. We deliberately make the auth-server origin a valid
	// OAuth resource so a plain session JWT satisfies the signature/issuer/`aud`
	// checks, isolating the `azp` gate as the only thing that should reject it.
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({
				jwt: {
					issuer: authServerBaseUrl,
					audience: authServerBaseUrl,
				},
			}),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [authServerBaseUrl],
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

	let oauthClient: OAuthClient | null = null;

	beforeAll(async () => {
		oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
			},
		});
		expect(oauthClient?.client_id).toBeDefined();
	});

	async function getOAuthJwtAccessToken() {
		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "profile", "email", "offline_access"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			// resource makes this a JWT access token with aud = authServerBaseUrl
			resource: authServerBaseUrl,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: tokenHeaders },
		);
		return tokens.data?.access_token!;
	}

	function introspect(token: string) {
		return client.oauth2.introspect(
			{
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				token,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
	}

	// Positive control: a real OAuth JWT access token (with azp + matching aud)
	// is active in this exact config, proving the iss/aud checks pass here — so
	// the session-token rejection below can only be due to the missing azp.
	it("treats a real OAuth JWT access token as active", async () => {
		const accessToken = await getOAuthJwtAccessToken();
		const introspection = await introspect(accessToken);
		expect(introspection.data?.active).toBe(true);
		expect(introspection.data?.client_id).toBe(oauthClient?.client_id);
	});

	/**
	 * A JWT-plugin session token shares the issuer, `aud` verifier value, and
	 * signing keys but has no `azp`/client binding and was never issued through
	 * the OAuth token endpoint. It must not introspect as an active access token.
	 */
	it("rejects a JWT plugin session token presented as an access token", async () => {
		const { token: sessionJwt } = await auth.api.getToken({ headers });
		// Sanity: it is a real, signed JWS (three segments).
		expect(sessionJwt.split(".")).toHaveLength(3);
		const introspection = await introspect(sessionJwt);
		expect(introspection.data?.active).toBe(false);
	});

	/**
	 * Forced introspection skips the local JWT check, so the resource server's
	 * `typ` check cannot apply. The `azp` gate in introspection is what keeps a
	 * session JWT from passing as an access token.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9068#section-4
	 */
	describe("resource server verification with the RFC 9068 typ check", () => {
		beforeEach(() => {
			const networkFetch = globalThis.fetch.bind(globalThis);
			vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
				const requestedUrl =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url;
				return requestedUrl.startsWith(authServerBaseUrl)
					? customFetchImpl(input, init)
					: networkFetch(input, init);
			});
		});

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		function verifyByIntrospection(token: string) {
			return verifyAccessTokenRequest(
				{
					authorizationHeader: `Bearer ${token}`,
					method: "GET",
					url: authServerBaseUrl,
				},
				{
					verifyOptions: {
						issuer: authServerBaseUrl,
						audience: authServerBaseUrl,
						typ: "at+jwt",
					},
					remoteVerify: {
						introspectUrl: `${authServerBaseUrl}/api/auth/oauth2/introspect`,
						clientId: oauthClient!.client_id!,
						clientSecret: oauthClient!.client_secret!,
						force: true,
					},
				},
			);
		}

		it("accepts a real OAuth JWT access token", async () => {
			const accessToken = await getOAuthJwtAccessToken();
			await expect(verifyByIntrospection(accessToken)).resolves.toMatchObject({
				active: true,
				client_id: oauthClient?.client_id,
			});
		});

		it("rejects a JWT plugin session token", async () => {
			const { token: sessionJwt } = await auth.api.getToken({ headers });
			await expect(verifyByIntrospection(sessionJwt)).rejects.toMatchObject({
				status: "UNAUTHORIZED",
				message: "token inactive",
			});
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13100
 */
describe("oauth introspect - subject resolution error handling", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;

	async function setupPairwiseClientWithoutRedirectUris() {
		const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance(
			{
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
					}),
				],
			},
		);
		const { headers } = await signInWithTestUser();
		const client = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl,
			fetchOptions: { customFetchImpl, headers },
		});
		const pairwiseClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				scope: "openid profile email offline_access",
				skip_consent: true,
				subject_type: "pairwise",
			},
		});

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: pairwiseClient.client_id,
				clientSecret: pairwiseClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "offline_access"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: pairwiseClient.client_id,
				clientSecret: pairwiseClient.client_secret,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token?: string;
			refresh_token?: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });

		// Remove redirectUris so resolveSubjectIdentifier throws BetterAuthError
		const context = await auth.$context;
		await context.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: pairwiseClient.client_id }],
			update: { redirectUris: [] },
		});

		return {
			auth,
			pairwiseClient,
			accessToken: tokens.data!.access_token!,
			refreshToken: tokens.data!.refresh_token!,
		};
	}

	it.each([
		["access_token", undefined],
		["access_token", "access_token"],
		["refresh_token", undefined],
		["refresh_token", "refresh_token"],
	] as const)(
		"catches BetterAuthError from pairwise sub resolution on %s (hint: %s)",
		async (tokenKind, token_type_hint) => {
			const { auth, pairwiseClient, accessToken, refreshToken } =
				await setupPairwiseClientWithoutRedirectUris();
			const token = tokenKind === "access_token" ? accessToken : refreshToken;

			await expect(
				auth.api.oauth2Introspect({
					body: {
						token,
						client_id: pairwiseClient.client_id,
						client_secret: pairwiseClient.client_secret,
						token_type_hint,
					},
				}),
			).rejects.toSatisfy(
				(err: unknown) =>
					isAPIError(err) && err.status === "INTERNAL_SERVER_ERROR",
			);
		},
	);

	it.each([undefined, "access_token"] as const)(
		"catches APIError from cross-client discovery during sub resolution (hint: %s)",
		async (token_type_hint) => {
			let failOnResolveCall: number | null = null;
			let resolveCalls = 0;
			const discoveredClientId = "https://discovered-client.example/meta.json";
			const { auth, signInWithTestUser, customFetchImpl } =
				await getTestInstance({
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
							extensions: [
								{
									clientDiscovery: {
										id: "test-discovery",
										matches: (clientId) => clientId === discoveredClientId,
										resolve: async (_ctx, _clientId, existing) => {
											resolveCalls++;
											if (
												failOnResolveCall !== null &&
												resolveCalls === failOnResolveCall
											) {
												throw new APIError("BAD_REQUEST", {
													error: "invalid_client",
													error_description: "client metadata unavailable",
												});
											}
											return existing;
										},
									},
								},
							],
						}),
					],
				});
			const { headers } = await signInWithTestUser();
			const client = createAuthClient({
				plugins: [oauthProviderClient()],
				baseURL: authServerBaseUrl,
				fetchOptions: { customFetchImpl, headers },
			});
			const context = await auth.$context;

			// Store the discovered issuing client (public PKCE client)
			await context.adapter.create({
				model: "oauthClient",
				data: {
					clientId: discoveredClientId,
					clientDiscoveryId: "test-discovery",
					name: "Discovered Client",
					redirectUris: [redirectUri],
					tokenEndpointAuthMethod: "none",
					public: true,
					grantTypes: ["authorization_code", "refresh_token"],
					responseTypes: ["code"],
					scopes: ["openid", "profile", "email", "offline_access"],
					skipConsent: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});

			// Create a resource-server client linked to validResource to introspect the token
			const resourceClient = await auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [`${rpBaseUrl}/api/auth/callback/rs`],
					application_type: "native",
					token_endpoint_auth_method: "client_secret_post",
					scope: "openid profile email",
					skip_consent: true,
				},
			});
			await context.adapter.create({
				model: "oauthClientResource",
				data: {
					clientId: resourceClient.client_id,
					resourceId: validResource,
					createdAt: new Date(),
				} as never,
			});

			// Issue a JWT access token to the discovered client
			const codeVerifier = generateRandomString(32);
			const authUrl = await createAuthorizationURL({
				id: providerId,
				options: {
					clientId: discoveredClientId,
					redirectURI: redirectUri,
				},
				redirectURI: "",
				authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
				state: "123",
				scopes: ["openid"],
				codeVerifier,
			});
			let callbackRedirectUrl = "";
			await client.$fetch(authUrl.toString(), {
				headers,
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
			const { body, headers: tokenHeaders } = await authorizationCodeRequest({
				code,
				codeVerifier,
				redirectURI: redirectUri,
				resource: validResource,
				options: {
					clientId: discoveredClientId,
					redirectURI: redirectUri,
				},
			});
			const tokens = await client.$fetch<{ access_token?: string }>(
				"/oauth2/token",
				{ method: "POST", body, headers: tokenHeaders },
			);
			expect(tokens.data?.access_token).toBeDefined();

			// Positive control: cross-client introspection succeeds before injecting failure
			const baseline = await client.oauth2.introspect(
				{
					client_id: resourceClient.client_id,
					client_secret: resourceClient.client_secret,
					token: tokens.data!.access_token!,
					token_type_hint,
				},
				{
					headers: {
						accept: "application/json",
						"content-type": "application/x-www-form-urlencoded",
					},
				},
			);
			expect(baseline.error).toBe(null);
			expect(baseline.data?.active).toBe(true);

			// First lookup runs inside validateJwtAccessToken; second runs inside resolveIntrospectionSub
			resolveCalls = 0;
			failOnResolveCall = 2;

			const introspection = await client.oauth2.introspect(
				{
					client_id: resourceClient.client_id,
					client_secret: resourceClient.client_secret,
					token: tokens.data!.access_token!,
					token_type_hint,
				},
				{
					headers: {
						accept: "application/json",
						"content-type": "application/x-www-form-urlencoded",
					},
				},
			);
			expect(resolveCalls).toBe(2);
			expect(introspection.error).toBe(null);
			expect(introspection.data).toEqual({ active: false });
		},
	);
});
