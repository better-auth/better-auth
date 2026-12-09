import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import { createAuthorizationURL } from "better-auth/oauth2";
import { getTestInstance } from "better-auth/test";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";

const authServerBaseUrl = "http://localhost:3000";
const redirectUri = "http://localhost:5000/api/auth/callback/test";
const oauthScopes = ["leer", "offline_access"];

// Stands in for an operator's hash function; the tests only check that
// the provider stores and compares its output.
function customHash(value: string) {
	return `custom:${value.split("").reverse().join("")}`;
}

async function createInstance(
	oauthProviderConfig: Omit<OAuthOptions<Scope[]>, "loginPage" | "consentPage">,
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
			],
		});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});
	return { auth, client, db, headers };
}

const formHeaders = {
	accept: "application/json",
	"content-type": "application/x-www-form-urlencoded",
};

async function exchangeAuthorizationCode(
	client: Awaited<ReturnType<typeof createInstance>>["client"],
	oauthClient: { client_id: string; client_secret?: string },
	scopes: string[],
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
		state: "state",
		scopes,
		codeVerifier,
	});
	let callbackUrl = "";
	await client.$fetch(authUrl.toString(), {
		onError(context) {
			callbackUrl = context.response.headers.get("Location") || "";
		},
	});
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

	it("omits the ID token for a stored client that still grants openid", async () => {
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

		const requestedScopes = ["openid", "offline_access"];
		const tokens = await exchangeAuthorizationCode(
			client,
			oauthClient,
			requestedScopes,
		);
		expect(tokens.error).toBeNull();
		expect(tokens.data).toMatchObject({
			scope: requestedScopes.join(" "),
			token_type: "Bearer",
		});
		expect(tokens.data?.access_token).toBeTypeOf("string");
		expect(tokens.data?.refresh_token).toBeTypeOf("string");
		expect(tokens.data?.id_token).toBeUndefined();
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
