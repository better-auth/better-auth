import { memoryAdapter } from "@better-auth/memory-adapter";
import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
} from "better-auth/oauth2";
import type { JWKOptions } from "better-auth/plugins/jwt";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { JSONWebKeySet } from "jose";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";

const authServerOrigin = "http://localhost:3000";
const issuer = `${authServerOrigin}/api/auth`;
const redirectUri = "http://localhost:5000/api/auth/callback/oidc";

type Row = Record<string, unknown>;

const createDatabase = () => ({
	account: [] as Row[],
	jwks: [] as Row[],
	oauthAccessToken: [] as Row[],
	oauthClient: [] as Row[],
	oauthClientAssertion: [] as Row[],
	oauthClientResource: [] as Row[],
	oauthConsent: [] as Row[],
	oauthRefreshToken: [] as Row[],
	oauthResource: [] as Row[],
	session: [] as Row[],
	user: [] as Row[],
	verification: [] as Row[],
});

async function bootServer(
	database: ReturnType<typeof createDatabase>,
	keyPairConfig: JWKOptions,
	disableTestUser = false,
) {
	return getTestInstance(
		{
			baseURL: authServerOrigin,
			database: memoryAdapter(database),
			plugins: [
				jwt({
					jwks: {
						keyPairConfig,
					},
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
				}),
			],
		},
		{
			disableTestUser,
			clientOptions: {
				plugins: [oauthProviderClient()],
			},
		},
	);
}

async function issueAuthorizationCode(
	client: Awaited<ReturnType<typeof bootServer>>["client"],
	headers: Headers,
	oauthClient: { client_id: string; client_secret?: string },
) {
	const codeVerifier = generateRandomString(32);
	const state = generateRandomString(16);
	const nonce = generateRandomString(16);
	const authUrl = await createAuthorizationURL({
		id: "test",
		options: {
			clientId: oauthClient.client_id,
			clientSecret: oauthClient.client_secret,
			redirectURI: redirectUri,
		},
		redirectURI: "",
		authorizationEndpoint: `${issuer}/oauth2/authorize`,
		state,
		scopes: ["openid", "profile", "email"],
		codeVerifier,
		nonce,
	});

	let callbackRedirectUrl = "";
	await client.$fetch(authUrl.toString(), {
		headers,
		onError(context) {
			callbackRedirectUrl = context.response.headers.get("Location") ?? "";
		},
	});
	const code = new URL(callbackRedirectUrl).searchParams.get("code");
	if (!code) {
		throw new Error(`Expected authorization code in ${callbackRedirectUrl}`);
	}
	return { code, codeVerifier };
}

async function exchangeCodeForIdToken(
	client: Awaited<ReturnType<typeof bootServer>>["client"],
	oauthClient: { client_id: string; client_secret?: string },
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
	const tokens = await client.$fetch<{
		access_token?: string;
		id_token?: string;
	}>("/oauth2/token", {
		method: "POST",
		body,
		headers: tokenHeaders,
	});
	if (!tokens.data?.id_token) {
		throw new Error(`Expected id_token, got: ${JSON.stringify(tokens.error)}`);
	}
	return tokens.data.id_token;
}

/**
 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
 */
describe("ID token signing follows keyPairConfig.alg after a restart", () => {
	it.for([
		{
			from: { alg: "EdDSA", crv: "Ed25519" } as const,
			to: { alg: "ES256" } as const,
		},
		{
			from: { alg: "RS256" } as const,
			to: { alg: "ES256" } as const,
		},
	])(
		"switches from $from.alg to $to.alg, matches discovery, and keeps old tokens verifiable",
		async ({ from, to }) => {
			const database = createDatabase();

			const first = await bootServer(database, from, false);
			const { headers } = await first.signInWithTestUser();
			const oauthClient = await first.auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					token_endpoint_auth_method: "client_secret_post",
					skip_consent: true,
				},
			});

			const beforeDiscovery = await first.auth.api.getOpenIdConfig();
			expect(beforeDiscovery.id_token_signing_alg_values_supported).toEqual([
				from.alg,
			]);

			const firstGrant = await issueAuthorizationCode(
				first.client,
				headers,
				oauthClient,
			);
			const tokenBeforeSwitch = await exchangeCodeForIdToken(
				first.client,
				oauthClient,
				firstGrant.code,
				firstGrant.codeVerifier,
			);
			const beforeHeader = decodeProtectedHeader(tokenBeforeSwitch);
			expect(beforeHeader.alg).toBe(from.alg);
			expect(beforeDiscovery.id_token_signing_alg_values_supported).toContain(
				beforeHeader.alg,
			);

			// Confirm the stored key has no rotation expiry (unexpiring).
			const storedBefore = database.jwks ?? [];
			expect(storedBefore).toHaveLength(1);
			expect(storedBefore[0]?.expiresAt).toBeUndefined();

			// Restart the server against the same store with the new keyPairConfig.
			const second = await bootServer(database, to, true);

			const afterDiscovery = await second.auth.api.getOpenIdConfig();
			expect(afterDiscovery.id_token_signing_alg_values_supported).toEqual([
				to.alg,
			]);

			const secondGrant = await issueAuthorizationCode(
				second.client,
				headers,
				oauthClient,
			);
			const tokenAfterSwitch = await exchangeCodeForIdToken(
				second.client,
				oauthClient,
				secondGrant.code,
				secondGrant.codeVerifier,
			);
			const afterHeader = decodeProtectedHeader(tokenAfterSwitch);
			expect(afterHeader.alg).toBe(to.alg);
			expect(afterHeader.kid).toBeDefined();
			expect(afterHeader.kid).not.toBe(beforeHeader.kid);
			expect(afterDiscovery.id_token_signing_alg_values_supported).toContain(
				afterHeader.alg,
			);

			// Subsequent issuance reuses the newly minted key rather than minting again.
			const thirdGrant = await issueAuthorizationCode(
				second.client,
				headers,
				oauthClient,
			);
			const secondTokenAfterSwitch = await exchangeCodeForIdToken(
				second.client,
				oauthClient,
				thirdGrant.code,
				thirdGrant.codeVerifier,
			);
			const thirdHeader = decodeProtectedHeader(secondTokenAfterSwitch);
			expect(thirdHeader).toMatchObject({
				alg: to.alg,
				kid: afterHeader.kid,
			});

			// JWKS publishes both the pre-switch key and the new key.
			const jwksRes = await second.client.$fetch<JSONWebKeySet>("/jwks", {
				method: "GET",
			});
			expect(jwksRes.data?.keys).toHaveLength(2);
			expect(jwksRes.data?.keys).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ kid: beforeHeader.kid, alg: from.alg }),
					expect.objectContaining({ kid: afterHeader.kid, alg: to.alg }),
				]),
			);

			// Both the pre-switch ID token and post-switch ID token verify against JWKS.
			const localJwks = createLocalJWKSet(jwksRes.data!);
			const verifiedBefore = await jwtVerify(tokenBeforeSwitch, localJwks, {
				issuer,
				audience: oauthClient.client_id,
			});
			expect(verifiedBefore.protectedHeader.alg).toBe(from.alg);

			const verifiedAfter = await jwtVerify(tokenAfterSwitch, localJwks, {
				issuer,
				audience: oauthClient.client_id,
			});
			expect(verifiedAfter.protectedHeader.alg).toBe(to.alg);
		},
	);

	it("switches from a legacy alg-less RSA row to ES256 and keeps the old RSA key published as RS256", async () => {
		const database = createDatabase();

		const first = await bootServer(database, { alg: "RS256" }, false);
		const { headers } = await first.signInWithTestUser();
		const oauthClient = await first.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
			},
		});

		const firstGrant = await issueAuthorizationCode(
			first.client,
			headers,
			oauthClient,
		);
		const tokenBeforeSwitch = await exchangeCodeForIdToken(
			first.client,
			oauthClient,
			firstGrant.code,
			firstGrant.codeVerifier,
		);
		const beforeHeader = decodeProtectedHeader(tokenBeforeSwitch);
		expect(beforeHeader.alg).toBe("RS256");

		// Simulate a pre-1.7 persisted RSA row saved before the `alg` column existed.
		expect(database.jwks).toHaveLength(1);
		database.jwks[0]!.alg = null;

		const second = await bootServer(database, { alg: "ES256" }, true);
		const afterDiscovery = await second.auth.api.getOpenIdConfig();
		expect(afterDiscovery.id_token_signing_alg_values_supported).toEqual([
			"ES256",
		]);

		const secondGrant = await issueAuthorizationCode(
			second.client,
			headers,
			oauthClient,
		);
		const tokenAfterSwitch = await exchangeCodeForIdToken(
			second.client,
			oauthClient,
			secondGrant.code,
			secondGrant.codeVerifier,
		);
		const afterHeader = decodeProtectedHeader(tokenAfterSwitch);
		expect(afterHeader.alg).toBe("ES256");
		expect(afterHeader.kid).toBeDefined();
		expect(afterHeader.kid).not.toBe(beforeHeader.kid);

		const jwksRes = await second.client.$fetch<JSONWebKeySet>("/jwks", {
			method: "GET",
		});
		expect(jwksRes.data?.keys).toHaveLength(2);
		expect(jwksRes.data?.keys).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kid: beforeHeader.kid, alg: "RS256" }),
				expect.objectContaining({ kid: afterHeader.kid, alg: "ES256" }),
			]),
		);

		const localJwks = createLocalJWKSet(jwksRes.data!);
		const verifiedBefore = await jwtVerify(tokenBeforeSwitch, localJwks, {
			issuer,
			audience: oauthClient.client_id,
		});
		expect(verifiedBefore.protectedHeader.alg).toBe("RS256");

		const verifiedAfter = await jwtVerify(tokenAfterSwitch, localJwks, {
			issuer,
			audience: oauthClient.client_id,
		});
		expect(verifiedAfter.protectedHeader.alg).toBe("ES256");
	});

	it("verifies both ID tokens when two concurrent first exchanges run after an algorithm switch", async () => {
		const database = createDatabase();

		const first = await bootServer(database, { alg: "EdDSA" }, false);
		const { headers } = await first.signInWithTestUser();
		const oauthClient = await first.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
			},
		});

		const initialGrant = await issueAuthorizationCode(
			first.client,
			headers,
			oauthClient,
		);
		const initialToken = await exchangeCodeForIdToken(
			first.client,
			oauthClient,
			initialGrant.code,
			initialGrant.codeVerifier,
		);
		const initialKid = decodeProtectedHeader(initialToken).kid;

		// Restart with ES256 and issue two authorization codes before any ES256 key exists.
		const second = await bootServer(database, { alg: "ES256" }, true);
		const discovery = await second.auth.api.getOpenIdConfig();
		const grantA = await issueAuthorizationCode(
			second.client,
			headers,
			oauthClient,
		);
		const grantB = await issueAuthorizationCode(
			second.client,
			headers,
			oauthClient,
		);

		const [tokenA, tokenB] = await Promise.all([
			exchangeCodeForIdToken(
				second.client,
				oauthClient,
				grantA.code,
				grantA.codeVerifier,
			),
			exchangeCodeForIdToken(
				second.client,
				oauthClient,
				grantB.code,
				grantB.codeVerifier,
			),
		]);

		const headerA = decodeProtectedHeader(tokenA);
		const headerB = decodeProtectedHeader(tokenB);
		expect(headerA.alg).toBe("ES256");
		expect(headerB.alg).toBe("ES256");
		expect(headerA.kid).not.toBe(initialKid);
		expect(headerB.kid).not.toBe(initialKid);
		expect(discovery.id_token_signing_alg_values_supported).toContain(
			headerA.alg,
		);
		expect(discovery.id_token_signing_alg_values_supported).toContain(
			headerB.alg,
		);

		const jwksRes = await second.client.$fetch<JSONWebKeySet>("/jwks", {
			method: "GET",
		});
		const localJwks = createLocalJWKSet(jwksRes.data!);
		for (const token of [initialToken, tokenA, tokenB]) {
			await expect(
				jwtVerify(token, localJwks, {
					issuer,
					audience: oauthClient.client_id,
				}),
			).resolves.toBeDefined();
		}
	});
});
