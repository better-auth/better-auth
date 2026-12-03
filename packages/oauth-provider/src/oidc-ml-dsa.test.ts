import { createHash } from "node:crypto";
import { generateCodeChallenge } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { JSONWebKeySet } from "jose";
import { createLocalJWKSet, jwtVerify } from "jose";
import { expect, it } from "vitest";
import { oauthProvider } from "./oauth";

const algorithm = "ML-DSA-65";
const supportsMlDsa = await crypto.subtle
	.generateKey(algorithm, false, ["sign", "verify"])
	.then(
		() => true,
		(error: unknown) => {
			if (error instanceof DOMException && error.name === "NotSupportedError") {
				return false;
			}
			throw error;
		},
	);

/**
 * @see https://github.com/better-auth/better-auth/issues/13065
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#name-hash-claim-construction
 */
it.skipIf(!supportsMlDsa)(
	"issues and verifies ML-DSA-65 access and ID tokens with a SHAKE256 at_hash",
	async () => {
		const baseURL = "http://localhost:3000";
		const issuer = `${baseURL}/api/auth`;
		const audience = "https://api.example.com";
		const redirectURI = "http://localhost:5000/callback";
		const state = "test-state";
		const nonce = "test-nonce";
		const codeVerifier = "test-code-verifier-for-ml-dsa-65-oidc-profile";
		const { auth, signInWithTestUser } = await getTestInstance({
			baseURL,
			plugins: [
				jwt({
					jwks: { keyPairConfig: { alg: algorithm } },
					disableSettingJwtHeader: true,
				}),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					enforcePerClientResources: false,
				}),
			],
		});
		const { headers, user } = await signInWithTestUser();
		const resource = await auth.api.adminCreateOAuthResource({
			headers,
			body: { identifier: audience, signingAlgorithm: algorithm },
		});
		expect(resource).toMatchObject({
			identifier: audience,
			signingAlgorithm: algorithm,
		});
		const { client_id: clientId } = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				application_type: "native",
				redirect_uris: [redirectURI],
				token_endpoint_auth_method: "none",
				skip_consent: true,
			},
		});

		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.id_token_signing_alg_values_supported).toEqual([algorithm]);

		const authorize = new URL(metadata.authorization_endpoint);
		authorize.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: redirectURI,
			scope: "openid",
			resource: audience,
			state,
			nonce,
			code_challenge_method: "S256",
			code_challenge: await generateCodeChallenge(codeVerifier),
		}).toString();
		const authorization = await auth.handler(
			new Request(authorize, { headers }),
		);
		expect(authorization.status).toBe(302);
		const location = authorization.headers.get("location");
		expect(location).toBeTruthy();
		const callback = new URL(location!);
		expect(callback.origin + callback.pathname).toBe(redirectURI);
		expect(callback.searchParams.get("state")).toBe(state);
		const code = callback.searchParams.get("code");
		expect(code).toBeTruthy();

		const response = await auth.handler(
			new Request(metadata.token_endpoint, {
				method: "POST",
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: clientId,
					code: code!,
					code_verifier: codeVerifier,
					redirect_uri: redirectURI,
					resource: audience,
				}),
			}),
		);
		expect(response.status).toBe(200);
		const tokens: { access_token: string; id_token: string } =
			await response.json();
		expect(tokens).toMatchObject({
			access_token: expect.any(String),
			id_token: expect.any(String),
			token_type: "Bearer",
		});

		expect(metadata.jwks_uri).toBe(`${issuer}/jwks`);
		const jwksResponse = await auth.handler(new Request(metadata.jwks_uri!));
		expect(jwksResponse.status).toBe(200);
		const jwks: JSONWebKeySet = await jwksResponse.json();
		const keys = createLocalJWKSet(jwks);
		const accessToken = await jwtVerify(tokens.access_token, keys, {
			issuer,
			audience,
			algorithms: [algorithm],
			typ: "at+jwt",
			requiredClaims: ["exp", "sub", "client_id"],
		});
		const idToken = await jwtVerify(tokens.id_token, keys, {
			issuer,
			audience: clientId,
			algorithms: [algorithm],
			requiredClaims: ["exp", "sub", "at_hash"],
		});
		expect(accessToken.payload).toMatchObject({
			sub: user.id,
			client_id: clientId,
			scope: "openid",
		});

		const digest = createHash("shake256", { outputLength: 64 })
			.update(tokens.access_token, "ascii")
			.digest();
		expect(idToken.payload).toMatchObject({
			sub: user.id,
			nonce,
			at_hash: digest.subarray(0, 32).toString("base64url"),
		});
		expect(jwks.keys).toContainEqual(
			expect.objectContaining({
				kid: idToken.protectedHeader.kid,
				alg: algorithm,
				kty: "AKP",
				pub: expect.any(String),
			}),
		);
		for (const key of jwks.keys) {
			expect(key).not.toHaveProperty("priv");
		}
	},
);
