import { generateRandomString } from "better-auth/crypto";
import { createAuthorizationURL } from "better-auth/oauth2";
import { getTestInstance } from "better-auth/test";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";

const authServerBaseUrl = "http://localhost:3000";
const redirectUri = "http://localhost:5000/api/auth/callback/test";
const postLogoutRedirectUri = "http://localhost:5000/api/auth/callback/logout";
const clientSecretPrefix = "myapp_cs_";

const formHeaders = {
	accept: "application/json",
	"content-type": "application/x-www-form-urlencoded",
};

function createCustomCipher() {
	const marker = "enc:";
	return {
		encrypt: (value: string) =>
			`${marker}${value.split("").reverse().join("")}`,
		decrypt: (value: string) => {
			if (!value.startsWith(marker)) {
				throw new Error("invalid ciphertext");
			}
			return value.slice(marker.length).split("").reverse().join("");
		},
	};
}

async function createInstance(
	oauthProviderConfig: Omit<OAuthOptions<Scope[]>, "loginPage" | "consentPage">,
) {
	const { auth, client, customFetchImpl, signInWithTestUser } =
		await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						disableJwtPlugin: true,
						prefix: { clientSecret: clientSecretPrefix },
						clientPrivileges: ({ action }) =>
							action === "create" || action === "rotate",
						...oauthProviderConfig,
					}),
				],
			},
			{
				clientOptions: {
					plugins: [oauthProviderClient()],
				},
			},
		);
	const { headers } = await signInWithTestUser();
	return { auth, client, customFetchImpl, headers };
}

async function exchangeAuthorizationCode(
	client: Awaited<ReturnType<typeof createInstance>>["client"],
	headers: Headers,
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
		headers,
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
 * @see https://openid.net/specs/openid-connect-core-1_0.html#Signing
 */
describe("HS256 ID tokens with clientSecret prefix", () => {
	it("signs ID tokens with the full issued client secret when storeClientSecret is encrypted", async () => {
		const { auth, client, headers } = await createInstance({
			storeClientSecret: "encrypted",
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
		const issuedSecret = oauthClient?.client_secret;
		if (!issuedSecret) expect.unreachable();
		expect(issuedSecret.startsWith(clientSecretPrefix)).toBe(true);
		const unprefixedSecret = issuedSecret.slice(clientSecretPrefix.length);

		const tokens = await exchangeAuthorizationCode(
			client,
			headers,
			oauthClient,
			["openid"],
		);
		expect(tokens.error).toBeNull();
		const idToken = tokens.data?.id_token;
		if (!idToken) expect.unreachable();

		const { payload } = await jwtVerify(
			idToken,
			new TextEncoder().encode(issuedSecret),
		);
		expect(payload.aud).toBe(oauthClient.client_id);

		await expect(
			jwtVerify(idToken, new TextEncoder().encode(unprefixedSecret)),
		).rejects.toThrow();
	});

	it("accepts an end-session id_token_hint signed with the issued client secret and rejects the unprefixed secret", async () => {
		const { auth, client, customFetchImpl, headers } = await createInstance({
			storeClientSecret: "encrypted",
		});
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["authorization_code"],
				token_endpoint_auth_method: "client_secret_post",
				redirect_uris: [redirectUri],
				post_logout_redirect_uris: [postLogoutRedirectUri],
				application_type: "native",
				skip_consent: true,
				enable_end_session: true,
			},
		});
		const issuedSecret = oauthClient?.client_secret;
		if (!issuedSecret) expect.unreachable();
		expect(issuedSecret.startsWith(clientSecretPrefix)).toBe(true);
		const unprefixedSecret = issuedSecret.slice(clientSecretPrefix.length);

		const tokens = await exchangeAuthorizationCode(
			client,
			headers,
			oauthClient,
			["openid"],
		);
		expect(tokens.error).toBeNull();
		const idToken = tokens.data?.id_token;
		if (!idToken) expect.unreachable();

		// A hint signed only with the unprefixed secret must not pass verification.
		const unprefixedHint = await new SignJWT(decodeJwt(idToken))
			.setProtectedHeader({ alg: "HS256" })
			.sign(new TextEncoder().encode(unprefixedSecret));
		const rejectedUrl = new URL(
			`${authServerBaseUrl}/api/auth/oauth2/end-session`,
		);
		rejectedUrl.searchParams.set("id_token_hint", unprefixedHint);
		rejectedUrl.searchParams.set(
			"post_logout_redirect_uri",
			postLogoutRedirectUri,
		);
		const rejectedHeaders = new Headers(headers);
		rejectedHeaders.set("accept", "text/html");
		const rejectedResponse = await customFetchImpl(rejectedUrl.toString(), {
			method: "GET",
			headers: rejectedHeaders,
			redirect: "manual",
		});
		expect(rejectedResponse.status).toBe(200);
		expect(rejectedResponse.headers.get("location")).toBeNull();
		expect(await rejectedResponse.text()).toContain(
			"data-oidc-logout-confirmation",
		);
		expect(await auth.api.getSession({ headers })).not.toBeNull();

		// The provider-issued ID token must verify and redirect directly to post_logout_redirect_uri.
		const acceptedUrl = new URL(
			`${authServerBaseUrl}/api/auth/oauth2/end-session`,
		);
		acceptedUrl.searchParams.set("id_token_hint", idToken);
		acceptedUrl.searchParams.set(
			"post_logout_redirect_uri",
			postLogoutRedirectUri,
		);
		const acceptedHeaders = new Headers(headers);
		acceptedHeaders.set("accept", "text/html");
		const acceptedResponse = await customFetchImpl(acceptedUrl.toString(), {
			method: "GET",
			headers: acceptedHeaders,
			redirect: "manual",
		});
		expect(acceptedResponse.status).toBe(302);
		expect(acceptedResponse.headers.get("location")).toBe(
			postLogoutRedirectUri,
		);
		expect(await auth.api.getSession({ headers })).toBeNull();
	});

	it("signs new ID tokens with the newly issued prefixed secret after rotateClientSecret", async () => {
		const { auth, client, headers } = await createInstance({
			storeClientSecret: "encrypted",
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
		const originalSecret = oauthClient?.client_secret;
		if (!originalSecret) expect.unreachable();

		const rotatedClient = await auth.api.rotateClientSecret({
			headers,
			body: { client_id: oauthClient.client_id },
		});
		const rotatedSecret = rotatedClient?.client_secret;
		if (!rotatedSecret) expect.unreachable();
		expect(rotatedSecret.startsWith(clientSecretPrefix)).toBe(true);
		expect(rotatedSecret).not.toBe(originalSecret);
		const unprefixedRotatedSecret = rotatedSecret.slice(
			clientSecretPrefix.length,
		);

		const tokens = await exchangeAuthorizationCode(
			client,
			headers,
			rotatedClient,
			["openid"],
		);
		expect(tokens.error).toBeNull();
		const idToken = tokens.data?.id_token;
		if (!idToken) expect.unreachable();

		const { payload } = await jwtVerify(
			idToken,
			new TextEncoder().encode(rotatedSecret),
		);
		expect(payload.aud).toBe(oauthClient.client_id);

		await expect(
			jwtVerify(idToken, new TextEncoder().encode(unprefixedRotatedSecret)),
		).rejects.toThrow();
		await expect(
			jwtVerify(idToken, new TextEncoder().encode(originalSecret)),
		).rejects.toThrow();
	});

	it("signs ID tokens with the full issued client secret when storeClientSecret uses custom encrypt/decrypt", async () => {
		const { auth, client, headers } = await createInstance({
			storeClientSecret: createCustomCipher(),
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
		const issuedSecret = oauthClient?.client_secret;
		if (!issuedSecret) expect.unreachable();
		expect(issuedSecret.startsWith(clientSecretPrefix)).toBe(true);
		const unprefixedSecret = issuedSecret.slice(clientSecretPrefix.length);

		const tokens = await exchangeAuthorizationCode(
			client,
			headers,
			oauthClient,
			["openid"],
		);
		expect(tokens.error).toBeNull();
		const idToken = tokens.data?.id_token;
		if (!idToken) expect.unreachable();

		const { payload } = await jwtVerify(
			idToken,
			new TextEncoder().encode(issuedSecret),
		);
		expect(payload.aud).toBe(oauthClient.client_id);

		await expect(
			jwtVerify(idToken, new TextEncoder().encode(unprefixedSecret)),
		).rejects.toThrow();
	});
});
