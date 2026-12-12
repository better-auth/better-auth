import { createHash } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import { getAuthTables } from "@better-auth/core/db";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { clientCredentialsTokenRequest } from "@better-auth/core/oauth2";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import type { ProviderOptions } from "better-auth/oauth2";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { BetterAuthPlugin } from "better-auth/types";
import {
	base64url,
	createLocalJWKSet,
	decodeJwt,
	decodeProtectedHeader,
	generateKeyPair,
	jwtVerify,
	SignJWT,
} from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import { createDpopKey, createDpopProof } from "./test-utils/dpop";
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

/** Pauses the next insert into `model` until `release` is called. */
async function holdNextInsert(
	auth: {
		$context: Promise<{
			adapter: { create(data: { model: string }): Promise<unknown> };
		}>;
	},
	model: "oauthAccessToken" | "oauthRefreshToken",
) {
	const { adapter } = await auth.$context;
	const create = adapter.create.bind(adapter);
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const spy = vi.spyOn(adapter, "create");
	spy.mockImplementation(async (...args) => {
		if (args[0].model === model) {
			spy.mockRestore();
			reached.resolve();
			await released.promise;
		}
		return create(...args);
	});
	return {
		reached: reached.promise,
		release: released.resolve,
		// Release too, so a test that fails early does not leave the held
		// request pending.
		restore: () => {
			released.resolve();
			spy.mockRestore();
		},
	};
}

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
	 * Concurrent redemption of the same authorization code must not mint
	 * tokens for two callers. Before the atomic-consume primitive, two
	 * requests could both pass the find step before either delete completed
	 * and both proceeded to issue token pairs. The request that loses the
	 * consume is a reuse by the issuing client, so it revokes the grant the
	 * winner is still issuing (RFC 6749 §4.1.2), and both fail.
	 *
	 * The interleaving relies on the in-memory adapter yielding control at
	 * each `await` boundary; reverting `consumeVerificationValue` to the old
	 * find/delete pair makes this test fail with two successes (verified
	 * empirically), so a synthetic scheduling barrier is unnecessary.
	 *
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-7w99-5wm4-3g79
	 */
	it("issues no tokens for concurrent redemption of the same authorization code", async () => {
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

		expect(first.error).toMatchObject({ error: "invalid_grant" });
		expect(second.error).toMatchObject({ error: "invalid_grant" });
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
	 * A reused code revokes the tokens issued from it only when the request
	 * proves it comes from the client the code was issued to: the same
	 * authenticated client and, when the code was issued with PKCE, the
	 * matching `code_verifier`. Otherwise anyone holding a leaked code could
	 * revoke the real client's tokens.
	 *
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1#section-7.5.3
	 */
	describe("authorization code reuse", () => {
		async function issueCode(
			clientId: string,
			codeVerifier: string | undefined,
			scopes = ["openid", "offline_access"],
		) {
			const { url } = await createAuthUrl({
				options: { clientId, redirectURI: redirectUri },
				scopes,
				codeVerifier,
			});
			let location = "";
			await client.$fetch(url.toString(), {
				onError(context) {
					location = context.response.headers.get("Location") || "";
				},
			});
			const code = new URL(location).searchParams.get("code");
			if (!code) throw new Error(`no code in redirect: ${location}`);
			return code;
		}

		function redeem(params: Record<string, string>) {
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					redirect_uri: redirectUri,
					...params,
				}),
			});
		}

		async function accessTokenWorks(accessToken: string) {
			const userinfo = await client.$fetch("/oauth2/userinfo", {
				headers: { Authorization: `Bearer ${accessToken}` },
			});
			return userinfo.error === null;
		}

		async function createPublicClient() {
			const registered = await auth.api.adminCreateOAuthClient({
				headers,
				body: {
					token_endpoint_auth_method: "none",
					grant_types: ["authorization_code", "refresh_token"],
					redirect_uris: [redirectUri],
					application_type: "native",
					skip_consent: true,
				},
			});
			return registered.client_id;
		}

		async function countTokens(clientId: string) {
			const { adapter } = await auth.$context;
			const where = [{ field: "clientId", value: clientId }];
			return {
				access: await adapter.count({ model: "oauthAccessToken", where }),
				refresh: await adapter.count({ model: "oauthRefreshToken", where }),
			};
		}

		/**
		 * The replay can run after the first redemption consumed the code but
		 * before it stored any token, so the replay's delete finds nothing.
		 *
		 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2
		 */
		it.each([
			{ scopes: ["openid", "offline_access"], held: "oauthRefreshToken" },
			{ scopes: ["openid"], held: "oauthAccessToken" },
		] as const)(
			"revokes the tokens a racing redemption stores after the replay ($held)",
			async ({ scopes, held }) => {
				const clientId = await createPublicClient();
				const codeVerifier = generateRandomString(43);
				const code = await issueCode(clientId, codeVerifier, [...scopes]);
				const insert = await holdNextInsert(auth, held);
				try {
					const redeeming = redeem({
						client_id: clientId,
						code,
						code_verifier: codeVerifier,
					});
					await insert.reached;
					const replay = await redeem({
						client_id: clientId,
						code,
						code_verifier: codeVerifier,
					});
					insert.release();
					const redeemed = await redeeming;

					expect(replay.error).toMatchObject({ error: "invalid_grant" });
					expect(redeemed.error).toMatchObject({ error: "invalid_grant" });
					expect(await countTokens(clientId)).toEqual({
						access: 0,
						refresh: 0,
					});
				} finally {
					insert.restore();
				}
			},
		);

		it("keeps a public client's tokens when the reused code carries a wrong code_verifier", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const tokens = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const replay = await redeem({
				client_id: clientId,
				code,
				code_verifier: generateRandomString(43),
			});
			expect(replay.error).toMatchObject({
				status: 400,
				error: "invalid_grant",
			});

			expect(await accessTokenWorks(tokens.data!.access_token!)).toBe(true);
			const refreshed = await client.$fetch<OAuthTokenResponse>(
				"/oauth2/token",
				{
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "refresh_token",
						client_id: clientId,
						refresh_token: tokens.data!.refresh_token!,
					}),
				},
			);
			expect(refreshed.error).toBeNull();
		});

		it("revokes a public client's tokens when the reused code carries the matching code_verifier", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const tokens = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const replay = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(replay.error).toMatchObject({
				status: 400,
				error: "invalid_grant",
			});
			expect(await accessTokenWorks(tokens.data!.access_token!)).toBe(false);
		});

		function refresh(clientId: string, refreshToken: string) {
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "refresh_token",
					client_id: clientId,
					refresh_token: refreshToken,
				}),
			});
		}

		it("revokes the refresh token when the issuing client reuses the code after the code expired", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const tokens = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const hour = 60 * 60 * 1000;
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * hour });
			try {
				const replay = await redeem({
					client_id: clientId,
					code,
					code_verifier: codeVerifier,
				});
				expect(replay.error).toMatchObject({
					status: 400,
					error: "invalid_grant",
				});
				const refreshed = await refresh(clientId, tokens.data!.refresh_token!);
				expect(refreshed.error).toMatchObject({
					status: 400,
					error: "invalid_grant",
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it("records the code before consuming it, so a concurrent duplicate can revoke", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const { internalAdapter } = await auth.$context;
			const consume = internalAdapter.consumeVerificationValue;
			let recordedBeforeConsume: boolean | undefined;
			const spy = vi
				.spyOn(internalAdapter, "consumeVerificationValue")
				.mockImplementation(async (identifier) => {
					if (recordedBeforeConsume === undefined) {
						recordedBeforeConsume =
							(await internalAdapter.findVerificationValue(
								`oauth_consumed_code:${identifier}`,
							)) !== null;
					}
					return consume(identifier);
				});
			try {
				const tokens = await redeem({
					client_id: clientId,
					code,
					code_verifier: codeVerifier,
				});
				expect(tokens.error).toBeNull();
			} finally {
				spy.mockRestore();
			}
			expect(recordedBeforeConsume).toBe(true);
		});

		it("keeps the reuse record alive across refresh-token rotations", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const tokens = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const day = 24 * 60 * 60 * 1000;
			const start = Date.now();
			vi.useFakeTimers({ toFake: ["Date"], now: start + 20 * day });
			try {
				const rotated = await refresh(clientId, tokens.data!.refresh_token!);
				expect(rotated.error).toBeNull();

				// Past the 30-day refresh lifetime of the original redemption.
				vi.setSystemTime(start + 40 * day);
				const replay = await redeem({
					client_id: clientId,
					code,
					code_verifier: codeVerifier,
				});
				expect(replay.error).toMatchObject({
					status: 400,
					error: "invalid_grant",
				});
				const refreshed = await refresh(clientId, rotated.data!.refresh_token!);
				expect(refreshed.error).toMatchObject({
					status: 400,
					error: "invalid_grant",
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it("keeps the tokens when another client reuses the code with the matching code_verifier", async () => {
			const clientId = await createPublicClient();
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(clientId, codeVerifier);
			const tokens = await redeem({
				client_id: clientId,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const replay = await redeem({
				client_id: oauthClient!.client_id,
				client_secret: oauthClient!.client_secret!,
				code,
				code_verifier: codeVerifier,
			});
			expect(replay.error).toMatchObject({
				status: 400,
				error: "invalid_grant",
			});
			expect(await accessTokenWorks(tokens.data!.access_token!)).toBe(true);
		});

		it("keeps a confidential client's tokens when the reused PKCE code omits the code_verifier", async () => {
			const codeVerifier = generateRandomString(43);
			const code = await issueCode(oauthClient!.client_id, codeVerifier);
			const credentials = {
				client_id: oauthClient!.client_id,
				client_secret: oauthClient!.client_secret!,
			};
			const tokens = await redeem({
				...credentials,
				code,
				code_verifier: codeVerifier,
			});
			expect(tokens.error).toBeNull();

			const replay = await redeem({ ...credentials, code });
			expect(replay.error).toMatchObject({
				status: 400,
				error: "invalid_grant",
			});
			expect(await accessTokenWorks(tokens.data!.access_token!)).toBe(true);
		});

		it("revokes the tokens when the authenticated client reuses a code issued without PKCE", async () => {
			const registered = await auth.api.adminCreateOAuthClient({
				headers,
				body: {
					token_endpoint_auth_method: "client_secret_post",
					grant_types: ["authorization_code"],
					redirect_uris: [redirectUri],
					application_type: "native",
					skip_consent: true,
					require_pkce: false,
				},
			});
			const credentials = {
				client_id: registered.client_id,
				client_secret: registered.client_secret!,
			};
			const code = await issueCode(registered.client_id, undefined, ["openid"]);
			const tokens = await redeem({ ...credentials, code });
			expect(tokens.error).toBeNull();

			const replay = await redeem({ ...credentials, code });
			expect(replay.error).toMatchObject({
				status: 400,
				error: "invalid_grant",
			});
			expect(await accessTokenWorks(tokens.data!.access_token!)).toBe(false);
		});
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
				// Release too, so a test that fails early does not leave the held
				// request pending.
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

		/**
		 * At the default interval no duplicate waits for a replay, so a rotation
		 * that fails must not leave replay state on the rotated parent.
		 *
		 * @see https://github.com/better-auth/better-auth/issues/12087
		 */
		it("stores no replay state when a rotation fails at the default interval", async () => {
			const context = await authorizationServer.$context;
			const findRows = () =>
				context.adapter.findMany<{
					id: string;
					revoked?: Date | null;
					rotationReplayResponse?: string | null;
				}>({
					model: "oauthRefreshToken",
					where: [{ field: "clientId", value: oauthClient!.client_id }],
					limit: 1000,
				});
			const existingIds = new Set((await findRows()).map((row) => row.id));
			const parentToken = await issueParentRefreshToken();
			const parentId = (await findRows()).find(
				(row) => !existingIds.has(row.id),
			)?.id;
			expect(parentId).toBeDefined();
			const create = context.adapter.create.bind(context.adapter);
			const spy = vi.spyOn(context.adapter, "create");
			spy.mockImplementation(async (...args) => {
				if (args[0].model === "oauthAccessToken") {
					spy.mockRestore();
					throw new Error("access token store unavailable");
				}
				return create(...args);
			});
			try {
				expect((await refresh(parentToken)).error).not.toBeNull();
			} finally {
				spy.mockRestore();
			}

			const parent = (await findRows()).find((row) => row.id === parentId);
			expect(parent?.revoked).toBeTruthy();
			expect(parent?.rotationReplayResponse ?? null).toBeNull();
		});

		async function readRefreshTokenRows() {
			const context = await authorizationServer.$context;
			return context.adapter.findMany<{ id: string; grantId?: string | null }>({
				model: "oauthRefreshToken",
				where: [{ field: "clientId", value: oauthClient!.client_id }],
				limit: 1000,
			});
		}

		/** Issues a parent refresh token and returns the ID of the grant it starts. */
		async function issueParentGrant() {
			const before = new Set((await readRefreshTokenRows()).map((r) => r.id));
			const refreshToken = await issueParentRefreshToken();
			const issued = (await readRefreshTokenRows()).find(
				(row) => !before.has(row.id),
			);
			expect(issued?.grantId).toBeTruthy();
			return { refreshToken, grantId: issued!.grantId! };
		}

		async function countGrantRefreshTokens(grantId: string) {
			const context = await authorizationServer.$context;
			return context.adapter.count({
				model: "oauthRefreshToken",
				where: [
					{ field: "clientId", value: oauthClient!.client_id },
					{ field: "grantId", value: grantId },
				],
			});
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
			const insert = await holdNextInsert(
				authorizationServer,
				"oauthAccessToken",
			);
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

		/**
		 * The teardown can run after the rotation's swap but before the rotation
		 * stores its new refresh token, so the delete misses that row.
		 *
		 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
		 */
		it("revokes the refresh token a rotation stores after reuse tore down its family", async () => {
			const { refreshToken: parentToken, grantId } = await issueParentGrant();
			const insert = await holdNextInsert(
				authorizationServer,
				"oauthRefreshToken",
			);
			try {
				const rotating = refresh(parentToken);
				await insert.reached;
				const reused = await refresh(parentToken);
				insert.release();
				const rotated = await rotating;

				expect(reused.error).toMatchObject({ error: "invalid_grant" });
				expect(rotated.error).toMatchObject({ error: "invalid_grant" });
				// The teardown covers every refresh token of the grant.
				expect(await countGrantRefreshTokens(grantId)).toBe(0);
			} finally {
				insert.restore();
			}
		});

		/**
		 * The mark expires after `accessTokenExpiresIn`, so a rotation stalled
		 * past that cannot rely on finding it.
		 *
		 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
		 */
		it("fails a rotation that stores its refresh token after the grant's revocation mark expired", async () => {
			const { refreshToken: parentToken, grantId } = await issueParentGrant();
			const insert = await holdNextInsert(
				authorizationServer,
				"oauthRefreshToken",
			);
			try {
				const rotating = refresh(parentToken);
				await insert.reached;
				const reused = await refresh(parentToken);
				expect(reused.error).toMatchObject({ error: "invalid_grant" });

				// The mark lasts `accessTokenExpiresIn` (3600 s) plus one second.
				// Secondary storage drops it then, and so does verification cleanup.
				vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3602_000 });
				const context = await authorizationServer.$context;
				await context.adapter.deleteMany({
					model: "verification",
					where: [{ field: "expiresAt", operator: "lt", value: new Date() }],
				});
				expect(
					await context.adapter.count({
						model: "verification",
						where: [
							{
								field: "identifier",
								operator: "starts_with",
								value: "oauth-revoked-grant:",
							},
						],
					}),
				).toBe(0);
				insert.release();
				const rotated = await rotating;

				expect(rotated.error).toMatchObject({ error: "invalid_grant" });
				expect(await countGrantRefreshTokens(grantId)).toBe(0);
			} finally {
				vi.useRealTimers();
				insert.restore();
			}
		});

		it("fails the rotation and the revoke closed when the rotation wins the swap", async () => {
			const { refreshToken: parentToken, grantId } = await issueParentGrant();
			const cas = await holdNextRefreshTokenCas();
			try {
				const revoking = revoke(parentToken);
				await cas.reached;
				const rotated = await refresh(parentToken);
				cas.release();
				const revoked = await revoking;

				// The revoke marked the grant before its swap, so the rotation that
				// won the swap still fails. RFC 7009 §2.2: the losing revoke returns
				// 200 and tears down the family.
				expect(rotated.error).toMatchObject({ error: "invalid_grant" });
				expect(revoked.error).toBeNull();
				expect(await countGrantRefreshTokens(grantId)).toBe(0);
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

		/**
		 * Reuse tears down the grant of the replayed token. A rotation of the
		 * user's other grant with the same client has nothing to do with it, so
		 * it keeps the tokens it is still issuing.
		 *
		 * @see https://github.com/better-auth/better-auth/issues/12154
		 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
		 */
		it("keeps the tokens an in-flight rotation of another grant stores while reuse tears down a grant", async () => {
			const replayedParent = await issueParentRefreshToken();
			const rotated = await refresh(replayedParent);
			expect(rotated.error).toBeNull();
			const otherParent = await issueParentRefreshToken();
			const insert = await holdNextInsert(
				authorizationServer,
				"oauthAccessToken",
			);
			try {
				const rotatingOther = refresh(otherParent);
				await insert.reached;
				const reused = await refresh(replayedParent);
				insert.release();
				const other = await rotatingOther;

				expect(reused.error).toMatchObject({ error: "invalid_grant" });
				expect(other.error).toBeNull();
				expect(other.data?.refresh_token).toBeDefined();
				expect((await refresh(other.data!.refresh_token!)).error).toBeNull();
				expect(
					(await refresh(rotated.data!.refresh_token!)).error,
				).toMatchObject({ error: "invalid_grant" });
			} finally {
				insert.restore();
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
			 * Narrowing the scope on a refresh persists the narrowed scope on the
			 * rotated token, which leaves a session-bound refresh token without
			 * offline_access.
			 */
			async function narrow(refreshToken: string) {
				const narrowed = await refresh(refreshToken, {
					scope: "openid profile",
				});
				expect(narrowed.error).toBeNull();
				return narrowed.data!.refresh_token!;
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
				const narrowedRefreshToken = await narrow(tokens.refresh_token!);
				await expireSession(sessionId);

				const refreshed = await refresh(narrowedRefreshToken, {
					opaque: true,
				});
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const introspection =
					await introspectRefreshToken(narrowedRefreshToken);
				expect(introspection.data).toMatchObject({ active: false });
			});

			it("rejects the refresh once deleting its session cleared the link", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				const narrowedRefreshToken = await narrow(tokens.refresh_token!);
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

				const refreshed = await refresh(narrowedRefreshToken, {
					opaque: true,
				});
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const introspection =
					await introspectRefreshToken(narrowedRefreshToken);
				expect(introspection.data).toMatchObject({ active: false });
			});

			it("rejects a refresh that read the token before sign-out ended the session", async () => {
				const { headers, tokens } = await signInAndAuthorize();
				const narrowedRefreshToken = await narrow(tokens.refresh_token!);

				const lookup = await holdNextSessionLookup();
				try {
					const refreshing = refresh(narrowedRefreshToken);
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
				const narrowedRefreshToken = await narrow(
					signedOut.tokens.refresh_token!,
				);
				await authorizationServer.api.signOut({ headers: signedOut.headers });

				const refreshed = await refresh(narrowedRefreshToken);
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
				const narrowedRefreshToken = await narrow(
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

				const refreshed = await refresh(narrowedRefreshToken);
				expect(refreshed.error).toMatchObject({ error: "invalid_grant" });

				const offlineRefresh = await refresh(offline.tokens.refresh_token!);
				expect(offlineRefresh.error).toBeNull();
			});

			it("refuses to narrow away offline_access once the session ended, keeping the presented token", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				await expireSession(sessionId);

				const narrowed = await refresh(tokens.refresh_token!, {
					scope: "openid profile",
				});
				expect(narrowed.error).toMatchObject({ error: "invalid_grant" });

				const refreshed = await refresh(tokens.refresh_token!);
				expect(refreshed.error).toBeNull();
				expect(refreshed.data?.scope).toContain("offline_access");
			});

			it("refuses a refresh whose resource policy drops offline_access once the session ended, keeping the presented token", async () => {
				const { sessionId, tokens } = await signInAndAuthorize();
				await expireSession(sessionId);
				const context = await authorizationServer.$context;
				const setAllowedScopes = (allowedScopes: string[] | null) =>
					context.adapter.update({
						model: "oauthResource",
						where: [{ field: "identifier", value: validResource }],
						update: { allowedScopes },
					});

				await setAllowedScopes(["openid", "profile"]);
				try {
					const filtered = await refresh(tokens.refresh_token!);
					expect(filtered.error).toMatchObject({ error: "invalid_grant" });
				} finally {
					await setAllowedScopes(null);
				}

				const refreshed = await refresh(tokens.refresh_token!);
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
	let refreshTokenResponseFieldsHook: (() => Promise<void> | void) | null =
		null;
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
				async customTokenResponseFields({ grantType }) {
					if (grantType !== "refresh_token") {
						return {};
					}
					refreshTokenResponseCalls += 1;
					await refreshTokenResponseFieldsHook?.();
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
	 * Two overlapping `refresh_token` grants with the same parent must both
	 * receive the rotated response inside the reuse interval. The CAS loser
	 * used to return `invalid_grant` before the winner stored the replay.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("replays the same response for concurrent refresh_token grants inside the reuse interval", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);

		const [first, second] = await Promise.all([
			refresh(tokens.refresh_token!),
			refresh(tokens.refresh_token!),
		]);

		expect(first.error).toBeNull();
		expect(second.error).toBeNull();
		expect(second.data).toMatchObject({
			access_token: first.data?.access_token,
			expires_at: first.data?.expires_at,
			token_type: first.data?.token_type,
			refresh_token: first.data?.refresh_token,
			scope: first.data?.scope,
			id_token: first.data?.id_token,
			refresh_call: first.data?.refresh_call,
		});
		// Both requests can enter `createUserTokens` and run
		// `customTokenResponseFields` before the CAS; only one rotation
		// is stored, and the loser replays that response.
		expect(refreshTokenResponseCalls).toBeGreaterThanOrEqual(1);
		expect(refreshTokenResponseCalls).toBeLessThanOrEqual(2);

		const next = await refresh(first.data!.refresh_token!);
		expect(next.error).toBeNull();
		expect(next.data?.refresh_token).toBeDefined();
		expect(next.data?.refresh_token).not.toEqual(first.data?.refresh_token);
	});

	/**
	 * The second request can also arrive after the parent is already revoked
	 * but before `storeRefreshTokenRotationReplay` writes. That used to miss
	 * the replay cache and return `invalid_grant` inside the reuse interval.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("waits for the stored replay when a concurrent refresh arrives mid-rotation", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const originalUpdate = context.adapter.update.bind(context.adapter);
		const originalFindOne = context.adapter.findOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const overlappingRead = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holdReplayStore = false;
		const update = vi.spyOn(context.adapter, "update");
		const findOne = vi.spyOn(context.adapter, "findOne");
		update.mockImplementation(async (...args) => {
			const [params] = args;
			if (
				params.model === "oauthRefreshToken" &&
				Object.prototype.hasOwnProperty.call(
					params.update,
					"rotationReplayResponse",
				)
			) {
				holdReplayStore = true;
				reached.resolve();
				await released.promise;
			}
			return originalUpdate(...args);
		});
		findOne.mockImplementation(async (...args) => {
			const result = await originalFindOne(...args);
			if (
				holdReplayStore &&
				args[0].model === "oauthRefreshToken" &&
				result &&
				typeof result === "object" &&
				"revoked" in result &&
				result.revoked &&
				!("rotationReplayResponse" in result && result.rotationReplayResponse)
			) {
				overlappingRead.resolve();
			}
			return result;
		});

		try {
			const rotating = refresh(tokens.refresh_token!);
			await reached.promise;
			const overlapping = refresh(tokens.refresh_token!);
			await overlappingRead.promise;
			released.resolve();
			const [first, second] = await Promise.all([rotating, overlapping]);

			expect(first.error).toBeNull();
			expect(second.error).toBeNull();
			expect(second.data).toMatchObject({
				access_token: first.data?.access_token,
				expires_at: first.data?.expires_at,
				token_type: first.data?.token_type,
				refresh_token: first.data?.refresh_token,
				scope: first.data?.scope,
				id_token: first.data?.id_token,
				refresh_call: "1",
			});
			expect(refreshTokenResponseCalls).toBe(1);
		} finally {
			update.mockRestore();
			findOne.mockRestore();
			released.resolve();
		}
	});

	/**
	 * A slow winner still storing its replay is not rejected after a fixed two
	 * seconds. The wait is capped at five seconds, whatever the reuse interval.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("waits for the stored replay past two seconds while the reuse interval is active", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const originalUpdate = context.adapter.update.bind(context.adapter);
		const originalFindOne = context.adapter.findOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const overlappingRead = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holdReplayStore = false;
		const update = vi.spyOn(context.adapter, "update");
		const findOne = vi.spyOn(context.adapter, "findOne");
		update.mockImplementation(async (...args) => {
			const [params] = args;
			if (
				params.model === "oauthRefreshToken" &&
				Object.prototype.hasOwnProperty.call(
					params.update,
					"rotationReplayResponse",
				)
			) {
				holdReplayStore = true;
				reached.resolve();
				await released.promise;
			}
			return originalUpdate(...args);
		});
		findOne.mockImplementation(async (...args) => {
			const result = await originalFindOne(...args);
			if (
				holdReplayStore &&
				args[0].model === "oauthRefreshToken" &&
				result &&
				typeof result === "object" &&
				"revoked" in result &&
				result.revoked &&
				!("rotationReplayResponse" in result && result.rotationReplayResponse)
			) {
				overlappingRead.resolve();
			}
			return result;
		});

		try {
			const rotating = refresh(tokens.refresh_token!);
			await reached.promise;
			const overlapping = refresh(tokens.refresh_token!);
			await overlappingRead.promise;
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 2_100);
			});
			released.resolve();
			const [first, second] = await Promise.all([rotating, overlapping]);

			expect(first.error).toBeNull();
			expect(second.error).toBeNull();
			expect(second.data).toMatchObject({
				access_token: first.data?.access_token,
				refresh_token: first.data?.refresh_token,
				refresh_call: "1",
			});
		} finally {
			update.mockRestore();
			findOne.mockRestore();
			released.resolve();
		}
	});

	/**
	 * `mcp()` sets the reuse interval to 30 seconds. A duplicate must not hold
	 * its request open that long for a winner that stalls while storing its
	 * replay.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("stops waiting for a stalled rotation after five seconds, whatever the reuse interval", async () => {
		oauthClient = await createOAuthClient();
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const originalUpdate = context.adapter.update.bind(context.adapter);
		const originalFindOne = context.adapter.findOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const overlappingRead = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holdReplayStore = false;
		const update = vi.spyOn(context.adapter, "update");
		const findOne = vi.spyOn(context.adapter, "findOne");
		update.mockImplementation(async (...args) => {
			const [params] = args;
			if (
				params.model === "oauthRefreshToken" &&
				Object.prototype.hasOwnProperty.call(
					params.update,
					"rotationReplayResponse",
				)
			) {
				holdReplayStore = true;
				reached.resolve();
				await released.promise;
			}
			return originalUpdate(...args);
		});
		findOne.mockImplementation(async (...args) => {
			const result = await originalFindOne(...args);
			if (
				holdReplayStore &&
				args[0].model === "oauthRefreshToken" &&
				result &&
				typeof result === "object" &&
				"revoked" in result &&
				result.revoked &&
				!("rotationReplayResponse" in result && result.rotationReplayResponse)
			) {
				overlappingRead.resolve();
			}
			return result;
		});

		try {
			const rotating = refresh(tokens.refresh_token!);
			await reached.promise;
			vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
			const overlapping = refresh(tokens.refresh_token!);
			await overlappingRead.promise;
			await vi.advanceTimersByTimeAsync(4_900);
			let settled = false;
			void overlapping.finally(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(false);

			// The last poll delay must stop at the cap, not run past it.
			await vi.advanceTimersByTimeAsync(100);
			for (let turn = 0; turn < 100 && !settled; turn++) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			expect(settled).toBe(true);
			const second = await overlapping;

			expect(second.error?.status).toBe(400);
			expect(second.error).toMatchObject({ error: "invalid_grant" });

			// The slow rotation still completes for the request that won it.
			vi.useRealTimers();
			released.resolve();
			expect((await rotating).error).toBeNull();
		} finally {
			vi.useRealTimers();
			update.mockRestore();
			findOne.mockRestore();
			released.resolve();
		}
	});

	/**
	 * Recovering every `invalid_grant` from token issuance would replay the
	 * winner's tokens over a callback/extension failure.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("does not recover a non-CAS invalid_grant as a rotation replay", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const casWon = Promise.withResolvers<void>();
		const incrementOne = context.adapter.incrementOne.bind(context.adapter);
		const spy = vi.spyOn(context.adapter, "incrementOne");
		spy.mockImplementation(async (...args) => {
			const result = await incrementOne(...args);
			if (args[0].model === "oauthRefreshToken" && result) {
				casWon.resolve();
			}
			return result;
		});

		// The first request waits for the second to read the parent, so neither
		// rotates before both have read it.
		const secondReadParent = Promise.withResolvers<void>();
		let fieldCalls = 0;
		refreshTokenResponseFieldsHook = async () => {
			fieldCalls += 1;
			if (fieldCalls === 1) {
				await secondReadParent.promise;
			} else {
				secondReadParent.resolve();
				await casWon.promise;
				throw new APIError("BAD_REQUEST", {
					error: "invalid_grant",
					error_description: "callback failed",
				});
			}
		};

		try {
			const [first, second] = await Promise.all([
				refresh(tokens.refresh_token!),
				refresh(tokens.refresh_token!),
			]);
			const failed = [first, second].find((result) => result.error !== null);
			const succeeded = [first, second].find((result) => result.error === null);

			expect(succeeded?.data?.refresh_token).toBeDefined();
			expect((failed?.error as { error?: string } | undefined)?.error).toBe(
				"invalid_grant",
			);
			expect(
				(failed?.error as { error_description?: string } | undefined)
					?.error_description,
			).toBe("callback failed");
			expect(failed?.data).toBeNull();
		} finally {
			refreshTokenResponseFieldsHook = null;
			spy.mockRestore();
		}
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
	 * A failed replay store must not look like an in-flight write. Concurrent
	 * retries would otherwise poll until the reuse window expires.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("does not wait out the reuse interval when storing the replay cache fails", async () => {
		oauthClient = await createOAuthClient();
		refreshTokenResponseCalls = 0;
		const tokens = await authorizeForRefreshToken([
			"openid",
			"profile",
			"offline_access",
		]);
		const context = await authorizationServer.$context;
		const originalUpdate = context.adapter.update.bind(context.adapter);
		const originalFindOne = context.adapter.findOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const overlappingRead = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let holdReplayStore = false;
		let replayStoreWrites = 0;
		let pendingParentReads = 0;
		const update = vi.spyOn(context.adapter, "update");
		const findOne = vi.spyOn(context.adapter, "findOne");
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
				replayStoreWrites += 1;
				if (replayStoreWrites === 1) {
					holdReplayStore = true;
					reached.resolve();
					await released.promise;
					throw new Error("replay cache unavailable");
				}
			}
			return originalUpdate(...args);
		});
		findOne.mockImplementation(async (...args) => {
			const result = await originalFindOne(...args);
			if (
				holdReplayStore &&
				args[0].model === "oauthRefreshToken" &&
				result &&
				typeof result === "object" &&
				"revoked" in result &&
				result.revoked &&
				!("rotationReplayResponse" in result && result.rotationReplayResponse)
			) {
				pendingParentReads += 1;
				overlappingRead.resolve();
			}
			return result;
		});

		try {
			const rotating = refresh(tokens.refresh_token!);
			await reached.promise;
			const overlapping = refresh(tokens.refresh_token!);
			await overlappingRead.promise;
			released.resolve();
			const settled = await Promise.race([
				Promise.all([rotating, overlapping]),
				new Promise<"timeout">((resolve) => {
					setTimeout(() => resolve("timeout"), 1_000);
				}),
			]);
			expect(settled).not.toBe("timeout");
			if (settled === "timeout") {
				return;
			}
			const [first, second] = settled;
			expect(first.error).toBeNull();
			expect(first.data?.refresh_token).toBeDefined();
			expect((second.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);
			expect(pendingParentReads).toBeLessThan(20);
			expect(loggerError).toHaveBeenCalledWith(
				"failed to store refresh token rotation replay",
				expect.any(Error),
			);
		} finally {
			update.mockRestore();
			findOne.mockRestore();
			loggerError.mockRestore();
			released.resolve();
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

	// A zero lifetime would also trip the issuance deadline for revoked
	// grants on every redemption, so the born-expired check must stop it first.
	it("rejects a code redemption as born expired when accessTokenExpiresIn is 0", async () => {
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: { accessTokenExpiresIn: 0 },
		});
		const { url: authUrl, codeVerifier } = await createAuthUrl(
			{
				clientId: oauthClient?.client_id!,
				clientSecret: oauthClient?.client_secret,
			},
			{ scopes: ["profile", "offline_access"] },
		);
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const tokens = await client.oauth2.token(
			{
				code: code!,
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
		expect(tokens.data).toBeNull();
		expect(tokens.error).toMatchObject({
			error: "invalid_request",
			error_description: "the token this grant derives from has expired",
		});
	});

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

	/**
	 * Run one authorization_code grant and return the issued tokens.
	 */
	async function authorizationCodeTokens(
		oauthProviderConfig?: Omit<
			OAuthOptions<Scope[]>,
			"loginPage" | "consentPage"
		>,
	) {
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig,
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
				// Requesting the audience yields a JWT access token, so the tests below
				// can read `exp`/`iat` back off the token itself and not only trust
				// `expires_in` in the response body.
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
		return { client, oauthClient, tokens };
	}

	it("accessTokenExpiresIn - a number keeps its existing behaviour", async () => {
		const { tokens } = await authorizationCodeTokens({
			accessTokenExpiresIn: 7200,
		});
		expect(tokens.data?.expires_in).toBe(7200);
		const accessToken = decodeJwt(tokens.data?.access_token ?? "");
		expect((accessToken.exp ?? 0) - (accessToken.iat ?? 0)).toBe(7200);
	});

	it("accessTokenExpiresIn - a function decides the lifetime per grant", async () => {
		const { tokens } = await authorizationCodeTokens({
			accessTokenExpiresIn: () => 1800,
		});
		expect(tokens.data?.expires_in).toBe(1800);
		const accessToken = decodeJwt(tokens.data?.access_token ?? "");
		expect((accessToken.exp ?? 0) - (accessToken.iat ?? 0)).toBe(1800);
	});

	it("accessTokenExpiresIn - an async function is awaited", async () => {
		const { tokens } = await authorizationCodeTokens({
			accessTokenExpiresIn: async () => {
				await new Promise((resolve) => setTimeout(resolve, 1));
				return 900;
			},
		});
		expect(tokens.data?.expires_in).toBe(900);
	});

	it("accessTokenExpiresIn - the resolver receives the validated grant", async () => {
		let seen: {
			userId?: string;
			clientId?: string;
			scopes?: string[];
			grantType?: string;
		} = {};
		const { oauthClient } = await authorizationCodeTokens({
			accessTokenExpiresIn: ({ user, client, scopes, grantType }) => {
				seen = {
					userId: user?.id,
					clientId: client?.clientId,
					scopes,
					grantType,
				};
				return 1200;
			},
		});
		expect(seen.userId).toBeDefined();
		expect(seen.clientId).toBe(oauthClient?.client_id);
		expect(seen.scopes).toContain("openid");
		expect(seen.grantType).toBe("authorization_code");
	});

	// A resolver is trusted to throw, but never trusted to return a sane number:
	// anything that is not finite and positive falls back to the 1 hour default
	// rather than to a longer lifetime.
	it.for([
		{ label: "zero", value: 0 },
		{ label: "negative", value: -60 },
		{ label: "NaN", value: Number.NaN },
		{ label: "Infinity", value: Number.POSITIVE_INFINITY },
	])(
		"accessTokenExpiresIn - $label result falls back to the default",
		async ({ value }) => {
			const { tokens } = await authorizationCodeTokens({
				accessTokenExpiresIn: () => value,
			});
			expect(tokens.data?.expires_in).toBe(3600);
		},
	);

	it("accessTokenExpiresIn - a function does not affect client_credentials", async () => {
		const { client, oauthClient } = await createTestInstance({
			oauthProviderConfig: {
				accessTokenExpiresIn: () => 60,
				m2mAccessTokenExpiresIn: 7200,
			},
		});
		const tokens = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient?.client_id,
				client_secret: oauthClient?.client_secret,
				scope: "read:profile",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(tokens.data?.expires_in).toBe(7200);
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

/**
 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-3.3
 */
describe("authorization code without scopes", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const redirectUri = `${rpBaseUrl}/callback`;
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "profile", "members:write"],
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);

	const { headers } = await signInWithTestUser();
	async function createClient(
		options: { skipConsent: boolean; scope?: string } = { skipConsent: true },
	) {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: options.skipConsent,
				scope: options.scope ?? "openid profile",
			},
		});
		return oauthClient as typeof oauthClient & {
			client_id: string;
			client_secret: string;
		};
	}

	async function authorize(clientId: string, scope?: string) {
		const codeVerifier = generateRandomString(32);
		const url = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		const codeChallenge = base64url.encode(
			new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(codeVerifier),
				),
			),
		);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: redirectUri,
			state: "123",
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
			...(scope === undefined ? {} : { scope }),
		}).toString();
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		return { location, codeVerifier };
	}

	async function exchange(
		oauthClient: { client_id: string; client_secret: string },
		code: string,
		codeVerifier: string,
	) {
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
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
	}

	it("exchanges a code issued for an empty scope parameter", async () => {
		const oauthClient = await createClient();
		const { location, codeVerifier } = await authorize(
			oauthClient.client_id,
			"",
		);
		expect(location).toContain("code=");
		const code = new URL(location).searchParams.get("code")!;

		const tokens = await exchange(oauthClient, code, codeVerifier);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.refresh_token).toBeUndefined();
		expect(tokens.data?.scope).toBeFalsy();
	});

	it("exchanges a code issued for an empty scope parameter after consent", async () => {
		const oauthClient = await createClient({ skipConsent: false });
		const { location, codeVerifier } = await authorize(
			oauthClient.client_id,
			"",
		);
		expect(location).toContain("/consent");
		const consentHeaders = new Headers(headers);
		consentHeaders.set("accept", "application/json");
		const consent = await client.$fetch<{ url: string }>("/oauth2/consent", {
			method: "POST",
			headers: consentHeaders,
			body: {
				accept: true,
				oauth_query: new URL(location, authServerBaseUrl).search.slice(1),
			},
		});
		expect(consent.error).toBeNull();
		const code = new URL(consent.data!.url).searchParams.get("code")!;

		const tokens = await exchange(oauthClient, code, codeVerifier);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.scope).toBeFalsy();
	});

	it("still rejects a code scope the client no longer allows", async () => {
		const oauthClient = await createClient({
			skipConsent: true,
			scope: "openid members:write",
		});
		const { location, codeVerifier } = await authorize(
			oauthClient.client_id,
			"openid members:write",
		);
		expect(location).toContain("code=");
		const code = new URL(location).searchParams.get("code")!;
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: oauthClient.client_id,
				update: { scope: "openid profile" },
			},
		});

		const tokens = await exchange(oauthClient, code, codeVerifier);
		expect(tokens.data).toBeNull();
		expect(tokens.error?.status).toBe(400);
		expect(tokens.error).toMatchObject({
			error: "invalid_scope",
			error_description: "client does not allow scope members:write",
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12194
 */
describe("oauth token - omitted scope with registration defaults", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const redirectUri = `${rpBaseUrl}/callback`;
	// RFC 7636 appendix B verifier/challenge pair
	const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const codeChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

	const { auth, signInWithTestUser, client } = await getTestInstance(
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
					allowDynamicClientRegistration: true,
					scopes: ["openid", "profile", "members:write"],
					clientRegistrationDefaultScopes: ["openid", "profile"],
					clientRegistrationAllowedScopes: [
						"openid",
						"profile",
						"members:write",
					],
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);

	const { headers } = await signInWithTestUser();
	async function registerClient() {
		const response = await client.oauth2.register(
			{
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
			{ headers },
		);
		expect(response.error).toBeNull();
		const registered = response.data!;
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: registered.client_id,
				update: { skip_consent: true },
			},
		});
		return registered;
	}

	async function authorizeWithoutScope(clientId: string) {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: redirectUri,
			state: "123",
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
		}).toString();

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("code=");
		return new URL(callbackRedirectUrl).searchParams.get("code")!;
	}

	async function exchangeCode(
		clientId: string,
		clientSecret: string,
		code: string,
	) {
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId,
				clientSecret,
				redirectURI: redirectUri,
			},
		});
		return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
	}

	it("exchanges an omitted-scope code for the registration default scopes", async () => {
		const registered = await registerClient();
		const code = await authorizeWithoutScope(registered.client_id);
		const tokens = await exchangeCode(
			registered.client_id,
			registered.client_secret!,
			code,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.scope).toBe("openid profile");
	});

	it("intersects the defaults with the client's current persisted scopes", async () => {
		const registered = await registerClient();
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: registered.client_id,
				update: { scope: "openid members:write" },
			},
		});
		const code = await authorizeWithoutScope(registered.client_id);
		const tokens = await exchangeCode(
			registered.client_id,
			registered.client_secret!,
			code,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeDefined();
		expect(tokens.data?.scope).toBe("openid");
	});

	it("exchanges an empty-scope code when persisted scopes no longer cover the defaults", async () => {
		const registered = await registerClient();
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: registered.client_id,
				update: { scope: "members:write" },
			},
		});
		const code = await authorizeWithoutScope(registered.client_id);
		const tokens = await exchangeCode(
			registered.client_id,
			registered.client_secret!,
			code,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.scope).toBeFalsy();
	});

	it("still honors an explicit scope parameter", async () => {
		const registered = await registerClient();
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: registered.client_id,
			redirect_uri: redirectUri,
			state: "123",
			scope: "openid members:write",
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
		}).toString();

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain("code=");
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
		const tokens = await exchangeCode(
			registered.client_id,
			registered.client_secret!,
			code,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.scope).toBe("openid members:write");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12194
 */
describe("oauth token - omitted scope with empty registration defaults", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const redirectUri = `${rpBaseUrl}/callback`;
	// RFC 7636 appendix B verifier/challenge pair
	const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const codeChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

	const { auth, signInWithTestUser, client } = await getTestInstance(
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
					allowDynamicClientRegistration: true,
					scopes: ["openid"],
					clientRegistrationDefaultScopes: [],
					clientRegistrationAllowedScopes: ["openid"],
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);

	const { headers } = await signInWithTestUser();
	it("exchanges an empty-scope code instead of rejecting it with invalid_scope", async () => {
		const response = await client.oauth2.register(
			{
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
			{ headers },
		);
		expect(response.error).toBeNull();
		const registered = response.data!;
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: registered.client_id,
				update: { skip_consent: true },
			},
		});

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: registered.client_id,
			redirect_uri: redirectUri,
			state: "123",
			code_challenge: codeChallenge,
			code_challenge_method: "S256",
		}).toString();

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("code=");
		const code = new URL(callbackRedirectUrl).searchParams.get("code")!;

		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: registered.client_id,
				clientSecret: registered.client_secret!,
				redirectURI: redirectUri,
			},
		});
		const tokens = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
		expect(tokens.data?.id_token).toBeUndefined();
		expect(tokens.data?.scope).toBeFalsy();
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
 * @see https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata
 */
describe("id_token_signed_response_alg", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({
				jwks: { keyPairConfigs: [{ alg: "ES256" }] },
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

	async function issueTokens(idTokenSigningAlg?: "ES256") {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
				id_token_signed_response_alg: idTokenSigningAlg,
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
		return { oauthClient, tokens: tokens.data! };
	}

	it("signs the client's ID tokens with its registered algorithm", async () => {
		const { oauthClient, tokens } = await issueTokens("ES256");
		expect(oauthClient.id_token_signed_response_alg).toBe("ES256");

		const header = decodeProtectedHeader(tokens.id_token);
		expect(header.alg).toBe("ES256");
		const jwks = await auth.api.getJwks();
		expect(jwks.keys.find((key) => key.kid === header.kid)?.alg).toBe("ES256");
		const digest = createHash("sha256")
			.update(tokens.access_token, "ascii")
			.digest();
		expect(decodeJwt(tokens.id_token).at_hash).toBe(
			base64url.encode(digest.subarray(0, 16)),
		);
	});

	it("uses the primary key for clients that omit it", async () => {
		const { tokens } = await issueTokens();
		expect(decodeProtectedHeader(tokens.id_token).alg).toBe("EdDSA");
	});

	it("applies an algorithm set by a client update", async () => {
		const { oauthClient } = await issueTokens();
		const updated = await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: oauthClient.client_id,
				update: { id_token_signed_response_alg: "ES256" },
			},
		});
		expect(updated.id_token_signed_response_alg).toBe("ES256");
		await expect(
			auth.api.adminUpdateOAuthClient({
				headers,
				body: {
					client_id: oauthClient.client_id,
					update: { id_token_signed_response_alg: "RS256" },
				},
			}),
		).rejects.toMatchObject({
			body: { error: "invalid_client_metadata" },
		});
	});

	it("keeps unrelated edits working after an algorithm is withdrawn", async () => {
		const { oauthClient } = await issueTokens("ES256");
		const ctx = await auth.$context;
		// Simulates an operator removing the algorithm from keyPairConfigs.
		await ctx.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { idTokenSignedResponseAlg: "RS256" },
		});
		const updated = await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: oauthClient.client_id,
				update: { client_name: "Renamed" },
			},
		});
		expect(updated.client_name).toBe("Renamed");
		expect(updated.id_token_signed_response_alg).toBe("RS256");
	});

	it("rejects an algorithm the provider does not advertise", async () => {
		await expect(
			auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					id_token_signed_response_alg: "RS256",
				},
			}),
		).rejects.toMatchObject({
			body: {
				error: "invalid_client_metadata",
				error_description:
					"id_token_signed_response_alg must be one of EdDSA, ES256",
			},
		});
	});
});

describe("id_token_signed_response_alg with a custom signer", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";
	const { privateKey, publicKey } = await generateKeyPair("EdDSA", {
		extractable: true,
	});
	const signingConfigs: unknown[] = [];
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			jwt({
				jwks: {
					remoteUrl: "https://example.com/.well-known/jwks.json",
					keyPairConfig: { alg: "EdDSA" },
				},
				jwt: {
					issuer: authServerBaseUrl,
					sign: async (payload, header, signingConfig) => {
						signingConfigs.push(signingConfig);
						return new SignJWT(payload)
							.setProtectedHeader({ ...header, alg: "EdDSA" })
							.sign(privateKey);
					},
				},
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

	it("passes no algorithm for clients that omit it", async () => {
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
		signingConfigs.length = 0;
		const tokens = await client.$fetch<{ id_token: string }>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
		const { payload } = await jwtVerify(tokens.data!.id_token, publicKey, {
			audience: oauthClient.client_id,
		});
		expect(payload.aud).toBe(oauthClient.client_id);
		expect(signingConfigs).toContainEqual({
			signingKeyId: undefined,
			signingAlgorithm: undefined,
		});
		expect(
			signingConfigs.some(
				(config) =>
					(config as { signingAlgorithm?: unknown }).signingAlgorithm === null,
			),
		).toBe(false);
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

	const onTokenRevoked = vi.fn();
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
				onTokenRevoked,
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
		const proof = await createDpopProof(dpopKey, {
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
		const proof = await createDpopProof(dpopKey, {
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
			const proof = await createDpopProof(dpopKey, {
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
				await createDpopProof(dpopKey, {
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
			const proof = await createDpopProof(dpopKey, {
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

		const wrongKeyProof = await createDpopProof(otherKey, {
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

		const proof = await createDpopProof(dpopKey, {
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

		const proof = await createDpopProof(dpopKey, {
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
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-11.1
	 */
	it("keeps the authorization code when the DPoP proof was already used", async () => {
		const dpopKey = await createDpopKey();
		const usedProof = await createDpopProof(dpopKey, {
			url: tokenEndpoint,
			jti: "already-used-proof",
		});
		const first = await authorizeForCode(dpopKey.jkt, jwtResource);
		const issued = await exchangeCode(
			first.code,
			first.codeVerifier,
			jwtResource,
			usedProof,
		);
		expect(issued.error).toBeNull();

		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const replayed = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			usedProof,
		);
		expect((replayed.error as { error?: string } | null)?.error).toBe(
			"invalid_dpop_proof",
		);

		const freshProof = await createDpopProof(dpopKey, {
			url: tokenEndpoint,
			jti: "fresh-proof-after-replay",
		});
		const tokens = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			freshProof,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.token_type).toBe("DPoP");
	});

	/**
	 * The proof's `jti` is recorded before the code is consumed, so the request
	 * that loses the race fails on the replayed proof and leaves the code to the
	 * winner.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-11.1
	 */
	it("issues once when two exchanges with one DPoP proof arrive together", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const proof = await createDpopProof(dpopKey, {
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
			"invalid_dpop_proof",
		);
	});

	it("preserves the key binding across refresh and rejects a proofless refresh", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const issueProof = await createDpopProof(dpopKey, {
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

		const refreshProof = await createDpopProof(dpopKey, {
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
		const issueProof = await createDpopProof(dpopKey, {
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

		const firstProof = await createDpopProof(dpopKey, {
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

		const replayProof = await createDpopProof(dpopKey, {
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
	 * Concurrent DPoP refresh grants present distinct proofs (different `jti`).
	 * The CAS loser already consumed its proof during issuance; recovery must
	 * not verify that consumed proof a second time.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	it("replays concurrent DPoP-bound refresh grants with distinct proofs", async () => {
		const dpopKey = await createDpopKey();
		const { code, codeVerifier } = await authorizeForCode(
			dpopKey.jkt,
			jwtResource,
		);
		const issueProof = await createDpopProof(dpopKey, {
			method: "POST",
			url: tokenEndpoint,
			jti: "concurrent-dpop-issue-proof",
		});
		const tokens = await exchangeCode(
			code,
			codeVerifier,
			jwtResource,
			issueProof,
		);
		expect(tokens.data?.refresh_token).toBeDefined();

		async function refresh(dpopProof: string) {
			const { body, headers: reqHeaders } = await refreshAccessTokenRequest({
				refreshToken: tokens.data!.refresh_token!,
				options: {
					clientId: oauthClient!.client_id,
					clientSecret: oauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
			});
			const refreshHeaders = new Headers(reqHeaders);
			refreshHeaders.set("DPoP", dpopProof);
			return client.$fetch<OAuthTokenResponse>("/oauth2/token", {
				method: "POST",
				body,
				headers: refreshHeaders,
			});
		}

		const [firstProof, secondProof] = await Promise.all([
			createDpopProof(dpopKey, {
				method: "POST",
				url: tokenEndpoint,
				jti: "concurrent-dpop-refresh-proof-1",
			}),
			createDpopProof(dpopKey, {
				method: "POST",
				url: tokenEndpoint,
				jti: "concurrent-dpop-refresh-proof-2",
			}),
		]);
		const [first, second] = await Promise.all([
			refresh(firstProof),
			refresh(secondProof),
		]);

		expect(first.error).toBeNull();
		expect(second.error).toBeNull();
		expect(first.data?.token_type).toBe("DPoP");
		expect(second.data).toMatchObject({
			access_token: first.data?.access_token,
			expires_at: first.data?.expires_at,
			token_type: "DPoP",
			refresh_token: first.data?.refresh_token,
			scope: first.data?.scope,
			id_token: first.data?.id_token,
		});
	});

	/**
	 * The CAS loser already verified its DPoP proof during issuance. Recovery
	 * must reuse that binding; re-checking iat can exceed proofMaxAgeSeconds
	 * while the winner is still storing the replay.
	 *
	 * Isolated from the suite default so other DPoP tests keep the 300s
	 * proof window. A 1s limit on the shared instance would expire proofs
	 * minted before slower authorization flows.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12087
	 */
	describe("concurrent DPoP refresh after proof max age", async () => {
		const {
			auth: agedAuth,
			client: agedClient,
			signInWithTestUser: agedSignIn,
		} = await getTestInstance(
			{
				baseURL: `${authServerBaseUrl}/api/auth/`,
				advanced: { skipTrailingSlashes: true },
				plugins: [
					jwt({ jwt: { issuer: authServerBaseUrl } }),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						allowDynamicClientRegistration: true,
						refreshTokenReuseInterval: 30,
						dpop: {
							proofMaxAgeSeconds: 1,
						},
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
			},
			{ clientOptions: { plugins: [oauthProviderClient()] } },
		);
		const { headers: agedHeaders } = await agedSignIn();
		const agedOauthClient = await agedAuth.api.adminCreateOAuthClient({
			headers: agedHeaders,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["authorization_code", "refresh_token"],
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});

		it("recovers a concurrent DPoP refresh after the proof max age elapses", async () => {
			const dpopKey = await createDpopKey();
			const codeVerifier = generateRandomString(32);
			const authUrl = await createAuthorizationURL({
				id: providerId,
				options: {
					clientId: agedOauthClient!.client_id,
					clientSecret: agedOauthClient!.client_secret!,
					redirectURI: redirectUri,
				},
				redirectURI: "",
				authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
				state: "123",
				scopes: ["openid", "offline_access"],
				codeVerifier,
				additionalParams: { dpop_jkt: dpopKey.jkt },
			});
			authUrl.searchParams.set("resource", jwtResource);
			let callbackRedirectUrl = "";
			await agedClient.$fetch(authUrl.toString(), {
				headers: agedHeaders,
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			const code = new URL(callbackRedirectUrl).searchParams.get("code")!;
			const issueProof = await createDpopProof(dpopKey, {
				method: "POST",
				url: tokenEndpoint,
				jti: "stale-dpop-issue-proof",
			});
			const { body: issueBody, headers: issueHeaders } =
				await authorizationCodeRequest({
					code,
					codeVerifier,
					redirectURI: redirectUri,
					resource: jwtResource,
					options: {
						clientId: agedOauthClient!.client_id,
						clientSecret: agedOauthClient!.client_secret!,
						redirectURI: redirectUri,
					},
				});
			const issueTokenHeaders = new Headers(issueHeaders);
			issueTokenHeaders.set("DPoP", issueProof);
			const tokens = await agedClient.$fetch<OAuthTokenResponse>(
				"/oauth2/token",
				{
					method: "POST",
					body: issueBody,
					headers: issueTokenHeaders,
				},
			);
			expect(tokens.data?.refresh_token).toBeDefined();

			async function refresh(dpopProof: string) {
				const { body, headers: reqHeaders } = await refreshAccessTokenRequest({
					refreshToken: tokens.data!.refresh_token!,
					options: {
						clientId: agedOauthClient!.client_id,
						clientSecret: agedOauthClient!.client_secret!,
						redirectURI: redirectUri,
					},
				});
				const refreshHeaders = new Headers(reqHeaders);
				refreshHeaders.set("DPoP", dpopProof);
				return agedClient.$fetch<OAuthTokenResponse>("/oauth2/token", {
					method: "POST",
					body,
					headers: refreshHeaders,
				});
			}

			const context = await agedAuth.$context;
			const incrementOne = context.adapter.incrementOne.bind(context.adapter);
			const bothCas = Promise.withResolvers<void>();
			const releaseCas = Promise.withResolvers<void>();
			let casCalls = 0;
			const spy = vi.spyOn(context.adapter, "incrementOne");
			spy.mockImplementation(async (...args) => {
				if (args[0].model === "oauthRefreshToken") {
					casCalls += 1;
					if (casCalls === 2) {
						bothCas.resolve();
					}
					await releaseCas.promise;
				}
				return incrementOne(...args);
			});

			try {
				const [firstProof, secondProof] = await Promise.all([
					createDpopProof(dpopKey, {
						method: "POST",
						url: tokenEndpoint,
						jti: "stale-dpop-refresh-proof-1",
					}),
					createDpopProof(dpopKey, {
						method: "POST",
						url: tokenEndpoint,
						jti: "stale-dpop-refresh-proof-2",
					}),
				]);
				const rotating = refresh(firstProof);
				const overlapping = refresh(secondProof);
				await bothCas.promise;
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 2_100);
				});
				releaseCas.resolve();
				const [first, second] = await Promise.all([rotating, overlapping]);

				expect(first.error).toBeNull();
				expect(second.error).toBeNull();
				expect(second.data).toMatchObject({
					access_token: first.data?.access_token,
					token_type: "DPoP",
					refresh_token: first.data?.refresh_token,
				});
			} finally {
				spy.mockRestore();
				releaseCas.resolve();
			}
		});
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
			return createDpopProof(dpopKey, {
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
			const stored = await context.adapter.findOne<{ grantId?: string }>({
				model: "oauthRefreshToken",
				where: [
					{
						field: "token",
						value: await storeToken("hashed", rotated, "refresh_token"),
					},
				],
			});
			expect(stored?.grantId).toBeDefined();
			onTokenRevoked.mockClear();
			return {
				dpopKey,
				rotated,
				current: firstRefresh.data!.refresh_token!,
				grantId: stored!.grantId,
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
				expect(onTokenRevoked).not.toHaveBeenCalled();

				const next = await refreshWithDpop(current, await createProof(dpopKey));
				expect(next.error).toBeNull();
				expect(next.data?.token_type).toBe("DPoP");
				expect(next.data?.refresh_token).toBeDefined();
				expect(next.data?.refresh_token).not.toBe(current);
			},
		);

		it("revokes the family when the token arrives with a proof from its key", async () => {
			const { dpopKey, rotated, current, grantId } = await rotateOnce();

			const reuse = await refreshWithDpop(rotated, await createProof(dpopKey));
			expect((reuse.error as { error?: string } | null)?.error).toBe(
				"invalid_grant",
			);
			expect(onTokenRevoked).toHaveBeenCalledTimes(1);
			expect(onTokenRevoked).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "refresh_token",
					reason: "reuse_detected",
					grantId,
				}),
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
		const proof = await createDpopProof(dpopKey, {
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

	it.each([
		{ title: "with a grant ID", legacy: false },
		{ title: "without a grant ID", legacy: true },
	])(
		"revokes every access token in a family larger than the findMany limit $title",
		async ({ legacy }) => {
			const { code, codeVerifier } = await authorize();
			const issued = await redeem(code, codeVerifier);
			const parentToken = issued.data!.refresh_token!;
			const context = await auth.$context;
			const [family] = database.oauthRefreshToken as {
				clientId: string;
				userId: string;
				grantId: string;
			}[];
			for (let i = 0; i < 101; i++) {
				const sibling = await context.adapter.create<{ id: string }>({
					model: "oauthRefreshToken",
					data: {
						token: `sibling-refresh-${i}`,
						clientId: family!.clientId,
						userId: family!.userId,
						grantId: family!.grantId,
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
						grantId: family!.grantId,
						refreshId: sibling.id,
						scopes: ["openid"],
						createdAt: new Date(),
						expiresAt: new Date(Date.now() + 60_000),
					},
				});
			}

			const rotated = await refresh(parentToken);
			expect(rotated.error).toBeNull();
			if (legacy) {
				for (const model of ["oauthRefreshToken", "oauthAccessToken"]) {
					await context.adapter.updateMany({
						model,
						where: [{ field: "clientId", value: family!.clientId }],
						update: { grantId: null },
					});
				}
			}
			const reused = await refresh(parentToken);

			expect(reused.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthRefreshToken).toHaveLength(0);
			expect(database.oauthAccessToken).toHaveLength(0);
		},
	);

	/**
	 * A refresh gives the rotated legacy token the grant ID, but not the access
	 * tokens issued before it. Without foreign keys, deleting the refresh rows
	 * does not remove them.
	 */
	describe("an access token issued before grant IDs", () => {
		async function dropGrantIds() {
			const context = await auth.$context;
			for (const model of ["oauthRefreshToken", "oauthAccessToken"]) {
				await context.adapter.updateMany({
					model,
					where: [{ field: "clientId", value: oauthClient.client_id }],
					update: { grantId: null },
				});
			}
			return context;
		}

		it("is deleted when a replay revokes the grant its refresh token joined", async () => {
			const { code, codeVerifier } = await authorize();
			const issued = await redeem(code, codeVerifier);
			const legacyToken = issued.data!.refresh_token!;
			await dropGrantIds();
			expect((await refresh(legacyToken)).error).toBeNull();

			const replay = await refresh(legacyToken);

			expect(replay.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthRefreshToken).toHaveLength(0);
			expect(database.oauthAccessToken).toHaveLength(0);
		});

		it("is deleted when its refresh row is past the findMany limit", async () => {
			const { code, codeVerifier } = await authorize();
			const issued = await redeem(code, codeVerifier);
			const legacyToken = issued.data!.refresh_token!;
			const context = await dropGrantIds();
			expect((await refresh(legacyToken)).error).toBeNull();
			const [family] = database.oauthRefreshToken as {
				id: string;
				clientId: string;
				userId: string;
				grantId: string;
			}[];
			for (let i = 0; i < 101; i++) {
				// Zero-led IDs sort before the legacy row's ID, which pushes that row
				// onto the second page of the teardown's ID-ordered read.
				const sibling = await context.adapter.create<{ id: string }>({
					model: "oauthRefreshToken",
					forceAllowId: true,
					data: {
						id: `${"0".repeat(24)}${String(i).padStart(3, "0")}`,
						token: `sibling-refresh-${i}`,
						clientId: family!.clientId,
						userId: family!.userId,
						grantId: family!.grantId,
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
			const ordered = await context.adapter.findMany<{ id: string }>({
				model: "oauthRefreshToken",
				sortBy: { field: "id", direction: "asc" },
				limit: 1000,
			});
			expect(
				ordered.findIndex((row) => row.id === family!.id),
			).toBeGreaterThanOrEqual(100);

			const replay = await refresh(legacyToken);

			expect(replay.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthRefreshToken).toHaveLength(0);
			expect(database.oauthAccessToken).toHaveLength(0);
		});

		it("leaves the access tokens of the user's other grant", async () => {
			const first = await authorize();
			const legacyToken = (await redeem(first.code, first.codeVerifier)).data!
				.refresh_token!;
			await dropGrantIds();
			expect((await refresh(legacyToken)).error).toBeNull();
			const second = await authorize();
			const other = await redeem(second.code, second.codeVerifier);

			const replay = await refresh(legacyToken);

			expect(replay.error).toMatchObject({ error: "invalid_grant" });
			expect(database.oauthRefreshToken).toHaveLength(1);
			expect(database.oauthAccessToken).toHaveLength(1);
			expect((await refresh(other.data!.refresh_token!)).error).toBeNull();
		});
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

			expect(rotated.error).toMatchObject({ error: "invalid_grant" });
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
		const proof = await createDpopProof(await createDpopKey(), {
			url: tokenEndpoint,
		});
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
 * RFC 9068 §2.2.1: JWT access tokens carry `auth_time` with the same meaning
 * as the ID token claim (OIDC Core §2), so resource servers can enforce
 * recent-authentication (step-up) checks.
 *
 * @see https://github.com/better-auth/better-auth/issues/11267
 * @see https://datatracker.ietf.org/doc/html/rfc9068#section-2.2.1
 */
describe("oauth token - auth_time in JWT access tokens", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://myapi.example.com";
	const clientScopes = ["read:posts"];
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [validResource],
					enforcePerClientResources: false,
					scopes: ["openid", "profile", "offline_access", ...clientScopes],
					clientPrivileges: () => true,
					customAccessTokenClaims: () => ({
						auth_time: 0,
						"https://example.com/custom": "kept",
					}),
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const state = "123";
	let oauthClient: OAuthClient | null;
	let jwks: ReturnType<typeof createLocalJWKSet>;

	beforeAll(async () => {
		oauthClient = await auth.api.adminCreateOAuthClient({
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
				client_credentials_scopes: clientScopes,
			},
		});
		const jwksResult = await client.$fetch<
			Parameters<typeof createLocalJWKSet>[0]
		>("/jwks", { method: "GET" });
		if (!jwksResult.data) {
			throw new Error("Unable to fetch jwks");
		}
		jwks = createLocalJWKSet(jwksResult.data);
	});

	function clientOptions() {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		return {
			clientId: oauthClient.client_id,
			clientSecret: oauthClient.client_secret,
			redirectURI: redirectUri,
		};
	}

	async function verifyAccessToken(token: string | undefined) {
		expect(token).toBeDefined();
		const { payload } = await jwtVerify(token!, jwks, {
			audience: validResource,
			issuer: authServerBaseUrl,
		});
		return payload;
	}

	async function exchangeCode(scopes: string[]) {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: clientOptions(),
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes,
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		expect(code).toBeTruthy();

		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code: code!,
			codeVerifier,
			redirectURI: redirectUri,
			options: clientOptions(),
			resource: validResource,
		});
		const tokens = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
		expect(tokens.data).toBeDefined();
		return tokens.data!;
	}

	async function refresh(refreshToken: string | undefined, scopes: string[]) {
		expect(refreshToken).toBeDefined();
		const { body, headers: tokenHeaders } = await refreshAccessTokenRequest({
			refreshToken: refreshToken!,
			options: clientOptions(),
			extraParams: { scope: scopes.join(" ") },
			resource: validResource,
		});
		const tokens = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
		expect(tokens.data).toBeDefined();
		return tokens.data!;
	}

	async function sessionAuthTimeSeconds() {
		const session = await auth.api.getSession({ headers });
		expect(session).not.toBeNull();
		return Math.floor(new Date(session!.session.createdAt).getTime() / 1000);
	}

	it("authorization_code: matches the ID token and the session's authentication time", async () => {
		const tokens = await exchangeCode(["openid", "profile"]);
		const accessToken = await verifyAccessToken(tokens.access_token);
		const idToken = decodeJwt(tokens.id_token!);

		expect(Number.isInteger(accessToken.auth_time)).toBe(true);
		expect(accessToken.auth_time).toBe(idToken.auth_time);
		expect(accessToken.auth_time).toBe(await sessionAuthTimeSeconds());
	});

	it("refresh_token: keeps the original authentication time across rotations", async () => {
		const scopes = ["openid", "profile", "offline_access"];
		const initial = await exchangeCode(scopes);
		const original = (await verifyAccessToken(initial.access_token)).auth_time;
		expect(original).toBe(await sessionAuthTimeSeconds());

		// Ensure a refresh-time `auth_time` would differ from the original.
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			vi.advanceTimersByTime(5_000);
			const rotated = await refresh(initial.refresh_token, scopes);
			vi.advanceTimersByTime(5_000);
			const rotatedAgain = await refresh(rotated.refresh_token, scopes);

			for (const tokens of [rotated, rotatedAgain]) {
				const accessToken = await verifyAccessToken(tokens.access_token);
				expect(accessToken.auth_time).toBe(original);
				expect(accessToken.iat).toBeGreaterThan(original as number);
				expect(decodeJwt(tokens.id_token!).auth_time).toBe(original);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("customAccessTokenClaims cannot set or override auth_time", async () => {
		const tokens = await exchangeCode(["openid"]);
		const accessToken = await verifyAccessToken(tokens.access_token);

		expect(accessToken["https://example.com/custom"]).toBe("kept");
		expect(accessToken.auth_time).not.toBe(0);
		expect(accessToken.auth_time).toBe(await sessionAuthTimeSeconds());
	});

	it("client_credentials: omits auth_time", async () => {
		const { clientId, clientSecret } = clientOptions();
		const { body, headers: tokenHeaders } = await clientCredentialsTokenRequest(
			{
				authentication: "post",
				scope: clientScopes.join(" "),
				options: { clientId, clientSecret, redirectURI: redirectUri },
				resource: validResource,
			},
		);
		const tokens = await client.$fetch<OAuthTokenResponse>("/oauth2/token", {
			method: "POST",
			body,
			headers: tokenHeaders,
		});
		const accessToken = await verifyAccessToken(tokens.data?.access_token);

		expect(accessToken.sub).toBe(clientId);
		expect(accessToken).not.toHaveProperty("auth_time");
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
