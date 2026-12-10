import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import { createAuthorizationURL } from "better-auth/oauth2";
import { getTestInstance } from "better-auth/test";
import type { BetterAuthPlugin } from "better-auth/types";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { oauthProviderClient } from "./client";
import {
	DEVICE_CODE_GRANT_TYPE,
	oauthDeviceAuthorization,
} from "./device-code";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";
import { storeToken } from "./utils";

const authServerBaseUrl = "http://localhost:3000";
const redirectUri = "http://localhost:5000/api/auth/callback/test";
const oauthScopes = ["leer", "offline_access"];

// Stands in for an operator's hash function; the tests only check that
// the provider stores and compares its output.
function customHash(value: string) {
	return `custom:${value.split("").reverse().join("")}`;
}

async function createInstance<const P extends readonly BetterAuthPlugin[] = []>(
	oauthProviderConfig: Omit<OAuthOptions<Scope[]>, "loginPage" | "consentPage">,
	extraPlugins?: P,
) {
	const { auth, customFetchImpl, signInWithTestUser, db } =
		await getTestInstance({
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					disableJwtPlugin: true,
					clientPrivileges: ({ action }) =>
						action === "create" ||
						action === "configure-client-credentials-scopes",
					...oauthProviderConfig,
				}),
				...(extraPlugins ?? ([] as unknown as P)),
			],
		});
	const { headers, user } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});
	return { auth, client, db, headers, user };
}

const formHeaders = {
	accept: "application/json",
	"content-type": "application/x-www-form-urlencoded",
};

async function authorizeAndGetRedirect(
	client: Awaited<ReturnType<typeof createInstance>>["client"],
	oauthClient: { client_id: string; client_secret?: string },
	options: {
		scopes?: string[];
		state?: string;
	},
) {
	const clientSecret = oauthClient.client_secret;
	if (!clientSecret) expect.unreachable();
	const codeVerifier = generateRandomString(32);
	const authUrl = await createAuthorizationURL({
		id: "test",
		options: {
			clientId: oauthClient.client_id,
			clientSecret,
			redirectURI: redirectUri,
		},
		redirectURI: "",
		authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
		state: options.state ?? "state",
		scopes: options.scopes ?? [],
		codeVerifier,
	});
	if (options.scopes === undefined) {
		authUrl.searchParams.delete("scope");
	}
	let callbackUrl = "";
	await client.$fetch(authUrl.toString(), {
		onError(context) {
			callbackUrl = context.response.headers.get("Location") || "";
		},
	});
	return { callbackUrl, codeVerifier, clientSecret };
}

async function exchangeAuthorizationCode(
	client: Awaited<ReturnType<typeof createInstance>>["client"],
	oauthClient: { client_id: string; client_secret?: string },
	scopes: string[],
) {
	const { callbackUrl, codeVerifier, clientSecret } =
		await authorizeAndGetRedirect(client, oauthClient, { scopes });
	const code = new URL(callbackUrl).searchParams.get("code");
	if (!code) expect.unreachable();

	return client.oauth2.token(
		{
			grant_type: "authorization_code",
			code,
			code_verifier: codeVerifier,
			client_id: oauthClient.client_id,
			client_secret: clientSecret,
			redirect_uri: redirectUri,
		},
		{ headers: formHeaders },
	);
}

/**
 * @see https://github.com/better-auth/better-auth/issues/11416
 */
describe("hashed client secrets without the JWT plugin", () => {
	it.for([
		{ name: '"hashed"', storeClientSecret: "hashed" as const },
		{
			name: "{ hash }",
			storeClientSecret: { hash: customHash },
		},
	])(
		"starts with $name storage when openid is not configured",
		async ({ storeClientSecret }) => {
			await expect(
				createInstance({ scopes: oauthScopes, storeClientSecret }),
			).resolves.toBeDefined();
		},
	);

	it.for([
		{ name: "the default scopes", scopes: undefined },
		{ name: "explicit openid", scopes: ["openid", ...oauthScopes] },
	])(
		"still fails to start with hashed storage and $name",
		async ({ scopes }) => {
			await expect(
				createInstance({ scopes, storeClientSecret: "hashed" }),
			).rejects.toThrow(/openid/);
		},
	);

	it("authenticates an introspection client by its hashed secret", async () => {
		const { auth, client, db, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: { hash: customHash },
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: "client_secret_post",
				client_credentials_scopes: ["leer"],
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();

		const stored = await db.findOne<{ clientSecret: string }>({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(stored?.clientSecret).toBe(customHash(oauthClient.client_secret));

		const tokens = await client.oauth2.token(
			{
				grant_type: "client_credentials",
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
				scope: "leer",
			},
			{ headers: formHeaders },
		);
		expect(tokens.error).toBeNull();
		const accessToken = tokens.data?.access_token;
		if (!accessToken) expect.unreachable();

		const introspection = await client.oauth2.introspect(
			{
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
				token: accessToken,
			},
			{ headers: formHeaders },
		);
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: oauthClient.client_id,
			scope: "leer",
		});

		const wrongSecret = await client.oauth2.introspect(
			{
				client_id: oauthClient.client_id,
				client_secret: `${oauthClient.client_secret}x`,
				token: accessToken,
			},
			{ headers: formHeaders },
		);
		expect(wrongSecret.error).toMatchObject({ error: "invalid_client" });
	});

	it("rejects an explicit openid scope at authorize for a stale client row", async () => {
		const { auth, client, db, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code", "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		// A client row saved while the provider still offered openid keeps it.
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const state = "explicit-openid-state";
		const { callbackUrl } = await authorizeAndGetRedirect(client, oauthClient, {
			scopes: ["openid", "offline_access"],
			state,
		});
		const redirect = new URL(callbackUrl);
		expect(redirect.searchParams.get("error")).toBe("invalid_scope");
		expect(redirect.searchParams.get("state")).toBe(state);
		expect(redirect.searchParams.get("error_description")).toMatch(/openid/i);
		expect(redirect.searchParams.get("code")).toBeNull();
	});

	it("omits openid from default scopes when scope is omitted at authorize", async () => {
		const { auth, client, db, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code", "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const { callbackUrl, codeVerifier, clientSecret } =
			await authorizeAndGetRedirect(client, oauthClient, {
				scopes: undefined,
			});
		const code = new URL(callbackUrl).searchParams.get("code");
		if (!code) expect.unreachable();

		const tokens = await client.oauth2.token(
			{
				grant_type: "authorization_code",
				code,
				code_verifier: codeVerifier,
				client_id: oauthClient.client_id,
				client_secret: clientSecret,
				redirect_uri: redirectUri,
			},
			{ headers: formHeaders },
		);
		expect(tokens.error).toBeNull();
		const grantedScopes = tokens.data?.scope?.split(" ") ?? [];
		expect(grantedScopes).not.toContain("openid");
		expect(grantedScopes.sort()).toEqual([...oauthScopes].sort());
		expect(tokens.data?.access_token).toBeTypeOf("string");
		expect(tokens.data?.refresh_token).toBeTypeOf("string");
		expect(tokens.data?.id_token).toBeUndefined();
	});

	it("rejects an outstanding authorization code carrying openid at exchange", async () => {
		const { auth, client, db, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const { callbackUrl, codeVerifier, clientSecret } =
			await authorizeAndGetRedirect(client, oauthClient, {
				scopes: ["leer"],
			});
		const code = new URL(callbackUrl).searchParams.get("code");
		if (!code) expect.unreachable();

		const identifier = await storeToken("hashed", code, "authorization_code");
		const verification = await db.findOne<{ id: string; value: string }>({
			model: "verification",
			where: [{ field: "identifier", value: identifier }],
		});
		if (!verification) expect.unreachable();
		const parsed = JSON.parse(verification.value) as {
			query: { scope?: string };
		};
		parsed.query.scope = "openid leer";
		await db.update({
			model: "verification",
			where: [{ field: "id", value: verification.id }],
			update: { value: JSON.stringify(parsed) },
		});

		const tokens = await client.oauth2.token(
			{
				grant_type: "authorization_code",
				code,
				code_verifier: codeVerifier,
				client_id: oauthClient.client_id,
				client_secret: clientSecret,
				redirect_uri: redirectUri,
			},
			{ headers: formHeaders },
		);
		expect(tokens.data).toBeNull();
		expect(tokens.error).toMatchObject({
			error: "invalid_scope",
			error_description: expect.stringMatching(/openid/i),
		});
	});

	it("rejects un-narrowed refresh and allows narrowed refresh for a refresh token carrying openid", async () => {
		const { auth, client, db, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code", "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const initial = await exchangeAuthorizationCode(client, oauthClient, [
			"leer",
			"offline_access",
		]);
		expect(initial.error).toBeNull();
		const refreshToken = initial.data?.refresh_token;
		if (!refreshToken) expect.unreachable();

		const storedRefresh = await db.findOne<{ id: string }>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		if (!storedRefresh) expect.unreachable();
		await db.update({
			model: "oauthRefreshToken",
			where: [{ field: "id", value: storedRefresh.id }],
			update: { scopes: ["openid", "leer", "offline_access"] },
		});

		const unNarrowed = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
			},
			{ headers: formHeaders },
		);
		expect(unNarrowed.data).toBeNull();
		expect(unNarrowed.error).toMatchObject({
			error: "invalid_scope",
			error_description: expect.stringMatching(/openid/i),
		});

		const narrowed = await client.oauth2.token(
			{
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				scope: "leer offline_access",
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
			},
			{ headers: formHeaders },
		);
		expect(narrowed.error).toBeNull();
		expect(narrowed.data).toMatchObject({
			scope: "leer offline_access",
			token_type: "Bearer",
		});
		expect(narrowed.data?.access_token).toBeTypeOf("string");
		expect(narrowed.data?.refresh_token).toBeTypeOf("string");
		expect(narrowed.data?.id_token).toBeUndefined();
	});

	it("rejects openid at device authorization", async () => {
		const { auth, client, db, headers } = await createInstance(
			{
				scopes: oauthScopes,
				storeClientSecret: "hashed",
			},
			[oauthDeviceAuthorization()],
		);
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: [DEVICE_CODE_GRANT_TYPE, "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const deviceAuthError = await client.$fetch<Record<string, unknown>>(
			"/device/code",
			{
				method: "POST",
				body: new URLSearchParams({
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret,
					scope: "openid leer",
				}),
				headers: formHeaders,
			},
		);
		expect(deviceAuthError.data).toBeNull();
		expect(deviceAuthError.error).toMatchObject({
			error: "invalid_scope",
			error_description: expect.stringMatching(/openid/i),
		});
	});

	it("rejects an outstanding device code carrying openid at redemption", async () => {
		const { auth, client, db, headers } = await createInstance(
			{
				scopes: oauthScopes,
				storeClientSecret: "hashed",
			},
			[oauthDeviceAuthorization()],
		);
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: [DEVICE_CODE_GRANT_TYPE, "refresh_token"],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const deviceAuthOk = await client.$fetch<{
			device_code: string;
			user_code: string;
		}>("/device/code", {
			method: "POST",
			body: new URLSearchParams({
				client_id: oauthClient.client_id,
				client_secret: oauthClient.client_secret,
				scope: "leer",
			}),
			headers: formHeaders,
		});
		expect(deviceAuthOk.error).toBeNull();
		const { device_code, user_code } = deviceAuthOk.data!;
		await auth.api.deviceVerify({
			query: { user_code },
			headers,
		});
		await auth.api.deviceApprove({
			body: { userCode: user_code },
			headers,
		});
		await db.update({
			model: "deviceCode",
			where: [{ field: "deviceCode", value: device_code }],
			update: { scope: "openid leer" },
		});

		const redemption = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: DEVICE_CODE_GRANT_TYPE,
					device_code,
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret,
				}),
				headers: formHeaders,
			},
		);
		expect(redemption.data).toBeNull();
		expect(redemption.error).toMatchObject({
			error: "invalid_scope",
			error_description: expect.stringMatching(/openid/i),
		});
	});

	it("rejects openid in direct token issuance from an extension grant without writing tokens", async () => {
		const directGrant = "urn:better-auth:test:direct-openid";
		let grantUser: Awaited<ReturnType<typeof createInstance>>["user"] | null =
			null;
		const { auth, client, db, headers, user } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
			extensions: [
				{
					grants: {
						[directGrant]: async ({ provider }) => {
							const { client: authenticatedClient } =
								await provider.authenticateClient();
							return provider.issueTokens({
								client: authenticatedClient,
								scopes: ["openid", "leer"],
								user: grantUser!,
							});
						},
					},
				},
			],
		});
		grantUser = user;
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: [directGrant],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		await db.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: oauthClient.client_id }],
			update: { scopes: ["openid", ...oauthScopes] },
		});

		const response = await client.$fetch<Record<string, unknown>>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: directGrant,
					client_id: oauthClient.client_id,
					client_secret: oauthClient.client_secret,
				}),
				headers: formHeaders,
			},
		);
		expect(response.data).toBeNull();
		expect(response.error).toMatchObject({
			error: "invalid_scope",
			error_description: expect.stringMatching(/openid/i),
		});
		const persistedTokens = await db.findMany({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(persistedTokens).toHaveLength(0);
	});

	it("still signs ID tokens when storeClientSecret is explicitly undefined", async () => {
		const { auth, client, headers } = await createInstance({
			storeClientSecret: undefined,
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();

		const tokens = await exchangeAuthorizationCode(client, oauthClient, [
			"openid",
		]);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.id_token).toBeTypeOf("string");
	});

	it("treats an id_token_hint as unverifiable at end-session", async () => {
		const { auth, headers } = await createInstance({
			scopes: oauthScopes,
			storeClientSecret: "hashed",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				application_type: "native",
				enable_end_session: true,
			},
		});
		if (!oauthClient?.client_secret) expect.unreachable();
		const hint = await new SignJWT({ sid: "session-id", sub: "user-id" })
			.setProtectedHeader({ alg: "HS256" })
			.setIssuer(`${authServerBaseUrl}/api/auth`)
			.setAudience(oauthClient.client_id)
			.setIssuedAt()
			.setExpirationTime("5m")
			.sign(new TextEncoder().encode(oauthClient.client_secret));

		const url = new URL(`${authServerBaseUrl}/api/auth/oauth2/end-session`);
		url.searchParams.set("id_token_hint", hint);
		url.searchParams.set("client_id", oauthClient.client_id);
		const response = await auth.handler(new Request(url));
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toMatchObject({
			error: "invalid_token",
			error_description: "The id_token_hint is invalid",
		});
	});
});
