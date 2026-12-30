import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, OAuthRefreshToken, Scope } from "./types";

const authServerBaseUrl = "http://localhost:3000";
const redirectUri = "http://localhost:5000/api/auth/oauth2/callback/test";
const HOUR = 3600;
const start = new Date("2026-01-01T00:00:00.000Z").getTime();

async function setup(providerOptions?: Partial<OAuthOptions<Scope[]>>) {
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				jwt({ jwt: { issuer: authServerBaseUrl } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					refreshTokenExpiresIn: 2 * HOUR,
					...providerOptions,
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			redirect_uris: [redirectUri],
			application_type: "native",
			token_endpoint_auth_method: "client_secret_post",
			grant_types: ["authorization_code", "refresh_token"],
			scope: "openid offline_access",
			skip_consent: true,
		},
	});
	const { adapter } = await auth.$context;
	return { client, headers, oauthClient, adapter };
}

type TestServer = Awaited<ReturnType<typeof setup>>;

interface TokenResponse {
	access_token: string;
	refresh_token?: string;
}

function clientOptions({ oauthClient }: TestServer) {
	return {
		clientId: oauthClient.client_id,
		clientSecret: oauthClient.client_secret!,
		redirectURI: redirectUri,
	};
}

async function authorize(server: TestServer) {
	const { client, headers } = server;
	const options = clientOptions(server);
	const codeVerifier = generateRandomString(32);
	const authUrl = await createAuthorizationURL({
		id: "test",
		options,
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
	const { body, headers: tokenHeaders } = await authorizationCodeRequest({
		code: new URL(callbackRedirectUrl).searchParams.get("code")!,
		codeVerifier,
		redirectURI: redirectUri,
		options,
	});
	const { data } = await client.$fetch<TokenResponse>("/oauth2/token", {
		method: "POST",
		body,
		headers: tokenHeaders,
	});
	return data!;
}

async function refresh(server: TestServer, refreshToken: string) {
	const { body, headers } = await refreshAccessTokenRequest({
		refreshToken,
		options: clientOptions(server),
	});
	return server.client.$fetch<TokenResponse>("/oauth2/token", {
		method: "POST",
		body,
		headers,
	});
}

/** The stored refresh token that has not been rotated. */
async function currentToken({ adapter }: TestServer) {
	const rows = await adapter.findMany<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({ model: "oauthRefreshToken" });
	const current = rows.filter((row) => !row.revoked);
	expect(current).toHaveLength(1);
	return current[0]!;
}

const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
const secondsFromStart = (date: Date) =>
	(new Date(date).getTime() - start) / 1000;

/**
 * @see https://github.com/better-auth/better-auth/issues/10385
 */
describe("oauth-provider - refreshTokenAbsoluteExpiresIn", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: start });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("starts a new window at each refresh when unset", async () => {
		const server = await setup();
		let { refresh_token } = await authorize(server);
		for (const hour of [1.5, 3, 4.5]) {
			at(hour * HOUR);
			const { data } = await refresh(server, refresh_token!);
			refresh_token = data!.refresh_token;
			expect(secondsFromStart((await currentToken(server)).expiresAt)).toBe(
				(hour + 2) * HOUR,
			);
		}
	});

	it("clamps a rotated token to the limit and refuses a refresh after it", async () => {
		const server = await setup({ refreshTokenAbsoluteExpiresIn: 3 * HOUR });
		const first = await authorize(server);
		expect(secondsFromStart((await currentToken(server)).expiresAt)).toBe(
			2 * HOUR,
		);

		at(1.5 * HOUR);
		const second = await refresh(server, first.refresh_token!);
		expect(secondsFromStart((await currentToken(server)).expiresAt)).toBe(
			3 * HOUR,
		);

		at(3 * HOUR - 1);
		const third = await refresh(server, second.data!.refresh_token!);
		expect(third.data?.access_token).toBeDefined();
		expect(secondsFromStart((await currentToken(server)).expiresAt)).toBe(
			3 * HOUR,
		);

		at(3 * HOUR);
		const late = await refresh(server, third.data!.refresh_token!);
		expect(late.error).toMatchObject({ status: 400, error: "invalid_grant" });
	});

	it("counts from the sign-in, not from the authorization", async () => {
		const server = await setup({ refreshTokenAbsoluteExpiresIn: 3 * HOUR });
		at(2 * HOUR);
		await authorize(server);
		expect(secondsFromStart((await currentToken(server)).expiresAt)).toBe(
			3 * HOUR,
		);
	});

	it("issues no refresh token from a session older than the limit", async () => {
		const server = await setup({ refreshTokenAbsoluteExpiresIn: 3 * HOUR });
		at(3 * HOUR);
		const tokens = await authorize(server);
		expect(tokens.access_token).toBeDefined();
		expect(tokens.refresh_token).toBeUndefined();
		expect(
			await server.adapter.findMany({ model: "oauthRefreshToken" }),
		).toHaveLength(0);
	});

	it("refuses a token stored with an expiry past the limit, without rotating it", async () => {
		const server = await setup({ refreshTokenAbsoluteExpiresIn: 3 * HOUR });
		const { refresh_token } = await authorize(server);
		const { id } = await currentToken(server);
		// As stored before the limit was configured.
		await server.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: id }],
			update: { expiresAt: new Date(start + 10 * HOUR * 1000) },
		});

		at(4 * HOUR);
		const late = await refresh(server, refresh_token!);
		expect(late.error).toMatchObject({ status: 400, error: "invalid_grant" });
		expect((await currentToken(server)).id).toBe(id);
	});

	it("does not extend a token that has no authentication time", async () => {
		const server = await setup({ refreshTokenAbsoluteExpiresIn: 3 * HOUR });
		const { refresh_token } = await authorize(server);
		const { id } = await currentToken(server);
		await server.adapter.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: id }],
			update: { authTime: null },
		});

		at(1.5 * HOUR);
		const { data } = await refresh(server, refresh_token!);
		expect(data?.refresh_token).toBeDefined();
		const rotated = await currentToken(server);
		expect(rotated.id).not.toBe(id);
		expect(secondsFromStart(rotated.expiresAt)).toBe(2 * HOUR);
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects %s as a limit",
		(refreshTokenAbsoluteExpiresIn) => {
			expect(() =>
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					refreshTokenAbsoluteExpiresIn,
				}),
			).toThrow("refreshTokenAbsoluteExpiresIn must be a positive integer");
		},
	);
});
