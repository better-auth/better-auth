import { createHash, randomBytes } from "node:crypto";
import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import type { PrivateKeyJwtSigningAlgorithm } from "@better-auth/core/oauth2";
import { createAuthClient } from "better-auth/client";
import type { JwtOptions } from "better-auth/plugins/jwt";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { generateKeyPair } from "jose";
import { describe, expect, expectTypeOf, it } from "vitest";
import { oauthProviderResourceClient } from "./client-resource";
import { extendOAuthProvider } from "./extensions";
import {
	authServerMetadata,
	oauthProviderAuthServerMetadata,
	oauthProviderOpenIdConfigMetadata,
} from "./metadata";
import { oauthProvider } from "./oauth";
import type { ClientDiscovery, OAuthOptions, Scope } from "./types";
import type { AuthServerMetadata, OAuthClient } from "./types/oauth";

const mlDsaSupported = await generateKeyPair("ML-DSA-65").then(
	() => true,
	() => false,
);

describe("oauth metadata", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const baseURL = `${authServerBaseUrl}/api/auth`;
	const baseClaims = [
		"sub",
		"iss",
		"aud",
		"exp",
		"iat",
		"sid",
		"scope",
		"azp",
		"name",
		"picture",
		"given_name",
		"family_name",
		"email",
		"email_verified",
	];

	async function createTestInstance(opts?: {
		oauthProviderConfig?: Omit<
			OAuthOptions<Scope[]>,
			"loginPage" | "consentPage"
		>;
		jwtConfig?: JwtOptions;
		advanced?: BetterAuthOptions["advanced"];
	}) {
		const { auth, customFetchImpl } = await getTestInstance({
			baseURL: authServerBaseUrl,
			...(opts?.advanced ? { advanced: opts.advanced } : {}),
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					...opts?.oauthProviderConfig,
				}),
				...(opts?.oauthProviderConfig?.disableJwtPlugin
					? []
					: [jwt(opts?.jwtConfig)]),
			],
		});

		return {
			auth,
			customFetchImpl,
		};
	}

	it("should get openid, equivalent auth server", async () => {
		const { auth } = await createTestInstance();
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata).toMatchObject({
			scopes_supported: ["openid", "profile", "email", "offline_access"],
			issuer: baseURL,
			authorization_endpoint: `${baseURL}/oauth2/authorize`,
			token_endpoint: `${baseURL}/oauth2/token`,
			jwks_uri: `${baseURL}/jwks`,
			registration_endpoint: `${baseURL}/oauth2/register`,
			introspection_endpoint: `${baseURL}/oauth2/introspect`,
			revocation_endpoint: `${baseURL}/oauth2/revoke`,
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: [
				"authorization_code",
				"client_credentials",
				"refresh_token",
			],
			token_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			introspection_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			revocation_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			code_challenge_methods_supported: ["S256"],
			authorization_response_iss_parameter_supported: true,
			dpop_signing_alg_values_supported: [
				"EdDSA",
				"ES256",
				"ES512",
				"PS256",
				"RS256",
			],
			backchannel_logout_supported: true,
			backchannel_logout_session_supported: true,
			claims_supported: baseClaims,
			claims_parameter_supported: true,
			userinfo_endpoint: `${baseURL}/oauth2/userinfo`,
			subject_types_supported: ["public"],
			acr_values_supported: ["0"],
			id_token_signing_alg_values_supported: ["EdDSA"],
			end_session_endpoint: `${baseURL}/oauth2/end-session`,
			prompt_values_supported: [
				"login",
				"consent",
				"create",
				"select_account",
				"none",
			],
		});
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject(metadata ?? {});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc8414#section-2
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	describe("advertisedMetadata.token_endpoint_auth_methods_supported", () => {
		const confidential = [
			"client_secret_basic",
			"client_secret_post",
			"private_key_jwt",
		] as const;
		const clientDiscovery = {
			id: "test-client-discovery",
			matches: () => false,
			resolve: () => null,
		} satisfies ClientDiscovery;

		it('should advertise "none" for protected registration when the list includes it, without opening dynamic client registration', async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					allowUnauthenticatedClientRegistration: false,
					advertisedMetadata: {
						token_endpoint_auth_methods_supported: ["none", ...confidential],
					},
				},
			});

			const openId = await auth.api.getOpenIdConfig();
			expect(openId?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			const oauth = await auth.api.getOAuthServerConfig();
			expect(oauth?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);

			// Only the introspection endpoint rejects public clients, so only it
			// must not gain "none" alongside the token endpoint.
			expect(openId?.introspection_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			expect(openId?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(oauth?.introspection_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			expect(oauth?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);

			// Registration stays authenticated: the option advertises what the
			// token endpoint accepts, it does not open `/oauth2/register`.
			const registration = await auth.api
				.registerOAuthClient({
					body: { redirect_uris: ["https://example.com/callback"] },
				})
				.catch((error: unknown) => error);
			expect(registration).toBeInstanceOf(APIError);
			expect((registration as APIError).status).toBe("UNAUTHORIZED");
		});

		it("should list exactly the configured methods, in order", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					allowUnauthenticatedClientRegistration: true,
					advertisedMetadata: {
						token_endpoint_auth_methods_supported: ["private_key_jwt", "none"],
					},
				},
			});

			const metadata = await auth.api.getOpenIdConfig();
			expect(metadata?.token_endpoint_auth_methods_supported).toEqual([
				"private_key_jwt",
				"none",
			]);
		});

		it('should omit "none" when the list leaves it out, even with unauthenticated client registration or a contributed clientDiscovery', async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					allowUnauthenticatedClientRegistration: true,
					extensions: [{ clientDiscovery }],
					advertisedMetadata: {
						token_endpoint_auth_methods_supported: [...confidential],
					},
				},
			});

			const openId = await auth.api.getOpenIdConfig();
			expect(openId?.token_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			expect(openId?.revocation_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			const oauth = await auth.api.getOAuthServerConfig();
			expect(oauth?.token_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			expect(oauth?.revocation_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
		});

		it("should keep deriving public-client support from registration when unset", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: { allowUnauthenticatedClientRegistration: true },
			});

			const openId = await auth.api.getOpenIdConfig();
			expect(openId?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(openId?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(openId?.introspection_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
			const oauth = await auth.api.getOAuthServerConfig();
			expect(oauth?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(oauth?.introspection_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
		});

		it('should keep advertising "none" for a contributed clientDiscovery when unset', async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					allowUnauthenticatedClientRegistration: false,
					extensions: [{ clientDiscovery }],
				},
			});

			const openId = await auth.api.getOpenIdConfig();
			expect(openId?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(openId?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			const oauth = await auth.api.getOAuthServerConfig();
			expect(oauth?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			expect(oauth?.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/12949
		 */
		it('should list "none" for revocation exactly when the token list passed to authServerMetadata does', async () => {
			const { auth } = await createTestInstance();
			const context = await auth.$context;
			const ctx = { context } as unknown as GenericEndpointContext;

			const withNone = authServerMetadata(ctx, undefined, {
				token_endpoint_auth_methods_supported: ["none", ...confidential],
			});
			expect(withNone.revocation_endpoint_auth_methods_supported).toEqual([
				"none",
				...confidential,
			]);
			const withoutNone = authServerMetadata(ctx, undefined, {
				public_client_supported: true,
				token_endpoint_auth_methods_supported: [...confidential],
			});
			expect(withoutNone.revocation_endpoint_auth_methods_supported).toEqual([
				...confidential,
			]);
		});

		it("should reject a method the server does not support when building metadata", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					advertisedMetadata: {
						token_endpoint_auth_methods_supported: [
							"none",
							"client_secret_jwt",
						],
					},
				},
			});

			await expect(auth.api.getOpenIdConfig()).rejects.toThrowError(
				"advertisedMetadata.token_endpoint_auth_methods_supported client_secret_jwt is not a supported token endpoint auth method",
			);
		});

		it("should reject an empty list at startup", () => {
			expect(() =>
				getTestInstance({
					baseURL: authServerBaseUrl,
					plugins: [
						oauthProvider({
							loginPage: "/login",
							consentPage: "/consent",
							advertisedMetadata: {
								token_endpoint_auth_methods_supported: [],
							},
						}),
						jwt(),
					],
				}),
			).toThrowError(
				"advertisedMetadata.token_endpoint_auth_methods_supported cannot be empty",
			);
		});

		it("should reject duplicate methods at startup", () => {
			expect(() =>
				getTestInstance({
					baseURL: authServerBaseUrl,
					plugins: [
						oauthProvider({
							loginPage: "/login",
							consentPage: "/consent",
							advertisedMetadata: {
								token_endpoint_auth_methods_supported: [
									"none",
									"client_secret_basic",
									"none",
								],
							},
						}),
						jwt(),
					],
				}),
			).toThrowError(
				"advertisedMetadata.token_endpoint_auth_methods_supported lists none more than once",
			);
		});

		it("should accept a method registered by another plugin through extendOAuthProvider", async () => {
			const { auth } = await getTestInstance({
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						advertisedMetadata: {
							token_endpoint_auth_methods_supported: ["none", "attest_jwt"],
						},
					}),
					jwt(),
					{
						id: "attest-plugin",
						init(ctx) {
							extendOAuthProvider(ctx, {
								clientAuthentication: {
									attest_jwt: {
										assertionTypes: ["urn:example:params:oauth:attest"],
										authenticate: async () => ({ clientId: "client" }),
									},
								},
							});
						},
					},
				],
			});

			const metadata = await auth.api.getOpenIdConfig();
			expect(metadata?.token_endpoint_auth_methods_supported).toEqual([
				"none",
				"attest_jwt",
			]);
		});

		it("should accept a method contributed by an extension", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					extensions: [
						{
							clientAuthentication: {
								attest_jwt: {
									assertionTypes: ["urn:example:params:oauth:attest"],
									authenticate: async () => ({ clientId: "client" }),
								},
							},
						},
					],
					advertisedMetadata: {
						token_endpoint_auth_methods_supported: ["attest_jwt"],
					},
				},
			});

			const metadata = await auth.api.getOpenIdConfig();
			expect(metadata?.token_endpoint_auth_methods_supported).toEqual([
				"attest_jwt",
			]);
		});
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc8414#section-2
	 */
	describe("assertionSigningAlgorithms", () => {
		it("keeps the default discovery type and advertises an explicit Ed25519 opt-in", async () => {
			const options = { loginPage: "/login", consentPage: "/consent" };
			const { auth } = await getTestInstance({
				plugins: [jwt(), oauthProvider(options)],
			});
			const defaults = await auth.api.getOAuthServerConfig();
			expectTypeOf(
				defaults.token_endpoint_auth_signing_alg_values_supported,
			).toEqualTypeOf<PrivateKeyJwtSigningAlgorithm[] | undefined>();
			expect(
				defaults.token_endpoint_auth_signing_alg_values_supported,
			).not.toContain("Ed25519");

			const { auth: configured } = await getTestInstance({
				plugins: [
					jwt(),
					oauthProvider({
						...options,
						assertionSigningAlgorithms: ["Ed25519"],
					}),
				],
			});
			const metadata = await configured.api.getOpenIdConfig();
			expectTypeOf<"Ed25519">().toExtend<
				NonNullable<
					typeof metadata.token_endpoint_auth_signing_alg_values_supported
				>[number]
			>();
			expect(metadata.token_endpoint_auth_signing_alg_values_supported).toEqual(
				["Ed25519"],
			);
		});

		it.each<{
			assertionSigningAlgorithms?: OAuthOptions<
				Scope[]
			>["assertionSigningAlgorithms"];
			advertised: string[];
		}>([
			{
				advertised: [
					"RS256",
					"RS384",
					"RS512",
					"PS256",
					"PS384",
					"PS512",
					"ES256",
					"ES384",
					"ES512",
					"EdDSA",
				],
			},
			{
				assertionSigningAlgorithms: ["EdDSA", "ES256"],
				advertised: ["EdDSA", "ES256"],
			},
		])(
			"should advertise $advertised for every endpoint that accepts client assertions",
			async ({ assertionSigningAlgorithms, advertised }) => {
				const { auth } = await createTestInstance({
					oauthProviderConfig: { assertionSigningAlgorithms },
				});

				const metadata = await auth.api.getOAuthServerConfig();
				expect(metadata).toMatchObject({
					token_endpoint_auth_signing_alg_values_supported: advertised,
					introspection_endpoint_auth_signing_alg_values_supported: advertised,
					revocation_endpoint_auth_signing_alg_values_supported: advertised,
				});
			},
		);

		it.each([
			{
				algorithms: [],
				error: "assertionSigningAlgorithms cannot be empty",
			},
			{
				algorithms: ["none"],
				error: "assertionSigningAlgorithms does not support none",
			},
			{
				algorithms: ["HS256"],
				error: "assertionSigningAlgorithms does not support HS256",
			},
			{
				algorithms: ["ES256", "ES256"],
				error: "assertionSigningAlgorithms lists ES256 more than once",
			},
		])("should reject $algorithms at startup", ({ algorithms, error }) => {
			expect(() =>
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					assertionSigningAlgorithms: algorithms as OAuthOptions<
						Scope[]
					>["assertionSigningAlgorithms"],
				}),
			).toThrowError(error);
		});

		/**
		 * @see https://wicg.github.io/webcrypto-modern-algos/#SubtleCrypto-method-supports
		 */
		describe("on the runtime's WebCrypto", () => {
			const createProvider = () =>
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					assertionSigningAlgorithms: ["ML-DSA-65"],
				});

			it.runIf(!mlDsaSupported)(
				"should reject an algorithm it cannot verify at startup",
				() => {
					expect(createProvider).toThrowError(
						"assertionSigningAlgorithms includes ML-DSA-65, which this runtime's WebCrypto cannot verify",
					);
				},
			);

			it.skipIf(!mlDsaSupported)(
				"should accept an algorithm it can verify",
				() => {
					expect(createProvider).not.toThrow();
				},
			);
		});

		it("should not let a metadata consumer change the accepted algorithms", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: { assertionSigningAlgorithms: ["ES256"] },
			});

			const first = await auth.api.getOAuthServerConfig();
			first.token_endpoint_auth_signing_alg_values_supported?.push("RS256");

			const second = await auth.api.getOAuthServerConfig();
			expect(second).toMatchObject({
				token_endpoint_auth_signing_alg_values_supported: ["ES256"],
				introspection_endpoint_auth_signing_alg_values_supported: ["ES256"],
			});
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/11348
		 */
		it("should advertise configured Ed25519 DPoP signing algorithms", async () => {
			const { auth } = await createTestInstance({
				oauthProviderConfig: {
					dpop: { signingAlgorithms: ["Ed25519"] },
				},
			});
			const metadata = await auth.api.getOAuthServerConfig();
			expect(metadata.dpop_signing_alg_values_supported).toEqual(["Ed25519"]);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8343
	 */
	it("should serve authorization server metadata at the issuer-appended well-known URL", async () => {
		const { customFetchImpl } = await createTestInstance();
		const response = await customFetchImpl(
			`${baseURL}/.well-known/oauth-authorization-server`,
			{ method: "GET" },
		);

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as { issuer: string };
		expect(metadata.issuer).toBe(baseURL);
	});

	it("should serve authorization server metadata at the RFC 8414 path-insertion URL", async () => {
		const { customFetchImpl } = await createTestInstance();
		const response = await customFetchImpl(
			`${authServerBaseUrl}/.well-known/oauth-authorization-server/api/auth`,
			{ method: "GET" },
		);

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as { issuer: string };
		expect(metadata.issuer).toBe(baseURL);
	});

	it("should advertise dynamic client registration from direct OAuth metadata when enabled", async () => {
		const { customFetchImpl } = await createTestInstance({
			oauthProviderConfig: {
				scopes: ["create:test"],
				allowDynamicClientRegistration: true,
			},
		});
		const response = await customFetchImpl(
			`${baseURL}/.well-known/oauth-authorization-server`,
			{ method: "GET" },
		);

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as {
			registration_endpoint?: string;
		};
		expect(metadata.registration_endpoint).toBe(`${baseURL}/oauth2/register`);
	});

	it("should serve OIDC metadata at the direct issuer well-known URL", async () => {
		const { customFetchImpl } = await createTestInstance();
		const response = await customFetchImpl(
			`${baseURL}/.well-known/openid-configuration`,
			{ method: "GET" },
		);

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as { issuer: string };
		expect(metadata.issuer).toBe(baseURL);
	});

	it("should restrict direct metadata requests to GET and HEAD", async () => {
		const { customFetchImpl } = await createTestInstance();
		const issuerAppendedAuthServerMetadataURL = `${baseURL}/.well-known/oauth-authorization-server`;
		const pathInsertionAuthServerMetadataURL = `${authServerBaseUrl}/.well-known/oauth-authorization-server/api/auth`;
		const openIdConfigURL = `${baseURL}/.well-known/openid-configuration`;

		for (const url of [
			issuerAppendedAuthServerMetadataURL,
			pathInsertionAuthServerMetadataURL,
		]) {
			const headResponse = await customFetchImpl(url, {
				method: "HEAD",
			});
			expect(headResponse.status).toBe(200);
			expect(await headResponse.text()).toBe("");
		}

		for (const url of [
			issuerAppendedAuthServerMetadataURL,
			pathInsertionAuthServerMetadataURL,
			openIdConfigURL,
		]) {
			const response = await customFetchImpl(url, { method: "POST" });
			expect(response.status).toBe(405);
			expect(response.headers.get("Allow")).toBe("GET, HEAD");
		}
	});

	it("should only skip trailing slashes when configured", async () => {
		const authServerMetadataURL = `${authServerBaseUrl}/.well-known/oauth-authorization-server/api/auth/`;
		const { customFetchImpl } = await createTestInstance();
		const response = await customFetchImpl(authServerMetadataURL, {
			method: "GET",
		});

		expect(response.status).toBe(404);

		const { customFetchImpl: customFetchImplWithSkipTrailingSlashes } =
			await createTestInstance({
				advanced: {
					skipTrailingSlashes: true,
				},
			});
		const skipTrailingSlashesResponse =
			await customFetchImplWithSkipTrailingSlashes(authServerMetadataURL, {
				method: "GET",
			});

		expect(skipTrailingSlashesResponse.status).toBe(200);
		const metadata = (await skipTrailingSlashesResponse.json()) as {
			issuer: string;
		};
		expect(metadata.issuer).toBe(baseURL);
	});

	it("should not have an openid-configuration, has auth server configuration", async () => {
		const scopes = ["create:test"];
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				scopes,
			},
		});
		await expect(auth.api.getOpenIdConfig()).rejects.toThrowError(APIError);
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject({
			scopes_supported: scopes,
			issuer: baseURL,
			authorization_endpoint: `${baseURL}/oauth2/authorize`,
			token_endpoint: `${baseURL}/oauth2/token`,
			jwks_uri: `${baseURL}/jwks`,
			registration_endpoint: `${baseURL}/oauth2/register`,
			introspection_endpoint: `${baseURL}/oauth2/introspect`,
			revocation_endpoint: `${baseURL}/oauth2/revoke`,
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: [
				"authorization_code",
				"client_credentials",
				"refresh_token",
			],
			token_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			introspection_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			revocation_endpoint_auth_methods_supported: [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
			code_challenge_methods_supported: ["S256"],
			authorization_response_iss_parameter_supported: true,
			backchannel_logout_supported: true,
			backchannel_logout_session_supported: true,
		});
	});

	it("advertises back-channel logout as unsupported when the jwt plugin is disabled", async () => {
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				disableJwtPlugin: true,
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.backchannel_logout_supported).toBe(false);
		expect(metadata.backchannel_logout_session_supported).toBe(false);
	});

	it("should not provide dynamic client registration endpoint when disabled", async () => {
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				allowDynamicClientRegistration: false,
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.registration_endpoint).toBeUndefined();
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata.registration_endpoint).toBeUndefined();
	});

	it("should not provide dynamic client registration endpoint when undefined", async () => {
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				allowDynamicClientRegistration: undefined,
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata.registration_endpoint).toBeUndefined();
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata.registration_endpoint).toBeUndefined();
	});

	it("should utilize advertised metadata fields", async () => {
		const advertisedScopes = ["email"];
		const advertisedClaims = ["sub", "iss", "aud", "exp", "iat", "scope"];
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				advertisedMetadata: {
					scopes_supported: advertisedScopes,
					claims_supported: advertisedClaims,
				},
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata).toMatchObject({
			scopes_supported: advertisedScopes,
			claims_supported: advertisedClaims,
		});
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject(metadata ?? {});
	});

	it("should explicitly advertise unsupported request object parameters", async () => {
		const { auth } = await createTestInstance();
		const metadata = await auth.api.getOpenIdConfig();

		expect(metadata.request_parameter_supported).toBe(false);
		expect(metadata.request_uri_parameter_supported).toBe(false);
		expect(metadata.claims_parameter_supported).toBe(true);
	});

	it("should advertise the unspecified ACR value by default", async () => {
		const { auth } = await createTestInstance();
		const metadata = await auth.api.getOpenIdConfig();

		expect(metadata.acr_values_supported).toEqual(["0"]);
	});

	it("should fail if advertised scope invalid", async () => {
		const advertisedScopes = ["create:test"];
		expect(() =>
			getTestInstance({
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						advertisedMetadata: {
							scopes_supported: advertisedScopes,
						},
					}),
					jwt(),
				],
			}),
		).toThrowError(
			"advertisedMetadata.scopes_supported create:test not found in scopes",
		);
	});

	it("should fail if requireOpenId is set without the openid scope", async () => {
		expect(() =>
			getTestInstance({
				baseURL: authServerBaseUrl,
				plugins: [
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						scopes: ["profile", "email"],
						requireOpenId: true,
					}),
					jwt(),
				],
			}),
		).toThrowError("requireOpenId requires openid in scopes");
	});

	it("should advertise custom claims", async () => {
		const customClaims = ["http://example.com/roles"];
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				advertisedMetadata: {
					claims_supported: [...baseClaims, ...customClaims],
				},
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata).toMatchObject({
			claims_supported: [...baseClaims, ...customClaims],
		});
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject(metadata ?? {});
	});

	it("should use the remoteJwks url", async () => {
		const remoteUrl = "http://example.com/.well-known/openid-configuration";
		const alg = "ES256";
		const { auth } = await createTestInstance({
			jwtConfig: {
				jwks: {
					remoteUrl,
					keyPairConfig: {
						alg,
					},
				},
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata).toMatchObject({
			jwks_uri: remoteUrl,
			id_token_signing_alg_values_supported: [alg],
		});
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject(metadata ?? {});
	});

	it("should support disableJwtPlugin", async () => {
		const { auth } = await createTestInstance({
			oauthProviderConfig: {
				disableJwtPlugin: true,
			},
		});
		const metadata = await auth.api.getOpenIdConfig();
		expect(metadata).toMatchObject({
			id_token_signing_alg_values_supported: ["HS256"],
		});
		const oauthMetadata = await auth.api.getOAuthServerConfig();
		expect(oauthMetadata).toMatchObject(metadata ?? {});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/9105
 */
describe("dynamic baseURL metadata wrappers", async () => {
	const host = "tenant.example.com";
	const expectedBaseURL = `https://${host}/api/auth`;

	// Fallback is required because `getTestInstance` internally invokes
	// `signUpEmail` with no Request during setup.
	const { auth } = await getTestInstance({
		baseURL: {
			allowedHosts: [host],
			protocol: "https",
			fallback: "https://fallback.example.com",
		},
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			jwt(),
		],
	});

	it("oauthProviderAuthServerMetadata resolves baseURL from the incoming request", async () => {
		const request = new Request(
			`https://${host}/.well-known/oauth-authorization-server`,
		);
		const response = await oauthProviderAuthServerMetadata(auth)(request);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { issuer: string };
		expect(body.issuer).toBe(expectedBaseURL);
	});

	it("oauthProviderOpenIdConfigMetadata resolves baseURL from the incoming request", async () => {
		const request = new Request(
			`https://${host}/.well-known/openid-configuration`,
		);
		const response = await oauthProviderOpenIdConfigMetadata(auth)(request);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { issuer: string };
		expect(body.issuer).toBe(expectedBaseURL);
	});
});

describe("oauth resource metadata", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const validResource = "https://myapi.example.com";
	const supportedScopes = [
		"openid",
		"profile",
		"email",
		"offline_access",
		"read:posts",
	];
	const { auth, customFetchImpl } = await getTestInstance({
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
				scopes: supportedScopes,
			}),
		],
	});

	const authClient = createAuthClient({
		plugins: [oauthProviderResourceClient(auth)],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
		},
	});

	it("should provide resource discovery configuration", async () => {
		const metadata = await authClient.getProtectedResourceMetadata({
			resource: validResource,
		});
		expect(metadata).toMatchObject({
			resource: validResource,
			authorization_servers: [authServerBaseUrl],
			dpop_signing_alg_values_supported: [
				"EdDSA",
				"ES256",
				"ES512",
				"PS256",
				"RS256",
			],
		});
	});

	it("should allow overwriting any field", async () => {
		const anotherIssuer = "https://admin.example.com";
		const anotherResource = "https://another-api.example.com";
		const metadata = await authClient.getProtectedResourceMetadata({
			resource: anotherResource,
			authorization_servers: [anotherIssuer],
		});
		expect(metadata).toMatchObject({
			resource: anotherResource,
			authorization_servers: [anotherIssuer],
		});
	});

	it("should not support 'openid' scope", async () => {
		await expect(
			authClient.getProtectedResourceMetadata({
				resource: validResource,
				scopes_supported: ["openid"],
			}),
		).rejects.toThrowError(BetterAuthError);
	});

	it("should pass with supported scopes", async () => {
		const metadata = await authClient.getProtectedResourceMetadata({
			resource: validResource,
			scopes_supported: ["read:posts"],
		});
		expect(metadata).toMatchObject({
			resource: validResource,
			authorization_servers: [authServerBaseUrl],
			scopes_supported: ["read:posts"],
		});
	});

	it("should fail unsupported scope", async () => {
		await expect(
			authClient.getProtectedResourceMetadata({
				resource: validResource,
				scopes_supported: ["write:posts"],
			}),
		).rejects.toThrowError(BetterAuthError);
	});

	it("should pass with externally available scopes", async () => {
		const anotherAuthorizationServer = "https://auth.example.com";
		const metadata = await authClient.getProtectedResourceMetadata(
			{
				resource: validResource,
				authorization_servers: [authServerBaseUrl, anotherAuthorizationServer],
				scopes_supported: ["read:posts", "write:posts"],
			},
			{
				externalScopes: ["write:posts"],
			},
		);
		expect(metadata).toMatchObject({
			resource: validResource,
			authorization_servers: [authServerBaseUrl, anotherAuthorizationServer],
			scopes_supported: ["read:posts", "write:posts"],
		});
	});
});

describe("revocation discovery", () => {
	const base = "http://localhost:3000";
	const redirectUri = "http://127.0.0.1:8788/cb";

	function json(body: Record<string, unknown>): RequestInit {
		return {
			method: "POST",
			headers: { "content-type": "application/json", origin: base },
			body: JSON.stringify(body),
		};
	}

	function form(body: Record<string, string>): RequestInit {
		return {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body),
		};
	}

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12949
	 */
	it('lists "none" for revocation when a public client can revoke its own token', async () => {
		const { auth } = await getTestInstance(
			{
				baseURL: base,
				emailAndPassword: { enabled: true },
				plugins: [
					jwt(),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						allowDynamicClientRegistration: true,
						allowUnauthenticatedClientRegistration: true,
					}),
				],
			},
			{ disableTestUser: true },
		);
		const call = (path: string, init: RequestInit = {}) =>
			auth.handler(
				new Request(base + "/api/auth" + path, { redirect: "manual", ...init }),
			);

		const signup = await call(
			"/sign-up/email",
			json({ email: "a@example.com", password: "password1234", name: "A" }),
		);
		expect(signup.status).toBe(200);
		const cookie = signup.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");

		const registration = await call(
			"/oauth2/register",
			json({
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				application_type: "native",
				client_name: "repro",
			}),
		);
		expect(registration.status).toBe(201);
		const client = (await registration.json()) as OAuthClient;
		expect(client).toMatchObject({
			client_id: expect.any(String),
			token_endpoint_auth_method: "none",
		});
		expect(client.client_secret ?? null).toBeNull();

		const verifier = randomBytes(32).toString("base64url");
		const query = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: redirectUri,
			scope: "openid",
			state: "s1",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
		});
		const authorization = await call(`/oauth2/authorize?${query}`, {
			headers: { cookie },
		});
		expect(authorization.status).toBe(302);
		const consentUrl = new URL(authorization.headers.get("location")!, base);
		expect(consentUrl.pathname).toBe("/consent");
		const consentRequest = json({
			accept: true,
			oauth_query: consentUrl.searchParams.toString(),
		});
		const consent = await call("/oauth2/consent", {
			...consentRequest,
			headers: { ...consentRequest.headers, cookie },
		});
		expect(consent.status).toBe(200);
		const consentResult = (await consent.json()) as {
			redirect: boolean;
			url: string;
		};
		expect(consentResult).toMatchObject({
			redirect: true,
			url: expect.any(String),
		});
		const callback = new URL(consentResult.url);
		expect(callback.origin + callback.pathname).toBe(redirectUri);
		expect(callback.searchParams.get("code")).toEqual(expect.any(String));

		const exchange = await call(
			"/oauth2/token",
			form({
				grant_type: "authorization_code",
				code: callback.searchParams.get("code")!,
				code_verifier: verifier,
				redirect_uri: redirectUri,
				client_id: client.client_id,
			}),
		);
		expect(exchange.status).toBe(200);
		const token = (await exchange.json()) as {
			access_token: string;
			token_type: string;
		};
		expect(token).toMatchObject({
			access_token: expect.any(String),
			token_type: "Bearer",
		});

		const discovery = await call("/.well-known/oauth-authorization-server");
		expect(discovery.status).toBe(200);
		const metadata = (await discovery.json()) as AuthServerMetadata;
		expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
		const userinfo = () =>
			call("/oauth2/userinfo", {
				headers: { authorization: `Bearer ${token.access_token}` },
			});
		expect((await userinfo()).status).toBe(200);
		const revoked = await call(
			"/oauth2/revoke",
			form({ token: token.access_token, client_id: client.client_id }),
		);
		expect(revoked.status).toBe(200);
		expect((await userinfo()).status).toBe(401);
		expect(metadata.revocation_endpoint_auth_methods_supported).toContain(
			"none",
		);
	});
});
