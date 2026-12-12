import { createHash } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import { getAuthTables } from "@better-auth/core/db";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { clientCredentialsTokenRequest } from "@better-auth/core/oauth2";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { createAuthEndpoint } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import type { ProviderOptions } from "better-auth/oauth2";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	deriveDpopAth,
	deriveDpopJkt,
	refreshAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { BetterAuthPlugin } from "better-auth/types";
import type { JWK } from "jose";
import {
	base64url,
	createLocalJWKSet,
	decodeJwt,
	decodeProtectedHeader,
	exportJWK,
	generateKeyPair,
	jwtVerify,
	SignJWT,
} from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import { confirmationTokenType, getOAuthProviderApi } from "./token";
import type {
	Confirmation,
	OAuthOptions,
	Scope,
	VerificationValue,
} from "./types";
import type { OAuthClient } from "./types/oauth";
import { verificationValueSchema } from "./types/zod";
import { storeToken } from "./utils";

type MakeRequired<T, K extends keyof T> = Omit<T, K> & Required<Pick<T, K>>;

type OAuthTokenResponse = {
	access_token?: string;
	id_token?: string;
	refresh_token?: string;
	expires_in?: number;
	expires_at?: number;
	token_type?: string;
	scope?: string;
	refresh_call?: string;
	[key: string]: unknown;
};

describe("oauth token - authorization_code", async () => {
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
	let jwks: ReturnType<typeof createLocalJWKSet>;

	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		oauthClient = response;

		// Get jwks
		const jwksResult = await client.$fetch<
			Parameters<typeof createLocalJWKSet>[0]
		>("/jwks", { method: "GET" });
		if (!jwksResult.data) {
			throw new Error("Unable to fetch jwks");
		}
		jwks = createLocalJWKSet(jwksResult.data);
	});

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

	it("scope openid should provide access_token and id_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
		expect(tokens.data?.access_token).toBeDefined(); // Note: Opaque
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();
	});

	it("should exchange a PKCE authorization code when state is omitted", async () => {
		const scopes = ["openid"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});
		authUrl.searchParams.delete("state");

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("code=");
		expect(callbackRedirectUrl).not.toContain("state=");
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});

		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));
	});

	it("scope openid+profile should provide access_token and id_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();
	});

	it("scope openid+email should provide access_token and id_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "email"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();
	});

	it("scope openid+offline_access should provide opaque access_token, id_token, and refresh_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "offline_access"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeDefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();
	});

	it("scope openid+offline_access & specified resource should provide JWT access_token, id_token, and refresh_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "offline_access"];
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
			resource: validResource,
		});
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeDefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();

		const accessToken = await jwtVerify(tokens.data?.access_token!, jwks, {
			audience: validResource,
			issuer: authServerBaseUrl,
		});
		expect(accessToken.payload.azp).toBe(oauthClient.client_id);
		expect(accessToken.payload.sub).toBeDefined();
		expect(accessToken.payload.iat).toBeDefined();
		expect(accessToken.payload.exp).toBe(tokens.data?.expires_at);
		expect(accessToken.payload.scope).toBe(scopes.join(" "));
	});

	/**
	 * Concurrent redemption of the same authorization code must mint
	 * tokens for exactly one caller. Before the atomic-consume primitive,
	 * two requests could both pass the find step before either delete
	 * completed and both proceeded to issue token pairs.
	 *
	 * The interleaving relies on the in-memory adapter yielding control at
	 * each `await` boundary; reverting `consumeVerificationValue` to the old
	 * find/delete pair makes this test fail with two successes (verified
	 * empirically), so a synthetic scheduling barrier is unnecessary.
	 *
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-7w99-5wm4-3g79
	 */
	it("rejects concurrent redemption of the same authorization code", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid", "offline_access"],
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const [first, second] = await Promise.all([
			validateAuthCode({ code: code!, codeVerifier }),
			validateAuthCode({ code: code!, codeVerifier }),
		]);

		const successes = [first, second].filter((r) => r.error === null);
		const failures = [first, second].filter((r) => r.error !== null);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect(successes[0]?.data?.access_token).toBeDefined();
		expect(successes[0]?.data?.id_token).toBeDefined();
		expect((failures[0]?.error as { error?: string } | undefined)?.error).toBe(
			"invalid_grant",
		);
	});

	/**
	 * A replay that arrives while the first redemption is still issuing tokens
	 * revokes them (RFC 6749 §4.1.2), including the refresh token already
	 * stored, so the first redemption must fail with `invalid_grant`.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2
	 */
	it("fails an in-flight redemption with invalid_grant when a replay revokes its tokens", async () => {
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid", "offline_access"],
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;

		const context = await auth.$context;
		const create = context.adapter.create.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const spy = vi.spyOn(context.adapter, "create");
		spy.mockImplementation(async (...args) => {
			if (args[0].model === "oauthAccessToken") {
				spy.mockRestore();
				reached.resolve();
				await released.promise;
			}
			return create(...args);
		});
		try {
			const redeeming = validateAuthCode({ code, codeVerifier });
			await reached.promise;
			const replay = await validateAuthCode({ code, codeVerifier });
			released.resolve();
			const redeemed = await redeeming;

			expect(replay.error).toMatchObject({ error: "invalid_grant" });
			expect(redeemed.error).toMatchObject({ error: "invalid_grant" });
		} finally {
			released.resolve();
			spy.mockRestore();
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10150
	 */
	it("rejects authorization code replay with invalid_grant and revokes issued tokens", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid"],
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const tokens = await validateAuthCode({ code: code!, codeVerifier });
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();

		const replay = await validateAuthCode({ code: code!, codeVerifier });
		expect(replay.error?.status).toBe(400);
		expect((replay.error as { error?: string } | undefined)?.error).toBe(
			"invalid_grant",
		);

		const userinfo = await client.$fetch<Record<string, string>>(
			"/oauth2/userinfo",
			{
				headers: {
					Authorization: `Bearer ${tokens.data!.access_token}`,
				},
			},
		);
		expect(userinfo.error?.status).toBe(401);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10150
	 */
	it("rejects authorization code replay with invalid_grant and still attempts refresh-token cleanup when access-token cleanup fails", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid", "offline_access"],
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const tokens = await validateAuthCode({ code: code!, codeVerifier });
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeDefined();

		const context = await auth.$context;
		const originalDeleteMany = context.adapter.deleteMany.bind(context.adapter);
		let accessTokenCleanupFailed = false;
		const deleteMany = vi
			.spyOn(context.adapter, "deleteMany")
			.mockImplementation(async (data) => {
				// The code lookup's expired-row cleanup also calls deleteMany, so
				// fail the first access-token cleanup rather than the first call.
				if (data.model === "oauthAccessToken" && !accessTokenCleanupFailed) {
					accessTokenCleanupFailed = true;
					throw new Error("cleanup failed");
				}
				return originalDeleteMany(data);
			});
		const loggerError = vi
			.spyOn(context.logger, "error")
			.mockImplementation(() => undefined);

		try {
			const replay = await validateAuthCode({ code: code!, codeVerifier });
			expect(replay.error?.status).toBe(400);
			expect((replay.error as { error?: string } | undefined)?.error).toBe(
				"invalid_grant",
			);
			expect(loggerError).toHaveBeenCalledWith(
				"authorization code replay cleanup failed",
				expect.any(Error),
			);
			const cleanupModels = deleteMany.mock.calls
				.map(([data]) => data.model)
				.filter(
					(model) =>
						model === "oauthAccessToken" || model === "oauthRefreshToken",
				);
			expect(cleanupModels).toEqual([
				"oauthAccessToken",
				"oauthRefreshToken",
				"oauthAccessToken",
			]);

			const { body, headers } = await refreshAccessTokenRequest({
				refreshToken: tokens.data!.refresh_token!,
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
			});
			const refresh = await client.$fetch<{ error?: string }>("/oauth2/token", {
				method: "POST",
				body,
				headers,
			});
			expect(refresh.error?.status).toBe(400);
			expect((refresh.error as { error?: string } | undefined)?.error).toBe(
				"invalid_grant",
			);
		} finally {
			deleteMany.mockRestore();
			loggerError.mockRestore();
		}
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-15#section-4.1.3
	 */
	it("keeps the authorization code when the PKCE verifier is rejected", async () => {
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid"],
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const rejected = await validateAuthCode({
			code: code!,
			codeVerifier: generateRandomString(32),
		});
		expect((rejected.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);

		const tokens = await validateAuthCode({ code: code!, codeVerifier });
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();

		const replay = await validateAuthCode({ code: code!, codeVerifier });
		expect((replay.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-15#section-4.1.3
	 */
	it("rejects an expired authorization code with invalid_grant", async () => {
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes: ["openid"],
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const context = await auth.$context;
		await context.adapter.update({
			model: "verification",
			where: [
				{
					field: "identifier",
					value: await storeToken("hashed", code!, "authorization_code"),
				},
			],
			update: { expiresAt: new Date(Date.now() - 1000) },
		});

		const tokens = await validateAuthCode({ code: code!, codeVerifier });
		expect(tokens.data?.access_token).toBeUndefined();
		expect((tokens.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11035
	 */
	it("returns invalid_client for an unknown client_id before checking the code", async () => {
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: "unknown-client",
					client_secret: "secret",
					code: "not-a-real-code",
					redirect_uri: redirectUri,
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10159
	 *
	 * RFC 6749 §4.1.3 binds redirect_uri at the token endpoint only when the
	 * authorization request carried one. The authorize endpoint always records a
	 * redirect_uri (it delivers the code through it), so a headless code is
	 * inserted the way authorize.ts persists one to exercise redemption directly.
	 */
	describe("redirect_uri conditional (RFC 6749 §4.1.3)", () => {
		const tokenRequestHeaders = {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		};

		async function s256Challenge(verifier: string) {
			const digest = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(verifier),
			);
			return base64url.encode(new Uint8Array(digest));
		}

		// Headless first-party / device flows are public clients, so the code is
		// minted with a PKCE challenge and redeemed with its verifier.
		async function mintHeadlessCode() {
			const context = await auth.$context;
			const session = await auth.api.getSession({ headers });
			if (!session) throw new Error("test session unavailable");
			const code = generateRandomString(32, "a-z", "A-Z", "0-9");
			const codeVerifier = generateRandomString(43, "a-z", "A-Z", "0-9");
			const now = Date.now();
			await context.internalAdapter.createVerificationValue({
				identifier: await storeToken("hashed", code, "authorization_code"),
				value: JSON.stringify({
					type: "authorization_code",
					query: {
						client_id: oauthClient!.client_id,
						scope: "openid",
						code_challenge: await s256Challenge(codeVerifier),
						code_challenge_method: "S256",
					},
					userId: session.user.id,
					sessionId: session.session.id,
					authTime: now,
				}),
				expiresAt: new Date(now + 600_000),
			});
			return { code, codeVerifier };
		}

		async function mintRedirectBoundCode() {
			const { url: authUrl } = await createAuthUrl();
			let callbackRedirectUrl = "";
			await client.$fetch(authUrl.toString(), {
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			return new URL(callbackRedirectUrl).searchParams.get("code")!;
		}

		it("exchanges a headless code that omits redirect_uri", async () => {
			const { code, codeVerifier } = await mintHeadlessCode();
			const tokens = await client.oauth2.token(
				{
					code,
					code_verifier: codeVerifier,
					grant_type: "authorization_code",
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret,
				},
				{ headers: tokenRequestHeaders },
			);
			expect(tokens.error).toBeNull();
			expect(tokens.data?.access_token).toBeDefined();
		});

		it("rejects a redirect_uri supplied against a headless code with invalid_grant", async () => {
			const { code, codeVerifier } = await mintHeadlessCode();
			const tokens = await client.oauth2.token(
				{
					code,
					code_verifier: codeVerifier,
					grant_type: "authorization_code",
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret,
					redirect_uri: redirectUri,
				},
				{ headers: tokenRequestHeaders },
			);
			expect(tokens.data?.access_token).toBeUndefined();
			expect((tokens.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);
		});

		it("requires redirect_uri when the code was bound to one", async () => {
			const code = await mintRedirectBoundCode();
			const tokens = await client.oauth2.token(
				{
					code,
					grant_type: "authorization_code",
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret,
				},
				{ headers: tokenRequestHeaders },
			);
			expect(tokens.data?.access_token).toBeUndefined();
			expect((tokens.error as { error?: string } | null)?.error).toBe(
				"invalid_request",
			);
		});

		it("rejects a mismatched redirect_uri with invalid_grant", async () => {
			const code = await mintRedirectBoundCode();
			const tokens = await client.oauth2.token(
				{
					code,
					grant_type: "authorization_code",
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret,
					redirect_uri: "https://attacker.example/callback",
				},
				{ headers: tokenRequestHeaders },
			);
			expect(tokens.data?.access_token).toBeUndefined();
			expect((tokens.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);
		});
	});
});

describe("oauth token - refresh_token", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const {
		auth: authorizationServer,
		signInWithTestUser,
		customFetchImpl,
	} = await getTestInstance({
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
	let jwks: ReturnType<typeof createLocalJWKSet>;

	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await authorizationServer.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		oauthClient = response;

		// Get jwks
		const jwksResult = await client.$fetch<
			Parameters<typeof createLocalJWKSet>[0]
		>("/jwks", { method: "GET" });
		if (!jwksResult.data) {
			throw new Error("Unable to fetch jwks");
		}
		jwks = createLocalJWKSet(jwksResult.data);
	});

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

	/** Initial authorization */
	async function authorizeForRefreshToken(
		scopes: string[],
		authorizeHeaders?: Headers,
	) {
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			scopes,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers: authorizeHeaders ?? headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		const tokens = await validateAuthCode({
			code: url.searchParams.get("code")!,
			codeVerifier,
		});
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeDefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));

		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);
		expect(idToken.protectedHeader).toBeDefined();
		expect(idToken.payload).toBeDefined();
		expect(idToken.payload.sub).toBeDefined();
		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.email).toBeUndefined();

		return tokens.data;
	}

	it("returns invalid_request when refresh_token omits client_id", async () => {
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: "not-used",
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_request",
		);
	});

	it("returns invalid_request when refresh_token is omitted", async () => {
		if (!oauthClient?.client_id || !oauthClient.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret,
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_request",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11035
	 */
	describe("unknown client_id", () => {
		it("returns invalid_client to a public client before looking up the refresh token", async () => {
			const response = await client.$fetch<Record<string, unknown>>(
				"/oauth2/token",
				{
					method: "POST",
					body: new URLSearchParams({
						grant_type: "refresh_token",
						refresh_token: "not-a-real-refresh-token",
						client_id: "unknown-client",
					}),
					headers: {
						"content-type": "application/x-www-form-urlencoded",
					},
				},
			);

			expect(response.error?.status).toBe(400);
			expect(response.error).toMatchObject({
				error: "invalid_client",
				error_description: "client not found",
			});
		});

		it("returns 401 invalid_client to a Basic-authenticated client before looking up the refresh token", async () => {
			let responseHeaders: Headers | undefined;
			const response = await client.$fetch<Record<string, unknown>>(
				"/oauth2/token",
				{
					method: "POST",
					body: new URLSearchParams({
						grant_type: "refresh_token",
						refresh_token: "not-a-real-refresh-token",
					}),
					headers: {
						"content-type": "application/x-www-form-urlencoded",
						authorization: `Basic ${Buffer.from("unknown-client:secret").toString("base64")}`,
					},
					onError(context) {
						responseHeaders = context.response.headers;
					},
				},
			);

			expect(response.error?.status).toBe(401);
			expect((response.error as { error?: string })?.error).toBe(
				"invalid_client",
			);
			expect(responseHeaders?.get("WWW-Authenticate")).toBe(
				'Basic realm="oauth"',
			);
		});
	});

	it("should refresh token with same scopes, opaque access token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: scopes.join(" "),
			},
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(newTokens.data?.scope).toBe(scopes.join(" "));

		// Always expect a new refresh token
		expect(tokens?.refresh_token).not.toEqual(newTokens.data?.refresh_token);
	});

	it("rejects refresh token use by a different client with invalid_grant", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		const otherRedirectUri = `${rpBaseUrl}/api/auth/callback/other`;
		const otherClient = await authorizationServer.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code", "refresh_token"],
				redirect_uris: [otherRedirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(otherClient.client_id).toBeDefined();
		expect(otherClient.client_secret).toBeDefined();

		const { body, headers: tokenHeaders } = await refreshAccessTokenRequest({
			refreshToken: tokens!.refresh_token!,
			options: {
				clientId: otherClient.client_id,
				clientSecret: otherClient.client_secret,
				redirectURI: otherRedirectUri,
			},
			extraParams: {
				scope: scopes.join(" "),
			},
		});
		const result = await client.$fetch<{
			error?: string;
			error_description?: string;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});

		expect((result.error as { error?: string } | null | undefined)?.error).toBe(
			"invalid_grant",
		);
		expect(
			(result.error as { error_description?: string } | null | undefined)
				?.error_description,
		).toBe("invalid refresh token");
	});

	it("should preserve auth_time in id_token after refresh (OIDC Core 1.0 Section 12.2)", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.id_token).toBeDefined();
		expect(tokens?.refresh_token).toBeDefined();

		const originalIdToken = decodeJwt(tokens!.id_token!);
		expect(originalIdToken.auth_time).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: scopes.join(" "),
			},
		});
		const newTokens = await client.$fetch<{
			access_token?: string;
			id_token?: string;
			refresh_token?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body: body,
			headers: headers,
		});
		expect(newTokens.data?.id_token).toBeDefined();

		const refreshedIdToken = decodeJwt(newTokens.data!.id_token!);
		expect(refreshedIdToken.auth_time).toBe(originalIdToken.auth_time);
	});

	it("should refresh token with same scopes, JWT access token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: scopes.join(" "),
			},
			resource: validResource,
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(newTokens.data?.scope).toBe(scopes.join(" "));

		// Always expect a new refresh token
		expect(tokens?.refresh_token).not.toEqual(newTokens.data?.refresh_token);

		const accessToken = await jwtVerify(newTokens.data?.access_token!, jwks, {
			audience: validResource,
			issuer: authServerBaseUrl,
		});
		expect(accessToken.payload.azp).toBe(oauthClient.client_id);
		expect(accessToken.payload.sub).toBeDefined();
		expect(accessToken.payload.iat).toBeDefined();
		expect(accessToken.payload.exp).toBe(newTokens.data?.expires_at);
		expect(accessToken.payload.scope).toBe(scopes.join(" "));
	});

	it("should refresh token with lesser scopes, opaque access token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const newScopes = ["openid", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: newScopes.join(" "),
			},
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(newTokens.data?.scope).toBe(newScopes.join(" "));

		// Always expect a new refresh token
		expect(tokens?.refresh_token).not.toEqual(newTokens.data?.refresh_token);
	});

	it("should refresh token with lesser scopes, JWT access token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const newScopes = ["openid", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: newScopes.join(" "),
			},
			resource: validResource,
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(newTokens.data?.scope).toBe(newScopes.join(" "));

		// Always expect a new refresh token
		expect(tokens?.refresh_token).not.toEqual(newTokens.data?.refresh_token);

		const accessToken = await jwtVerify(newTokens.data?.access_token!, jwks, {
			audience: validResource,
			issuer: authServerBaseUrl,
		});
		expect(accessToken.payload.azp).toBe(oauthClient.client_id);
		expect(accessToken.payload.sub).toBeDefined();
		expect(accessToken.payload.iat).toBeDefined();
		expect(accessToken.payload.exp).toBe(newTokens.data?.expires_at);
		expect(accessToken.payload.scope).toBe(newScopes.join(" "));
	});

	it("should refresh token even when removing offline_scope", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const newScopes = ["openid"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: newScopes.join(" "),
			},
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(tokens?.refresh_token).not.toEqual(newTokens.data?.refresh_token);
		expect(newTokens.data?.scope).toBe(newScopes.join(" "));
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13011
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-6
	 */
	it("preserves the original refresh token scope across narrowed refresh rotations (RFC 6749 §6)", async ({
		expect,
	}) => {
		const publicRedirectUri = `${rpBaseUrl}/api/auth/callback/public-narrow`;
		const publicClient = await authorizationServer.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				redirect_uris: [publicRedirectUri],
				scope: "openid profile offline_access",
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(publicClient.client_id).toBeDefined();

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: publicClient.client_id,
				clientSecret: "",
				redirectURI: publicRedirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: generateRandomString(32),
			scopes: ["openid", "profile", "offline_access"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			method: "GET",
			headers,
			onError(ctx) {
				callbackRedirectUrl = ctx.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		expect(code).toBeTruthy();

		const initial = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: publicRedirectUri,
				client_id: publicClient.client_id,
				code_verifier: codeVerifier,
			}),
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(initial.error).toBeNull();
		expect(initial.data?.scope).toBe("openid profile offline_access");
		const firstRefreshToken = initial.data!.refresh_token!;
		expect(firstRefreshToken).toBeDefined();

		// Narrow the access token scope on refresh (omitting offline_access & profile)
		const narrowed = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: firstRefreshToken,
				client_id: publicClient.client_id,
				scope: "openid",
			}),
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(narrowed.error).toBeNull();
		expect(narrowed.data?.scope).toBe("openid");
		const secondRefreshToken = narrowed.data!.refresh_token!;
		expect(secondRefreshToken).toBeDefined();
		expect(secondRefreshToken).not.toBe(firstRefreshToken);

		// Refreshing secondRefreshToken with no scope parameter restores the original
		// grant scopes and still rotates the refresh token
		const restored = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: secondRefreshToken,
				client_id: publicClient.client_id,
			}),
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(restored.error).toBeNull();
		expect(restored.data?.scope).toBe("openid profile offline_access");
		const thirdRefreshToken = restored.data!.refresh_token!;
		expect(thirdRefreshToken).toBeDefined();
		expect(thirdRefreshToken).not.toBe(secondRefreshToken);

		// Refreshing thirdRefreshToken explicitly requesting the original scopes also succeeds
		const explicitOriginal = await client.$fetch<OAuthTokenResponse>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: thirdRefreshToken,
					client_id: publicClient.client_id,
					scope: "openid profile offline_access",
				}),
				headers: { "content-type": "application/x-www-form-urlencoded" },
			},
		);
		expect(explicitOriginal.error).toBeNull();
		expect(explicitOriginal.data?.scope).toBe("openid profile offline_access");
		expect(explicitOriginal.data?.refresh_token).toBeDefined();
	});

	it("should not refresh token with more scopes", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const newScopes = ["openid", "email", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: {
				scope: newScopes.join(" "),
			},
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.error?.status).toBeDefined();
	});

	it("should prevent replay attacks", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		// Refresh tokens
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken: tokens?.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});
		const newTokens = await client.$fetch<{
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
		expect(newTokens.data?.access_token).toBeDefined();
		expect(newTokens.data?.id_token).toBeDefined();
		expect(newTokens.data?.refresh_token).toBeDefined();
		expect(newTokens.data?.scope).toBe(scopes.join(" "));

		// Replay original tokens
		const replayedTokens = await client.$fetch<{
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
		expect(replayedTokens.error?.status).toBeDefined();

		// New tokens should not work either
		const { body: newBody, headers: newHeaders } =
			await refreshAccessTokenRequest({
				refreshToken: newTokens?.data?.refresh_token!,
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
			});
		const newTokensRefresh = await client.$fetch<{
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
			body: newBody,
			headers: newHeaders,
		});
		expect(newTokensRefresh.error?.status).toBeDefined();
	});

	/**
	 * /oauth2/revoke (RFC 7009) on an active refresh token must mark the row
	 * `revoked` (via the same CAS used in rotation) so that subsequent reuse
	 * trips the family-invalidation guard.
	 *
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-392p-2q2v-4372
	 */
	it("revoke endpoint marks the refresh row revoked and blocks reuse", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile", "offline_access"];
		const tokens = await authorizeForRefreshToken(scopes);
		expect(tokens?.refresh_token).toBeDefined();

		const revoke = await client.$fetch("/oauth2/revoke", {
			method: "POST",
			body: new URLSearchParams({
				token: tokens!.refresh_token!,
				token_type_hint: "refresh_token",
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
			}),
			headers: {
				"content-type": "application/x-www-form-urlencoded",
			},
		});
		expect(revoke.error).toBeNull();

		const context = await authorizationServer.$context;
		const refreshRows = await context.adapter.findMany<{
			id: string;
			revoked: Date | null;
		}>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(refreshRows.length).toBeGreaterThanOrEqual(1);
		// The just-revoked row must carry a `revoked` timestamp.
		expect(refreshRows.some((r) => r.revoked != null)).toBe(true);

		// Reusing the revoked refresh token must trip the family-invalidation
		// guard in handleRefreshTokenGrant (revoked flag → invalidate family).
		const { body: replayBody, headers: replayHeaders } =
			await refreshAccessTokenRequest({
				refreshToken: tokens!.refresh_token!,
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
			});
		const replay = await client.$fetch<{
			error?: string;
		}>("/oauth2/token", {
			method: "POST",
			body: replayBody,
			headers: replayHeaders,
		});
		expect((replay.error as { error?: string } | null | undefined)?.error).toBe(
			"invalid_grant",
		);
	});

	/**
	 * Two requests racing on the same parent refresh token. Rotation and
	 * `revokeRefreshToken` run through the same CAS, so exactly one wins and the
	 * loser fails closed. Each ordering is forced by holding one request at an
	 * adapter call until the other has finished, instead of leaving it to
	 * scheduling.
	 *
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-392p-2q2v-4372
	 */
	describe("concurrent use of the same refresh token", () => {
		async function refresh(refreshToken: string) {
			const { body, headers } = await refreshAccessTokenRequest({
				refreshToken,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			return client.$fetch<{
				access_token?: string;
				refresh_token?: string;
			}>("/oauth2/token", {
				method: "POST",
				body,
				headers,
			});
		}

		function revoke(refreshToken: string) {
			return client.$fetch("/oauth2/revoke", {
				method: "POST",
				body: new URLSearchParams({
					token: refreshToken,
					token_type_hint: "refresh_token",
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret!,
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			});
		}

		/** Pauses the next refresh-token CAS until `release` is called. */
		async function holdNextRefreshTokenCas() {
			const context = await authorizationServer.$context;
			const incrementOne = context.adapter.incrementOne.bind(context.adapter);
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const spy = vi.spyOn(context.adapter, "incrementOne");
			spy.mockImplementation(async (...args) => {
				if (args[0].model === "oauthRefreshToken") {
					spy.mockRestore();
					reached.resolve();
					await released.promise;
				}
				return incrementOne(...args);
			});
			return {
				reached: reached.promise,
				release: released.resolve,
				// Also release, so a failed test never leaves the held request paused.
				restore: () => {
					spy.mockRestore();
					released.resolve();
				},
			};
		}

		/** Pauses the next access-token insert until `release` is called. */
		async function holdNextAccessTokenInsert() {
			const context = await authorizationServer.$context;
			const create = context.adapter.create.bind(context.adapter);
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const spy = vi.spyOn(context.adapter, "create");
			spy.mockImplementation(async (...args) => {
				if (args[0].model === "oauthAccessToken") {
					spy.mockRestore();
					reached.resolve();
					await released.promise;
				}
				return create(...args);
			});
			return {
				reached: reached.promise,
				release: released.resolve,
				restore: () => {
					released.resolve();
					spy.mockRestore();
				},
			};
		}

		async function issueParentRefreshToken() {
			const tokens = await authorizeForRefreshToken([
				"openid",
				"profile",
				"offline_access",
			]);
			expect(tokens?.refresh_token).toBeDefined();
			return tokens!.refresh_token!;
		}

		it("rotates once and fails the other rotation with invalid_grant", async () => {
			const parentToken = await issueParentRefreshToken();
			const cas = await holdNextRefreshTokenCas();
			try {
				// Both requests read the parent before either CAS runs.
				const losing = refresh(parentToken);
				await cas.reached;
				const rotated = await refresh(parentToken);
				cas.release();
				const lost = await losing;

				expect(rotated.error).toBeNull();
				expect(lost.error).toMatchObject({ error: "invalid_grant" });
				// The loser leaves the winner's new refresh token usable.
				const next = await refresh(rotated.data!.refresh_token!);
				expect(next.error).toBeNull();
				expect(next.data?.refresh_token).toBeDefined();
				// Reusing the rotated parent still revokes the family.
				expect((await refresh(parentToken)).error).toMatchObject({
					error: "invalid_grant",
				});
			} finally {
				cas.restore();
			}
		});

		/**
		 * A request that reads the parent after the other's CAS presents a reused
		 * token, so it revokes the family (RFC 9700 §4.14.2), including the new
		 * refresh token the winner is still issuing.
		 *
		 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
		 */
		it("fails an in-flight rotation with invalid_grant when reuse revokes its family", async () => {
			const parentToken = await issueParentRefreshToken();
			const insert = await holdNextAccessTokenInsert();
			try {
				const rotating = refresh(parentToken);
				await insert.reached;
				const reused = await refresh(parentToken);
				insert.release();
				const rotated = await rotating;

				expect(reused.error).toMatchObject({ error: "invalid_grant" });
				expect(rotated.error).toMatchObject({ error: "invalid_grant" });
			} finally {
				insert.restore();
			}
		});

		it("fails the revoke closed when the rotation wins", async () => {
			const parentToken = await issueParentRefreshToken();
			const cas = await holdNextRefreshTokenCas();
			try {
				const revoking = revoke(parentToken);
				await cas.reached;
				const rotated = await refresh(parentToken);
				cas.release();
				const revoked = await revoking;

				expect(rotated.error).toBeNull();
				expect(rotated.data?.refresh_token).toBeDefined();
				// Known bug: RFC 7009 §2.2 expects 200 for an already-invalid token,
				// but the endpoint's invalid-token catch never matches. Flip this
				// to 200 when that is fixed; the family teardown below must stay.
				expect(revoked.error).toMatchObject({
					status: 400,
					error: "invalid_request",
				});
				// The losing revoke tears down the family, including the new token.
				expect(
					(await refresh(rotated.data!.refresh_token!)).error,
				).toMatchObject({ error: "invalid_grant" });
				expect((await refresh(parentToken)).error).toMatchObject({
					error: "invalid_grant",
				});
			} finally {
				cas.restore();
			}
		});

		it("fails the rotation with invalid_grant when the revoke wins", async () => {
			const parentToken = await issueParentRefreshToken();
			const cas = await holdNextRefreshTokenCas();
			try {
				const rotating = refresh(parentToken);
				await cas.reached;
				const revoked = await revoke(parentToken);
				cas.release();
				const rotated = await rotating;

				expect(revoked.error).toBeNull();
				expect(rotated.error).toMatchObject({ error: "invalid_grant" });
				expect((await refresh(parentToken)).error).toMatchObject({
					error: "invalid_grant",
				});
			} finally {
				cas.restore();
			}
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11132
	 * @see https://github.com/better-auth/better-auth/issues/12222
	 */
	describe("refresh after the issuing session ended", () => {
		async function refresh(
			refreshToken: string,
			params?: { scope?: string; opaque?: boolean },
		) {
			const { body, headers: tokenHeaders } = await refreshAccessTokenRequest({
				refreshToken,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
				extraParams: params?.scope ? { scope: params.scope } : undefined,
				resource: params?.opaque ? undefined : validResource,
			});
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				body,
				headers: tokenHeaders,
			});
		}

		async function introspectAccessToken(token: string) {
			return client.oauth2.introspect(
				{
					client_id: oauthClient!.client_id,
					client_secret: oauthClient!.client_secret,
					token,
					token_type_hint: "access_token",
				},
				{ headers: { "content-type": "application/x-www-form-urlencoded" } },
			);
		}

		function fetchUserinfo(accessToken: string) {
			return client.$fetch<Record<string, unknown>>("/oauth2/userinfo", {
				headers: { Authorization: `Bearer ${accessToken}` },
			});
		}

		/** Each test gets its own session so ending it leaves the others alone. */
		async function signInAndAuthorize() {
			const { headers: sessionHeaders } = await signInWithTestUser();
			const session = await authorizationServer.api.getSession({
				headers: sessionHeaders,
			});
			const tokens = await authorizeForRefreshToken(
				["openid", "profile", "offline_access"],
				sessionHeaders,
			);
			return {
				headers: sessionHeaders,
				sessionId: session!.session.id,
				tokens: tokens!,
			};
		}

		async function expireSession(sessionId: string) {
			const context = await authorizationServer.$context;
			await context.adapter.update({
				model: "session",
				where: [{ field: "id", value: sessionId }],
				update: { expiresAt: new Date(Date.now() - 60_000) },
			});
		}

		it("keeps the sid while the session is live", async () => {
			const { sessionId, tokens } = await signInAndAuthorize();

			const refreshed = await refresh(tokens.refresh_token!);
			expect(refreshed.error).toBeNull();
			const accessToken = refreshed.data!.access_token!;
			expect(decodeJwt(accessToken).sid).toBe(sessionId);

			const introspection = await introspectAccessToken(accessToken);
			expect(introspection.data).toMatchObject({
				active: true,
				sid: sessionId,
			});
		});

		it("omits the sid when the session expired but still exists", async () => {
			const { sessionId, tokens } = await signInAndAuthorize();
			await expireSession(sessionId);

			const refreshed = await refresh(tokens.refresh_token!);
			expect(refreshed.error).toBeNull();
			const accessToken = refreshed.data!.access_token!;
			expect(decodeJwt(accessToken).sid).toBeUndefined();

			const introspection = await introspectAccessToken(accessToken);
			expect(introspection.data).toMatchObject({ active: true });
			expect(introspection.data?.sid).toBeUndefined();

			const userinfo = await fetchUserinfo(accessToken);
			expect(userinfo.error).toBeNull();
			expect(userinfo.data?.sub).toBeDefined();
		});

		it("omits the sid when the session was deleted", async () => {
			const { sessionId, tokens } = await signInAndAuthorize();
			const context = await authorizationServer.$context;
			await context.adapter.delete({
				model: "session",
				where: [{ field: "id", value: sessionId }],
			});

			const refreshed = await refresh(tokens.refresh_token!);
			expect(refreshed.error).toBeNull();
			const accessToken = refreshed.data!.access_token!;
			expect(decodeJwt(accessToken).sid).toBeUndefined();

			const introspection = await introspectAccessToken(accessToken);
			expect(introspection.data).toMatchObject({ active: true });
			expect(introspection.data?.sid).toBeUndefined();
		});

		it("omits the sid when deleting the session cleared the refresh token's link", async () => {
			const { sessionId, tokens } = await signInAndAuthorize();
			// A database that enforces the foreign key sets sessionId to null when
			// the session row is deleted.
			const context = await authorizationServer.$context;
			await context.adapter.updateMany({
				model: "oauthRefreshToken",
				where: [{ field: "sessionId", value: sessionId }],
				update: { sessionId: null },
			});
			await context.adapter.delete({
				model: "session",
				where: [{ field: "id", value: sessionId }],
			});

			const refreshed = await refresh(tokens.refresh_token!);
			expect(refreshed.error).toBeNull();
			const accessToken = refreshed.data!.access_token!;
			expect(decodeJwt(accessToken).sid).toBeUndefined();

			const introspection = await introspectAccessToken(accessToken);
			expect(introspection.data).toMatchObject({ active: true });
			expect(introspection.data?.sid).toBeUndefined();
		});

		/**
		 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#BCActions
		 */
		describe("refresh token without offline_access", () => {
			/**
			 * Strips `offline_access` from the stored refresh token row for `sessionId`
			 * to exercise session-bound refresh tokens without `offline_access`.
			 */
			async function dropOfflineAccess(
				sessionId: string,
				refreshToken: string,
			) {
				const context = await authorizationServer.$context;
				await context.adapter.updateMany({
					model: "oauthRefreshToken",
					where: [{ field: "sessionId", value: sessionId }],
					update: { scopes: ["openid", "profile"] },
				});
				return refreshToken;
			}

			function introspectRefreshToken(token: string) {
				return client.oauth2.introspect(
					{
						client_id: oauthClient!.client_id,
						client_secret: oauthClient!.client_secret,
						token,
						token_type_hint: "refresh_token",
					},
					{
						headers: { "content-type": "application/x-www-form-urlencoded" },
					},
				);
			}

			/** Pauses the next session lookup until `release` is called. */
			async function holdNextSessionLookup() {
				const context = await authorizationServer.$context;
				const findOne = context.adapter.findOne.bind(context.adapter);
				const reached = Promise.withResolvers<void>();
				const released = Promise.withResolvers<void>();
				const spy = vi.spyOn(context.adapter, "findOne");
				spy.mockImplementation(async (...args) => {
					if (args[0].model === "session") {
						spy.mockRestore();
						reached.resolve();
						await released.promise;
					}
					return findOne(...args);
				});
				return {
					reached: reached.promise,
					release: released.resolve,
					restore: () => {
						spy.mockRestore();
						released.resolve();
					},
				};
			}

			it("rejects the refresh once its session expired", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				const sessionBoundRefreshToken = await dropOfflineAccess(
					sessionId,
					tokens.refresh_token!,
				);
				await expireSession(sessionId);

				const refreshed = await refresh(sessionBoundRefreshToken, {
					opaque: true,
				});
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const introspection = await introspectRefreshToken(
					sessionBoundRefreshToken,
				);
				expect(introspection.data).toMatchObject({ active: false });
			});

			it("rejects the refresh once deleting its session cleared the link", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				const sessionBoundRefreshToken = await dropOfflineAccess(
					sessionId,
					tokens.refresh_token!,
				);
				// A database that enforces the foreign key sets sessionId to null
				// when the session row is deleted.
				const context = await authorizationServer.$context;
				await context.adapter.updateMany({
					model: "oauthRefreshToken",
					where: [{ field: "sessionId", value: sessionId }],
					update: { sessionId: null },
				});
				await context.adapter.delete({
					model: "session",
					where: [{ field: "id", value: sessionId }],
				});

				const refreshed = await refresh(sessionBoundRefreshToken, {
					opaque: true,
				});
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const introspection = await introspectRefreshToken(
					sessionBoundRefreshToken,
				);
				expect(introspection.data).toMatchObject({ active: false });
			});

			it("rejects a refresh that read the token before sign-out ended the session", async () => {
				const { headers, sessionId, tokens } = await signInAndAuthorize();
				const sessionBoundRefreshToken = await dropOfflineAccess(
					sessionId,
					tokens.refresh_token!,
				);

				const lookup = await holdNextSessionLookup();
				try {
					const refreshing = refresh(sessionBoundRefreshToken);
					// A refresh that fails before the lookup must not hang the test.
					await Promise.race([lookup.reached, refreshing]);
					await authorizationServer.api.signOut({ headers });
					lookup.release();

					const refreshed = await refreshing;
					expect(refreshed.error).toMatchObject({ error: "invalid_grant" });
				} finally {
					lookup.restore();
				}
			});

			it("keeps the client's offline grants after it presents the token following sign-out", async () => {
				const offline = await signInAndAuthorize();
				const signedOut = await signInAndAuthorize();
				const sessionBoundRefreshToken = await dropOfflineAccess(
					signedOut.sessionId,
					signedOut.tokens.refresh_token!,
				);
				await authorizationServer.api.signOut({ headers: signedOut.headers });

				const refreshed = await refresh(sessionBoundRefreshToken);
				expect(refreshed.error).toMatchObject({
					error: "invalid_grant",
					error_description: "invalid refresh token",
				});

				const offlineRefresh = await refresh(offline.tokens.refresh_token!);
				expect(offlineRefresh.error).toBeNull();
			});

			it("keeps the client's offline grants when a revoked token is presented after its session expired", async () => {
				const offline = await signInAndAuthorize();
				const signedOut = await signInAndAuthorize();
				const sessionBoundRefreshToken = await dropOfflineAccess(
					signedOut.sessionId,
					signedOut.tokens.refresh_token!,
				);
				// The session expires in place, so the row keeps its sessionId.
				const context = await authorizationServer.$context;
				await context.adapter.updateMany({
					model: "oauthRefreshToken",
					where: [{ field: "sessionId", value: signedOut.sessionId }],
					update: { revoked: new Date() },
				});
				await expireSession(signedOut.sessionId);

				const refreshed = await refresh(sessionBoundRefreshToken);
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const offlineRefresh = await refresh(offline.tokens.refresh_token!);
				expect(offlineRefresh.error).toBeNull();
			});

			it("allows narrowing the access token scope once the session ended while preserving offline_access on the rotated refresh token", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				await expireSession(sessionId);

				const narrowed = await refresh(tokens.refresh_token!, {
					scope: "openid profile",
				});
				expect(narrowed.error).toBeNull();
				expect(narrowed.data?.scope).toBe("openid profile");
				expect(decodeJwt(narrowed.data!.access_token!).sid).toBeUndefined();

				const refreshed = await refresh(narrowed.data!.refresh_token!);
				expect(refreshed.error).toBeNull();
				expect(refreshed.data?.scope).toContain("offline_access");
			});

			it("allows a refresh whose resource policy filters offline_access from the access token once the session ended while preserving offline_access on the rotated refresh token", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				await expireSession(sessionId);
				const context = await authorizationServer.$context;
				const setAllowedScopes = (allowedScopes: string[] | null) =>
					context.adapter.update({
						model: "oauthResource",
						where: [{ field: "identifier", value: validResource }],
						update: { allowedScopes },
					});

				let rotatedRefreshToken: string | undefined;
				await setAllowedScopes(["openid", "profile"]);
				try {
					const filtered = await refresh(tokens.refresh_token!);
					expect(filtered.error).toBeNull();
					expect(filtered.data?.scope).toBe("openid profile");
					expect(decodeJwt(filtered.data!.access_token!).sid).toBeUndefined();
					rotatedRefreshToken = filtered.data?.refresh_token;
				} finally {
					await setAllowedScopes(null);
				}

				expect(rotatedRefreshToken).toBeDefined();
				const refreshed = await refresh(rotatedRefreshToken!);
				expect(refreshed.error).toBeNull();
				expect(refreshed.data?.scope).toContain("offline_access");
			});
		});
	});
});

describe("oauth token - refresh_token reuse interval", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validAudience = "https://reuse-api.example.com";
	const otherAudience = "https://other-reuse-api.example.com";
	let refreshTokenResponseCalls = 0;
	const {
		auth: authorizationServer,
		signInWithTestUser,
		customFetchImpl,
	} = await getTestInstance({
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
				resources: [validAudience, otherAudience],
				enforcePerClientResources: false,
				refreshTokenReuseInterval: 30,
				customTokenResponseFields({ grantType }) {
					if (grantType !== "refresh_token") {
						return {};
					}
					refreshTokenResponseCalls += 1;
					return {
						refresh_call: `${refreshTokenResponseCalls}`,
					};
				},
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
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;
	const state = "123";

	async function createOAuthClient() {
		const response = await authorizationServer.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		return response;
	}

	async function authorizeForRefreshToken(scopes: string[]) {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const callbackUrl = new URL(callbackRedirectUrl);
		const { body, headers } = await authorizationCodeRequest({
			code: callbackUrl.searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers,
		});
		expect(tokens.data?.refresh_token).toBeDefined();
		return tokens.data!;
	}

	async function refresh(
		refreshToken: string,
		params?: { resource?: string | string[]; scope?: string },
	) {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			extraParams: params?.scope ? { scope: params.scope } : undefined,
			resource: params?.resource,
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers,
		});
	}

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8512
	 */
	it("replays the same response inside the refresh token reuse interval", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);

		const firstRefresh = await refresh(tokens.refresh_token!);
		expect(firstRefresh.error).toBeNull();
		expect(firstRefresh.data?.refresh_token).toBeDefined();
		expect(firstRefresh.data?.refresh_call).toBe("1");

		const replay = await refresh(tokens.refresh_token!);
		expect(replay.error).toBeNull();
		expect(replay.data).toMatchObject({
			access_token: firstRefresh.data?.access_token,
			expires_at: firstRefresh.data?.expires_at,
			token_type: firstRefresh.data?.token_type,
			refresh_token: firstRefresh.data?.refresh_token,
			scope: firstRefresh.data?.scope,
			id_token: firstRefresh.data?.id_token,
			refresh_call: "1",
		});
		expect(replay.data?.expires_in).toBeLessThanOrEqual(
			firstRefresh.data!.expires_in!,
		);
		expect(refreshTokenResponseCalls).toBe(1);

		const next = await refresh(firstRefresh.data!.refresh_token!);
		expect(next.error).toBeNull();
		expect(next.data?.refresh_token).toBeDefined();
		expect(next.data?.refresh_token).not.toEqual(
			firstRefresh.data?.refresh_token,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8512
	 */
	it("replays equivalent requests when scope and resource order differ", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);

		const firstRefresh = await refresh(tokens.refresh_token!, {
			scope: "profile openid offline_access",
			resource: [validAudience, otherAudience],
		});
		expect(firstRefresh.error).toBeNull();
		expect(firstRefresh.data?.refresh_token).toBeDefined();
		expect(firstRefresh.data?.refresh_call).toBe("1");

		const replay = await refresh(tokens.refresh_token!, {
			scope: "offline_access profile openid",
			resource: [otherAudience, validAudience],
		});
		expect(replay.error).toBeNull();
		expect(replay.data).toMatchObject({
			access_token: firstRefresh.data?.access_token,
			expires_at: firstRefresh.data?.expires_at,
			token_type: firstRefresh.data?.token_type,
			refresh_token: firstRefresh.data?.refresh_token,
			scope: firstRefresh.data?.scope,
			id_token: firstRefresh.data?.id_token,
			refresh_call: "1",
		});
		expect(refreshTokenResponseCalls).toBe(1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10145
	 */
	it("returns the rotated token response when storing the replay cache fails", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const originalUpdate = context.adapter.update.bind(context.adapter);
		const update = vi.spyOn(context.adapter, "update");
		const loggerError = vi
			.spyOn(context.logger, "error")
			.mockImplementation(() => undefined);
		update.mockImplementation(async (...args) => {
			const [params] = args;
			if (
				params.model === "oauthRefreshToken" &&
				Object.prototype.hasOwnProperty.call(
					params.update,
					"rotationReplayResponse",
				)
			) {
				throw new Error("replay cache unavailable");
			}
			return originalUpdate(...args);
		});

		try {
			const firstRefresh = await refresh(tokens.refresh_token!);
			expect(firstRefresh.error).toBeNull();
			expect(firstRefresh.data?.refresh_token).toBeDefined();
			expect(firstRefresh.data?.refresh_call).toBe("1");
			expect(loggerError).toHaveBeenCalledWith(
				"failed to store refresh token rotation replay",
				expect.any(Error),
			);

			const next = await refresh(firstRefresh.data!.refresh_token!);
			expect(next.error).toBeNull();
			expect(next.data?.refresh_token).toBeDefined();
			expect(next.data?.refresh_call).toBe("2");
		} finally {
			update.mockRestore();
			loggerError.mockRestore();
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8512
	 */
	it("does not replay a cached response for a different resource", async () => {
		oauthClient = await createOAuthClient();
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);

		const firstRefresh = await refresh(tokens.refresh_token!, {
			resource: validAudience,
		});
		expect(firstRefresh.error).toBeNull();
		expect(firstRefresh.data?.refresh_token).toBeDefined();

		const mismatchedReplay = await refresh(tokens.refresh_token!, {
			resource: otherAudience,
		});
		expect((mismatchedReplay.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);

		const next = await refresh(firstRefresh.data!.refresh_token!);
		expect(next.error).toBeNull();
		expect(next.data?.refresh_token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8512
	 */
	it("invalidates the family after the reuse interval expires", async () => {
		oauthClient = await createOAuthClient();
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const firstRefresh = await refresh(tokens.refresh_token!);
		expect(firstRefresh.error).toBeNull();
		expect(firstRefresh.data?.refresh_token).toBeDefined();

		const context = await authorizationServer.$context;
		const rotatedRows = await context.adapter.findMany<{
			id: string;
			rotationReplayResponse?: string | null;
		}>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient!.client_id }],
		});
		const rotatedRow = rotatedRows.find((row) => row.rotationReplayResponse);
		expect(rotatedRow?.id).toBeDefined();
		await context.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: rotatedRow!.id }],
			update: {
				rotationReplayExpiresAt: new Date(0),
			},
		});

		const replay = await refresh(tokens.refresh_token!);
		expect((replay.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);

		const childReplay = await refresh(firstRefresh.data!.refresh_token!);
		expect((childReplay.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);
	});
});

describe("oauth token - client_credentials", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const allScopes = ["openid", "profile", "email", "read:posts", "write:posts"];
	const clientScopes = ["read:posts", "write:posts"];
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
				allowDynamicClientRegistration: true,
				scopes: allScopes,
				clientPrivileges: () => true,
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
	let jwks: ReturnType<typeof createLocalJWKSet>;

	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				scope: clientScopes.join(" "),
				client_credentials_scopes: clientScopes,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		expect(response?.scope).toEqual(clientScopes.join(" "));
		oauthClient = response;

		// Get jwks
		const jwksResult = await client.$fetch<
			Parameters<typeof createLocalJWKSet>[0]
		>("/jwks", { method: "GET" });
		if (!jwksResult.data) {
			throw new Error("Unable to fetch jwks");
		}
		jwks = createLocalJWKSet(jwksResult.data);
	});

	it("should obtain an opaque access token", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["read:posts"];
		const { body, headers } = await clientCredentialsTokenRequest({
			authentication: "basic",
			scope: scopes.join(" "),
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
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));
		expect(tokens.data?.expires_in).toBe(3600);
		expect(tokens.data?.expires_at).toBeDefined();
	});

	it("lets an admin disable and re-enable a client without deleting it", async () => {
		const registered = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:posts"],
			},
		});
		if (!registered.client_secret) throw new Error("missing client secret");
		const requestToken = () =>
			client.$fetch<{ access_token?: string }>("/oauth2/token", {
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					resource: validResource,
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(`${registered.client_id}:${registered.client_secret}`).toString("base64")}`,
				},
			});

		const issuedToken = (await requestToken()).data?.access_token;
		expect(issuedToken).toBeDefined();
		const resourceServer = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: "client_secret_post",
			},
		});
		if (!resourceServer.client_secret)
			throw new Error("missing resource server secret");
		await auth.api.adminLinkClientResource({
			headers,
			params: {
				identifier: encodeURIComponent(validResource),
				client_id: resourceServer.client_id,
			},
		});
		const introspect = () =>
			client.oauth2.introspect(
				{
					client_id: resourceServer.client_id,
					client_secret: resourceServer.client_secret,
					token: issuedToken!,
				},
				{ headers: { "content-type": "application/x-www-form-urlencoded" } },
			);
		const initialIntrospection = await introspect();
		expect(initialIntrospection.error).toBeNull();
		expect(initialIntrospection.data?.active).toBe(true);
		const disabled = await auth.api.adminUpdateOAuthClient({
			headers,
			body: { client_id: registered.client_id, update: { disabled: true } },
		});
		expect(disabled.disabled).toBe(true);
		expect((await introspect()).data).toEqual({ active: false });
		const blocked = await requestToken();
		expect(blocked.error?.status).toBe(401);
		expect((blocked.error as { error?: string } | null)?.error).toBe(
			"invalid_client",
		);

		const userUpdate = await client.$fetch<OAuthClient>(
			"/oauth2/update-client",
			{
				method: "POST",
				body: {
					client_id: registered.client_id,
					update: { disabled: false },
				},
			},
		);
		expect(userUpdate.data?.disabled).toBe(true);
		const enabled = await auth.api.adminUpdateOAuthClient({
			headers,
			body: { client_id: registered.client_id, update: { disabled: false } },
		});
		expect(enabled.disabled).toBe(false);
		expect((await requestToken()).data?.access_token).toBeDefined();
	});

	it("returns invalid_request when client_credentials omits client_id", async () => {
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({ grant_type: "client_credentials" }),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_request",
		);
	});

	it("rejects repeated form client authentication fields", async () => {
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams([
					["grant_type", "client_credentials"],
					["client_id", "repeated-auth-client"],
					["client_secret", "first"],
					["client_secret", "second"],
				]),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_request",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10752#pullrequestreview-4910497732
	 */
	it("rejects repeated non-empty form client IDs", async () => {
		if (!oauthClient?.client_id || !oauthClient.client_secret) {
			throw new Error("OAuth client was not created");
		}

		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams([
					["grant_type", "client_credentials"],
					["client_id", oauthClient.client_id],
					["client_id", "duplicate-client"],
					["scope", "read:posts"],
				]),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(
						`${oauthClient.client_id}:${oauthClient.client_secret}`,
					).toString("base64")}`,
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_request",
		);
	});

	it("rejects a secret method different from the registered method", async () => {
		if (!oauthClient?.client_id || !oauthClient.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret,
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
		expect(
			(response.error as { error_description?: string })?.error_description,
		).toContain("registered for client_secret_basic");
	});

	/**
	 * @see https://github.com/croffasia/itsaplan/issues/564
	 */
	it("reports an unknown client_id as a client that was not found", async () => {
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: "no-such-client",
					client_secret: "no-such-secret",
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);

		expect(response.error).toMatchObject({
			error: "invalid_client",
			error_description: "client not found",
		});
	});

	it("returns 400 for failed client_secret_post authentication", async () => {
		const postClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: "client_secret_post",
				client_credentials_scopes: ["read:posts"],
			},
		});
		if (!postClient?.client_id) {
			throw Error("client_secret_post client was not created");
		}

		let responseHeaders: Headers | undefined;
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: postClient.client_id,
					client_secret: "wrong-secret",
				}),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
				onError(context) {
					responseHeaders = context.response.headers;
				},
			},
		);

		expect(response.error?.status).toBe(400);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
		expect(responseHeaders?.has("WWW-Authenticate")).toBe(false);
	});

	it("challenges failed client_secret_basic authentication", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		let responseHeaders: Headers | undefined;
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({ grant_type: "client_credentials" }),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(`${oauthClient.client_id}:wrong-secret`).toString("base64")}`,
				},
				onError(context) {
					responseHeaders = context.response.headers;
				},
			},
		);

		expect(response.error?.status).toBe(401);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
		expect(responseHeaders?.get("WWW-Authenticate")).toBe(
			'Basic realm="oauth"',
		);
	});

	it("challenges client_secret_basic authentication without a secret", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		let responseHeaders: Headers | undefined;
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({ grant_type: "client_credentials" }),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(`${oauthClient.client_id}:`).toString("base64")}`,
				},
				onError(context) {
					responseHeaders = context.response.headers;
				},
			},
		);

		expect(response.error?.status).toBe(401);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
		expect(responseHeaders?.get("WWW-Authenticate")).toBe(
			'Basic realm="oauth"',
		);
	});

	it("challenges an unknown client_secret_basic client", async () => {
		let responseHeaders: Headers | undefined;
		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({ grant_type: "client_credentials" }),
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from("unknown-client:secret").toString("base64")}`,
				},
				onError(context) {
					responseHeaders = context.response.headers;
				},
			},
		);

		expect(response.error?.status).toBe(401);
		expect((response.error as { error?: string })?.error).toBe(
			"invalid_client",
		);
		expect(responseHeaders?.get("WWW-Authenticate")).toBe(
			'Basic realm="oauth"',
		);
	});

	it("should match created client scopes", async ({ expect }) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { body, headers } = await clientCredentialsTokenRequest({
			authentication: "basic",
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
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(clientScopes.join(" "));
		expect(tokens.data?.expires_in).toBe(3600);
		expect(tokens.data?.expires_at).toBeDefined();
	});

	it("should obtain a JWT access token", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["read:posts"];
		const { body, headers } = await clientCredentialsTokenRequest({
			authentication: "basic",
			scope: scopes.join(" "),
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			resource: validResource,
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
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBe(scopes.join(" "));
		expect(tokens.data?.expires_in).toBe(3600);
		expect(tokens.data?.expires_at).toBeDefined();

		const accessToken = await jwtVerify(tokens.data?.access_token!, jwks, {
			audience: validResource,
			issuer: authServerBaseUrl,
		});
		expect(accessToken.payload.azp).toBe(oauthClient.client_id);
		expect(accessToken.payload.sub).toBe(oauthClient.client_id);
		expect(accessToken.payload.iat).toBeDefined();
		expect(accessToken.payload.exp).toBe(tokens.data?.expires_at);
		expect(accessToken.payload.scope).toBe(scopes.join(" "));
	});

	it("rejects a client_credentials scope outside the administrator-owned ceiling", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { body, headers } = await clientCredentialsTokenRequest({
			authentication: "basic",
			scope: "delete:posts",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch("/oauth2/token", {
			method: "POST",
			body,
			headers,
		});
		expect(tokens.error?.status).toBe(400);
		expect((tokens.error as { error?: string } | null)?.error).toBe(
			"invalid_scope",
		);
	});
});

describe("oauth token - customIdTokenClaims precedence", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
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
				customIdTokenClaims: () => ({
					given_name: "CustomFirst",
					family_name: "CustomLast",
					custom_field: "custom_value",
				}),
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
	let jwks: ReturnType<typeof createLocalJWKSet>;

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toBeDefined();
		oauthClient = response;

		const jwksResult = await client.$fetch<
			Parameters<typeof createLocalJWKSet>[0]
		>("/jwks", { method: "GET" });
		if (!jwksResult.data) {
			throw new Error("Unable to fetch jwks");
		}
		jwks = createLocalJWKSet(jwksResult.data);
	});

	it("custom claims can add profile claim names to id_token", async ({
		expect,
	}) => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile"];
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).not.toBe("");
		expect(callbackRedirectUrl).toContain(redirectUri);

		const callbackUrl = new URL(callbackRedirectUrl);
		const code = callbackUrl.searchParams.get("code");
		const returnedState = callbackUrl.searchParams.get("state");

		expect(code).toBeTruthy();
		expect(returnedState).toBe(state);

		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code: code!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<{
			id_token?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});

		expect(tokens.data?.id_token).toBeDefined();
		const idToken = await jwtVerify(tokens.data?.id_token!, jwks);

		// First-party custom claims can deliberately place profile claims in the
		// ID token, even though scopes now place them on UserInfo by default.
		expect(idToken.payload.given_name).toBe("CustomFirst");
		expect(idToken.payload.family_name).toBe("CustomLast");
		expect(idToken.payload.custom_field).toBe("custom_value");

		expect(idToken.payload.name).toBeUndefined();
		expect(idToken.payload.sub).toBeDefined();
	});
});

describe("oauth token - config", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;

	const state = "123";
	const scopes = [
		"openid",
		"email",
		"profile",
		"offline_access",
		"read:payments", // should use scopeExpirations 30m
		"write:payments", // should use scopeExpirations 5m
		"read:profile", // should use default
	];

	async function createTestInstance(opts?: {
		oauthProviderConfig?: Omit<
			OAuthOptions<Scope[]>,
			"loginPage" | "consentPage"
		>;
	}) {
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
						clientPrivileges: () => true,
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
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				client_credentials_scopes: [
					"read:payments",
					"write:payments",
					"read:profile",
				],
			},
		});

		return {
			client,
			oauthClient: registeredClient,
		};
	}

	async function createAuthUrl(
		credentials: ProviderOptions,
		overrides?: Partial<Parameters<typeof createAuthorizationURL>[0]>,
	) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: credentials,
			redirectURI: redirectUri,
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
			...overrides,
		});
		return {
			url,
			codeVerifier,
		};
	}

	// Client Credentials Grant
	it.for([
		{
			testScopes: ["read:payments"],
			result: 1800, // 30m lowest
		},
		{
			testScopes: ["read:payments", "write:payments"],
			result: 300, // 5m lowest
		},
		{
			testScopes: ["read:profile"],
			result: 7200, // m2m expiresIn 2hr
		},
	])(
		"scopeExpirations - access token expiration $testScopes",
		async ({ testScopes, result }) => {
			const { client, oauthClient } = await createTestInstance({
				oauthProviderConfig: {
					m2mAccessTokenExpiresIn: 7200,
					scopeExpirations: {
						"read:payments": "30m",
						"write:payments": "5m",
					},
				},
			});
			// Client credentials
			const tokens = await client.oauth2.token(
				{
					resource: validResource,
					grant_type: "client_credentials",
					client_id: oauthClient?.client_id,
					client_secret: oauthClient?.client_secret,
					scope: testScopes.join(" "),
				},
				{
					headers: {
						accept: "application/json",
						"content-type": "application/x-www-form-urlencoded",
					},
				},
			);
			expect(tokens.data?.expires_in).toBe(result); // 5m lowest
			// NOTE: verification is done in other tests (we only care about the exp fields in this test)
			const accessToken = decodeJwt(tokens.data?.access_token ?? "");
			expect((accessToken.exp ?? 0) - (accessToken.iat ?? 0)).toBe(result); // 5m lowest
		},
	);

	// Authorization Code and Refresh Token grants
	it.for([
		{
			testScopes: ["read:payments", "offline_access"],
			result: 1800, // 30m lowest
		},
		{
			testScopes: ["read:payments", "write:payments", "offline_access"],
			result: 300, // 5m lowest
		},
		{
			testScopes: ["profile", "offline_access"],
			result: 7200, // accessTokenExpiresIn 2hr
		},
	])(
		"scopeExpirations - access token expiration $testScopes",
		async ({ testScopes, result }) => {
			const { client, oauthClient } = await createTestInstance({
				oauthProviderConfig: {
					accessTokenExpiresIn: 7200,
					scopeExpirations: {
						"read:payments": "30m",
						"write:payments": "5m",
					},
				},
			});
			const { url: authUrl, codeVerifier } = await createAuthUrl(
				{
					clientId: oauthClient?.client_id!,
					clientSecret: oauthClient?.client_secret,
				},
				{
					scopes: testScopes,
				},
			);
			let callbackRedirectUrl = "";
			await client.$fetch(authUrl.toString(), {
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			expect(callbackRedirectUrl).toContain(redirectUri);
			expect(callbackRedirectUrl).toContain(`code=`);
			expect(callbackRedirectUrl).toContain(`state=123`);
			const url = new URL(callbackRedirectUrl);

			// Authorization code
			const tokens = await client.oauth2.token(
				{
					code: url.searchParams.get("code")!,
					code_verifier: codeVerifier,
					grant_type: "authorization_code",
					resource: validResource,
					client_id: oauthClient?.client_id,
					client_secret: oauthClient?.client_secret,
					redirect_uri: redirectUri,
				},
				{
					headers: {
						accept: "application/json",
						"content-type": "application/x-www-form-urlencoded",
					},
				},
			);
			expect(tokens.data?.expires_in).toBe(result); // 5m lowest
			// NOTE: verification is done in other tests (we only care about the exp fields in this test)
			const accessToken = decodeJwt(tokens.data?.access_token ?? "");
			expect((accessToken.exp ?? 0) - (accessToken.iat ?? 0)).toBe(result); // 5m lowest

			// Refresh token
			const refreshedTokens = await client.oauth2.token(
				{
					resource: validResource,
					refresh_token: tokens.data?.refresh_token,
					grant_type: "refresh_token",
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
			expect(refreshedTokens.data?.expires_in).toBe(result); // 5m lowest
			// NOTE: verification is done in other tests (we only care about the exp fields in this test)
			const refreshedAccessToken = decodeJwt(
				refreshedTokens.data?.access_token ?? "",
			);
			expect(
				(refreshedAccessToken.exp ?? 0) - (refreshedAccessToken.iat ?? 0),
			).toBe(result); // 5m lowest
		},
	);

	it("opaqueAccessTokenPrefix - client_credentials", async () => {
		const prefix = "hello_";
		const testScopes = ["read:profile"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					opaqueAccessToken: prefix,
				},
			},
		});
		// Client credentials
		const tokens = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				scope: testScopes.join(" "),
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(tokens.data?.access_token?.startsWith(prefix)).toBeTruthy();
	});

	it("opaqueAccessTokenPrefix, refreshTokenPrefix - code_authorization, refresh_token", async () => {
		const accessTokenPrefix = "hello__ac_";
		const refreshTokenPrefix = "hello_rt_";
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					opaqueAccessToken: accessTokenPrefix,
					refreshToken: refreshTokenPrefix,
				},
			},
		});
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			clientId: oauthClient?.client_id!,
			clientSecret: oauthClient?.client_secret,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		const url = new URL(callbackRedirectUrl);

		// Authorization code
		const tokens = await client.oauth2.token(
			{
				code: url.searchParams.get("code")!,
				code_verifier: codeVerifier,
				grant_type: "authorization_code",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(
			tokens.data?.access_token?.startsWith(accessTokenPrefix),
		).toBeTruthy();
		if ("refresh_token" in (tokens.data ?? {})) {
			expect(
				(tokens.data as { refresh_token?: string }).refresh_token?.startsWith(
					refreshTokenPrefix,
				),
			).toBeTruthy();
		} else {
			expect.unreachable();
		}

		// Refresh token
		const refreshedTokens = await client.oauth2.token(
			{
				refresh_token: tokens.data?.refresh_token,
				grant_type: "refresh_token",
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
		expect(
			refreshedTokens.data?.access_token?.startsWith(accessTokenPrefix),
		).toBeTruthy();
		if ("refresh_token" in (refreshedTokens.data ?? {})) {
			expect(
				(
					refreshedTokens.data as { refresh_token?: string }
				).refresh_token?.startsWith(refreshTokenPrefix),
			).toBeTruthy();
		} else {
			expect.unreachable();
		}
	});

	it("formatRefreshToken with an async encrypt - code_authorization, refresh_token", async () => {
		const refreshTokenPrefix = "hello_rt_";
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					refreshToken: refreshTokenPrefix,
				},
				formatRefreshToken: {
					encrypt: async (token) => `enc.${token}`,
					decrypt: async (value) => ({ token: value.slice("enc.".length) }),
				},
			},
		});
		const { url: authUrl, codeVerifier } = await createAuthUrl({
			clientId: oauthClient?.client_id!,
			clientSecret: oauthClient?.client_secret,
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
				code: url.searchParams.get("code")!,
				code_verifier: codeVerifier,
				grant_type: "authorization_code",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				redirect_uri: redirectUri,
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		const refreshToken = (tokens.data as { refresh_token?: string })
			?.refresh_token;
		expect(refreshToken?.startsWith(`${refreshTokenPrefix}enc.`)).toBe(true);

		const refreshedTokens = await client.oauth2.token(
			{
				refresh_token: refreshToken,
				grant_type: "refresh_token",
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
		expect(refreshedTokens.error).toBeNull();
		expect(
			(refreshedTokens.data as { refresh_token?: string })?.refresh_token,
		).toMatch(new RegExp(`^${refreshTokenPrefix}enc\\.`));
	});

	it("clientSecretPrefix - client_credentials", async () => {
		const prefix = "hello_cs_";
		const testScopes = ["read:profile"];
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				prefix: {
					clientSecret: prefix,
				},
			},
		});
		expect(oauthClient?.client_secret?.startsWith(prefix)).toBeTruthy();

		// Test successful utilization of client_secret
		const tokens = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				scope: testScopes.join(""),
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(tokens.error?.status).toBeUndefined();
		expect(tokens.data?.access_token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12227
	 */
	it("rejects a client secret without the configured prefix like any wrong secret", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes,
					clientPrivileges: () => true,
					prefix: {
						clientSecret: "hello_cs_",
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const basicClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_basic",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:profile"],
			},
		});
		const postClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:profile"],
			},
		});
		const tokenUrl = `${authServerBaseUrl}/api/auth/oauth2/token`;

		const basic = await auth.handler(
			new Request(tokenUrl, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(`${basicClient.client_id}:wrong-secret`).toString("base64")}`,
				},
				body: new URLSearchParams({ grant_type: "client_credentials" }),
			}),
		);
		const post = await auth.handler(
			new Request(tokenUrl, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: postClient.client_id,
					client_secret: "wrong-secret",
				}),
			}),
		);

		await expect(basic.json()).resolves.toMatchObject({
			error: "invalid_client",
		});
		expect(basic.status).toBe(401);
		expect(basic.headers.get("WWW-Authenticate")).toBe('Basic realm="oauth"');
		await expect(post.json()).resolves.toMatchObject({
			error: "invalid_client",
		});
		expect(post.status).toBe(400);
		expect(post.headers.has("WWW-Authenticate")).toBe(false);
	});
});

describe("oauth token - client secret validation", async () => {
	const authServerBaseUrl = "http://localhost:3010";
	const rpBaseUrl = "http://localhost:5010";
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

	async function createValidationInstance(opts?: {
		oauthProviderConfig?: Omit<
			OAuthOptions<Scope[]>,
			"loginPage" | "consentPage"
		>;
	}) {
		const { auth, customFetchImpl, signInWithTestUser, db } =
			await getTestInstance({
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [validResource],
						enforcePerClientResources: false,
						scopes,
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
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		return { client, oauthClient, db };
	}

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8016
	 */
	it("should return invalid_client for encrypted client secret format mismatch", async () => {
		const storedClientSecret = "Mda8BIefhR8eFkYfFq8H7XAW-fj8GNjQYKPfN8LZ6u8";
		const { client, oauthClient, db } = await createValidationInstance({
			oauthProviderConfig: {
				storeClientSecret: "encrypted",
				disableJwtPlugin: true,
			},
		});
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { clientSecret: storedClientSecret },
		});

		let responseStatus = 0;
		const tokenResponse = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
				scope: "read:profile",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				onError(context) {
					responseStatus = context.response.status;
				},
			},
		);
		expect(responseStatus).toBe(400);
		expect(tokenResponse.error).toMatchObject({
			error: "invalid_client",
			error_description: "invalid client_secret",
		});
	});

	it("should propagate custom decrypt storage errors during client secret verification", async () => {
		const { client, oauthClient } = await createValidationInstance({
			oauthProviderConfig: {
				storeClientSecret: {
					encrypt: async (clientSecret) => clientSecret,
					decrypt: async () => {
						throw new Error("decrypt service unavailable");
					},
				},
				disableJwtPlugin: true,
			},
		});
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		let responseStatus = 0;
		await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
				scope: "read:profile",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
				onError(context) {
					responseStatus = context.response.status;
				},
			},
		);
		expect(responseStatus).toBe(500);
	});
});

describe("id token claim override security", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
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
				customIdTokenClaims: () => ({
					acr: "silver",
					auth_time: 0,
					amr: ["evil"],
					sub: "evil",
					iss: "https://evil.com",
					aud: "evil-client",
					nonce: "evil-nonce",
					iat: 0,
					nbf: 0,
					exp: 0,
					jti: "evil-jti",
					azp: "evil-authorized-party",
					sid: "evil-sid",
					at_hash: "evil-at-hash",
					c_hash: "evil-code-hash",
					s_hash: "evil-state-hash",
					"https://example.com/custom": "safe-custom-claim",
				}),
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

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toBeDefined();
		oauthClient = response;
	});

	async function getIdTokenClaims() {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const scopes = ["openid", "profile"];
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).not.toBe("");
		expect(callbackRedirectUrl).toContain(redirectUri);

		const callbackUrl = new URL(callbackRedirectUrl);
		const code = callbackUrl.searchParams.get("code");
		const returnedState = callbackUrl.searchParams.get("state");

		expect(code).toBeTruthy();
		expect(returnedState).toBe(state);

		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code: code!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<{
			id_token?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});

		expect(tokens.data?.id_token).toBeDefined();
		return decodeJwt(tokens.data!.id_token!);
	}

	it("customIdTokenClaims cannot override authentication context claims", async ({
		expect,
	}) => {
		const claims = await getIdTokenClaims();
		expect(claims.acr).toBe("0");
		expect(claims.auth_time).not.toBe(0);
		expect(claims.amr).toBeUndefined();
	});

	it("customIdTokenClaims cannot override provider-owned id token claims", async ({
		expect,
	}) => {
		const claims = await getIdTokenClaims();
		expect(claims.sub).not.toBe("evil");
		expect(claims.iss).not.toBe("https://evil.com");
		expect(claims.aud).not.toBe("evil-client");
		expect(claims.nonce).not.toBe("evil-nonce");
		expect(claims.iat).not.toBe(0);
		expect(claims.nbf).not.toBe(0);
		expect(claims.exp).not.toBe(0);
		expect(claims.jti).not.toBe("evil-jti");
		expect(claims.azp).not.toBe("evil-authorized-party");
		expect(claims.sid).not.toBe("evil-sid");
		expect(claims.at_hash).not.toBe("evil-at-hash");
		expect(claims.c_hash).not.toBe("evil-code-hash");
		expect(claims.s_hash).not.toBe("evil-state-hash");
		expect(claims["https://example.com/custom"]).toBe("safe-custom-claim");
	});
});

describe("loopback redirect URI matching", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({ jwt: { issuer: authServerBaseUrl } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
		],
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	const providerId = "test";
	const state = "123";

	it("127.0.0.1 with different ports should succeed", async ({ expect }) => {
		const registeredUri = "http://127.0.0.1:8080/callback";
		const requestedUri = "http://127.0.0.1:9090/callback";

		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [registeredUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: requestedUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain("code=");

		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: requestedUri,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: requestedUri,
			},
		});

		const tokens = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: reqHeaders },
		);
		expect(tokens.data?.access_token).toBeDefined();
	});

	it("[::1] with different ports should succeed", async ({ expect }) => {
		const registeredUri = "http://[::1]:8080/callback";
		const requestedUri = "http://[::1]:3000/callback";

		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [registeredUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: requestedUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain("code=");

		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: requestedUri,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: requestedUri,
			},
		});

		const tokens = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: reqHeaders },
		);
		expect(tokens.data?.access_token).toBeDefined();
	});

	it("loopback with different path should be rejected", async ({ expect }) => {
		const registeredUri = "http://127.0.0.1:8080/callback";
		const requestedUri = "http://127.0.0.1:8080/other-path";

		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: requestedUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain("invalid_redirect");
		expect(callbackRedirectUrl).not.toContain("code=");
	});
});

describe("scope preservation through authorization code flow", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({ jwt: { issuer: authServerBaseUrl } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
		],
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const state = "123";

	it("scopes from authorization request should survive into token response", async ({
		expect,
	}) => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const requestedScopes = ["openid", "profile", "email"];
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: requestedScopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain("code=");

		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient!.client_id!,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<{ scope?: string }>("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});
		expect(tokens.data?.scope).toBe(requestedScopes.join(" "));
	});
});

const mlDsaSupported = await generateKeyPair("ML-DSA-65").then(
	() => true,
	() => false,
);

/**
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
describe.skipIf(!mlDsaSupported)("at_hash for ML-DSA id tokens", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({
				jwks: { keyPairConfig: { alg: "ML-DSA-65" } },
				jwt: { issuer: authServerBaseUrl },
			}),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
		],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	it("hashes the access token with SHAKE256", async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token: string;
			id_token: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });

		const idToken = tokens.data!.id_token;
		expect(decodeProtectedHeader(idToken).alg).toBe("ML-DSA-65");
		const digest = createHash("shake256", { outputLength: 64 })
			.update(tokens.data!.access_token, "ascii")
			.digest();
		expect(decodeJwt(idToken).at_hash).toBe(
			base64url.encode(digest.subarray(0, 32)),
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11348
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
describe("ID tokens signed with the fully specified Ed25519 algorithm", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({
					jwks: { keyPairConfig: { alg: "Ed25519" } },
					jwt: { issuer: authServerBaseUrl },
				}),
				oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	it("advertises Ed25519 in discovery", async () => {
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.id_token_signing_alg_values_supported).toEqual(["Ed25519"]);
	});

	it("hashes the access token with SHA-512", async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token: string;
			id_token: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });

		const idToken = tokens.data!.id_token;
		const { protectedHeader, payload } = await jwtVerify(
			idToken,
			createLocalJWKSet(await auth.api.getJwks()),
			{ algorithms: ["Ed25519"] },
		);
		expect(protectedHeader.alg).toBe("Ed25519");
		const digest = createHash("sha512")
			.update(tokens.data!.access_token, "ascii")
			.digest();
		expect(payload.at_hash).toBe(base64url.encode(digest.subarray(0, 32)));
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11348
 * @see https://www.rfc-editor.org/rfc/rfc9864.html
 */
describe("switching ID token signing algorithm from EdDSA to Ed25519", () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";

	function createSharedDatabase(): Record<string, Record<string, unknown>[]> {
		return {
			account: [],
			jwks: [],
			oauthAccessToken: [],
			oauthClient: [],
			oauthClientAssertion: [],
			oauthClientResource: [],
			oauthConsent: [],
			oauthRefreshToken: [],
			oauthResource: [],
			session: [],
			user: [],
			verification: [],
		};
	}

	async function issueIdToken(
		client: Awaited<ReturnType<typeof getTestInstance>>["client"],
		headers: Headers,
		oauthClient: { client_id: string; client_secret?: string | null },
	) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret ?? undefined,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret ?? undefined,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token: string;
			id_token: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });
		return tokens.data!.id_token;
	}

	it("mints an Ed25519 key and keeps verifying prior EdDSA ID tokens when EdDSA stays in keyPairConfigs", async () => {
		const database = createSharedDatabase();
		const before = await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				database: memoryAdapter(database),
				plugins: [
					jwt({
						jwks: { keyPairConfig: { alg: "EdDSA" } },
						jwt: { issuer: authServerBaseUrl },
					}),
					oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
				],
			},
			{ clientOptions: { plugins: [oauthProviderClient()] } },
		);
		const { headers } = await before.signInWithTestUser();
		const oauthClient = await before.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const beforeIdToken = await issueIdToken(
			before.client,
			headers,
			oauthClient,
		);
		const beforeHeader = decodeProtectedHeader(beforeIdToken);
		expect(beforeHeader.alg).toBe("EdDSA");
		expect(beforeHeader.kid).toBeDefined();
		expect(database.jwks).toHaveLength(1);
		expect(database.jwks?.[0]?.expiresAt).toBeUndefined();

		const after = await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				database: memoryAdapter(database),
				plugins: [
					jwt({
						jwks: {
							keyPairConfig: { alg: "Ed25519" },
							keyPairConfigs: [{ alg: "EdDSA" }],
						},
						jwt: { issuer: authServerBaseUrl },
					}),
					oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
				],
			},
			{
				disableTestUser: true,
				clientOptions: { plugins: [oauthProviderClient()] },
			},
		);

		const afterIdToken = await issueIdToken(after.client, headers, oauthClient);
		const afterHeader = decodeProtectedHeader(afterIdToken);
		expect(afterHeader.alg).toBe("Ed25519");
		expect(afterHeader.kid).toBeDefined();
		expect(afterHeader.kid).not.toBe(beforeHeader.kid);

		const metadata = await after.auth.api.getOpenIdConfig();
		expect(metadata.id_token_signing_alg_values_supported).toEqual([
			"Ed25519",
			"EdDSA",
		]);

		const jwks = await after.auth.api.getJwks();
		expect(jwks.keys).toHaveLength(2);
		expect(jwks.keys).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kid: beforeHeader.kid, alg: "EdDSA" }),
				expect.objectContaining({ kid: afterHeader.kid, alg: "Ed25519" }),
			]),
		);

		const keySet = createLocalJWKSet(jwks);
		const advertisedAlgs = metadata.id_token_signing_alg_values_supported;
		await expect(
			jwtVerify(beforeIdToken, keySet, { algorithms: advertisedAlgs }),
		).resolves.toBeDefined();
		await expect(
			jwtVerify(afterIdToken, keySet, { algorithms: advertisedAlgs }),
		).resolves.toBeDefined();
	});
});

describe("at_hash in id tokens", async () => {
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
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;
	const state = "123";

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		oauthClient = response;
	});

	async function getTokens(scopes: string[], resource?: string) {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const callbackUrl = new URL(callbackRedirectUrl);
		const code = callbackUrl.searchParams.get("code")!;

		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const params = new URLSearchParams(body.toString());
		if (resource) {
			params.set("resource", resource);
		}

		const tokens = await client.$fetch<{
			access_token?: string;
			id_token?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body: params.toString(),
			headers: reqHeaders,
		});

		return tokens.data!;
	}

	it("should include at_hash when id token is issued with access token", async ({
		expect,
	}) => {
		const tokens = await getTokens(["openid"]);
		expect(tokens.id_token).toBeDefined();
		expect(tokens.access_token).toBeDefined();

		const decoded = decodeJwt(tokens.id_token!);
		expect(decoded.at_hash).toBeDefined();
		expect(typeof decoded.at_hash).toBe("string");
		expect((decoded.at_hash as string).length).toBeGreaterThan(0);
	});

	/**
	 * EdDSA (Ed25519) uses SHA-512 per RFC 8032.
	 * at_hash = base64url(left-half(SHA-512(access_token)))
	 */
	it("at_hash should match manual computation for EdDSA", async ({
		expect,
	}) => {
		const tokens = await getTokens(["openid"]);
		const decoded = decodeJwt(tokens.id_token!);

		const digest = new Uint8Array(
			await crypto.subtle.digest(
				"SHA-512",
				new TextEncoder().encode(tokens.access_token!),
			),
		);
		const expectedAtHash = base64url.encode(digest.slice(0, digest.length / 2));

		expect(decoded.at_hash).toBe(expectedAtHash);
	});

	it("at_hash should not be present without openid scope", async ({
		expect,
	}) => {
		const tokens = await getTokens(["offline_access"], validResource);
		expect(tokens.id_token).toBeUndefined();
	});

	it("customIdTokenClaims should not receive accessToken", async ({
		expect,
	}) => {
		let receivedKeys: string[] = [];
		const {
			auth: testAuth,
			signInWithTestUser: signIn,
			customFetchImpl: fetchImpl,
		} = await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					customIdTokenClaims: (info) => {
						receivedKeys = Object.keys(info);
						return {};
					},
				}),
			],
		});

		const { headers: testHeaders } = await signIn();
		const testClient = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl,
			fetchOptions: { customFetchImpl: fetchImpl, headers: testHeaders },
		});

		const testOauthClient = await testAuth.api.adminCreateOAuthClient({
			headers: testHeaders,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: testOauthClient!.client_id!,
				clientSecret: testOauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackUrl = "";
		await testClient.$fetch(url.toString(), {
			onError(context) {
				callbackUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackUrl).searchParams.get("code")!;
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: testOauthClient!.client_id!,
				clientSecret: testOauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
		});
		await testClient.$fetch("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});

		expect(receivedKeys).toContain("user");
		expect(receivedKeys).toContain("scopes");
		expect(receivedKeys).toContain("metadata");
		expect(receivedKeys).not.toContain("accessToken");
	});
});

describe("customTokenResponseFields", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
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
				scopes: [
					"openid",
					"profile",
					"email",
					"offline_access",
					"service:read",
				],
				clientPrivileges: () => true,
				customTokenResponseFields: ({ grantType, verificationValue }) => {
					if (
						grantType === "authorization_code" &&
						verificationValue?.referenceId
					) {
						return { org_id: verificationValue.referenceId };
					}
					return { server_time: "2024-01-01" };
				},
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
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;
	const state = "custom-fields-test";

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				client_credentials_scopes: ["service:read"],
			},
		});
		oauthClient = response;
	});

	it("should include custom fields in authorization_code token response", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		const url = new URL(callbackRedirectUrl);
		const code = url.searchParams.get("code")!;

		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client.$fetch<{
			access_token?: string;
			server_time?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});

		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.server_time).toBe("2024-01-01");
	});

	it("should not allow custom fields to override standard OAuth fields", async () => {
		const authServerBaseUrl2 = "http://localhost:3000";
		const {
			auth: auth2,
			signInWithTestUser: signIn2,
			customFetchImpl: fetch2,
		} = await getTestInstance({
			baseURL: authServerBaseUrl2,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl2 } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					customTokenResponseFields: () => ({
						access_token: "should-be-ignored",
						token_type: "should-be-ignored",
						custom_field: "should-be-present",
					}),
				}),
			],
		});

		const { headers: headers2 } = await signIn2();
		const client2 = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl2,
			fetchOptions: { customFetchImpl: fetch2, headers: headers2 },
		});

		const response = await auth2.api.adminCreateOAuthClient({
			headers: headers2,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"client_credentials",
					"refresh_token",
				],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: response!.client_id!,
				clientSecret: response!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl2}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid"],
			codeVerifier,
		});

		let callbackUrl = "";
		await client2.$fetch(authUrl.toString(), {
			onError(context) {
				callbackUrl = context.response.headers.get("Location") || "";
			},
		});

		const code = new URL(callbackUrl).searchParams.get("code")!;
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: response!.client_id!,
				clientSecret: response!.client_secret!,
				redirectURI: redirectUri,
			},
		});

		const tokens = await client2.$fetch<{
			access_token?: string;
			token_type?: string;
			custom_field?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});

		expect(tokens.data?.access_token).not.toBe("should-be-ignored");
		expect(tokens.data?.token_type).toBe("Bearer");
		expect(tokens.data?.custom_field).toBe("should-be-present");
	});

	it("should include custom fields in client_credentials token response", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const { body, headers: tokenHeaders } = await clientCredentialsTokenRequest(
			{
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
			},
		);

		const tokens = await client.$fetch<{
			access_token?: string;
			server_time?: string;
			[key: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});

		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.server_time).toBe("2024-01-01");
	});
});

describe("verificationValueSchema", () => {
	it("should validate a well-formed verification value", () => {
		const value: VerificationValue = {
			type: "authorization_code",
			query: {
				response_type: "code",
				client_id: "test-client",
				redirect_uri: "https://example.com/callback",
				scope: "openid",
				state: "abc123",
			},
			userId: "user-1",
			sessionId: "session-1",
		};

		const result = verificationValueSchema.safeParse(value);
		expect(result.success).toBe(true);
	});

	it("should validate a verification value without state", () => {
		const value: VerificationValue = {
			type: "authorization_code",
			query: {
				response_type: "code",
				client_id: "test-client",
				redirect_uri: "https://example.com/callback",
				scope: "openid",
			},
			userId: "user-1",
			sessionId: "session-1",
		};

		const result = verificationValueSchema.safeParse(value);
		expect(result.success).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10159
	 */
	it("should validate a headless verification value without redirect_uri", () => {
		const value: VerificationValue = {
			type: "authorization_code",
			query: {
				response_type: "code",
				client_id: "test-client",
				scope: "openid",
			},
			userId: "user-1",
			sessionId: "session-1",
		};

		const result = verificationValueSchema.safeParse(value);
		expect(result.success).toBe(true);
	});

	it("should validate a verification value with UserInfo claims", () => {
		const value: VerificationValue = {
			type: "authorization_code",
			query: {
				response_type: "code",
				client_id: "test-client",
				redirect_uri: "https://example.com/callback",
				scope: "openid",
				claims: JSON.stringify({
					userinfo: {
						name: { essential: true },
					},
				}),
			},
			userId: "user-1",
			sessionId: "session-1",
		};

		const result = verificationValueSchema.safeParse(value);
		expect(result.success).toBe(true);
	});

	it("should reject a verification value with malformed claims", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				response_type: "code",
				client_id: "test-client",
				redirect_uri: "https://example.com/callback",
				scope: "openid",
				claims: "not-json",
			},
			userId: "user-1",
			sessionId: "session-1",
		});
		expect(result.success).toBe(false);
	});
	it("should reject a verification value with wrong type", () => {
		const result = verificationValueSchema.safeParse({
			type: "password_reset",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				state: "abc",
			},
			userId: "u1",
			sessionId: "s1",
		});
		expect(result.success).toBe(false);
	});

	it("should reject a verification value missing required fields", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				state: "abc",
			},
		});
		expect(result.success).toBe(false);
	});

	it("should pass through unknown fields for extensibility", () => {
		const value = {
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				state: "abc",
			},
			userId: "u1",
			sessionId: "s1",
			futureField: "should-pass-through",
		};

		const result = verificationValueSchema.safeParse(value);
		expect(result.success).toBe(true);
		if (result.success) {
			expect((result.data as Record<string, unknown>).futureField).toBe(
				"should-pass-through",
			);
		}
	});

	it("should coerce valid max_age values in stored authorization queries", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				max_age: "30",
			},
			userId: "u1",
			sessionId: "s1",
		});

		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.query.max_age).toBe(30);
		}
	});

	it("should reject invalid max_age values in stored authorization queries", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				max_age: -1,
			},
			userId: "u1",
			sessionId: "s1",
		});

		expect(result.success).toBe(false);
	});

	it("should reject empty max_age values in stored authorization queries", () => {
		for (const maxAge of ["", "   "]) {
			const result = verificationValueSchema.safeParse({
				type: "authorization_code",
				query: {
					client_id: "test",
					redirect_uri: "https://example.com",
					max_age: maxAge,
				},
				userId: "u1",
				sessionId: "s1",
			});

			expect(result.success).toBe(false);
		}
	});

	it("should accept valid prompt values in any order", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				prompt: "consent login",
			},
			userId: "u1",
			sessionId: "s1",
		});

		expect(result.success).toBe(true);
	});

	it("should reject prompt=none combined with other prompt values", () => {
		const result = verificationValueSchema.safeParse({
			type: "authorization_code",
			query: {
				client_id: "test",
				redirect_uri: "https://example.com",
				prompt: "none login",
			},
			userId: "u1",
			sessionId: "s1",
		});

		expect(result.success).toBe(false);
	});
});

describe("oauth token - per-client grant_type enforcement", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({ jwt: { issuer: authServerBaseUrl } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				scopes: [
					"openid",
					"profile",
					"email",
					"offline_access",
					"m2m:read",
					"m2m:write",
				],
				clientPrivileges: () => true,
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;

	// A confidential client registered for the authorization_code grant only.
	let authCodeOnlyClient: OAuthClient | null = null;
	beforeAll(async () => {
		authCodeOnlyClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(authCodeOnlyClient?.client_secret).toBeDefined();
	});

	// The core fix: a user-delegated (authorization_code) client must not be
	// able to mint machine-to-machine tokens.
	it("rejects client_credentials for an authorization_code-only client", async () => {
		const body = new URLSearchParams({ grant_type: "client_credentials" });
		const reqHeaders = {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(
				`${authCodeOnlyClient!.client_id!}:${authCodeOnlyClient!.client_secret!}`,
			).toString("base64")}`,
		};
		const res = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: reqHeaders },
		);
		expect(res.data?.access_token).toBeUndefined();
		expect(res.error?.status).toBe(400);
		expect((res.error as { error?: string } | null)?.error).toBe(
			"unauthorized_client",
		);
	});

	// Targeted policy: refresh tokens stay tied to the authorization_code flow +
	// offline_access, so an authorization_code client keeps getting them without
	// having to also register the refresh_token grant explicitly.
	it("still issues refresh tokens to an authorization_code client with offline_access", async () => {
		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: authCodeOnlyClient!.client_id!,
				clientSecret: authCodeOnlyClient!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "grant-enforcement",
			scopes: ["openid", "offline_access"],
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;

		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			authentication: "basic",
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: authCodeOnlyClient!.client_id!,
				clientSecret: authCodeOnlyClient!.client_secret!,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token?: string;
			refresh_token?: string;
		}>("/oauth2/token", { method: "POST", body, headers: reqHeaders });

		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.refresh_token).toBeDefined();
	});

	// Guard against over-blocking: a client explicitly registered for
	// client_credentials must still be able to use it.
	it("fails closed when a client_credentials client has no M2M scope authority", async () => {
		const ccClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(ccClient).toMatchObject({ client_credentials_scopes: [] });

		const body = new URLSearchParams({ grant_type: "client_credentials" });
		const reqHeaders = {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(
				`${ccClient!.client_id!}:${ccClient!.client_secret!}`,
			).toString("base64")}`,
		};
		const res = await client.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: reqHeaders },
		);

		expect(res.data?.access_token).toBeUndefined();
		expect(res.error?.status).toBe(400);
		expect((res.error as { error?: string } | null)?.error).toBe(
			"unauthorized_client",
		);
	});

	it("fails closed when a legacy client has a null M2M scope authority", async () => {
		const ccClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["m2m:read"],
			},
		});
		const context = await auth.$context;
		await context.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: ccClient.client_id }],
			update: { clientCredentialsScopes: null },
		});

		const res = await client.$fetch("/oauth2/token", {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${Buffer.from(
					`${ccClient.client_id}:${ccClient.client_secret}`,
				).toString("base64")}`,
			},
			body: new URLSearchParams({
				grant_type: "client_credentials",
			}),
		});
		expect(res.error?.status).toBe(400);
		expect((res.error as { error?: string } | null)?.error).toBe(
			"unauthorized_client",
		);
	});

	it("classifies public client_credentials clients as unauthorized_client", async () => {
		const publicClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: "none",
			},
		});
		const context = await auth.$context;
		await context.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: publicClient.client_id }],
			update: { clientCredentialsScopes: ["m2m:read"] },
		});

		const res = await client.$fetch("/oauth2/token", {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: publicClient.client_id,
			}),
		});
		expect(res.error?.status).toBe(400);
		expect((res.error as { error?: string } | null)?.error).toBe(
			"unauthorized_client",
		);
		expect(
			(res.error as { error_description?: string } | null)?.error_description,
		).toBe("public clients cannot use the client_credentials grant");
	});

	// Guard against over-blocking: an administrator-authorized client explicitly
	// registered for client_credentials must still be able to use it.
	it("allows client_credentials for a client registered for it", async () => {
		const ccClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				client_credentials_scopes: ["m2m:read", "m2m:read"],
			},
		});
		expect(ccClient).toMatchObject({
			client_credentials_scopes: ["m2m:read"],
		});
		const body = new URLSearchParams({ grant_type: "client_credentials" });
		const reqHeaders = {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${Buffer.from(
				`${ccClient!.client_id!}:${ccClient!.client_secret!}`,
			).toString("base64")}`,
		};
		const res = await client.$fetch<{
			access_token?: string;
			scope?: string;
		}>("/oauth2/token", { method: "POST", body, headers: reqHeaders });
		expect(res.error).toBeNull();
		expect(res.data?.access_token).toBeDefined();
		expect(res.data?.scope).toBe("m2m:read");
	});

	// The /authorize endpoint only serves authorization_code; a machine-to-machine
	// (client_credentials-only) client must be rejected there too.
	it("rejects /authorize for a client not registered for authorization_code", async () => {
		const ccClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: ccClient!.client_id!,
				clientSecret: ccClient!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "authorize-grant-enforcement",
			scopes: ["openid"],
			codeVerifier,
		});

		let location = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		expect(location).toContain("error=unauthorized_client");
	});
});

describe("oauth token - DPoP", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const jwtResource = "https://dpop-api.example.com";
	const dpopRequiredResource = "https://dpop-required.example.com";
	const tokenEndpoint = `${authServerBaseUrl}/api/auth/oauth2/token`;
	const internalTokenEndpoint =
		"http://auth-service:3000/api/auth/oauth2/token";
	const pluginIssueEndpoint = `${authServerBaseUrl}/api/auth/test/dpop-issue`;
	const pluginTenantIssueEndpoint = `${authServerBaseUrl}/api/auth/test/acme/dpop-issue`;
	async function issueFromPlugin(ctx: GenericEndpointContext) {
		const provider = getOAuthProviderApi(
			ctx,
			ctx.context.getPlugin("oauth-provider")!.options,
			"client_credentials",
		);
		const { client } = await provider.authenticateClient();
		return ctx.json(await provider.issueTokens({ client, scopes: [] }));
	}
	// Plugin endpoints that issue tokens themselves through the public provider API.
	const pluginIssuer = {
		id: "test-dpop-plugin-issuer",
		endpoints: {
			testDpopIssue: createAuthEndpoint(
				"/test/dpop-issue",
				{ method: "POST" },
				issueFromPlugin,
			),
			testTenantDpopIssue: createAuthEndpoint(
				"/test/:tenant/dpop-issue",
				{ method: "POST" },
				issueFromPlugin,
			),
		},
	} satisfies BetterAuthPlugin;

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: `${authServerBaseUrl}/api/auth/`,
		advanced: { skipTrailingSlashes: true },
		plugins: [
			pluginIssuer,
			jwt({ jwt: { issuer: authServerBaseUrl } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				allowDynamicClientRegistration: true,
				refreshTokenReuseInterval: 30,
				resources: [
					jwtResource,
					{
						identifier: dpopRequiredResource,
						dpopBoundAccessTokensRequired: true,
					},
				],
				enforcePerClientResources: false,
			}),
		],
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	let oauthClient: OAuthClient | null;
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;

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
		jti: string;
		accessToken?: string;
	}) {
		return new SignJWT({
			jti: params.jti,
			htm: params.method,
			htu: params.url,
			iat: Math.floor(Date.now() / 1000),
			...(params.accessToken
				? { ath: await deriveDpopAth(params.accessToken) }
				: {}),
		})
			.setProtectedHeader({
				typ: "dpop+jwt",
				alg: "ES256",
				jwk: params.publicJwk,
			})
			.sign(params.privateKey);
	}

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
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "offline_access"],
			codeVerifier,
			...overrides,
		});
		return { url, codeVerifier };
	}

	async function exchangeCode(
		code: string,
		codeVerifier: string,
		resource: string,
		dpopProof?: string,
	) {
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			resource,
			options: {
				clientId: oauthClient!.client_id,
				clientSecret: oauthClient!.client_secret!,
				redirectURI: redirectUri,
			},
		});
		const tokenHeaders = new Headers(reqHeaders);
		if (dpopProof) tokenHeaders.set("DPoP", dpopProof);
		return client.$fetch<{
			access_token?: string;
			expires_in?: number;
			expires_at?: number;
			refresh_token?: string;
			token_type?: string;
			error?: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });
	}

	async function authorizeForCode(jkt: string | undefined, resource: string) {
		const { url: authUrl, codeVerifier } = await createAuthUrl(
			jkt ? { additionalParams: { dpop_jkt: jkt } } : undefined,
		);
		authUrl.searchParams.set("resource", resource);
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const url = new URL(callbackRedirectUrl);
		return { code: url.searchParams.get("code")!, codeVerifier };
	}

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code", "refresh_token"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		oauthClient = response;
	});

	it("issues a JWT access token bound to the proof key via cnf.jkt", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "issue-proof",
		});
		const tokens = await exchangeCode(code, codeVerifier, jwtResource, proof);

		expect(tokens.error).toBeNull();
		expect(tokens.data?.token_type).toBe("DPoP");
		const payload = decodeJwt(tokens.data!.access_token!);
		expect(payload.cnf).toMatchObject({ jkt: dpopKey.jkt });
	});

	it("validates DPoP against the plugin endpoint that issues the tokens", async () => {
		const issuerClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
			},
		});
		const dpopKey = await createDpopKey();
		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: pluginIssueEndpoint,
			jti: "plugin-endpoint-proof",
		});
		const response = await customFetchImpl(pluginIssueEndpoint, {
			method: "POST",
			headers: { "content-type": "application/json", DPoP: proof },
			body: JSON.stringify({
				client_id: issuerClient.client_id,
				client_secret: issuerClient.client_secret,
			}),
		});
		const tokens: OAuthTokenResponse = await response.json();

		expect(tokens).toMatchObject({ token_type: "DPoP" });
		expect(response.status).toBe(200);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-4.3
	 */
	describe("expected htu is the concrete request URL", () => {
		it("resolves route params of a plugin endpoint that issues tokens", async () => {
			const issuerClient = await auth.api.adminCreateOAuthClient({
				headers,
				body: {
					token_endpoint_auth_method: "client_secret_post",
					grant_types: ["client_credentials"],
				},
			});
			const dpopKey = await createDpopKey();
			const proof = await createDpopProof({
				privateKey: dpopKey.privateKey,
				publicJwk: dpopKey.publicJwk,
				method: "POST",
				url: pluginTenantIssueEndpoint,
				jti: "plugin-tenant-proof",
			});
			const response = await customFetchImpl(pluginTenantIssueEndpoint, {
				method: "POST",
				headers: { "content-type": "application/json", DPoP: proof },
				body: JSON.stringify({
					client_id: issuerClient.client_id,
					client_secret: issuerClient.client_secret,
				}),
			});
			const tokens: OAuthTokenResponse = await response.json();

			expect(tokens).toMatchObject({ token_type: "DPoP" });
			expect(response.status).toBe(200);
		});

		it("keeps the trailing slash of a token request when skipTrailingSlashes is on", async () => {
			const dpopKey = await createDpopKey();
			const { code, codeVerifier } = await authorizeForCode(
				dpopKey.jkt,
				jwtResource,
			);
			const { body, headers: requestHeaders } = await authorizationCodeRequest({
				code,
				codeVerifier,
				redirectURI: redirectUri,
				resource: jwtResource,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const trailingSlashTokenEndpoint = `${tokenEndpoint}/`;
			const tokenHeaders = new Headers(requestHeaders);
			tokenHeaders.set(
				"DPoP",
				await createDpopProof({
					privateKey: dpopKey.privateKey,
					publicJwk: dpopKey.publicJwk,
					method: "POST",
					url: trailingSlashTokenEndpoint,
					jti: "trailing-slash-proof",
				}),
			);
			const response = await customFetchImpl(trailingSlashTokenEndpoint, {
				method: "POST",
				body,
				headers: tokenHeaders,
			});
			const tokens: OAuthTokenResponse = await response.json();

			expect(tokens).toMatchObject({ token_type: "DPoP" });
			expect(response.status).toBe(200);
		});
	});

	it("validates DPoP against the public token endpoint URL", async () => {
		const dpopKey = await createDpopKey();

		async function requestTokenWithProofUrl(proofUrl: string, jti: string) {
			const { code, codeVerifier } = await authorizeForCode(
				dpopKey.jkt,
				jwtResource,
			);
			const proof = await createDpopProof({
				privateKey: dpopKey.privateKey,
				publicJwk: dpopKey.publicJwk,
				method: "POST",
				url: proofUrl,
				jti,
			});
			const { body, headers: requestHeaders } = await authorizationCodeRequest({
				code,
				codeVerifier,
				redirectURI: redirectUri,
				resource: jwtResource,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const headers = new Headers(requestHeaders);
			headers.set("DPoP", proof);

			const response = await customFetchImpl(internalTokenEndpoint, {
				method: "POST",
				body,
				headers,
			});
			const tokens: OAuthTokenResponse = await response.json();
			return { response, tokens };
		}

		const publicRequest = await requestTokenWithProofUrl(
			tokenEndpoint,
			"public-endpoint-proof",
		);
		expect(publicRequest.response.status).toBe(200);
		expect(publicRequest.tokens.token_type).toBe("DPoP");

		const internalRequest = await requestTokenWithProofUrl(
			internalTokenEndpoint,
			"internal-endpoint-proof",
		);
		expect(internalRequest.response.status).toBe(400);
		expect(internalRequest.tokens.error).toBe("invalid_dpop_proof");
	});

	it("rejects a token request without a proof when the resource requires DPoP", async () => {
		const { code, codeVerifier } = await authorizeForCode(
			undefined,
			dpopRequiredResource,
		);
		const tokens = await exchangeCode(code, codeVerifier, dpopRequiredResource);

		expect(tokens.data?.access_token).toBeUndefined();
		expect((tokens.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-8
	 */
	it("keeps the authorization code when the DPoP proof is rejected", async () => {
		const dpopKey = await createDpopKey();
		const otherKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);

		const wrongKeyProof = await createDpopProof({
			privateKey: otherKey.privateKey,
			publicJwk: otherKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "retry-wrong-key-proof",
		});
		const rejected = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			wrongKeyProof,
		);
		expect((rejected.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);

		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "retry-valid-proof",
		});
		const tokens = await exchangeCode(code, codeVerifier, jwtResource, proof);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.token_type).toBe("DPoP");
		expect(decodeJwt(tokens.data!.access_token!).cnf).toMatchObject({
			jkt: dpopKey.jkt,
		});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-8
	 */
	it("keeps the authorization code when a required DPoP proof is missing", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			undefined,
			dpopRequiredResource,
		);

		const rejected = await exchangeCode(
			code,
			codeVerifier,
			dpopRequiredResource,
		);
		expect((rejected.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);

		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "retry-required-proof",
		});
		const tokens = await exchangeCode(
			code,
			codeVerifier,
			dpopRequiredResource,
			proof,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.token_type).toBe("DPoP");
	});

	/**
	 * The proof's `jti` is recorded only after the code is consumed, so the
	 * request that loses the race is told the code is gone, not that the proof
	 * was replayed.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2
	 */
	it("issues once when two exchanges with one DPoP proof arrive together", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "concurrent-shared-proof",
		});

		const results = await Promise.all([
			exchangeCode(code, codeVerifier, jwtResource, proof),
			exchangeCode(code, codeVerifier, jwtResource, proof),
		]);
		const successes = results.filter((result) => result.error === null);
		const failures = results.filter((result) => result.error !== null);
		expect(successes).toHaveLength(1);
		expect(successes[0]?.data?.token_type).toBe("DPoP");
		expect(failures).toHaveLength(1);
		expect((failures[0]?.error as { error?: string } | null)?.error).toBe(
			"invalid_grant",
		);
	});

	it("preserves the key binding across refresh and rejects a proofless refresh", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const issueProof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "rotate-issue-proof",
		});
		const tokens = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			issueProof,
		);
		expect(tokens.data?.refresh_token).toBeDefined();

		async function refresh(dpopProof?: string) {
			const { body, headers: reqHeaders } = await refreshAccessTokenRequest({
				refreshToken: tokens.data!.refresh_token!,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const refreshHeaders = new Headers(reqHeaders);
			if (dpopProof) refreshHeaders.set("DPoP", dpopProof);
			return client.$fetch<{
				access_token?: string;
				token_type?: string;
				error?: string;
			}>("/oauth2/token", {
				method: "POST",
				body,
				headers: refreshHeaders,
			});
		}

		const proofless = await refresh();
		expect((proofless.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);

		const refreshProof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "rotate-refresh-proof",
		});
		const rotated = await refresh(refreshProof);
		expect(rotated.error).toBeNull();
		expect(rotated.data?.token_type).toBe("DPoP");
		const rotatedPayload = decodeJwt(rotated.data!.access_token!);
		expect(rotatedPayload.cnf).toMatchObject({ jkt: dpopKey.jkt });
	});

	it("replays a DPoP-bound refresh response only after validating the proof key", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const issueProof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "reuse-issue-proof",
		});
		const tokens = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			issueProof,
		);
		expect(tokens.data?.refresh_token).toBeDefined();

		async function refresh(dpopProof?: string) {
			const { body, headers: reqHeaders } = await refreshAccessTokenRequest({
				refreshToken: tokens.data!.refresh_token!,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const refreshHeaders = new Headers(reqHeaders);
			if (dpopProof) refreshHeaders.set("DPoP", dpopProof);
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				body,
				headers: refreshHeaders,
			});
		}

		const firstProof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "reuse-refresh-proof-1",
		});
		const firstRefresh = await refresh(firstProof);
		expect(firstRefresh.error).toBeNull();
		expect(firstRefresh.data?.token_type).toBe("DPoP");
		expect(firstRefresh.data?.refresh_token).toBeDefined();

		const prooflessReplay = await refresh();
		expect((prooflessReplay.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);

		const replayProof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "reuse-refresh-proof-2",
		});
		const replay = await refresh(replayProof);
		expect(replay.error).toBeNull();
		expect(replay.data).toMatchObject({
			access_token: firstRefresh.data?.access_token,
			expires_at: firstRefresh.data?.expires_at,
			token_type: "DPoP",
			refresh_token: firstRefresh.data?.refresh_token,
			scope: firstRefresh.data?.scope,
			id_token: firstRefresh.data?.id_token,
		});
		expect(replay.data?.expires_in).toBeLessThanOrEqual(
			firstRefresh.data!.expires_in!,
		);
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9449#section-5
	 */
	describe("rotated DPoP-bound refresh token after the reuse interval", () => {
		async function refreshWithDpop(refreshToken: string, dpopProof?: string) {
			const { body, headers: reqHeaders } = await refreshAccessTokenRequest({
				refreshToken,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const refreshHeaders = new Headers(reqHeaders);
			if (dpopProof) refreshHeaders.set("DPoP", dpopProof);
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				body,
				headers: refreshHeaders,
			});
		}

		async function createProof(
			dpopKey: Awaited<ReturnType<typeof createDpopKey>>,
		) {
			return createDpopProof({
				privateKey: dpopKey.privateKey,
				publicJwk: dpopKey.publicJwk,
				method: "POST",
				url: tokenEndpoint,
				jti: generateRandomString(16),
			});
		}

		async function rotateOnce() {
			const dpopKey = await createDpopKey();
			const { code, codeVerifier } = await authorizeForCode(
				dpopKey.jkt,
				jwtResource,
			);
			const tokens = await exchangeCode(
				code,
				codeVerifier,
				jwtResource,
				await createProof(dpopKey),
			);
			const rotated = tokens.data!.refresh_token!;
			const firstRefresh = await refreshWithDpop(
				rotated,
				await createProof(dpopKey),
			);
			expect(firstRefresh.error).toBeNull();
			const context = await auth.$context;
			await context.adapter.update({
				model: "oauthRefreshToken",
				where: [
					{
						field: "token",
						value: await storeToken("hashed", rotated, "refresh_token"),
					},
				],
				update: { rotationReplayExpiresAt: new Date(0) },
			});
			return {
				dpopKey,
				rotated,
				current: firstRefresh.data!.refresh_token!,
			};
		}

		it.for([
			{ name: "without a proof", withOtherKey: false },
			{ name: "with a proof from another key", withOtherKey: true },
		])(
			"keeps the grant when the token arrives $name",
			async ({ withOtherKey }) => {
				const { dpopKey, rotated, current } = await rotateOnce();
				const otherProof = withOtherKey
					? await createProof(await createDpopKey())
					: undefined;

				const reuse = await refreshWithDpop(rotated, otherProof);
				expect((reuse.error as { error?: string } | null)?.error).toBe(
					"invalid_dpop_proof",
				);

				const next = await refreshWithDpop(current, await createProof(dpopKey));
				expect(next.error).toBeNull();
				expect(next.data?.token_type).toBe("DPoP");
				expect(next.data?.refresh_token).toBeDefined();
				expect(next.data?.refresh_token).not.toBe(current);
			},
		);

		it("revokes the family when the token arrives with a proof from its key", async () => {
			const { dpopKey, rotated, current } = await rotateOnce();

			const reuse = await refreshWithDpop(rotated, await createProof(dpopKey));
			expect((reuse.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);

			const next = await refreshWithDpop(current, await createProof(dpopKey));
			expect((next.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);
		});
	});

	it("rejects a replayed DPoP proof at the token endpoint", async () => {
		const dpopKey = await createDpopKey();
		// One proof (a single jti) reused across two authorization codes. The
		// database-backed replay store must reject the second presentation.
		const proof = await createDpopProof({
			privateKey: dpopKey.privateKey,
			publicJwk: dpopKey.publicJwk,
			method: "POST",
			url: tokenEndpoint,
			jti: "replayed-proof",
		});

		const first = await authorizeForCode(dpopKey.jkt, jwtResource);
		const firstTokens = await exchangeCode(
			first.code,
			first.codeVerifier,
			jwtResource,
			proof,
		);
		expect(firstTokens.error).toBeNull();
		expect(firstTokens.data?.token_type).toBe("DPoP");

		const second = await authorizeForCode(dpopKey.jkt, jwtResource);
		const replayed = await exchangeCode(
			second.code,
			second.codeVerifier,
			jwtResource,
			proof,
		);
		expect(replayed.data?.access_token).toBeUndefined();
		expect((replayed.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);
	});

	it("persists dpop_bound_access_tokens through dynamic client registration", async () => {
		// RFC 9449 §5.2: a conformant client declares the flag top-level at
		// registration. The strict zod body schema must not strip it before it
		// reaches storage; the response echoes the persisted value.
		const registration = await client.$fetch<OAuthClient>("/oauth2/register", {
			method: "POST",
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				grant_types: ["authorization_code"],
				token_endpoint_auth_method: "client_secret_basic",
				dpop_bound_access_tokens: true,
			},
		});
		expect(registration.error).toBeNull();
		expect(registration.data?.dpop_bound_access_tokens).toBe(true);
	});

	it("enforces DPoP from the client dpop_bound_access_tokens flag alone", async () => {
		// No resource and no dpop_jkt: the client flag is the only thing that can
		// require DPoP, so this fails unless the flag actually reached storage.
		const flagged = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				dpop_bound_access_tokens: true,
			},
		});
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: flagged!.client_id,
				clientSecret: flagged!.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const { body, headers: reqHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: flagged!.client_id,
				clientSecret: flagged!.client_secret!,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<{
			access_token?: string;
			error?: string;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: reqHeaders,
		});
		expect(tokens.data?.access_token).toBeUndefined();
		expect((tokens.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/10039
 */
describe("confirmationTokenType", () => {
	it("falls back to Bearer for a malformed confirmation instead of throwing", () => {
		// A corrupted `confirmation` JSON column can deserialize to a primitive or
		// array; the token type must degrade to Bearer rather than 500.
		for (const malformed of ["garbage", 42, ["jkt"], { jkt: "" }]) {
			expect(confirmationTokenType(malformed as unknown as Confirmation)).toBe(
				"Bearer",
			);
		}
		expect(confirmationTokenType({ jkt: "thumbprint" })).toBe("DPoP");
		expect(confirmationTokenType(undefined)).toBe("Bearer");
	});
});

/**
 * The memory and MongoDB adapters do not enforce the `refreshId` foreign key,
 * so an access token insert that lands after a concurrent revocation succeeds.
 * Revocation must still leave no access token behind.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2
 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
 */
describe("oauth token - in-flight issuance without foreign keys", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/callback/test";
	const database: Record<string, Record<string, unknown>[]> = {
		account: [],
		jwks: [],
		oauthAccessToken: [],
		oauthClient: [],
		oauthClientAssertion: [],
		oauthClientResource: [],
		oauthConsent: [],
		oauthRefreshToken: [],
		oauthResource: [],
		session: [],
		user: [],
		verification: [],
	};
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			database: memoryAdapter(database),
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			token_endpoint_auth_method: "client_secret_post",
			grant_types: ["authorization_code", "refresh_token"],
			redirect_uris: [redirectUri],
			application_type: "native",
			skip_consent: true,
		},
	});
	const clientOptions = {
		clientId: oauthClient.client_id,
		clientSecret: oauthClient.client_secret!,
		redirectURI: redirectUri,
	};

	beforeEach(() => {
		database.oauthAccessToken = [];
		database.oauthRefreshToken = [];
	});

	async function authorize() {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: clientOptions,
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "offline_access"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(location).searchParams.get("code")!;
		return { code, codeVerifier };
	}

	async function redeem(code: string, codeVerifier: string) {
		const { body, headers } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: clientOptions,
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers,
		});
	}

	async function refresh(refreshToken: string) {
		const { body, headers } = await refreshAccessTokenRequest({
			refreshToken,
			options: clientOptions,
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers,
		});
	}

	/** Pauses the first adapter call that `matches` until `release` runs. */
	async function holdNext<M extends "create" | "deleteMany">(
		method: M,
		matches: (model: string) => boolean,
	) {
		const context = await auth.$context;
		const original = context.adapter[method].bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const spy = vi.spyOn(context.adapter, method);
		spy.mockImplementation((async (...args: Parameters<typeof original>) => {
			if (matches(args[0].model)) {
				spy.mockRestore();
				reached.resolve();
				await released.promise;
			}
			return (original as (...a: typeof args) => unknown)(...args);
		}) as never);
		return {
			reached: reached.promise,
			release: released.resolve,
			restore: () => {
				released.resolve();
				spy.mockRestore();
			},
		};
	}

	it("fails an in-flight redemption and keeps no access token when a replay revokes it", async () => {
		const { code, codeVerifier } = await authorize();
		const insert = await holdNext("create", (m) => m === "oauthAccessToken");
		try {
			const redeeming = redeem(code, codeVerifier);
			await insert.reached;
			const replay = await redeem(code, codeVerifier);
			insert.release();
			const redeemed = await redeeming;

			expect(replay.error).toMatchObject({ error: "invalid_grant" });
			expect(redeemed.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthAccessToken).toHaveLength(0);
			expect(database.oauthRefreshToken).toHaveLength(0);
		} finally {
			insert.restore();
		}
	});

	it("fails an in-flight rotation and keeps no access token when reuse revokes its family", async () => {
		const { code, codeVerifier } = await authorize();
		const issued = await redeem(code, codeVerifier);
		const parentToken = issued.data!.refresh_token!;
		const insert = await holdNext("create", (m) => m === "oauthAccessToken");
		try {
			const rotating = refresh(parentToken);
			await insert.reached;
			const reused = await refresh(parentToken);
			insert.release();
			const rotated = await rotating;

			expect(reused.error).toMatchObject({ error: "invalid_grant" });
			expect(rotated.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthAccessToken).toHaveLength(0);
		} finally {
			insert.restore();
		}
	});

	it("revokes every access token in a family larger than the findMany limit", async () => {
		const { code, codeVerifier } = await authorize();
		const issued = await redeem(code, codeVerifier);
		const parentToken = issued.data!.refresh_token!;
		const context = await auth.$context;
		const [family] = database.oauthRefreshToken as {
			clientId: string;
			userId: string;
		}[];
		for (let i = 0; i < 101; i++) {
			const sibling = await context.adapter.create<{ id: string }>({
				model: "oauthRefreshToken",
				data: {
					token: `sibling-refresh-${i}`,
					clientId: family!.clientId,
					userId: family!.userId,
					scopes: ["openid", "offline_access"],
					createdAt: new Date(),
					expiresAt: new Date(Date.now() + 60_000),
				},
			});
			await context.adapter.create({
				model: "oauthAccessToken",
				data: {
					token: `sibling-access-${i}`,
					clientId: family!.clientId,
					userId: family!.userId,
					refreshId: sibling.id,
					scopes: ["openid"],
					createdAt: new Date(),
					expiresAt: new Date(Date.now() + 60_000),
				},
			});
		}

		const rotated = await refresh(parentToken);
		expect(rotated.error).toBeNull();
		const reused = await refresh(parentToken);

		expect(reused.error).toMatchObject({ error: "invalid_grant" });
		expect(database.oauthRefreshToken).toHaveLength(0);
		expect(database.oauthAccessToken).toHaveLength(0);
	});

	it("removes an access token stored between the revocation's deletes", async () => {
		const { code, codeVerifier } = await authorize();
		const issued = await redeem(code, codeVerifier);
		const parentToken = issued.data!.refresh_token!;
		const insert = await holdNext("create", (m) => m === "oauthAccessToken");
		const familyDelete = await holdNext(
			"deleteMany",
			(m) => m === "oauthRefreshToken",
		);
		try {
			const rotating = refresh(parentToken);
			await insert.reached;
			// Reuse deletes the family's access tokens, then waits before
			// deleting its refresh tokens.
			const reusing = refresh(parentToken);
			await familyDelete.reached;
			insert.release();
			const rotated = await rotating;
			familyDelete.release();
			const reused = await reusing;

			expect(rotated.error).toBeNull();
			expect(reused.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthAccessToken).toHaveLength(0);
			expect(database.oauthRefreshToken).toHaveLength(0);
		} finally {
			insert.restore();
			familyDelete.restore();
		}
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/12402
 */
describe("oauth token - refresh family revocation with serial ids", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/callback/test";
	const database: Record<string, Record<string, unknown>[]> = {
		account: [],
		jwks: [],
		oauthAccessToken: [],
		oauthClient: [],
		oauthClientAssertion: [],
		oauthClientResource: [],
		oauthConsent: [],
		oauthRefreshToken: [],
		oauthResource: [],
		session: [],
		user: [],
		verification: [],
	};
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			database: memoryAdapter(database),
			advanced: { database: { generateId: "serial" } },
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			token_endpoint_auth_method: "client_secret_post",
			grant_types: ["authorization_code", "refresh_token"],
			redirect_uris: [redirectUri],
			application_type: "native",
			skip_consent: true,
		},
	});
	const clientOptions = {
		clientId: oauthClient.client_id,
		clientSecret: oauthClient.client_secret!,
		redirectURI: redirectUri,
	};

	async function issue(scopes: string[]) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: clientOptions,
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "123",
			scopes,
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options: clientOptions,
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
	}

	async function refresh(refreshToken: string) {
		const { body, headers: tokenHeaders } = await refreshAccessTokenRequest({
			refreshToken,
			options: clientOptions,
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
	}

	it("keeps access tokens issued without a refresh token when reuse revokes a family", async () => {
		const accessOnly = await issue(["openid"]);
		expect(accessOnly.data?.refresh_token).toBeUndefined();
		const family = await issue(["openid", "offline_access"]);
		const parentToken = family.data!.refresh_token!;

		expect((await refresh(parentToken)).error).toBeNull();
		const reused = await refresh(parentToken);

		expect(reused.error).toMatchObject({ error: "invalid_grant" });
		expect(database.oauthAccessToken).toHaveLength(1);
		expect(database.oauthAccessToken?.[0]?.refreshId).toBeUndefined();
	});
});

describe("DPoP with secondary storage and no database-backed verification", async () => {
	const store = new Map<string, string>();
	const baseURL = "http://localhost:3000";
	const tokenEndpoint = `${baseURL}/api/auth/oauth2/token`;
	const { auth, customFetchImpl, signInWithTestUser } = await getTestInstance({
		baseURL,
		secondaryStorage: {
			get: (key) => store.get(key) ?? null,
			set: (key, value) => void store.set(key, value),
			delete: (key) => void store.delete(key),
			getAndDelete: (key) => {
				const value = store.get(key) ?? null;
				store.delete(key);
				return value;
			},
			increment: (key) => {
				const count = Number(store.get(key) ?? 0) + 1;
				store.set(key, String(count));
				return count;
			},
		},
		session: { storeSessionInDatabase: true },
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				scopes: ["read"],
				clientPrivileges: () => true,
			}),
		],
	});

	it("issues a DPoP-bound token and rejects a replayed proof", async () => {
		const { headers } = await signInWithTestUser();
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read"],
			},
		});
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const proof = await new SignJWT({
			jti: generateRandomString(16),
			htm: "POST",
			htu: tokenEndpoint,
			iat: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({
				typ: "dpop+jwt",
				alg: "ES256",
				jwk: (await exportJWK(publicKey)) as JWK,
			})
			.sign(privateKey);
		const requestToken = () =>
			customFetchImpl(tokenEndpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					DPoP: proof,
				},
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret!,
					scope: "read",
				}).toString(),
			});

		const issued = await requestToken();
		expect(issued.status).toBe(200);
		expect(await issued.json()).toMatchObject({ token_type: "DPoP" });

		const replayed = await requestToken();
		expect(replayed.status).toBe(400);
		expect(await replayed.json()).toMatchObject({
			error: "invalid_dpop_proof",
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12675
 * @see https://www.postgresql.org/docs/current/datatype-character.html
 */
describe("oauth client IDs outside RFC 6749 VSCHAR", async () => {
	const database: Record<string, Record<string, unknown>[]> = {};
	const createMemoryAdapter = memoryAdapter(database);
	const hasNul = (value: unknown): boolean =>
		Array.isArray(value)
			? value.some(hasNul)
			: typeof value === "string" && value.includes("\0");
	const clientLookups: unknown[] = [];
	const { client } = await getTestInstance({
		database: (options) => {
			for (const model of Object.keys(getAuthTables(options))) {
				database[model] ??= [];
			}
			const adapter = createMemoryAdapter(options);
			const rejectNul = (where?: Where[]) => {
				if (where?.some((clause) => hasNul(clause.value))) {
					throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
				}
			};
			return {
				...adapter,
				findOne: (async (args) => {
					if (args.model === "oauthClient") {
						clientLookups.push(...args.where.map((clause) => clause.value));
					}
					rejectNul(args.where);
					return adapter.findOne(args);
				}) as DBAdapter["findOne"],
				findMany: (async (args) => {
					rejectNul(args.where);
					return adapter.findMany(args);
				}) as DBAdapter["findMany"],
			};
		},
		plugins: [
			jwt(),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
		],
	});

	const send = async (
		path: string,
		clientId: string,
		basic: boolean,
	): Promise<unknown> => {
		const body = new URLSearchParams({
			grant_type: "client_credentials",
			token: "token",
		});
		const headers = new Headers({
			"content-type": "application/x-www-form-urlencoded",
		});
		if (basic) {
			headers.set(
				"authorization",
				`Basic ${Buffer.from(`${clientId}:secret`).toString("base64")}`,
			);
		} else {
			body.set("client_id", clientId);
			body.set("client_secret", "secret");
		}
		const response = await client.$fetch(path, {
			method: "POST",
			body,
			headers,
		});
		return response.error;
	};

	it.each([
		["/oauth2/token", false],
		["/oauth2/token", true],
		["/oauth2/revoke", false],
		["/oauth2/introspect", false],
	])(
		"answers %s (Basic: %s) as for any unknown client",
		async (path, basic) => {
			const unknown = await send(path, "ab", basic);
			expect(unknown).toMatchObject({ error: "invalid_client" });
			expect(clientLookups).toContain("ab");

			for (const clientId of ["a\0b", "a\tb", "a\u00e9b"]) {
				expect(await send(path, clientId, basic)).toEqual(unknown);
				expect(clientLookups).not.toContain(clientId);
			}
		},
	);
});
