import { DPOP_SIGNING_ALGORITHMS, deriveDpopAth } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { Auth, BetterAuthOptions } from "better-auth/types";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { oauthProviderResourceClient } from "./client-resource";
import { oauthProvider } from "./oauth";

it("accepts auth options that omit base URL configuration", () => {
	const options = { plugins: [] } satisfies BetterAuthOptions;
	type AuthWithoutBaseURL = Auth<typeof options>;
	const createResourceClient = oauthProviderResourceClient<AuthWithoutBaseURL>;

	expectTypeOf(createResourceClient)
		.parameter(0)
		.toEqualTypeOf<AuthWithoutBaseURL | undefined>();
});

describe("resource client defaults with an origin-only baseURL", async () => {
	const origin = "http://localhost:4123";
	const issuer = `${origin}/api/auth`;
	const resource = "https://api.example.com";
	const { auth, signInWithTestUser } = await getTestInstance({
		baseURL: origin,
		plugins: [
			jwt(),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [resource],
				enforcePerClientResources: false,
				scopes: ["read:posts"],
				clientPrivileges: () => true,
			}),
		],
	});
	const actions = oauthProviderResourceClient(auth).getActions();

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("verifies a token with the default issuer and JWKS URL", async () => {
		const { headers } = await signInWithTestUser();
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:posts"],
			},
		});
		const tokens = await auth.api.oauth2Token({
			body: {
				grant_type: "client_credentials",
				client_id: client.client_id,
				client_secret: client.client_secret,
				scope: "read:posts",
				resource,
			},
		});
		// Serve the JWKS request from the test instance instead of the network.
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			auth.handler(new Request(input, init)),
		);

		const payload = await actions.verifyBearerToken(tokens.access_token, {
			verifyOptions: { audience: resource },
		});
		expect(payload).toMatchObject({ iss: issuer, aud: resource });
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-7.2
	 */
	it("answers a failed DPoP request with a DPoP challenge", async () => {
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			auth.handler(new Request(input, init)),
		);
		const error = await actions
			.verifyAccessTokenRequest(
				new Request(resource, {
					headers: { Authorization: "DPoP not-a-valid-token" },
				}),
				{ verifyOptions: { audience: resource } },
			)
			.catch((e: unknown) => e);
		expect(error).toMatchObject({ statusCode: 401 });
		expect(
			new Headers((error as { headers: HeadersInit }).headers).get(
				"WWW-Authenticate",
			),
		).toMatch(
			new RegExp(
				`^DPoP error="invalid_token", error_description="[^"]+", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource", algs="${DPOP_SIGNING_ALGORITHMS.join(" ")}"$`,
			),
		);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-7.1
	 */
	it("answers a DPoP-bound token missing a scope with a DPoP challenge", async () => {
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
			auth.handler(new Request(input, init)),
		);
		const { headers } = await signInWithTestUser();
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["read:posts"],
			},
		});
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const createProof = async (
			method: string,
			url: string,
			accessToken?: string,
		) =>
			new SignJWT({
				jti: crypto.randomUUID(),
				htm: method,
				htu: url,
				iat: Math.floor(Date.now() / 1000),
				...(accessToken && { ath: await deriveDpopAth(accessToken) }),
			})
				.setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk })
				.sign(privateKey);
		const tokenEndpoint = `${issuer}/oauth2/token`;
		const tokenResponse = await auth.handler(
			new Request(tokenEndpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					DPoP: await createProof("POST", tokenEndpoint),
				},
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: client.client_id,
					client_secret: client.client_secret!,
					scope: "read:posts",
					resource,
				}),
			}),
		);
		const tokens = (await tokenResponse.json()) as {
			access_token: string;
			token_type: string;
		};
		expect(tokens.token_type).toBe("DPoP");

		const error = await actions
			.verifyAccessTokenRequest(
				new Request(resource, {
					headers: {
						Authorization: `DPoP ${tokens.access_token}`,
						DPoP: await createProof("GET", resource, tokens.access_token),
					},
				}),
				{
					verifyOptions: { audience: resource },
					requiredScopes: ["write:posts"],
				},
			)
			.catch((e: unknown) => e);
		expect(error).toMatchObject({ statusCode: 403 });
		expect(
			new Headers((error as { headers: HeadersInit }).headers).get(
				"WWW-Authenticate",
			),
		).toMatch(
			/^DPoP error="insufficient_scope", scope="write:posts", .*algs="/,
		);
	});

	it("advertises the resolved issuer as the authorization server", async () => {
		const metadata = await actions.getProtectedResourceMetadata({ resource });
		expect(metadata.authorization_servers).toEqual([issuer]);
	});

	it("isolates cached remote JWKS across resource client instances", async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const jwksUrl =
			"https://isolated-resource-client.example.com/.well-known/jwks.json";
		const tokenIssuer = "https://isolated-resource-client.example.com";
		const fetchMock = vi.fn(async () =>
			Response.json({
				keys: [{ ...publicJwk, kid: "rc-key", alg: "RS256" }],
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const token = await new SignJWT({ scope: "read:posts" })
			.setProtectedHeader({ alg: "RS256", kid: "rc-key" })
			.setIssuer(tokenIssuer)
			.setAudience(resource)
			.setIssuedAt()
			.setExpirationTime("2m")
			.sign(privateKey);

		const clientA = oauthProviderResourceClient().getActions();
		const clientB = oauthProviderResourceClient().getActions();
		const verifyOpts = {
			jwksUrl,
			verifyOptions: { audience: resource, issuer: tokenIssuer },
		};

		await expect(
			clientA.verifyBearerToken(token, verifyOpts),
		).resolves.toMatchObject({
			iss: tokenIssuer,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await expect(
			clientA.verifyBearerToken(token, verifyOpts),
		).resolves.toMatchObject({
			iss: tokenIssuer,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await expect(
			clientB.verifyBearerToken(token, verifyOpts),
		).resolves.toMatchObject({
			iss: tokenIssuer,
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("isolates plugin init-owned remoteUrl JWKS caches across oauthProvider instances", async () => {
		const { privateKey, publicKey } = await generateKeyPair("RS256", {
			extractable: true,
		});
		const publicJwk = await exportJWK(publicKey);
		const remoteUrl =
			"https://isolated-provider-jwks.example.com/.well-known/jwks.json";
		const providerBase = "http://localhost:4125";
		const providerIssuer = `${providerBase}/api/auth`;

		const makeProviderInstance = () =>
			getTestInstance({
				baseURL: providerBase,
				plugins: [
					jwt({ jwks: { remoteUrl, keyPairConfig: { alg: "RS256" } } }),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [resource],
						enforcePerClientResources: false,
						scopes: ["read:posts"],
						clientPrivileges: () => true,
					}),
				],
			});

		const instA = await makeProviderInstance();
		const instB = await makeProviderInstance();

		const setupClient = async (inst: typeof instA) => {
			const { headers } = await inst.signInWithTestUser();
			return inst.auth.api.adminCreateOAuthClient({
				headers,
				body: {
					token_endpoint_auth_method: "client_secret_post",
					grant_types: ["client_credentials"],
					client_credentials_scopes: ["read:posts"],
				},
			});
		};
		const clientA = await setupClient(instA);
		const clientB = await setupClient(instB);

		const fetchMock = vi.fn(async () =>
			Response.json({
				keys: [{ ...publicJwk, kid: "provider-key", alg: "RS256" }],
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const signAccessToken = (clientId: string) =>
			new SignJWT({ azp: clientId, scope: "read:posts" })
				.setProtectedHeader({
					alg: "RS256",
					kid: "provider-key",
					typ: "at+jwt",
				})
				.setIssuer(providerIssuer)
				.setAudience(resource)
				.setIssuedAt()
				.setExpirationTime("2m")
				.sign(privateKey);

		const tokenA = await signAccessToken(clientA.client_id);
		const tokenB = await signAccessToken(clientB.client_id);

		// First introspection on instance A populates instance A's init-owned cache.
		const resA1 = await instA.auth.api.oauth2Introspect({
			body: {
				token: tokenA,
				client_id: clientA.client_id,
				client_secret: clientA.client_secret,
			},
		});
		expect(resA1.active).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Second introspection on instance A hits instance A's cache.
		const resA2 = await instA.auth.api.oauth2Introspect({
			body: {
				token: tokenA,
				client_id: clientA.client_id,
				client_secret: clientA.client_secret,
			},
		});
		expect(resA2.active).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Instance B has its own init-owned cache and does not reuse instance A's or a process default cache.
		const resB = await instB.auth.api.oauth2Introspect({
			body: {
				token: tokenB,
				client_id: clientB.client_id,
				client_secret: clientB.client_secret,
			},
		});
		expect(resB.active).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
