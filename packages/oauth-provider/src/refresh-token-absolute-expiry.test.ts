import type { AuthContext } from "@better-auth/core";
import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oauthDeviceAuthorizationClient, oauthProviderClient } from "./client";
import {
	DEVICE_CODE_GRANT_TYPE,
	oauthDeviceAuthorization,
} from "./device-code";
import { oauthProvider } from "./oauth";
import {
	invalidateResourceCache,
	resetSeedStateForTests,
	resolveResourcePolicy,
	seedResourcesOnce,
} from "./resources";
import type {
	OAuthOptions,
	OAuthRefreshToken,
	OAuthResource,
	Scope,
} from "./types";
import { getStoredToken } from "./utils";

const authServerBaseUrl = "http://localhost:3000";
const defaultResource = "https://api.example.com";
const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";

interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	id_token?: string;
	expires_in: number;
	expires_at: number;
	token_type: string;
	scope: string;
}

interface TokenError {
	error?: string;
	error_description?: string;
	status?: number;
}

async function setup(
	providerOptions?: Partial<OAuthOptions<Scope[]>>,
	{ withDeviceAuth = false }: { withDeviceAuth?: boolean } = {},
) {
	const resolvedOpts: OAuthOptions<Scope[]> = {
		loginPage: "/login",
		consentPage: "/consent",
		resources: [defaultResource],
		enforcePerClientResources: false,
		...providerOptions,
	};
	const { auth, client, signInWithTestUser, testUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider(resolvedOpts),
				...(withDeviceAuth ? [oauthDeviceAuthorization()] : []),
			],
		},
		{
			clientOptions: {
				plugins: [
					oauthProviderClient(),
					...(withDeviceAuth ? [oauthDeviceAuthorizationClient()] : []),
				],
			},
		},
	);
	resetSeedStateForTests();
	const ctx = await auth.$context;
	await seedResourcesOnce(ctx as unknown as AuthContext, resolvedOpts);

	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			redirect_uris: [redirectUri],
			application_type: "native",
			token_endpoint_auth_method: "client_secret_post",
			grant_types: [
				"authorization_code",
				"refresh_token",
				...(withDeviceAuth ? [DEVICE_CODE_GRANT_TYPE] : []),
			],
			scope: "openid profile email offline_access",
			skip_consent: true,
		},
	});
	return { auth, client, ctx, headers, testUser, oauthClient, resolvedOpts };
}

type TestServer = Awaited<ReturnType<typeof setup>>;

async function issueFromAuthorizationCode(
	{ client, headers, oauthClient }: TestServer,
	{ resource }: { resource?: string | string[] } = {},
) {
	const options = {
		clientId: oauthClient.client_id,
		clientSecret: oauthClient.client_secret!,
		redirectURI: redirectUri,
	};
	const codeVerifier = generateRandomString(32);
	const authUrl = await createAuthorizationURL({
		id: "test",
		options,
		redirectURI: "",
		authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
		state: "state-10385",
		scopes: ["openid", "offline_access"],
		codeVerifier,
	});
	if (resource !== undefined) {
		for (const item of Array.isArray(resource) ? resource : [resource]) {
			authUrl.searchParams.append("resource", item);
		}
	}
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
		resource,
		options,
	});
	const response = await client.$fetch<TokenResponse>("/oauth2/token", {
		method: "POST",
		body,
		headers: tokenHeaders,
	});
	expect(response.error).toBeNull();
	return response.data!;
}

async function rotateRefreshToken(
	{ client, oauthClient }: TestServer,
	refreshToken: string,
	resource?: string | string[],
) {
	const { body, headers } = await refreshAccessTokenRequest({
		refreshToken,
		resource,
		options: {
			clientId: oauthClient.client_id,
			clientSecret: oauthClient.client_secret!,
			redirectURI: redirectUri,
		},
	});
	return client.$fetch<TokenResponse, TokenError>("/oauth2/token", {
		method: "POST",
		body,
		headers,
	});
}

async function findRefreshRow(
	server: TestServer,
	rawToken: string,
): Promise<(OAuthRefreshToken<Scope[]> & { id: string }) | null> {
	const hashed = await getStoredToken(
		server.resolvedOpts.storeTokens,
		rawToken,
		"refresh_token",
	);
	return server.ctx.adapter.findOne<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({
		model: "oauthRefreshToken",
		where: [{ field: "token", value: hashed }],
	});
}

function useFrozenClock(initialIso = "2026-06-01T12:00:00.000Z") {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(initialIso));
}

function advanceSeconds(seconds: number) {
	vi.setSystemTime(Date.now() + seconds * 1000);
}

afterEach(() => {
	vi.useRealTimers();
	invalidateResourceCache();
	resetSeedStateForTests();
});

describe("oauth-provider - refresh token absolute lifetime (#10385)", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("preserves sliding refresh token expiry when refreshTokenAbsoluteExpiresIn is unset", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const slidingTtl = 600;
		const server = await setup({
			refreshTokenExpiresIn: slidingTtl,
		});

		const initial = await issueFromAuthorizationCode(server);
		const initialRow = await findRefreshRow(server, initial.refresh_token!);
		expect(initialRow).not.toBeNull();
		const t0Seconds = Math.floor(Date.now() / 1000);
		expect(Math.floor(initialRow!.expiresAt.getTime() / 1000)).toBe(
			t0Seconds + slidingTtl,
		);

		// Advance twice past the original sliding window by refreshing every 400s.
		advanceSeconds(400);
		const firstRefresh = await rotateRefreshToken(
			server,
			initial.refresh_token!,
		);
		expect(firstRefresh.error).toBeNull();
		const firstRow = await findRefreshRow(
			server,
			firstRefresh.data!.refresh_token!,
		);
		expect(Math.floor(firstRow!.expiresAt.getTime() / 1000)).toBe(
			t0Seconds + 400 + slidingTtl,
		);

		advanceSeconds(400);
		const secondRefresh = await rotateRefreshToken(
			server,
			firstRefresh.data!.refresh_token!,
		);
		expect(secondRefresh.error).toBeNull();
		const secondRow = await findRefreshRow(
			server,
			secondRefresh.data!.refresh_token!,
		);
		expect(Math.floor(secondRow!.expiresAt.getTime() / 1000)).toBe(
			t0Seconds + 800 + slidingTtl,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("clamps rotated refresh token expiresAt to authTime + refreshTokenAbsoluteExpiresIn and keeps authTime anchored", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const authTimeSeconds = Math.floor(Date.now() / 1000);
		const slidingTtl = 600;
		const absoluteTtl = 1000;

		const server = await setup({
			refreshTokenExpiresIn: slidingTtl,
			refreshTokenAbsoluteExpiresIn: absoluteTtl,
		});

		// Issue 50s after login: iat + sliding (1050s) < authTime + absolute (1000s)?
		// At +50s, iat + sliding = authTime + 650, which is below authTime + 1000, so sliding wins first.
		advanceSeconds(50);
		const initial = await issueFromAuthorizationCode(server);
		const initialRow = await findRefreshRow(server, initial.refresh_token!);
		expect(initialRow).not.toBeNull();
		expect(Math.floor(initialRow!.authTime!.getTime() / 1000)).toBe(
			authTimeSeconds,
		);
		expect(Math.floor(initialRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 50 + slidingTtl,
		);

		// Rotate at authTime + 500s: iat + sliding = authTime + 1100s, clamped to authTime + 1000s.
		advanceSeconds(450);
		const firstRotation = await rotateRefreshToken(
			server,
			initial.refresh_token!,
		);
		expect(firstRotation.error).toBeNull();
		const rotatedRow = await findRefreshRow(
			server,
			firstRotation.data!.refresh_token!,
		);
		expect(rotatedRow).not.toBeNull();
		expect(Math.floor(rotatedRow!.authTime!.getTime() / 1000)).toBe(
			authTimeSeconds,
		);
		expect(Math.floor(rotatedRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + absoluteTtl,
		);

		// Rotate again at authTime + 900s: still anchored to original authTime and clamped to authTime + 1000s.
		advanceSeconds(400);
		const secondRotation = await rotateRefreshToken(
			server,
			firstRotation.data!.refresh_token!,
		);
		expect(secondRotation.error).toBeNull();
		const secondRotatedRow = await findRefreshRow(
			server,
			secondRotation.data!.refresh_token!,
		);
		expect(Math.floor(secondRotatedRow!.authTime!.getTime() / 1000)).toBe(
			authTimeSeconds,
		);
		expect(Math.floor(secondRotatedRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + absoluteTtl,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("clamps initial issuance when refreshTokenAbsoluteExpiresIn is shorter than refreshTokenExpiresIn", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const authTimeSeconds = Math.floor(Date.now() / 1000);
		const server = await setup({
			refreshTokenExpiresIn: 3600,
			refreshTokenAbsoluteExpiresIn: 300,
		});

		const issued = await issueFromAuthorizationCode(server);
		const row = await findRefreshRow(server, issued.refresh_token!);
		expect(Math.floor(row!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 300,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("rejects refresh_token rotation with invalid_grant at and past authTime + refreshTokenAbsoluteExpiresIn", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const slidingTtl = 600;
		const absoluteTtl = 900;
		const server = await setup({
			refreshTokenExpiresIn: slidingTtl,
			refreshTokenAbsoluteExpiresIn: absoluteTtl,
		});

		const initial = await issueFromAuthorizationCode(server);

		// Rotate at authTime + 500s -> succeeds, expiresAt clamped to authTime + 900s.
		advanceSeconds(500);
		const rotated = await rotateRefreshToken(server, initial.refresh_token!);
		expect(rotated.error).toBeNull();
		const activeRefreshToken = rotated.data!.refresh_token!;

		// Advance to exact boundary: iat === authTime + 900s -> must fail with invalid_grant.
		advanceSeconds(400);
		const atBoundary = await rotateRefreshToken(server, activeRefreshToken);
		expect(atBoundary.data).toBeNull();
		expect(atBoundary.error?.error).toBe("invalid_grant");

		// Advance past boundary: iat === authTime + 950s -> also fails with invalid_grant.
		advanceSeconds(50);
		const pastBoundary = await rotateRefreshToken(server, activeRefreshToken);
		expect(pastBoundary.data).toBeNull();
		expect(pastBoundary.error?.error).toBe("invalid_grant");

		// Also verify a token whose stored expiresAt is still in the future (for example,
		// issued before a tighter absolute cap was configured) is rejected when authTime + absoluteTtl <= iat.
		const unrotatedRow = await findRefreshRow(server, activeRefreshToken);
		await server.ctx.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: unrotatedRow!.id }],
			update: {
				expiresAt: new Date(Date.now() + 86_400_000),
			},
		});
		const tightenedCheck = await rotateRefreshToken(server, activeRefreshToken);
		expect(tightenedCheck.data).toBeNull();
		expect(tightenedCheck.error?.error).toBe("invalid_grant");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("composes per-resource refreshTokenAbsoluteTtl with global refreshTokenAbsoluteExpiresIn via Math.min", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const authTimeSeconds = Math.floor(Date.now() / 1000);
		const strictResource = "https://api.example.com/strict";
		const mediumResource = "https://api.example.com/medium";
		const permissiveResource = "https://api.example.com/permissive";

		// 1. Per-resource absolute cap applies even when global refreshTokenAbsoluteExpiresIn is unset.
		const resourceOnlyServer = await setup({
			refreshTokenExpiresIn: 3600,
			resources: [
				{ identifier: strictResource, refreshTokenAbsoluteTtl: 300 },
				{ identifier: mediumResource, refreshTokenAbsoluteTtl: 900 },
			],
		});

		const multiResourcePolicy = await resolveResourcePolicy(
			{ context: resourceOnlyServer.ctx } as never,
			resourceOnlyServer.resolvedOpts,
			{
				resource: [strictResource, mediumResource],
				clientId: resourceOnlyServer.oauthClient.client_id,
				requestedScopes: ["openid", "offline_access"],
			},
		);
		expect(multiResourcePolicy.refreshTokenAbsoluteTtl).toBe(300);

		const multiTokens = await issueFromAuthorizationCode(resourceOnlyServer, {
			resource: [strictResource, mediumResource],
		});
		const multiRow = await findRefreshRow(
			resourceOnlyServer,
			multiTokens.refresh_token!,
		);
		expect(Math.floor(multiRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 300,
		);

		// 2. When both global and per-resource caps exist, Math.min(global, resource) wins in both directions.
		const combinedServer = await setup({
			refreshTokenExpiresIn: 3600,
			refreshTokenAbsoluteExpiresIn: 600,
			resources: [
				{ identifier: strictResource, refreshTokenAbsoluteTtl: 240 },
				{ identifier: permissiveResource, refreshTokenAbsoluteTtl: 1800 },
			],
		});

		const strictTokens = await issueFromAuthorizationCode(combinedServer, {
			resource: strictResource,
		});
		const strictRow = await findRefreshRow(
			combinedServer,
			strictTokens.refresh_token!,
		);
		expect(Math.floor(strictRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 240,
		);

		const permissiveTokens = await issueFromAuthorizationCode(combinedServer, {
			resource: permissiveResource,
		});
		const permissiveRow = await findRefreshRow(
			combinedServer,
			permissiveTokens.refresh_token!,
		);
		expect(Math.floor(permissiveRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 600,
		);

		// At authTime + 240s, strict resource grant fails with invalid_grant while permissive (capped at 600s) still rotates.
		advanceSeconds(240);
		const strictRefresh = await rotateRefreshToken(
			combinedServer,
			strictTokens.refresh_token!,
		);
		expect(strictRefresh.error?.error).toBe("invalid_grant");

		const permissiveRefresh = await rotateRefreshToken(
			combinedServer,
			permissiveTokens.refresh_token!,
		);
		expect(permissiveRefresh.error).toBeNull();
		const permissiveRotatedRow = await findRefreshRow(
			combinedServer,
			permissiveRefresh.data!.refresh_token!,
		);
		expect(Math.floor(permissiveRotatedRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 600,
		);

		// Admin CRUD round-trips refreshTokenAbsoluteTtl on create and update.
		const adminResourceId = "https://api.example.com/admin-abs-ttl";
		const created = (await combinedServer.auth.api.adminCreateOAuthResource({
			headers: combinedServer.headers,
			body: {
				identifier: adminResourceId,
				refreshTokenAbsoluteTtl: 450,
			},
		})) as OAuthResource;
		expect(created.refreshTokenAbsoluteTtl).toBe(450);

		const updated = (await combinedServer.auth.api.adminUpdateOAuthResource({
			headers: combinedServer.headers,
			params: { identifier: adminResourceId },
			body: { refreshTokenAbsoluteTtl: 180 },
		})) as OAuthResource;
		expect(updated.refreshTokenAbsoluteTtl).toBe(180);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("falls back safely to sliding refreshTokenExpiresIn without NaN when authTime is absent", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const slidingTtl = 600;
		const absoluteTtl = 300;
		const server = await setup({
			refreshTokenExpiresIn: slidingTtl,
			refreshTokenAbsoluteExpiresIn: absoluteTtl,
		});

		const issued = await issueFromAuthorizationCode(server);
		const row = await findRefreshRow(server, issued.refresh_token!);
		expect(row).not.toBeNull();

		// Simulate a legacy refresh token row persisted without authTime and with sliding expiry.
		await server.ctx.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: row!.id }],
			update: {
				authTime: null,
				expiresAt: new Date(Date.now() + slidingTtl * 1000),
			},
		});

		// Advance past absoluteTtl (350s > 300s), still inside slidingTtl (350s < 600s).
		advanceSeconds(350);
		const nowSeconds = Math.floor(Date.now() / 1000);
		const rotated = await rotateRefreshToken(server, issued.refresh_token!);
		expect(rotated.error).toBeNull();
		expect(rotated.data?.refresh_token).toBeDefined();

		const rotatedRow = await findRefreshRow(
			server,
			rotated.data!.refresh_token!,
		);
		expect(rotatedRow).not.toBeNull();
		expect(Number.isFinite(rotatedRow!.expiresAt.getTime())).toBe(true);
		expect(Math.floor(rotatedRow!.expiresAt.getTime() / 1000)).toBe(
			nowSeconds + slidingTtl,
		);
		expect(rotatedRow!.authTime ?? undefined).toBeUndefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("keeps device_code grant authTime anchored to original authentication across rotations", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const authTimeSeconds = Math.floor(Date.now() / 1000);
		const server = await setup(
			{
				refreshTokenExpiresIn: 600,
				refreshTokenAbsoluteExpiresIn: 900,
			},
			{ withDeviceAuth: true },
		);

		// Request device code 30s after sign-in, approve at +60s, redeem at +90s.
		advanceSeconds(30);
		const deviceReq = await server.client.$fetch<{
			device_code: string;
			user_code: string;
		}>("/device/code", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				client_id: server.oauthClient.client_id,
				client_secret: server.oauthClient.client_secret!,
				scope: "openid offline_access",
				resource: defaultResource,
			}).toString(),
		});
		expect(deviceReq.error).toBeNull();

		advanceSeconds(30);
		const authorizeRedirect = await server.client.$fetch<{ url: string }>(
			`/oauth2/authorize?user_code=${encodeURIComponent(deviceReq.data!.user_code)}`,
			{
				headers: new Headers([
					...Array.from(server.headers.entries()),
					["accept", "application/json"],
				]),
			},
		);
		const consentQuery = new URL(
			authorizeRedirect.data!.url,
			authServerBaseUrl,
		).searchParams.toString();
		const consentRes = await server.client.$fetch<{ url: string }>(
			"/oauth2/consent",
			{
				method: "POST",
				headers: new Headers([
					...Array.from(server.headers.entries()),
					["accept", "application/json"],
				]),
				body: {
					accept: true,
					oauth_query: consentQuery,
				},
			},
		);
		expect(consentRes.error).toBeNull();

		advanceSeconds(30);
		const deviceTokenRes = await server.client.$fetch<TokenResponse>(
			"/oauth2/token",
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: DEVICE_CODE_GRANT_TYPE,
					device_code: deviceReq.data!.device_code,
					client_id: server.oauthClient.client_id,
					client_secret: server.oauthClient.client_secret!,
				}).toString(),
			},
		);
		expect(deviceTokenRes.error).toBeNull();
		const firstDeviceRefresh = deviceTokenRes.data!.refresh_token!;
		const firstDeviceRow = await findRefreshRow(server, firstDeviceRefresh);
		expect(Math.floor(firstDeviceRow!.authTime!.getTime() / 1000)).toBe(
			authTimeSeconds,
		);

		// Rotate at authTime + 500s -> clamped to authTime + 900s, authTime unchanged.
		advanceSeconds(410);
		const rotated = await rotateRefreshToken(server, firstDeviceRefresh);
		expect(rotated.error).toBeNull();
		const rotatedRow = await findRefreshRow(
			server,
			rotated.data!.refresh_token!,
		);
		expect(Math.floor(rotatedRow!.authTime!.getTime() / 1000)).toBe(
			authTimeSeconds,
		);
		expect(Math.floor(rotatedRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 900,
		);

		// At authTime + 900s -> rejected with invalid_grant.
		advanceSeconds(400);
		const expired = await rotateRefreshToken(
			server,
			rotated.data!.refresh_token!,
		);
		expect(expired.error?.error).toBe("invalid_grant");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("preserves a strict resource's absolute cap when refresh narrows to another resource", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const authTimeSeconds = Math.floor(Date.now() / 1000);
		const strictResource = "https://api.example.com/narrow-strict";
		const openResource = "https://api.example.com/narrow-open";

		const server = await setup({
			refreshTokenExpiresIn: 3600,
			resources: [
				{ identifier: strictResource, refreshTokenAbsoluteTtl: 300 },
				{ identifier: openResource },
			],
		});

		const initial = await issueFromAuthorizationCode(server, {
			resource: [strictResource, openResource],
		});

		// Narrow refresh to openResource before the 300s cap: replacement refresh token
		// still retains [strictResource, openResource], so its expiry must stay clamped at authTime + 300s.
		advanceSeconds(100);
		const narrowed = await rotateRefreshToken(
			server,
			initial.refresh_token!,
			openResource,
		);
		expect(narrowed.error).toBeNull();
		const narrowedRow = await findRefreshRow(
			server,
			narrowed.data!.refresh_token!,
		);
		expect(narrowedRow!.resources).toEqual(
			expect.arrayContaining([strictResource, openResource]),
		);
		expect(Math.floor(narrowedRow!.expiresAt.getTime() / 1000)).toBe(
			authTimeSeconds + 300,
		);

		// At authTime + 300s, refreshing even for openResource fails with invalid_grant.
		advanceSeconds(200);
		const atCap = await rotateRefreshToken(
			server,
			narrowed.data!.refresh_token!,
			openResource,
		);
		expect(atCap.error?.error).toBe("invalid_grant");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("rejects initial offline_access issuance when authTime + absoluteTtl has already elapsed", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const server = await setup({
			refreshTokenExpiresIn: 3600,
			refreshTokenAbsoluteExpiresIn: 300,
		});

		// Session is still active, but authTime is 600s old (> 300s absolute cap).
		advanceSeconds(600);

		const options = {
			clientId: server.oauthClient.client_id,
			clientSecret: server.oauthClient.client_secret!,
			redirectURI: redirectUri,
		};

		// 1. With offline_access, token exchange fails with invalid_grant instead of issuing an expired refresh token.
		const offlineVerifier = generateRandomString(32);
		const offlineAuthUrl = await createAuthorizationURL({
			id: "test",
			options,
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "state-expired-initial",
			scopes: ["openid", "offline_access"],
			codeVerifier: offlineVerifier,
		});
		let offlineRedirect = "";
		await server.client.$fetch(offlineAuthUrl.toString(), {
			headers: server.headers,
			onError(context) {
				offlineRedirect = context.response.headers.get("Location") || "";
			},
		});
		const offlineCode = new URL(offlineRedirect).searchParams.get("code")!;
		const offlineReq = await authorizationCodeRequest({
			code: offlineCode,
			codeVerifier: offlineVerifier,
			redirectURI: redirectUri,
			options,
		});
		const offlineRes = await server.client.$fetch<TokenResponse, TokenError>(
			"/oauth2/token",
			{
				method: "POST",
				body: offlineReq.body,
				headers: offlineReq.headers,
			},
		);
		expect(offlineRes.data).toBeNull();
		expect(offlineRes.error?.error).toBe("invalid_grant");

		const storedRefreshTokens = await server.ctx.adapter.findMany({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: server.oauthClient.client_id }],
		});
		expect(storedRefreshTokens).toHaveLength(0);

		// 2. Without offline_access, no refresh token is requested, so token exchange still succeeds.
		const onlineVerifier = generateRandomString(32);
		const onlineAuthUrl = await createAuthorizationURL({
			id: "test",
			options,
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state: "state-online-only",
			scopes: ["openid"],
			codeVerifier: onlineVerifier,
		});
		let onlineRedirect = "";
		await server.client.$fetch(onlineAuthUrl.toString(), {
			headers: server.headers,
			onError(context) {
				onlineRedirect = context.response.headers.get("Location") || "";
			},
		});
		const onlineCode = new URL(onlineRedirect).searchParams.get("code")!;
		const onlineReq = await authorizationCodeRequest({
			code: onlineCode,
			codeVerifier: onlineVerifier,
			redirectURI: redirectUri,
			options,
		});
		const onlineRes = await server.client.$fetch<TokenResponse, TokenError>(
			"/oauth2/token",
			{
				method: "POST",
				body: onlineReq.body,
				headers: onlineReq.headers,
			},
		);
		expect(onlineRes.error).toBeNull();
		expect(onlineRes.data?.access_token).toBeDefined();
		expect(onlineRes.data?.refresh_token).toBeUndefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("rejects refresh replay within refreshTokenReuseInterval after a resource absolute cap is tightened", async () => {
		useFrozenClock("2026-06-01T12:00:00.000Z");
		const cappedResource = "https://api.example.com/replay-cap";
		const server = await setup({
			refreshTokenExpiresIn: 3600,
			refreshTokenReuseInterval: 60,
			resources: [{ identifier: cappedResource, refreshTokenAbsoluteTtl: 600 }],
		});

		const initial = await issueFromAuthorizationCode(server, {
			resource: cappedResource,
		});

		// Rotate at authTime + 120s.
		advanceSeconds(120);
		const rotated = await rotateRefreshToken(server, initial.refresh_token!);
		expect(rotated.error).toBeNull();

		// Admin tightens the resource's absolute cap below elapsed time (100s < 125s).
		await server.auth.api.adminUpdateOAuthResource({
			headers: server.headers,
			params: { identifier: cappedResource },
			body: { refreshTokenAbsoluteTtl: 100 },
		});

		// Retry the parent token within the 60s reuse interval: must fail with invalid_grant.
		advanceSeconds(5);
		const replay = await rotateRefreshToken(server, initial.refresh_token!);
		expect(replay.data).toBeNull();
		expect(replay.error?.error).toBe("invalid_grant");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10385
	 */
	it("rejects non-positive or non-integer refreshTokenAbsoluteExpiresIn and resource refreshTokenAbsoluteTtl at startup", () => {
		for (const badValue of [
			0,
			-60,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			1.5,
		]) {
			expect(() =>
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					refreshTokenAbsoluteExpiresIn: badValue,
				}),
			).toThrow(/refreshTokenAbsoluteExpiresIn/);

			expect(() =>
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [
						{
							identifier: defaultResource,
							refreshTokenAbsoluteTtl: badValue,
						},
					],
				}),
			).toThrow(/refreshTokenAbsoluteTtl/);
		}
	});
});
