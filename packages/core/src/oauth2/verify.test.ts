import { APIError } from "better-call";
import type { JWK } from "jose";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { logger } from "../env";
import {
	createInsufficientScopeError,
	defaultJwksCache,
	isInsufficientScopeError,
	verifyAccessTokenRequest,
	verifyBearerToken,
} from "./verify";

const issuer = "https://auth.example.com";
const audience = "https://api.example.com/v1";
const jwksUrl = `${issuer}/jwks`;

const mockedFetch = vi.fn() as unknown as typeof fetch &
	ReturnType<typeof vi.fn>;

let keyCounter = 0;

describe("verifyBearerToken", () => {
	const originalFetch = globalThis.fetch;

	beforeAll(() => {
		globalThis.fetch = mockedFetch;
	});

	afterEach(() => {
		mockedFetch.mockReset();
		vi.useRealTimers();
		// Tests reuse one JWKS URL with new keys; a cached set would put later
		// tests' kids inside the refetch cooldown.
		defaultJwksCache.clear();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		globalThis.fetch = originalFetch;
	});

	async function createTestJWKS(kid = `verify-access-token-${++keyCounter}`) {
		const { publicKey, privateKey } = await generateKeyPair("RS256", {
			extractable: true,
		});
		const publicJWK = await exportJWK(publicKey);
		publicJWK.kid = kid;
		publicJWK.alg = "RS256";
		return { publicJWK, privateKey, kid };
	}

	async function createSignedToken(
		privateKey: CryptoKey,
		kid: string | undefined,
		payload: Record<string, unknown> = {},
		expirationTime: string | number | Date = "1h",
	) {
		const protectedHeader = kid ? { alg: "RS256", kid } : { alg: "RS256" };

		return await new SignJWT({
			sub: "user-123",
			iss: issuer,
			aud: audience,
			...payload,
		})
			.setProtectedHeader(protectedHeader)
			.setIssuedAt()
			.setExpirationTime(expirationTime)
			.sign(privateKey);
	}

	function mockJWKSResponse(...publicJWKs: JWK[]) {
		mockJSONResponse({ keys: publicJWKs });
	}

	function mockJSONResponse(body: unknown) {
		mockedFetch.mockResolvedValueOnce(
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	}

	function jwksResponse(...publicJWKs: JWK[]) {
		return new Response(JSON.stringify({ keys: publicJWKs }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}

	function requestUrl(input: unknown): string {
		if (typeof input === "string") return input;
		if (input instanceof Request) return input.url;
		return String((input as { url?: unknown } | null)?.url ?? input);
	}

	async function expectUnauthorized(
		promise: Promise<unknown>,
		message = "invalid access token",
	) {
		try {
			await promise;
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(APIError);
			expect(error).toMatchObject({
				status: "UNAUTHORIZED",
				statusCode: 401,
				message,
				body: {
					message,
					error: "invalid_token",
					error_description: message,
				},
			});
		}
	}

	it("should report every missing scope in one insufficient_scope failure", async () => {
		// RFC 6750 §3.1: one scope per challenge would cost the user a browser
		// round-trip for each missing scope.
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid, {
			scope: "files:read",
		});
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files:read", "files:write", "files:delete"],
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: {
				error: "insufficient_scope",
				scope: "files:write files:delete",
			},
		});
	});

	it("should recognize only typed insufficient-scope API errors", () => {
		const error = createInsufficientScopeError(["files:write"]);

		expect(isInsufficientScopeError(error)).toBe(true);
		expect(
			isInsufficientScopeError(
				new APIError("FORBIDDEN", {
					error: "insufficient_scope",
					scope: "files:write",
				}),
			),
		).toBe(false);
		expect(
			isInsufficientScopeError(
				new APIError("FORBIDDEN", {
					error: "insufficient_scope",
					scope: 'files:write"',
				}),
			),
		).toBe(false);
		expect(isInsufficientScopeError(new Error("insufficient_scope"))).toBe(
			false,
		);
	});

	it.each(["", 'bad "quote"', "bad\\slash", "bad\r\ncontrol", "café"])(
		"should reject an invalid insufficient-scope error_description at construction: %s",
		(description) => {
			expect(() =>
				createInsufficientScopeError(["files:write"], description),
			).toThrow(new TypeError("invalid error_description"));
		},
	);

	it.each([42, null])(
		"should reject a non-string insufficient-scope error_description at construction: %j",
		(description) => {
			expect(() =>
				Reflect.apply(createInsufficientScopeError, undefined, [
					["files:write"],
					description,
				]),
			).toThrow(new TypeError("invalid error_description"));
		},
	);

	it("should accept every error_description boundary character", () => {
		const description = " !#[]~";
		const error = createInsufficientScopeError(["files:write"], description);

		expect(isInsufficientScopeError(error)).toBe(true);
		expect(error.body).toMatchObject({
			message: description,
			error_description: description,
		});
	});

	it("should construct a valid default insufficient-scope description", () => {
		const error = createInsufficientScopeError(["files:write"]);

		expect(isInsufficientScopeError(error)).toBe(true);
		expect(error.body).toMatchObject({
			error_description: "access token is missing required scope: files:write",
		});
	});

	it("should reject invalid required scopes before bearer token verification", async () => {
		await expect(
			verifyBearerToken("not-a-jwt", {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files:read invalid"],
				remoteVerify: {
					introspectUrl: `${issuer}/introspect`,
					clientId: "resource-server",
					clientSecret: "secret",
				},
			}),
		).rejects.toThrow("invalid required scope");
		expect(mockedFetch).not.toHaveBeenCalled();
	});

	it("should reject invalid required scopes before request credentials", async () => {
		await expect(
			verifyAccessTokenRequest(
				{
					authorizationHeader: undefined,
					method: "GET",
					url: audience,
				},
				{
					jwksUrl,
					verifyOptions: { issuer, audience },
					requiredScopes: ["files:read invalid"],
				},
			),
		).rejects.toThrow("invalid required scope");
		expect(mockedFetch).not.toHaveBeenCalled();
	});

	it.each([null, [], { read: true }, 42])(
		"should reject a malformed scope claim as an invalid token: %j",
		async (scope) => {
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid, { scope });
			mockJWKSResponse(publicJWK);

			await expect(
				verifyBearerToken(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toMatchObject({
				status: "UNAUTHORIZED",
				body: { error: "invalid_token" },
			});
		},
	);

	it("should treat an absent scope claim as an empty granted-scope set", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files:read"],
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: { scope: "files:read" },
		});
	});

	it("should deduplicate granted scopes before invoking a custom matcher", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid, {
			scope: "files:read files:read files:write",
		});
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files"],
				isScopeSatisfied(requiredScope, grantedScopes) {
					return (
						grantedScopes.size === 2 &&
						[...grantedScopes].some((scope) =>
							scope.startsWith(`${requiredScope}:`),
						)
					);
				},
			}),
		).resolves.toMatchObject({ sub: "user-123" });
	});

	it("should use exact scope membership by default", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid, {
			scope: "files:read",
		});
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files"],
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: { scope: "files" },
		});
	});

	it("should reject invalid configured scope tokens", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid, {
			scope: "files:read",
		});
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				requiredScopes: ["files:read\r\nX-Test: injected"],
			}),
		).rejects.toThrow("invalid required scope");
	});

	it("should translate jose claim validation failures to unauthorized API errors", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid, {
			aud: "https://api.example.com/other",
		});
		mockJWKSResponse(publicJWK);

		await expectUnauthorized(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9654
	 */
	it("should translate jose signature verification failures to unauthorized API errors", async () => {
		const signingKey = await createTestJWKS();
		const verificationKey = await createTestJWKS();
		const token = await createSignedToken(
			signingKey.privateKey,
			signingKey.kid,
		);
		const publicJWKWithMatchingKid: JWK = {
			...verificationKey.publicJWK,
			kid: signingKey.kid,
		};
		mockJWKSResponse(publicJWKWithMatchingKid);

		await expectUnauthorized(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9654
	 */
	it("should translate jose no matching key failures to unauthorized API errors", async () => {
		const signingKey = await createTestJWKS();
		const unrelatedKey = await createTestJWKS();
		const token = await createSignedToken(
			signingKey.privateKey,
			signingKey.kid,
		);
		mockJWKSResponse(unrelatedKey.publicJWK);

		await expectUnauthorized(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9654
	 */
	it("should verify a JWS without kid using the fetched JWKS", async () => {
		const { publicJWK, privateKey } = await createTestJWKS();
		const token = await createSignedToken(privateKey, undefined);
		mockJWKSResponse(publicJWK);

		await expect(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });
		expect(mockedFetch).toHaveBeenCalledTimes(1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9654
	 */
	it("should keep expired token failures as expired unauthorized API errors", async () => {
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(
			privateKey,
			kid,
			{},
			Math.floor(Date.now() / 1000) - 60,
		);
		mockJWKSResponse(publicJWK);

		await expectUnauthorized(
			verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}),
			"token expired",
		);
	});

	it("should not verify a token against a JWKS cached for a different issuer with a colliding kid", async () => {
		vi.resetModules();
		const { verifyBearerToken: verify } = await import("./verify");

		const sharedKid = "shared-kid";
		const keyA = await createTestJWKS(sharedKid);
		const keyB = await createTestJWKS(sharedKid);

		const issuerA = "https://issuer-a.example.com";
		const audienceA = "https://issuer-a.example.com/api";
		const jwksUrlA = `${issuerA}/jwks`;
		const issuerB = "https://issuer-b.example.com";
		const jwksUrlB = `${issuerB}/jwks`;

		mockedFetch.mockImplementation((input: unknown) => {
			const url = requestUrl(input);
			return Promise.resolve(
				url.includes("issuer-b")
					? jwksResponse(keyB.publicJWK)
					: jwksResponse(keyA.publicJWK),
			);
		});

		// 1. Source B's JWKS gets cached by verifying a token signed with B's key
		//    against B's own source.
		const tokenForB = await createSignedToken(keyB.privateKey, sharedKid, {
			iss: issuerB,
			aud: issuerB,
		});
		await expect(
			verify(tokenForB, {
				jwksUrl: jwksUrlB,
				verifyOptions: { issuer: issuerB, audience: issuerB },
			}),
		).resolves.toMatchObject({ iss: issuerB });

		// 2. A token signed with B's key but carrying source A's issuer/audience
		//    and the same colliding kid.
		const tokenWithAClaims = await createSignedToken(
			keyB.privateKey,
			sharedKid,
			{ iss: issuerA, aud: audienceA },
		);

		// Verifying it against source A must fetch A's own key and reject it,
		// rather than reusing the key set cached for source B.
		await expectUnauthorized(
			verify(tokenWithAClaims, {
				jwksUrl: jwksUrlA,
				verifyOptions: { issuer: issuerA, audience: audienceA },
			}),
		);

		mockedFetch.mockReset();
		vi.resetModules();
	});

	it("should refetch a rotated key set once the cache TTL has elapsed", async () => {
		vi.resetModules();
		const { verifyBearerToken: verify } = await import("./verify");

		const rotatingKid = "rotating-kid";
		const oldKey = await createTestJWKS(rotatingKid);
		const newKey = await createTestJWKS(rotatingKid);
		const rotateIssuer = "https://rotate.example.com";
		const rotateJwksUrl = `${rotateIssuer}/jwks`;

		let currentKey = oldKey.publicJWK;
		mockedFetch.mockImplementation(() =>
			Promise.resolve(jwksResponse(currentKey)),
		);

		const oldToken = await createSignedToken(oldKey.privateKey, rotatingKid, {
			iss: rotateIssuer,
			aud: rotateIssuer,
		});
		await expect(
			verify(oldToken, {
				jwksUrl: rotateJwksUrl,
				verifyOptions: { issuer: rotateIssuer, audience: rotateIssuer },
			}),
		).resolves.toMatchObject({ iss: rotateIssuer });

		// The source rotates its key while keeping the same kid. A token signed
		// with the rotated-out key must stop verifying once the cache expires.
		currentKey = newKey.publicJWK;
		const staleToken = await createSignedToken(oldKey.privateKey, rotatingKid, {
			iss: rotateIssuer,
			aud: rotateIssuer,
		});

		vi.useFakeTimers();
		try {
			vi.setSystemTime(Date.now() + 6 * 60 * 1000);
			await expectUnauthorized(
				verify(staleToken, {
					jwksUrl: rotateJwksUrl,
					verifyOptions: { issuer: rotateIssuer, audience: rotateIssuer },
				}),
			);
		} finally {
			vi.useRealTimers();
		}

		mockedFetch.mockReset();
		vi.resetModules();
	});

	it("should not retain function jwks sources in the cache", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify, defaultJwksCache } = await import(
			"./verify"
		);
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);

		// A fresh closure per call, like per-request callers do.
		for (let i = 0; i < 3; i++) {
			await expect(
				verify(token, {
					jwksFetch: async () => ({ keys: [publicJWK] }),
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });
		}

		expect(defaultJwksCache.size).toBe(0);
		vi.resetModules();
	});

	it("should invoke a function jwks source on every verification", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		const jwksFetch = vi.fn(async () => ({ keys: [publicJWK] }));

		await expect(
			verify(token, { jwksFetch, verifyOptions: { issuer, audience } }),
		).resolves.toMatchObject({ sub: "user-123" });
		await expect(
			verify(token, { jwksFetch, verifyOptions: { issuer, audience } }),
		).resolves.toMatchObject({ sub: "user-123" });

		expect(jwksFetch).toHaveBeenCalledTimes(2);
		vi.resetModules();
	});

	it("should sanitize TypeErrors from a function jwks source", async () => {
		vi.resetModules();
		const { logger } = await import("../env");
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		const providerError = new TypeError(
			"fetch failed for https://internal.example/private-jwks",
		);
		const loggerError = vi.spyOn(logger, "error").mockImplementation(() => {});
		const jwksFetch = vi.fn(async () => {
			throw providerError;
		});

		const error = await verify(token, {
			jwksFetch,
			verifyOptions: { issuer, audience },
		}).then(
			() => undefined,
			(thrown: unknown) => thrown,
		);

		expect(jwksFetch).toHaveBeenCalledOnce();
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ message: "JWKS fetch failed" });
		expect(error).not.toHaveProperty("cause");
		expect(loggerError).toHaveBeenCalledWith(
			"JWKS fetch failed:",
			providerError,
		);
		expect(mockedFetch).not.toHaveBeenCalled();
		vi.resetModules();
	});

	it("should preserve non-TypeError failures from a function jwks source", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		const providerError = new Error("custom JWKS provider failed");
		const jwksFetch = vi.fn(async () => {
			throw providerError;
		});

		await expect(
			verify(token, {
				jwksFetch,
				verifyOptions: { issuer, audience },
			}),
		).rejects.toBe(providerError);
		expect(jwksFetch).toHaveBeenCalledOnce();
		vi.resetModules();
	});

	it("should fetch a function jwks source once across verifications sharing a jwksCacheKey", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		const jwksCacheKey = {};
		let fetchCount = 0;

		// A fresh closure per call, like per-request callers do.
		for (let i = 0; i < 3; i++) {
			await expect(
				verify(token, {
					jwksFetch: async () => {
						fetchCount++;
						return { keys: [publicJWK] };
					},
					jwksCacheKey,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });
		}

		expect(fetchCount).toBe(1);
		vi.resetModules();
	});

	it("should isolate cached function jwks sources by jwksCacheKey object", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const sourceA = await createTestJWKS();
		const sourceB = await createTestJWKS();
		const tokenA = await createSignedToken(sourceA.privateKey, sourceA.kid);
		const tokenB = await createSignedToken(sourceB.privateKey, sourceB.kid);
		const cacheKeyA = {};
		const cacheKeyB = {};
		const fetchA = vi.fn(async () => ({ keys: [sourceA.publicJWK] }));
		const fetchB = vi.fn(async () => ({ keys: [sourceB.publicJWK] }));

		await expect(
			verify(tokenA, {
				jwksFetch: fetchA,
				jwksCacheKey: cacheKeyA,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });
		await expect(
			verify(tokenB, {
				jwksFetch: fetchB,
				jwksCacheKey: cacheKeyB,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });
		// Source B's fetch must not have evicted source A's entry.
		await expect(
			verify(tokenA, {
				jwksFetch: fetchA,
				jwksCacheKey: cacheKeyA,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		expect(fetchA).toHaveBeenCalledTimes(1);
		expect(fetchB).toHaveBeenCalledTimes(1);
		vi.resetModules();
	});

	it("should refetch a function jwks source when the token kid is missing from the cached set after cooldown", async () => {
		vi.resetModules();
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const oldKey = await createTestJWKS();
		const newKey = await createTestJWKS();
		const jwksCacheKey = {};
		let currentKeys = [oldKey.publicJWK];
		const jwksFetch = vi.fn(async () => ({ keys: currentKeys }));

		const oldToken = await createSignedToken(oldKey.privateKey, oldKey.kid);
		await expect(
			verify(oldToken, {
				jwksFetch,
				jwksCacheKey,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		// A newly rotated-in kid is absent from the cached set and refetches once
		// the cooldown from the initial fetch has elapsed.
		currentKeys = [oldKey.publicJWK, newKey.publicJWK];
		const newToken = await createSignedToken(newKey.privateKey, newKey.kid);
		vi.setSystemTime(Date.now() + 30 * 1000);
		await expect(
			verify(newToken, {
				jwksFetch,
				jwksCacheKey,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		expect(jwksFetch).toHaveBeenCalledTimes(2);
		vi.resetModules();
	});

	it("should refetch a cached jwks source when a no-kid token fails against the cached set after cooldown", async () => {
		vi.resetModules();
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const oldKey = await createTestJWKS();
		const newKey = await createTestJWKS();
		let currentKey = oldKey.publicJWK;
		mockedFetch.mockImplementation(() =>
			Promise.resolve(jwksResponse(currentKey)),
		);

		const oldToken = await createSignedToken(oldKey.privateKey, undefined);
		await expect(
			verify(oldToken, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		currentKey = newKey.publicJWK;
		const newToken = await createSignedToken(newKey.privateKey, undefined);
		vi.setSystemTime(Date.now() + 30 * 1000);
		await expect(
			verify(newToken, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		expect(mockedFetch).toHaveBeenCalledTimes(2);
		mockedFetch.mockReset();
		vi.resetModules();
	});

	it("should not repeatedly refetch a fresh jwks source for invalid no-kid tokens", async () => {
		vi.resetModules();
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const validKey = await createTestJWKS();
		const invalidKey = await createTestJWKS();
		mockedFetch.mockImplementation(() =>
			Promise.resolve(jwksResponse(validKey.publicJWK)),
		);

		const validToken = await createSignedToken(validKey.privateKey, undefined);
		await expect(
			verify(validToken, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		vi.setSystemTime(Date.now() + 30 * 1000);
		const invalidToken = await createSignedToken(
			invalidKey.privateKey,
			undefined,
		);
		await expect(
			verify(invalidToken, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).rejects.toThrow();
		await expect(
			verify(invalidToken, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).rejects.toThrow();

		expect(mockedFetch).toHaveBeenCalledTimes(2);
		mockedFetch.mockReset();
		vi.resetModules();
	});

	describe.each(["url", "function"] as const)(
		"refetching a cached %s key set for an unknown kid",
		(sourceType) => {
			async function setUpSource() {
				vi.resetModules();
				vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
				const { verifyJwsAccessToken } = await import("./verify");
				const signingKey = await createTestJWKS();
				let keys = [signingKey.publicJWK];
				let fetches = 0;
				mockedFetch.mockImplementation(() => {
					fetches++;
					return Promise.resolve(jwksResponse(...keys));
				});
				const jwksCacheKey = {};
				const verify = (token: string) =>
					verifyJwsAccessToken(token, {
						// A fresh closure per call, like per-request callers do.
						...(sourceType === "url"
							? { jwksFetch: jwksUrl }
							: {
									jwksFetch: async () => {
										fetches++;
										return { keys };
									},
									jwksCacheKey,
								}),
						verifyOptions: { issuer, audience },
					});
				await expect(
					verify(
						await createSignedToken(signingKey.privateKey, signingKey.kid),
					),
				).resolves.toMatchObject({ sub: "user-123" });
				return {
					verify,
					// The source replaces its key; a set with two RS256 keys has no
					// single match for a token without kid.
					rotate: (jwk: JWK) => {
						keys = [jwk];
					},
					fetches: () => fetches,
				};
			}

			it("should refetch at most once per cooldown for tokens with made-up kids", async () => {
				const source = await setUpSource();
				const forger = await createTestJWKS();

				vi.setSystemTime(Date.now() + 30 * 1000);
				for (let i = 0; i < 10; i++) {
					const token = await createSignedToken(
						forger.privateKey,
						`made-up-${i}`,
					);
					await expect(source.verify(token)).rejects.toMatchObject({
						code: "ERR_JWKS_NO_MATCHING_KEY",
					});
				}

				// One fetch fills the cache, one refetch serves the first unknown kid after cooldown.
				expect(source.fetches()).toBe(2);
			});

			it("should verify a newly published kid once the cooldown passes, before the TTL", async () => {
				const source = await setUpSource();
				const forger = await createTestJWKS();
				vi.setSystemTime(Date.now() + 30 * 1000);
				await expect(
					source.verify(await createSignedToken(forger.privateKey, "made-up")),
				).rejects.toThrow();

				const rotated = await createTestJWKS();
				source.rotate(rotated.publicJWK);
				const token = await createSignedToken(rotated.privateKey, rotated.kid);
				await expect(source.verify(token)).rejects.toMatchObject({
					code: "ERR_JWKS_NO_MATCHING_KEY",
				});

				vi.setSystemTime(Date.now() + 30 * 1000);
				await expect(source.verify(token)).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(source.fetches()).toBe(3);
			});

			it("should reserve cooldown before I/O across concurrent unknown-kid tokens", async () => {
				const source = await setUpSource();
				const rotated = await createTestJWKS();
				source.rotate(rotated.publicJWK);
				const token = await createSignedToken(rotated.privateKey, rotated.kid);

				vi.setSystemTime(Date.now() + 30 * 1000);
				const results = await Promise.allSettled(
					Array.from({ length: 5 }, () => source.verify(token)),
				);

				expect(results.some((r) => r.status === "fulfilled")).toBe(true);
				expect(source.fetches()).toBe(2);
			});

			it("should retry a token without kid against a set another request refetched meanwhile", async () => {
				const source = await setUpSource();
				const rotated = await createTestJWKS();
				source.rotate(rotated.publicJWK);
				const tokenWithoutKid = await createSignedToken(
					rotated.privateKey,
					undefined,
				);
				const tokenWithKid = await createSignedToken(
					rotated.privateKey,
					rotated.kid,
				);

				// The first verification reads the cached set before the second
				// refetches it, then fails against that older set and retries against
				// the newly published set without an extra fetch.
				vi.setSystemTime(Date.now() + 30 * 1000);
				const withoutKid = source.verify(tokenWithoutKid);
				await expect(source.verify(tokenWithKid)).resolves.toMatchObject({
					sub: "user-123",
				});
				await expect(withoutKid).resolves.toMatchObject({ sub: "user-123" });
				expect(source.fetches()).toBe(2);
			});
		},
	);

	it.each(["cached", "uncached"] as const)(
		"should time out a key set fetch that never settles (%s source)",
		async (cache) => {
			vi.resetModules();
			const { verifyJwsAccessToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			// Cloudflare Workers cancels a request's I/O when the request ends, so a
			// fetch another request started may never settle.
			const jwksFetch = vi
				.fn<() => Promise<{ keys: JWK[] }>>()
				.mockReturnValueOnce(new Promise(() => {}))
				.mockResolvedValue({ keys: [publicJWK] });
			const options = {
				jwksFetch,
				...(cache === "cached" ? { jwksCacheKey: {} } : {}),
				verifyOptions: { issuer, audience },
			};

			vi.useFakeTimers();
			const hung = expect(verify(token, options)).rejects.toMatchObject({
				code: "ERR_JWKS_TIMEOUT",
			});
			await vi.advanceTimersByTimeAsync(5_000);
			await hung;

			await expect(verify(token, options)).resolves.toMatchObject({
				sub: "user-123",
			});
			expect(jwksFetch).toHaveBeenCalledTimes(2);
		},
	);

	it("should not let a hung fetch on a cold cache block another request", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		const jwksFetch = vi
			.fn<() => Promise<{ keys: JWK[] }>>()
			.mockReturnValueOnce(new Promise(() => {}))
			.mockResolvedValueOnce({ keys: [publicJWK] });
		const options = {
			jwksFetch,
			jwksCacheKey: {},
			verifyOptions: { issuer, audience },
		};

		vi.useFakeTimers();
		const hung = verify(token, options);
		void hung.catch(() => {});
		await vi.advanceTimersByTimeAsync(0);

		await expect(verify(token, options)).resolves.toMatchObject({
			sub: "user-123",
		});
		expect(jwksFetch).toHaveBeenCalledTimes(2);

		const hungExpect = expect(hung).rejects.toMatchObject({
			code: "ERR_JWKS_TIMEOUT",
		});
		await vi.advanceTimersByTimeAsync(5_000);
		await hungExpect;
	});

	it("should publish overlapping fetches in fetch-start order", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const older = await createTestJWKS("older");
		const newer = await createTestJWKS("newer");
		const olderFetch = Promise.withResolvers<{ keys: JWK[] }>();
		const newerFetch = Promise.withResolvers<{ keys: JWK[] }>();
		const options = {
			jwksFetch: vi
				.fn<() => Promise<{ keys: JWK[] }>>()
				.mockReturnValueOnce(olderFetch.promise)
				.mockReturnValueOnce(newerFetch.promise),
			jwksCacheKey: {},
			verifyOptions: { issuer, audience },
		};
		const olderToken = await createSignedToken(older.privateKey, older.kid);
		const newerToken = await createSignedToken(newer.privateKey, newer.kid);

		const olderReq = verify(olderToken, options);
		void olderReq.catch(() => {});
		const newerReq = verify(newerToken, options);
		void newerReq.catch(() => {});

		newerFetch.resolve({ keys: [newer.publicJWK] });
		await expect(newerReq).resolves.toMatchObject({ sub: "user-123" });

		olderFetch.resolve({ keys: [older.publicJWK] });
		await olderReq.catch(() => {});

		// Cache must keep the newer set rather than letting the older fetch overwrite it.
		await expect(verify(newerToken, options)).resolves.toMatchObject({
			sub: "user-123",
		});
		await expect(verify(olderToken, options)).rejects.toMatchObject({
			code: "ERR_JWKS_NO_MATCHING_KEY",
		});
	});

	it("should isolate caller-owned jwksCache instances", async () => {
		vi.resetModules();
		const { verifyBearerTokenWithCache } = await import("./verify");
		const { createJwksCache } = await import("./jwks");
		const keyA = await createTestJWKS("cache-a");
		const keyB = await createTestJWKS("cache-b");
		const tokenA = await createSignedToken(keyA.privateKey, keyA.kid);
		const tokenB = await createSignedToken(keyB.privateKey, keyB.kid);
		mockedFetch
			.mockResolvedValueOnce(jwksResponse(keyA.publicJWK))
			.mockResolvedValueOnce(jwksResponse(keyB.publicJWK));
		const cacheA = createJwksCache();
		const cacheB = createJwksCache();

		await expect(
			verifyBearerTokenWithCache(
				tokenA,
				{
					jwksUrl,
					verifyOptions: { issuer, audience },
				},
				cacheA,
			),
		).resolves.toMatchObject({ sub: "user-123" });
		await expect(
			verifyBearerTokenWithCache(
				tokenB,
				{
					jwksUrl,
					verifyOptions: { issuer, audience },
				},
				cacheB,
			),
		).resolves.toMatchObject({ sub: "user-123" });
		expect(mockedFetch).toHaveBeenCalledTimes(2);
		vi.resetModules();
	});

	it("should cache a string jwks source across verifications within the TTL", async () => {
		vi.resetModules();
		const { verifyJwsAccessToken: verify } = await import("./verify");
		const { publicJWK, privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		mockedFetch.mockImplementation(() =>
			Promise.resolve(jwksResponse(publicJWK)),
		);

		await expect(
			verify(token, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });
		await expect(
			verify(token, {
				jwksFetch: jwksUrl,
				verifyOptions: { issuer, audience },
			}),
		).resolves.toMatchObject({ sub: "user-123" });

		expect(mockedFetch).toHaveBeenCalledTimes(1);
		mockedFetch.mockReset();
		vi.resetModules();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12242
	 * @see https://www.rfc-editor.org/rfc/rfc5861#section-4
	 */
	describe("expired JWKS cache fallback (stale-if-error)", () => {
		it("should verify with expired cached set when refetch fails within max-stale window", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			// Initial fetch populates the cache
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time past the 5-minute TTL, but within the 10-minute max-stale window
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });

			// Next refetch fails with a network error
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

			// Token should still verify successfully against the stale set
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// A consecutive request within the cooldown should not attempt another refetch
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			expect(mockedFetch).toHaveBeenCalledTimes(2);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should verify with expired cached set when refetch times out", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			// Initial fetch populates the cache
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time past TTL
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 10 });

			// The refetch hangs and never settles (exceeds 5s timeout)
			mockedFetch.mockReturnValueOnce(new Promise(() => {}));

			const verification = verify(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			});

			await vi.advanceTimersByTimeAsync(5_000);
			await expect(verification).resolves.toMatchObject({ sub: "user-123" });

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should reject when refetch fails and cache has passed the max-stale window", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time past the max-stale window
			vi.useFakeTimers({ now: Date.now() + 10 * 60 * 1000 + 1000 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should stop trusting an expired set two cache lifetimes after it was fetched", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// One second before the set is ten minutes old, it still verifies
			const fetchedAt = Date.now();
			vi.useFakeTimers({ now: fetchedAt + 10 * 60 * 1000 - 1000 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// One second after, the window has closed
			vi.setSystemTime(fetchedAt + 10 * 60 * 1000 + 1000);
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should reject when refetch fails and the token has an unknown kid not in the stale set", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const oldKey = await createTestJWKS();
			const unknownKey = await createTestJWKS();
			const unknownToken = await createSignedToken(
				unknownKey.privateKey,
				unknownKey.kid,
			);

			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(oldKey.publicJWK)),
			);

			// Initial fetch populates cache with oldKey
			await expect(
				verify(await createSignedToken(oldKey.privateKey, oldKey.kid), {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time past TTL
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

			// Unknown kid token cannot use stale set, must fail with fetch error
			await expect(
				verify(unknownToken, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });

			// Inside the cooldown, another unknown-kid token stays an outage error
			// without another fetch: the set is not known to lack its key.
			const secondUnknownKey = await createTestJWKS();
			const secondUnknownToken = await createSignedToken(
				secondUnknownKey.privateKey,
				secondUnknownKey.kid,
			);
			vi.advanceTimersByTime(5_000);

			await expect(
				verify(secondUnknownToken, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });
			expect(mockedFetch).toHaveBeenCalledTimes(2);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should recover from a malformed cached JWKS when refetching after TTL", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);

			// Upstream initially returned a malformed response where keys is not an array
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(
					new Response(JSON.stringify({ keys: {} }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				),
			);

			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toThrow();

			// Advance time past the 5-minute TTL
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });

			// Upstream is now fixed and returns a valid JWKS
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			// Verification must not throw TypeError: stale.keys.some is not a function,
			// and must successfully refetch and verify the token.
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		/**
		 * @see https://www.rfc-editor.org/rfc/rfc7517#section-5
		 */
		it("should report a failed refetch, not an invalid token, when the expired set has entries that are not JWKs", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			const options = { jwksUrl, verifyOptions: { issuer, audience } };
			mockJSONResponse({ keys: [null, 42] });
			await expect(verify(token, options)).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
			});

			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			const error = await verify(token, options).then(
				() => undefined,
				(thrown: unknown) => thrown,
			);

			expect(error).not.toBeInstanceOf(APIError);
			expect(error).toMatchObject({ message: "JWKS fetch failed" });
			expect(mockedFetch).toHaveBeenCalledTimes(2);
		});

		it("should preserve JWT verification error when kid-less token fails against stale set and refresh fails", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const validKey = await createTestJWKS();
			const invalidKey = await createTestJWKS();

			// Token without kid signed by an invalid key
			const kidlessInvalidToken = await createSignedToken(
				invalidKey.privateKey,
				undefined,
			);

			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(validKey.publicJWK)),
			);

			// Populate cache
			const validKidlessToken = await createSignedToken(
				validKey.privateKey,
				undefined,
			);
			await expect(
				verify(validKidlessToken, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time past TTL
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });

			// Post-TTL refetch fails with network error
			mockedFetch.mockRejectedValue(new TypeError("fetch failed"));

			// Invalid kid-less token should be rejected as unauthorized (invalid access token),
			// NOT as an uncaught fetch failure
			await expectUnauthorized(
				verify(kidlessInvalidToken, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
				"invalid access token",
			);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should only leave a token without kid its own error while the expired set is serving", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			// An RS256 token finds no matching key in a set of one ES256 key, so the
			// verification fails without waiting on any crypto.
			const cachedKey = await generateKeyPair("ES256", { extractable: true });
			const cachedJWK = await exportJWK(cachedKey.publicKey);
			cachedJWK.alg = "ES256";
			const cachedKeyToken = await new SignJWT({
				sub: "user-123",
				iss: issuer,
				aud: audience,
			})
				.setProtectedHeader({ alg: "ES256" })
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(cachedKey.privateKey);
			const otherKey = await createTestJWKS();
			const otherKeyToken = await createSignedToken(
				otherKey.privateKey,
				undefined,
			);
			const options = { jwksUrl, verifyOptions: { issuer, audience } };
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(cachedJWK)),
			);
			await expect(verify(cachedKeyToken, options)).resolves.toMatchObject({
				sub: "user-123",
			});

			// One second before the set expires, a token the set cannot verify starts
			// a refetch that fails and records the cooldown error.
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 - 1000 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(verify(otherKeyToken, options)).rejects.toMatchObject({
				message: "JWKS fetch failed",
			});

			// Once the set expires inside the failed refetch's cooldown, stale-if-error
			// serves the expired set without another fetch and reports the token's own
			// key-matching error.
			await vi.advanceTimersByTimeAsync(2_000);
			await expectUnauthorized(verify(otherKeyToken, options));
			expect(mockedFetch).toHaveBeenCalledTimes(2);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should reserve cooldown across the TTL boundary after a fresh-period refetch fails", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const oldKey = await createTestJWKS();
			const newKey = await createTestJWKS();
			const newKeyToken = await createSignedToken(
				newKey.privateKey,
				newKey.kid,
			);
			const options = { jwksUrl, verifyOptions: { issuer, audience } };
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(oldKey.publicJWK)),
			);
			await expect(
				verify(await createSignedToken(oldKey.privateKey, oldKey.kid), options),
			).resolves.toMatchObject({ sub: "user-123" });

			// One second before the set expires, a token with an unknown kid starts a
			// refetch that fails and records the cooldown.
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 - 1000 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(verify(newKeyToken, options)).rejects.toMatchObject({
				message: "JWKS fetch failed",
			});

			// Once the set expires while still inside the failed refetch's cooldown,
			// no duplicate fetch starts; the unknown kid fails as an outage while the
			// known key still serves stale.
			await vi.advanceTimersByTimeAsync(2_000);
			await expect(verify(newKeyToken, options)).rejects.toMatchObject({
				message: "JWKS fetch failed",
			});
			await expect(
				verify(await createSignedToken(oldKey.privateKey, oldKey.kid), options),
			).resolves.toMatchObject({ sub: "user-123" });
			expect(mockedFetch).toHaveBeenCalledTimes(2);

			// After the 30 s cooldown passes, the next verification fetches the rotated set.
			await vi.advanceTimersByTimeAsync(30_000);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(oldKey.publicJWK, newKey.publicJWK)),
			);
			await expect(verify(newKeyToken, options)).resolves.toMatchObject({
				sub: "user-123",
			});
			expect(mockedFetch).toHaveBeenCalledTimes(3);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should not use stale cache when a slow failing fetch crosses the max-stale window", async () => {
			vi.resetModules();
			const { verifyBearerToken: verify } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);

			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);

			// Initial fetch populates the cache
			await expect(
				verify(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).resolves.toMatchObject({ sub: "user-123" });

			// Advance time to 2 seconds before max-stale expires
			const initialNow = Date.now();
			vi.useFakeTimers({ now: initialNow + 10 * 60 * 1000 - 2_000 });

			// Fetch hangs and times out after 5 seconds, which pushes the set past ten minutes old
			mockedFetch.mockReturnValueOnce(new Promise(() => {}));

			const verification = verify(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			});
			const assertion = expect(verification).rejects.toMatchObject({
				code: "ERR_JWKS_TIMEOUT",
			});

			await vi.advanceTimersByTimeAsync(5_000);
			await assertion;

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		describe("when a slow refetch lands while a later one fails", () => {
			async function seedKeySet() {
				vi.resetModules();
				const { verifyBearerToken: verify } = await import("./verify");
				const retiredKey = await createTestJWKS();
				const currentKey = await createTestJWKS();
				const token = await createSignedToken(
					retiredKey.privateKey,
					retiredKey.kid,
				);
				const options = { jwksUrl, verifyOptions: { issuer, audience } };
				const fetchedAt = Date.now();
				mockedFetch.mockImplementationOnce(() =>
					Promise.resolve(jwksResponse(retiredKey.publicJWK)),
				);
				await expect(verify(token, options)).resolves.toMatchObject({
					sub: "user-123",
				});
				return { verify, token, options, fetchedAt, currentKey };
			}

			/**
			 * @see https://github.com/better-auth/better-auth/pull/12722
			 */
			it("keeps a newer key set available after an older refresh times out", async () => {
				vi.resetModules();
				const { verifyBearerToken: verify } = await import("./verify");
				const oldKey = await createTestJWKS();
				const currentKey = await createTestJWKS();
				const rotatedKey = await createTestJWKS();
				const oldToken = await createSignedToken(oldKey.privateKey, oldKey.kid);
				const currentToken = await createSignedToken(
					currentKey.privateKey,
					currentKey.kid,
				);
				const rotatedToken = await createSignedToken(
					rotatedKey.privateKey,
					rotatedKey.kid,
				);
				const options = { jwksUrl, verifyOptions: { issuer, audience } };
				mockedFetch.mockImplementationOnce(() =>
					Promise.resolve(jwksResponse(oldKey.publicJWK)),
				);
				await expect(verify(oldToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});

				// Expired refresh times out and falls back to the stale set.
				vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
				mockedFetch.mockReturnValueOnce(new Promise(() => {}));
				const oldVerification = verify(oldToken, options);
				await vi.advanceTimersByTimeAsync(5_000);
				await expect(oldVerification).resolves.toMatchObject({
					sub: "user-123",
				});

				// Once the cooldown elapses, a newer refresh succeeds and publishes currentKey.
				vi.setSystemTime(Date.now() + 30_000);
				mockedFetch.mockResolvedValueOnce(
					jwksResponse(oldKey.publicJWK, currentKey.publicJWK),
				);
				await expect(verify(currentToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});

				// After cooldown from that fetch, another rotation refetches cleanly.
				vi.setSystemTime(Date.now() + 30_000);
				mockJWKSResponse(
					oldKey.publicJWK,
					currentKey.publicJWK,
					rotatedKey.publicJWK,
				);
				await expect(verify(rotatedToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});
			});

			/**
			 * @see https://github.com/better-auth/better-auth/issues/12847
			 */
			it("allows a key-miss refresh after a newer fetch succeeds following a timeout", async () => {
				const { verify, token, options, fetchedAt, currentKey } =
					await seedKeySet();
				const currentToken = await createSignedToken(
					currentKey.privateKey,
					currentKey.kid,
				);
				const rotatedKey = await createTestJWKS();
				const rotatedToken = await createSignedToken(
					rotatedKey.privateKey,
					rotatedKey.kid,
				);
				const expiredAt = fetchedAt + 5 * 60 * 1000 + 1_000;
				vi.useFakeTimers({ now: expiredAt });
				mockedFetch.mockReturnValueOnce(new Promise(() => {}));
				const oldVerification = verify(token, options);
				await vi.advanceTimersByTimeAsync(5_000);
				await expect(oldVerification).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(mockedFetch).toHaveBeenCalledTimes(2);

				// Once cooldown passes, a newer fetch lands currentKey.
				vi.setSystemTime(expiredAt + 30_000);
				mockedFetch.mockResolvedValueOnce(jwksResponse(currentKey.publicJWK));
				await expect(verify(currentToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(mockedFetch).toHaveBeenCalledTimes(3);

				// After cooldown from the new fetch, a rotated kid refetches cleanly.
				vi.setSystemTime(expiredAt + 60_000);
				mockJWKSResponse(currentKey.publicJWK, rotatedKey.publicJWK);
				await expect(verify(rotatedToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(mockedFetch).toHaveBeenCalledTimes(4);
			});

			it("should reject a key the landed set dropped as an invalid token while that set is fresh", async () => {
				const { verify, token, options, fetchedAt, currentKey } =
					await seedKeySet();

				// Nine minutes in, a refresh starts and takes 2 seconds while a second
				// overlapping request (after cooldown) starts a failing refresh, or
				// a concurrent refresh lands a newer fresh set that dropped retiredKey.
				vi.useFakeTimers({ now: fetchedAt + 9 * 60 * 1000 });
				const failingFetch = Promise.withResolvers<Response>();
				mockedFetch.mockReturnValueOnce(failingFetch.promise);
				const rejection = expectUnauthorized(verify(token, options));
				await vi.advanceTimersByTimeAsync(0);

				// After cooldown, another request refreshes and lands currentKey (dropping retiredKey).
				vi.setSystemTime(fetchedAt + 9 * 60 * 1000 + 30_000);
				mockedFetch.mockResolvedValueOnce(jwksResponse(currentKey.publicJWK));
				await expect(
					verify(
						await createSignedToken(currentKey.privateKey, currentKey.kid),
						options,
					),
				).resolves.toMatchObject({ sub: "user-123" });

				// The earlier failing refresh now rejects; seeing the freshly landed
				// set without retiredKey, it rejects as an invalid token rather than
				// falling back to the dropped key.
				failingFetch.reject(new TypeError("fetch failed"));
				await rejection;
			});

			it("should report the failed refetch for a key the landed set dropped once that set has expired", async () => {
				const { verify, token, options, fetchedAt, currentKey } =
					await seedKeySet();

				// Refresh at 5m+1s lands currentKey (dropping retiredKey).
				vi.useFakeTimers({ now: fetchedAt + 5 * 60 * 1000 + 1_000 });
				mockedFetch.mockResolvedValueOnce(jwksResponse(currentKey.publicJWK));
				await expect(
					verify(
						await createSignedToken(currentKey.privateKey, currentKey.kid),
						options,
					),
				).resolves.toMatchObject({ sub: "user-123" });

				// Once currentKey has also expired, a timed-out refresh for retiredKey
				// reports the timeout rather than verifying with a missing key.
				vi.setSystemTime(fetchedAt + 10 * 60 * 1000 + 2_000);
				mockedFetch.mockReturnValueOnce(new Promise(() => {}));
				const rejection = expect(verify(token, options)).rejects.toMatchObject({
					code: "ERR_JWKS_TIMEOUT",
				});
				await vi.advanceTimersByTimeAsync(5_000);
				await rejection;
			});
		});
	});

	describe("expired JWKS cache outside access-token verification", () => {
		/**
		 * @see https://github.com/better-auth/better-auth/issues/12242
		 */
		it("should fail getJwks when the refetch of an expired set fails", async () => {
			vi.resetModules();
			const { getJwks } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);
			await expect(getJwks(token, { jwksFetch: jwksUrl })).resolves.toEqual({
				keys: [publicJWK],
			});

			// Within the window the access-token path would serve the expired set;
			// the authorization server's own endpoints must not accept a key set
			// they could not confirm.
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
			mockedFetch.mockRejectedValue(new TypeError("fetch failed"));
			await expect(
				getJwks(token, { jwksFetch: jwksUrl }),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });
			await expect(
				getJwks(token, { jwksFetch: jwksUrl }),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });
			expect(mockedFetch).toHaveBeenCalledTimes(3);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should fail getJwks for an in-process source when the key store read fails", async () => {
			vi.resetModules();
			const { getJwks } = await import("./verify");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			const jwksCacheKey = {};
			const jwksFetch = vi
				.fn<() => Promise<{ keys: JWK[] } | undefined>>()
				.mockResolvedValueOnce({ keys: [publicJWK] })
				.mockRejectedValue(new Error("key store unavailable"));
			await expect(
				getJwks(token, { jwksFetch, jwksCacheKey }),
			).resolves.toEqual({ keys: [publicJWK] });

			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
			await expect(getJwks(token, { jwksFetch, jwksCacheKey })).rejects.toThrow(
				"key store unavailable",
			);

			vi.useRealTimers();
			vi.resetModules();
		});

		it("should fail validateToken when the refetch of an expired set fails", async () => {
			vi.resetModules();
			const { validateToken } = await import("./validate-authorization-code");
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockImplementationOnce(() =>
				Promise.resolve(jwksResponse(publicJWK)),
			);
			await expect(
				validateToken(token, jwksUrl, { issuer, audience }),
			).resolves.toMatchObject({ payload: { sub: "user-123" } });

			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(
				validateToken(token, jwksUrl, { issuer, audience }),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9654
	 */
	it("should leave JWKS infrastructure failures as jose errors", async () => {
		vi.resetModules();
		const { errors: isolatedJoseErrors } = await import("jose");
		const { verifyBearerToken: verifyAccessTokenWithIsolatedJwksCache } =
			await import("./verify");
		const { privateKey, kid } = await createTestJWKS();
		const token = await createSignedToken(privateKey, kid);
		mockJSONResponse({ keys: {} });

		try {
			await expect(
				verifyAccessTokenWithIsolatedJwksCache(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
				}),
			).rejects.toBeInstanceOf(isolatedJoseErrors.JWKSInvalid);
		} finally {
			vi.resetModules();
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11611
	 */
	describe("rejected JWKS fetch", () => {
		it("should report the failure even when the logger throws", async () => {
			const { privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			vi.spyOn(logger, "error").mockImplementation(() => {
				throw new TypeError("logger failed");
			});

			const error = await verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
			}).then(
				() => undefined,
				(thrown: unknown) => thrown,
			);

			expect(error).toMatchObject({ message: "JWKS fetch failed" });
		});

		it("should report a refused connection instead of a bad token", async () => {
			const { privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));

			const error = await verifyAccessTokenRequest(
				{
					authorizationHeader: `Bearer ${token}`,
					method: "GET",
					url: audience,
				},
				{ jwksUrl, verifyOptions: { issuer, audience } },
			).then(
				() => undefined,
				(thrown: unknown) => thrown,
			);

			expect(error).not.toBeInstanceOf(APIError);
			expect(error).toMatchObject({ message: "JWKS fetch failed" });
		});

		it("should report a failed refetch for a token without kid while the cached set is fresh", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const validKey = await createTestJWKS();
			const otherKey = await createTestJWKS();
			mockJWKSResponse(validKey.publicJWK);
			await expect(
				verifyBearerToken(
					await createSignedToken(validKey.privateKey, undefined),
					{ jwksUrl, verifyOptions: { issuer, audience } },
				),
			).resolves.toMatchObject({ sub: "user-123" });

			// After cooldown, another key's signature misses the fresh set, so verification refetches.
			vi.setSystemTime(Date.now() + 30 * 1000);
			mockedFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
			const error = await verifyBearerToken(
				await createSignedToken(otherKey.privateKey, undefined),
				{ jwksUrl, verifyOptions: { issuer, audience } },
			).then(
				() => undefined,
				(thrown: unknown) => thrown,
			);

			expect(error).not.toBeInstanceOf(APIError);
			expect(error).toMatchObject({ message: "JWKS fetch failed" });
		});

		it("should not fall through to opaque verification", async () => {
			const { privateKey, kid } = await createTestJWKS();
			const token = await createSignedToken(privateKey, kid);
			mockedFetch.mockRejectedValueOnce(
				new TypeError("fetch failed for https://internal.example/private-jwks"),
			);

			const error = await verifyBearerToken(token, {
				jwksUrl,
				verifyOptions: { issuer, audience },
				remoteVerify: {
					introspectUrl: `${issuer}/oauth2/introspect`,
					clientId: "rs-client",
					clientSecret: "rs-secret",
				},
			}).then(
				() => undefined,
				(thrown: unknown) => thrown,
			);

			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ message: "JWKS fetch failed" });
			expect(error).not.toHaveProperty("cause");
			expect(mockedFetch).toHaveBeenCalledOnce();
		});
	});

	describe("remote introspection audience validation", () => {
		const introspectUrl = `${issuer}/oauth2/introspect`;
		const remoteVerify = {
			introspectUrl,
			clientId: "rs-client",
			clientSecret: "rs-secret",
		};

		function mockIntrospection(body: Record<string, unknown>) {
			mockJSONResponse({ active: true, iss: issuer, sub: "user-123", ...body });
		}

		it("should reject an inactive introspected token as an invalid token", async () => {
			mockJSONResponse({ active: false });

			await expectUnauthorized(
				verifyBearerToken("revoked-token", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
				"token inactive",
			);
		});

		it("should reject an active token when audience is required but introspection omits aud", async () => {
			mockIntrospection({ scope: "read" });

			await expectUnauthorized(
				verifyBearerToken("opaque-token-for-another-resource", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
			);
		});

		it("should reject an active token whose introspected aud is for a different resource", async () => {
			mockIntrospection({
				aud: "https://api.example.com/other",
				scope: "read",
			});

			await expectUnauthorized(
				verifyBearerToken("token-minted-for-other-api", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
			);
		});

		it("should reject an active token whose introspected exp has passed", async () => {
			mockIntrospection({
				aud: audience,
				exp: Math.floor(Date.now() / 1000) - 60,
				scope: "read",
			});

			await expectUnauthorized(
				verifyBearerToken("expired-token", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
				"token expired",
			);
		});

		it("should reject an active token whose introspected iss does not match", async () => {
			mockIntrospection({ aud: audience, iss: "https://evil.example.com" });

			await expectUnauthorized(
				verifyBearerToken("foreign-issuer-token", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
			);
		});

		it("should accept an active token whose introspected aud matches", async () => {
			mockIntrospection({ aud: audience, scope: "read" });

			await expect(
				verifyBearerToken("valid-token", {
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
			).resolves.toMatchObject({ aud: audience, sub: "user-123" });
		});

		it("should accept an aud-less introspection response only when allowMissingAudience is enabled", async () => {
			mockIntrospection({ scope: "read" });

			await expect(
				verifyBearerToken("opaque-token", {
					verifyOptions: { issuer, audience },
					remoteVerify: { ...remoteVerify, allowMissingAudience: true },
				}),
			).resolves.toMatchObject({ sub: "user-123" });
		});

		it("should still enforce a mismatching aud even when allowMissingAudience is enabled", async () => {
			mockIntrospection({
				aud: "https://api.example.com/other",
				scope: "read",
			});

			await expectUnauthorized(
				verifyBearerToken("token-minted-for-other-api", {
					verifyOptions: { issuer, audience },
					remoteVerify: { ...remoteVerify, allowMissingAudience: true },
				}),
			);
		});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9068#section-4
	 */
	describe("remote introspection with the RFC 9068 typ check", () => {
		const introspectUrl = `${issuer}/oauth2/introspect`;
		const remoteVerify = {
			introspectUrl,
			clientId: "rs-client",
			clientSecret: "rs-secret",
		};
		const verifyOptions = { issuer, audience, typ: "at+jwt" };

		function mockActiveIntrospection() {
			mockJSONResponse({
				active: true,
				iss: issuer,
				aud: audience,
				sub: "user-123",
				client_id: "client-123",
				scope: "read",
			});
		}

		function bearerRequest(token: string) {
			return {
				authorizationHeader: `Bearer ${token}`,
				method: "GET",
				url: audience,
			};
		}

		async function createAccessToken(typ: string) {
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await new SignJWT({
				sub: "user-123",
				azp: "client-123",
				scope: "read",
			})
				.setProtectedHeader({ alg: "RS256", kid, typ })
				.setIssuer(issuer)
				.setAudience(audience)
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(privateKey);
			return { publicJWK, token };
		}

		it("should accept an opaque token that introspection reports active", async () => {
			mockActiveIntrospection();

			await expect(
				verifyAccessTokenRequest(bearerRequest("opaque-access-token"), {
					verifyOptions,
					remoteVerify,
				}),
			).resolves.toMatchObject({ sub: "user-123", client_id: "client-123" });
			expect(mockedFetch).toHaveBeenCalledOnce();
		});

		it("should accept a JWT access token that passes both checks", async () => {
			const { publicJWK, token } = await createAccessToken("at+jwt");
			mockJWKSResponse(publicJWK);
			mockActiveIntrospection();

			await expect(
				verifyAccessTokenRequest(bearerRequest(token), {
					verifyOptions,
					jwksUrl,
					remoteVerify,
				}),
			).resolves.toMatchObject({ sub: "user-123", client_id: "client-123" });
			expect(mockedFetch).toHaveBeenCalledTimes(2);
		});

		it("should accept a JWT access token verified only by forced introspection", async () => {
			const { token } = await createAccessToken("at+jwt");
			mockActiveIntrospection();

			await expect(
				verifyAccessTokenRequest(bearerRequest(token), {
					verifyOptions,
					jwksUrl,
					remoteVerify: { ...remoteVerify, force: true },
				}),
			).resolves.toMatchObject({ sub: "user-123", client_id: "client-123" });
			expect(mockedFetch).toHaveBeenCalledOnce();
			expect(requestUrl(mockedFetch.mock.calls[0]?.[0])).toBe(introspectUrl);
		});

		it("should still reject a JWT with another typ during local verification", async () => {
			const { publicJWK, token } = await createAccessToken("JWT");
			mockJWKSResponse(publicJWK);
			mockActiveIntrospection();

			await expectUnauthorized(
				verifyAccessTokenRequest(bearerRequest(token), {
					verifyOptions,
					jwksUrl,
					remoteVerify,
				}),
			);
			expect(mockedFetch).toHaveBeenCalledOnce();
			expect(requestUrl(mockedFetch.mock.calls[0]?.[0])).toBe(jwksUrl);
		});

		it("sanitizes a TypeError from reading the JWKS body stream instead of falling through to introspection", async () => {
			const { token } = await createAccessToken("at+jwt");
			mockedFetch.mockResolvedValueOnce(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.error(new TypeError("terminated"));
						},
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				),
			);

			await expect(
				verifyAccessTokenRequest(bearerRequest(token), {
					verifyOptions,
					jwksUrl,
					remoteVerify,
				}),
			).rejects.toThrow("JWKS fetch failed");
			expect(mockedFetch).toHaveBeenCalledOnce();
		});
	});
});
