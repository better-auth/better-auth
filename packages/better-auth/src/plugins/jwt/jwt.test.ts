import { DatabaseSync } from "node:sqlite";
import type {
	BetterAuthClientPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { runWithTransaction } from "@better-auth/core/context";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import type { JSONWebKeySet } from "jose";
import {
	createLocalJWKSet,
	decodeJwt,
	exportJWK,
	generateKeyPair,
	jwtVerify,
	SignJWT,
} from "jose";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { getSessionFromCtx } from "../../api";
import { betterAuth } from "../../auth/full";
import { createAuthClient } from "../../client";
import { parseCookies } from "../../cookies/cookie-utils";
import { SESSION_COOKIE_JWT_TYPE } from "../../cookies/jwt";
import { getMigrations } from "../../db/get-migration";
import { getTestInstance } from "../../test-utils/test-instance";
import { inferAdditionalFields } from "../additional-fields/client";
import { jwt } from ".";
import { jwtClient } from "./client";
import { createCookieCacheSigner } from "./cookie-cache";
import { signJWT } from "./sign";
import type { JWKOptions, Jwk, JwtOptions } from "./types";
import { generateExportedKeyPair, toExpJWT } from "./utils";

const mlDsaSupported = await generateKeyPair("ML-DSA-44").then(
	() => true,
	() => false,
);

describe("jwt", async () => {
	// Testing the default behavior
	const { auth, signInWithTestUser } = await getTestInstance({
		plugins: [jwt()],
		logger: {
			level: "error",
		},
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [jwtClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});

	it("Client gets a token from session", async () => {
		let token = "";
		await client.getSession({
			fetchOptions: {
				headers,
				onSuccess(context) {
					token = context.response.headers.get("set-auth-jwt") || "";
				},
			},
		});

		expect(token.length).toBeGreaterThan(10);
	});

	it("does not issue a token for an expired session", async () => {
		const { headers: expiredHeaders } = await signInWithTestUser();
		const session = await auth.api.getSession({
			headers: expiredHeaders,
		});
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateSession(session!.session.token, {
			expiresAt: new Date(Date.now() - 1000),
		});

		let token: string | null = null;
		const result = await client.getSession({
			fetchOptions: {
				headers: expiredHeaders,
				onSuccess(context) {
					token = context.response.headers.get("set-auth-jwt");
				},
			},
		});

		expect(result.error).toBeNull();
		expect(result.data).toBeNull();
		expect(token).toBeNull();
	});

	it("does not issue a token for a session a before hook loaded and was then revoked", async () => {
		const { client, signInWithTestUser } = await getTestInstance({
			plugins: [
				jwt(),
				{
					id: "revoke-in-before-hook",
					hooks: {
						before: [
							{
								matcher: (ctx) => ctx.path === "/get-session",
								handler: createAuthMiddleware(async (ctx) => {
									const session = await getSessionFromCtx(ctx);
									await ctx.context.internalAdapter.deleteSession(
										session!.session.token,
									);
								}),
							},
						],
					},
				},
			],
		});
		const { headers } = await signInWithTestUser();

		let token: string | null = null;
		const result = await client.getSession({
			fetchOptions: {
				headers,
				onSuccess(context) {
					token = context.response.headers.get("set-auth-jwt");
				},
			},
		});

		expect(result.error).toBeNull();
		expect(result.data).toBeNull();
		expect(token).toBeNull();
	});

	it("does not issue a token when the session is revoked before its refresh", async () => {
		let revokedToken: string | null = null;
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [jwt()],
			session: {
				updateAge: 0,
			},
			databaseHooks: {
				session: {
					update: {
						before: async () => {
							if (!revokedToken) {
								return;
							}
							const ctx = await auth.$context;
							await ctx.internalAdapter.deleteSession(revokedToken);
						},
					},
				},
			},
		});
		const { headers } = await signInWithTestUser();
		const session = await auth.api.getSession({
			headers,
			query: {
				disableRefresh: true,
			},
		});
		revokedToken = session!.session.token;

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers,
			}),
		);

		expect(response.status).toBe(401);
		expect(response.headers.get("set-auth-jwt")).toBeNull();
	});

	it("Client gets a token", async () => {
		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		expect(token.data?.token).toBeDefined();
	});

	it("Get JWKS", async () => {
		// If no JWK exists, this makes sure it gets added.
		// TODO: Replace this with a generate JWKS endpoint once it exists.
		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		expect(token.data?.token).toBeDefined();

		const jwks = await client.jwks();

		expect(jwks.data?.keys).length.above(0);
		expect(jwks.data?.keys[0]!.alg).toBe("EdDSA");
	});

	it("Signed tokens can be validated with the JWKS", async () => {
		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		const jwks = await client.jwks();

		const localJwks = createLocalJWKSet(jwks.data!);
		const decoded = await jwtVerify(token.data?.token!, localJwks);

		expect(decoded).toBeDefined();
	});

	it("should set subject to user id by default", async () => {
		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		const jwks = await client.jwks();

		const localJwks = createLocalJWKSet(jwks.data!);
		const decoded = await jwtVerify(token.data?.token!, localJwks);
		expect(decoded.payload.sub).toBeDefined();
		expect(decoded.payload.sub).toBe(decoded.payload.id);
	});

	const algorithmsToTest: {
		keyPairConfig: JWKOptions;
		skip?: boolean;
		expectedOutcome: {
			ec: string;
			length: number;
			crv?: string | undefined;
			alg: string;
		};
	}[] = [
		{
			keyPairConfig: {
				alg: "EdDSA",
				crv: "Ed25519",
			},
			expectedOutcome: {
				ec: "OKP",
				length: 43,
				crv: "Ed25519",
				alg: "EdDSA",
			},
		},
		{
			keyPairConfig: {
				alg: "ES256",
			},
			expectedOutcome: {
				ec: "EC",
				length: 43,
				crv: "P-256",
				alg: "ES256",
			},
		},
		{
			keyPairConfig: {
				alg: "ES384",
			},
			expectedOutcome: {
				ec: "EC",
				length: 64,
				crv: "P-384",
				alg: "ES384",
			},
		},
		{
			keyPairConfig: {
				alg: "ES512",
			},
			expectedOutcome: {
				ec: "EC",
				length: 88,
				crv: "P-521",
				alg: "ES512",
			},
		},
		{
			keyPairConfig: {
				alg: "PS256",
			},
			expectedOutcome: {
				ec: "RSA",
				length: 342,
				alg: "PS256",
			},
		},
		{
			keyPairConfig: {
				alg: "RS256",
			},
			expectedOutcome: {
				ec: "RSA",
				length: 342,
				alg: "RS256",
			},
		},
		/**
		 * `pub` lengths are the base64url form of the FIPS 204 public key sizes.
		 *
		 * @see https://www.rfc-editor.org/rfc/rfc9964#section-5
		 * @see https://csrc.nist.gov/pubs/fips/204/final
		 */
		{
			keyPairConfig: {
				alg: "ML-DSA-44",
			},
			skip: !mlDsaSupported,
			expectedOutcome: {
				ec: "AKP",
				length: 1750,
				alg: "ML-DSA-44",
			},
		},
		{
			keyPairConfig: {
				alg: "ML-DSA-65",
			},
			skip: !mlDsaSupported,
			expectedOutcome: {
				ec: "AKP",
				length: 2603,
				alg: "ML-DSA-65",
			},
		},
		{
			keyPairConfig: {
				alg: "ML-DSA-87",
			},
			skip: !mlDsaSupported,
			expectedOutcome: {
				ec: "AKP",
				length: 3456,
				alg: "ML-DSA-87",
			},
		},
	];

	for (const algorithm of algorithmsToTest) {
		const expectedOutcome = algorithm.expectedOutcome;
		const test = it.skipIf(algorithm.skip);
		for (const disablePrivateKeyEncryption of [false, true]) {
			const jwtOptions: JwtOptions = {
				jwks: {
					keyPairConfig: {
						...algorithm.keyPairConfig,
					},
					disablePrivateKeyEncryption: disablePrivateKeyEncryption,
				},
			};
			try {
				const { auth, signInWithTestUser } = await getTestInstance({
					plugins: [jwt(jwtOptions)],
					logger: {
						level: "error",
					},
				});

				const alg: string =
					algorithm.keyPairConfig.alg +
					("crv" in algorithm.keyPairConfig
						? `(${algorithm.keyPairConfig.crv})`
						: "");
				const enc: string = disablePrivateKeyEncryption
					? " without private key encryption"
					: "";

				test(`${alg} algorithm${enc} can be used to generate JWKS`, async () => {
					// Unit test (JWS Supported key)
					const { publicWebKey, privateWebKey } =
						await generateExportedKeyPair(jwtOptions);
					for (const key of [publicWebKey, privateWebKey]) {
						expect(key.kty).toBe(expectedOutcome.ec);
						if (key.x) expect(key.x).toHaveLength(expectedOutcome.length);
						if (key.y) expect(key.y).toHaveLength(expectedOutcome.length);
						if (key.n) expect(key.n).toHaveLength(expectedOutcome.length);
						if (key.pub) expect(key.pub).toHaveLength(expectedOutcome.length);
					}

					// Functional test (JWKS)
					const jwks = await auth.api.getJwks();
					expect(jwks.keys.at(0)?.kty).toBe(expectedOutcome.ec);
					if (jwks.keys.at(0)?.crv)
						expect(jwks.keys.at(0)?.crv).toBe(expectedOutcome.crv);
					expect(jwks.keys.at(0)?.alg).toBe(expectedOutcome.alg);
					if (jwks.keys.at(0)?.x)
						expect(jwks.keys.at(0)?.x).toHaveLength(expectedOutcome.length);
					if (jwks.keys.at(0)?.y)
						expect(jwks.keys.at(0)?.y).toHaveLength(expectedOutcome.length);
					if (jwks.keys.at(0)?.n)
						expect(jwks?.keys.at(0)?.n).toHaveLength(expectedOutcome.length);
					if (jwks.keys.at(0)?.pub)
						expect(jwks.keys.at(0)?.pub).toHaveLength(expectedOutcome.length);
				});

				const client = createAuthClient({
					plugins: [jwtClient()],
					baseURL: "http://localhost:3000/api/auth",
					fetchOptions: {
						customFetchImpl: async (url, init) => {
							return auth.handler(new Request(url, init));
						},
					},
				});
				let headers: Headers | undefined = undefined;

				test(`${alg} algorithm${enc}: Client can sign in`, async () => {
					try {
						const { headers: heads } = await signInWithTestUser();
						headers = heads;
						expect(headers).toBeDefined();
					} catch (err) {
						console.error(err);
						expect.unreachable();
					}
				});

				test(`${alg} algorithm${enc}: Client gets a token`, async () => {
					const token = await client.token({
						fetchOptions: {
							headers,
						},
					});

					expect(token.data?.token).toBeDefined();
				});

				test(`${alg} algorithm${enc}: Client gets a token from session`, async () => {
					let token = "";
					await client.getSession({
						fetchOptions: {
							headers,
							onSuccess(context) {
								token = context.response.headers.get("set-auth-jwt") || "";
							},
						},
					});

					expect(token.length).toBeGreaterThan(10);
				});

				test(`${alg} algorithm${enc}: Signed tokens can be validated with the JWKS`, async () => {
					const token = await client.token({
						fetchOptions: {
							headers,
						},
					});

					const jwks = await client.jwks();

					const localJwks = createLocalJWKSet(jwks.data!);
					const decoded = await jwtVerify(token.data?.token!, localJwks);

					expect(decoded).toBeDefined();
				});

				test(`${alg} algorithm${enc}: Should set subject to user id by default`, async () => {
					const token = await client.token({
						fetchOptions: {
							headers,
						},
					});

					const jwks = await client.jwks();

					const localJwks = createLocalJWKSet(jwks.data!);
					const decoded = await jwtVerify(token.data?.token!, localJwks);
					expect(decoded.payload.sub).toBeDefined();
					expect(decoded.payload.sub).toBe(decoded.payload.id);
				});
			} catch (err) {
				console.error(err);
				expect.unreachable();
			}
		}
	}
});

describe.for([
	{
		alg: "EdDSA",
		crv: "Ed25519",
	},
	{
		alg: "ES256",
	},
	{
		alg: "ES384",
	},
	{
		alg: "ES512",
	},
	{
		alg: "PS256",
	},
	{
		alg: "RS256",
	},
] as JWKOptions[])("signJWT - alg: $alg", async (keyPairConfig) => {
	const { auth } = await getTestInstance({
		plugins: [
			jwt({
				jwks: {
					keyPairConfig,
				},
			}),
		],
		logger: {
			level: "error",
		},
	});

	it("should sign a JWT", async () => {
		const jwt = await auth.api.signJWT({
			body: {
				payload: {
					sub: "123",
					exp: 1000,
					iat: 1000,
					iss: "https://example.com",
					aud: "https://example.com",
					custom: "custom",
				},
			},
		});
		expect(jwt?.token).toBeDefined();
	});

	it("should be a valid JWT", async () => {
		const jwt = await auth.api.signJWT({
			body: {
				payload: {
					sub: "123",
					exp: Math.floor(Date.now() / 1000) + 600,
					iat: Math.floor(Date.now() / 1000),
					iss: "https://example.com",
					aud: "https://example.com",
					custom: "custom",
				},
			},
		});
		const jwks = await auth.api.getJwks();
		const localJwks = createLocalJWKSet(jwks);
		const decoded = await jwtVerify(jwt?.token!, localJwks);

		// Verify the kid from the JWT exists in the JWKS
		const kidFromJwt = decoded.protectedHeader.kid;
		const keyExists = jwks.keys.some((key) => key.kid === kidFromJwt);
		expect(keyExists).toBe(true);

		expect(decoded).toMatchObject({
			payload: {
				iss: "https://example.com",
				aud: "https://example.com",
				sub: "123",
				exp: expect.any(Number),
				iat: expect.any(Number),
				custom: "custom",
			},
			protectedHeader: {
				alg: keyPairConfig.alg,
				kid: expect.any(String),
			},
		});
	});

	it("shouldn't let you sign from a client", async () => {
		const client = createAuthClient({
			plugins: [jwtClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});
		const jwt = await client.$fetch("/sign-jwt", {
			method: "POST",
			body: {
				payload: { sub: "123" },
			},
		});
		expect(jwt.error?.status).toBe(404);
	});
});

describe("jwt - remote signing", async () => {
	it("should fail if sign is defined and remoteUrl is not", async () => {
		expect(() =>
			getTestInstance({
				plugins: [
					jwt({
						jwt: {
							sign: () => {
								return "123";
							},
						},
					}),
				],
			}),
		).toThrowError(
			"options.jwks.remoteUrl must be set when using options.jwt.sign",
		);
	});
});

describe("jwt - remote url", async () => {
	it("should require specifying the alg when using remoteUrl", async () => {
		expect(() =>
			getTestInstance({
				plugins: [
					jwt({
						jwks: {
							remoteUrl: "https://example.com/.well-known/jwks.json",
						},
					}),
				],
			}),
		).toThrowError(
			"options.jwks.keyPairConfig.alg must be specified when options.jwks.remoteUrl is used for OpenID metadata",
		);
	});

	it("should accept remoteUrl with alg specified", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/.well-known/jwks.json",
						keyPairConfig: {
							alg: "ES256",
						},
					},
				}),
			],
		});
		expect(auth).toBeDefined();
	});

	it("should disable /jwks endpoint when remoteUrl is configured", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/.well-known/jwks.json",
						keyPairConfig: {
							alg: "ES256",
						},
					},
				}),
			],
		});

		const client = createAuthClient({
			plugins: [jwtClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		const response = await client.$fetch<JSONWebKeySet>("/jwks");
		expect(response.error?.status).toBe(404);
	});

	it("should work with different algorithms when remoteUrl is set", async () => {
		const algorithms = ["ES256", "ES512", "RS256", "PS256", "EdDSA"];

		for (const alg of algorithms) {
			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							remoteUrl: "https://example.com/.well-known/jwks.json",
							keyPairConfig: {
								alg: alg as any,
							},
						},
					}),
				],
			});
			expect(auth).toBeDefined();
		}
	}, 15000);

	it("should still allow token generation when remoteUrl is set", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/.well-known/jwks.json",
						keyPairConfig: {
							alg: "ES256",
						},
					},
				}),
			],
		});

		const { headers } = await signInWithTestUser();

		const client = createAuthClient({
			plugins: [jwtClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		expect(token.data?.token).toBeDefined();
		expect(token.data?.token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/); // JWT format
	});

	it("should work with custom sign function and remoteUrl", async () => {
		const mockSignFunction = (payload: any) => {
			// Mock JWT with test signature
			const header = Buffer.from(
				JSON.stringify({ alg: "ES256", typ: "JWT" }),
			).toString("base64url");
			const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
			const signature = "mock-signature";
			return `${header}.${body}.${signature}`;
		};

		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/.well-known/jwks.json",
						keyPairConfig: {
							alg: "ES256",
						},
					},
					jwt: {
						sign: mockSignFunction,
					},
				}),
			],
		});

		const { headers } = await signInWithTestUser();

		const client = createAuthClient({
			plugins: [jwtClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		const token = await client.token({
			fetchOptions: {
				headers,
			},
		});

		expect(token.data?.token).toBeDefined();
		// Verify it's using our mock sign function
		expect(token.data?.token).toContain("mock-signature");
	});

	it("should validate that remoteUrl is a valid URL format", async () => {
		const invalidUrls = [
			"not-a-url",
			"http://",
			"//example.com",
			"example.com/jwks",
		];

		for (const url of invalidUrls) {
			// While the current implementation doesn't validate URL format,
			// this test documents expected behavior
			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							remoteUrl: url,
							keyPairConfig: {
								alg: "ES256",
							},
						},
					}),
				],
			});
			// Currently passes, but documents that URL validation might be needed
			expect(auth).toBeDefined();
		}
	});

	it("should work with remoteUrl pointing to different paths", async () => {
		const validPaths = [
			"https://example.com/.well-known/jwks.json",
			"https://auth.example.com/jwks",
			"https://api.example.com/v1/keys",
			"https://example.com:8080/jwks.json",
		];

		for (const url of validPaths) {
			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							remoteUrl: url,
							keyPairConfig: {
								alg: "ES256",
							},
						},
					}),
				],
			});
			expect(auth).toBeDefined();
		}
	});

	it("should handle remoteUrl with query parameters", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/jwks?version=1&format=json",
						keyPairConfig: {
							alg: "RS256",
						},
					},
				}),
			],
		});
		expect(auth).toBeDefined();
	});

	it("should not interfere with other JWT endpoints when remoteUrl is set", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						remoteUrl: "https://example.com/.well-known/jwks.json",
						keyPairConfig: {
							alg: "ES256",
						},
					},
				}),
			],
		});

		const { headers } = await signInWithTestUser();

		const client = createAuthClient({
			plugins: [jwtClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		// Test that /token endpoint still works
		const tokenResponse = await client.token({
			fetchOptions: {
				headers,
			},
		});
		expect(tokenResponse.data?.token).toBeDefined();

		// Test that /jwks endpoint returns 404
		const jwksResponse = await client.$fetch("/jwks");
		expect(jwksResponse.error?.status).toBe(404);

		// Test that session endpoint still returns JWT header
		let jwtHeader = "";
		await client.getSession({
			fetchOptions: {
				headers,
				onSuccess(context) {
					jwtHeader = context.response.headers.get("set-auth-jwt") || "";
				},
			},
		});
		expect(jwtHeader).toBeTruthy();
	});
});

describe("jwt - custom adapter", async () => {
	it("should use custom adapter", async () => {
		const storage: Jwk[] = [];
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					adapter: {
						getJwks: async () => {
							return storage;
						},
						createJwk: async (data) => {
							const key = {
								...data,
								id: crypto.randomUUID(),
								createdAt: new Date(),
							};
							storage.push(key);
							return key;
						},
					},
				}),
			],
		});
		const token = await auth.api.signJWT({
			body: {
				payload: {
					sub: "123",
				},
			},
		});
		expect(token?.token).toBeDefined();
		expect(storage.length).toBe(1);
	});
});

describe("jwt - custom jwksPath", async () => {
	it("should use custom jwksPath when specified", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						jwksPath: "/.well-known/jwks.json",
					},
				}),
			],
		});

		const client = createAuthClient({
			plugins: [jwtClient({ jwks: { jwksPath: "/.well-known/jwks.json" } })],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		const jwks = await client.jwks();
		expect(jwks.error).toBeNull();
		expect(jwks.data?.keys).toBeDefined();
		expect(jwks.data?.keys.length).toBeGreaterThan(0);

		// Verify old /jwks endpoint is not found
		const oldJwks = await client.$fetch<JSONWebKeySet>("/jwks");
		expect(oldJwks.error?.status).toBe(404);
	});
});

describe("jwt - JWKS minting inside an active transaction", async () => {
	it("mints the first signing key through the transaction-scoped adapter instead of deadlocking on the connection", async () => {
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "better-auth.secret",
			database: {
				dialect: new NodeSqliteDialect({
					database: new DatabaseSync(":memory:"),
				}),
				type: "sqlite",
				transaction: true,
			},
			emailAndPassword: {
				enabled: true,
			},
			plugins: [jwt()],
		});

		const { runMigrations } = await getMigrations(auth.options);
		await runMigrations();

		const signUpResult = await auth.api.signUpEmail({
			body: {
				email: "transactional-jwks@example.com",
				password: "password123",
				name: "Transactional JWKS User",
			},
			returnHeaders: true,
		});
		const headers = new Headers();
		headers.set("cookie", signUpResult.headers.getSetCookie()[0]!);

		const ctx = await auth.$context;
		const token = await runWithTransaction(ctx.adapter, () =>
			auth.api.getToken({ headers }),
		);

		expect(token.token).toEqual(expect.any(String));
	});
});

describe("toExpJWT", () => {
	const iat = 1000; // base iat for testing

	describe("with number input", () => {
		it("should return the number as-is", () => {
			expect(toExpJWT(3600, iat)).toBe(3600);
			expect(toExpJWT(0, iat)).toBe(0);
			expect(toExpJWT(9999999, iat)).toBe(9999999);
		});
	});

	describe("with Date input", () => {
		it("should convert Date to seconds timestamp", () => {
			const date = new Date("2024-01-01T00:00:00.000Z");
			const expectedSeconds = Math.floor(date.getTime() / 1000);
			expect(toExpJWT(date, iat)).toBe(expectedSeconds);
		});

		it("should floor milliseconds", () => {
			const date = new Date(1704067200500);
			expect(toExpJWT(date, iat)).toBe(1704067200);
		});
	});

	describe("with valid TimeString input", () => {
		it("should parse short format and add to iat", () => {
			expect(toExpJWT("1h", iat)).toBe(iat + 3600);
			expect(toExpJWT("7d", iat)).toBe(iat + 604800);
			expect(toExpJWT("30m", iat)).toBe(iat + 1800);
			expect(toExpJWT("1s", iat)).toBe(iat + 1);
		});

		it("should parse long format and add to iat", () => {
			expect(toExpJWT("1 hour", iat)).toBe(iat + 3600);
			expect(toExpJWT("7 days", iat)).toBe(iat + 604800);
			expect(toExpJWT("30 minutes", iat)).toBe(iat + 1800);
		});

		it("should handle negative values", () => {
			expect(toExpJWT("-1h", iat)).toBe(iat - 3600);
			expect(toExpJWT("1h ago", iat)).toBe(iat - 3600);
		});
	});

	describe("with invalid string input", () => {
		it("should throw TypeError for invalid format", () => {
			expect(() => toExpJWT("invalid" as any, iat)).toThrow(TypeError);
			expect(() => toExpJWT("" as any, iat)).toThrow(TypeError);
			expect(() => toExpJWT("abc123" as any, iat)).toThrow(TypeError);
		});
	});
});

/**
 * Declaration emit previously narrowed `$fetch` from `$fetch<JSONWebKeySet>(...)`,
 * making `jwtClient()` unassignable to `BetterAuthClientPlugin` and collapsing
 * `createAuthClient` option inference when combined with other plugins.
 *
 * @see https://github.com/masumi-network/sokosumi/pull/3403
 */
describe("jwtClient types", () => {
	it("should be assignable to BetterAuthClientPlugin", () => {
		const plugin: BetterAuthClientPlugin = jwtClient();
		const plugins: BetterAuthClientPlugin[] = [jwtClient()];
		expect(plugin.id).toBe("better-auth-client");
		expect(plugins).toHaveLength(1);
	});

	it("should preserve additional user fields when combined with inferAdditionalFields", () => {
		const client = createAuthClient({
			plugins: [
				inferAdditionalFields({
					user: {
						logo: {
							type: "string",
							required: false,
						},
					},
				}),
				jwtClient(),
			],
		});

		type UpdateUserBody = NonNullable<Parameters<typeof client.updateUser>[0]>;

		const body = {
			logo: "https://example.com/logo.png",
		} satisfies UpdateUserBody;
		expect(body.logo).toBe("https://example.com/logo.png");
		expectTypeOf<UpdateUserBody>().toMatchTypeOf<{
			logo?: string | null | undefined;
		}>();
		expectTypeOf(client.jwks).toBeFunction();
	});
});

describe("jwt - signing algorithm comes from the key", async () => {
	const edKey = await generateKeyPair("EdDSA", { extractable: true });
	const rsaKey = await generateKeyPair("RS256", { extractable: true });
	const storage: Jwk[] = [
		{
			id: "ed-key",
			publicKey: JSON.stringify(await exportJWK(edKey.publicKey)),
			privateKey: JSON.stringify(await exportJWK(edKey.privateKey)),
			createdAt: new Date(),
			alg: "EdDSA",
		},
		{
			id: "rsa-key-without-alg",
			publicKey: JSON.stringify(await exportJWK(rsaKey.publicKey)),
			privateKey: JSON.stringify(await exportJWK(rsaKey.privateKey)),
			createdAt: new Date(0),
		},
	];
	const jwtOptions = {
		sessionCookieCache: true,
		jwks: { disablePrivateKeyEncryption: true },
		adapter: { getJwks: async () => storage },
	} satisfies JwtOptions;
	const { auth, client, testUser, cookieSetter } = await getTestInstance({
		session: { cookieCache: { enabled: true, strategy: "jwt" } },
		plugins: [jwt(jwtOptions)],
	});

	it("verifyJWT rejects a token whose header names another algorithm for the key", async () => {
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1" } },
		});
		const relabeled = await new SignJWT(decodeJwt(token))
			.setProtectedHeader({ alg: "Ed25519", kid: "ed-key" })
			.sign(edKey.privateKey);

		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "u1" } });
		await expect(
			auth.api.verifyJWT({ body: { token: relabeled } }),
		).resolves.toEqual({ payload: null });
	});

	it("does not take the cookie-cache algorithm from the token header", async () => {
		const headers = new Headers();
		await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		const token = parseCookies(headers.get("cookie") || "").get(
			"better-auth.session_data",
		);
		if (!token) {
			throw new Error("Cookie-cache JWT not found");
		}
		const headerSigned = await new SignJWT(decodeJwt(token))
			.setProtectedHeader({
				alg: "RS256",
				kid: "rsa-key-without-alg",
				typ: SESSION_COOKIE_JWT_TYPE,
			})
			.sign(rsaKey.privateKey);
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		const signer = createCookieCacheSigner(jwtOptions);

		await expect(signer.verify(ctx, token)).resolves.not.toBeNull();
		await expect(signer.verify(ctx, headerSigned)).resolves.toBeNull();
	});
});

describe("jwt - JWKS output", async () => {
	it("publishes RSA keys without the configured crv", async () => {
		const options = {
			jwks: {
				keyPairConfig: { alg: "EdDSA", crv: "Ed25519" },
				keyPairConfigs: [{ alg: "RS256" }],
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(options)],
		});
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		await auth.api.signJWT({ body: { payload: { sub: "u1" } } });
		await signJWT(ctx, {
			options,
			payload: { sub: "u1" },
			signingAlgorithm: "RS256",
		});

		const jwks = await auth.api.getJwks();
		const rsaKey = jwks.keys.find((key) => key.kty === "RSA");
		expect(rsaKey).toMatchObject({ alg: "RS256" });
		expect(rsaKey).not.toHaveProperty("crv");
		expect(jwks.keys.find((key) => key.kty === "OKP")).toMatchObject({
			alg: "EdDSA",
			crv: "Ed25519",
		});
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc9964#section-3
 */
describe.skipIf(!mlDsaSupported)("jwt - ML-DSA keys", () => {
	it("publishes an ML-DSA key with only alg, kid, kty, and pub", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt({ jwks: { keyPairConfig: { alg: "ML-DSA-65" } } })],
		});

		const { keys } = await auth.api.getJwks();

		expect(keys).toHaveLength(1);
		expect(Object.keys(keys[0] ?? {}).sort()).toEqual([
			"alg",
			"kid",
			"kty",
			"pub",
		]);
		expect(keys[0]).toMatchObject({ alg: "ML-DSA-65", kty: "AKP" });
	});
});

/**
 * @see https://w3c.github.io/webcrypto/#algorithm-normalization-normalize-an-algorithm
 */
describe.runIf(!mlDsaSupported)("jwt - runtimes without ML-DSA", () => {
	it("surfaces the runtime's NotSupportedError", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt({ jwks: { keyPairConfig: { alg: "ML-DSA-65" } } })],
		});

		await expect(auth.api.getJwks()).rejects.toMatchObject({
			name: "NotSupportedError",
		});
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc8725.html#section-3.9
 */
describe("jwt - unresolved issuer and audience", async () => {
	const warn = vi.fn();
	const { auth } = await getTestInstance({
		baseURL: undefined,
		logger: {
			log: (level, message) => {
				if (level === "warn") warn(message);
			},
		},
		plugins: [jwt()],
	});

	beforeEach(() => {
		warn.mockClear();
	});

	it("warns when it signs a token without an issuer or audience", async () => {
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1" } },
		});

		expect(decodeJwt(token)).toMatchObject({ iss: "", aud: "" });
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("signed a JWT without an issuer or audience"),
		);
		await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
			payload: null,
		});
	});

	it("rejects a token when it has no issuer or audience to check", async () => {
		const { token } = await auth.api.signJWT({
			body: {
				payload: { sub: "u1", iss: "https://other.example", aud: "other" },
			},
		});

		await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
			payload: null,
		});
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				"JWT verification requires both an issuer and an audience",
			),
		);
	});

	it("checks the verification settings before loading keys", async () => {
		const getJwks = vi.fn(async () => []);
		const { auth: verifier } = await getTestInstance({
			baseURL: undefined,
			plugins: [jwt({ adapter: { getJwks } })],
		});
		const { token } = await auth.api.signJWT({
			body: {
				payload: { sub: "u1", iss: "https://issuer.example", aud: "api" },
			},
		});

		await expect(verifier.api.verifyJWT({ body: { token } })).resolves.toEqual({
			payload: null,
		});
		expect(getJwks).not.toHaveBeenCalled();
	});

	it("rejects a token when only the issuer is given", async () => {
		const issuer = "https://issuer.example";
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1", iss: issuer, aud: "other" } },
		});

		await expect(
			auth.api.verifyJWT({ body: { token, issuer } }),
		).resolves.toEqual({ payload: null });
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(
				"JWT verification requires both an issuer and an audience",
			),
		);
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc8725.html#section-3.9
 */
describe("jwt - issuer and audience without a static base URL", async () => {
	it("rejects a token when only the audience is configured", async () => {
		const { auth } = await getTestInstance({
			baseURL: undefined,
			plugins: [jwt({ jwt: { audience: "backend" } })],
		});
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1", iss: "https://issuer.example" } },
		});
		await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
			payload: null,
		});
	});

	it("verifies a token against the configured issuer and audience", async () => {
		const issuer = "https://issuer.example";
		const audience = "https://api.example";
		const { auth } = await getTestInstance({
			baseURL: undefined,
			plugins: [jwt({ jwt: { issuer, audience } })],
		});
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1" } },
		});
		const { token: otherAudience } = await auth.api.signJWT({
			body: { payload: { sub: "u1", aud: "https://other.example" } },
		});

		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({
			payload: { sub: "u1", iss: issuer, aud: audience },
		});
		await expect(
			auth.api.verifyJWT({ body: { token: otherAudience } }),
		).resolves.toEqual({ payload: null });
	});

	it("verifies a token against the base URL resolved for the request", async () => {
		const { auth } = await getTestInstance({
			baseURL: { allowedHosts: ["app.example.com"], protocol: "https" },
			plugins: [jwt()],
		});
		const headers = new Headers({ host: "app.example.com" });
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1" } },
			headers,
		});

		await expect(auth.api.verifyJWT({ body: { token } })).rejects.toMatchObject(
			{
				status: "INTERNAL_SERVER_ERROR",
				body: {
					message: expect.stringContaining(
						"Dynamic baseURL could not be resolved",
					),
				},
			},
		);
		await expect(
			auth.api.verifyJWT({ body: { token }, headers }),
		).resolves.toMatchObject({
			payload: {
				sub: "u1",
				iss: "https://app.example.com",
				aud: "https://app.example.com",
			},
		});
	});

	it("uses the dynamic base URL fallback for calls without headers", async () => {
		const fallback = "https://app.example.com";
		const { auth } = await getTestInstance({
			baseURL: { allowedHosts: ["app.example.com"], fallback },
			plugins: [jwt()],
		});
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "u1" } },
		});

		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({
			payload: { sub: "u1", iss: fallback, aud: fallback },
		});
	});
});
