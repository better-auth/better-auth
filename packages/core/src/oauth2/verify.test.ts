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
import { deriveDpopAth, deriveDpopJkt } from "./dpop";
import {
	createInsufficientScopeError,
	isInsufficientScopeError,
	jwksCache,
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
		jwksCache.clear();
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
		const { verifyJwsAccessToken: verify, jwksCache } = await import(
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

		expect(jwksCache.size).toBe(0);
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

	it("should refetch a function jwks source when the token kid is missing from the cached set", async () => {
		vi.resetModules();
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

		// A newly rotated-in kid is absent from the cached set and must refetch.
		currentKeys = [oldKey.publicJWK, newKey.publicJWK];
		const newToken = await createSignedToken(newKey.privateKey, newKey.kid);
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

	it("should refetch a cached jwks source when a no-kid token fails against the cached set", async () => {
		vi.resetModules();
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

				for (let i = 0; i < 10; i++) {
					const token = await createSignedToken(
						forger.privateKey,
						`made-up-${i}`,
					);
					await expect(source.verify(token)).rejects.toMatchObject({
						code: "ERR_JWKS_NO_MATCHING_KEY",
					});
				}

				// One fetch fills the cache, one refetch serves the first unknown kid.
				expect(source.fetches()).toBe(2);
			});

			it("should verify a newly published kid once the cooldown passes, before the TTL", async () => {
				const source = await setUpSource();
				const forger = await createTestJWKS();
				await expect(
					source.verify(await createSignedToken(forger.privateKey, "made-up")),
				).rejects.toThrow();

				const rotated = await createTestJWKS();
				source.rotate(rotated.publicJWK);
				const token = await createSignedToken(rotated.privateKey, rotated.kid);
				await expect(source.verify(token)).rejects.toMatchObject({
					code: "ERR_JWKS_NO_MATCHING_KEY",
				});

				vi.useFakeTimers({ now: Date.now() + 30 * 1000 });
				await expect(source.verify(token)).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(source.fetches()).toBe(3);
			});

			it("should share one refetch across concurrent tokens signed with a newly published key", async () => {
				const source = await setUpSource();
				const rotated = await createTestJWKS();
				source.rotate(rotated.publicJWK);
				const token = await createSignedToken(rotated.privateKey, rotated.kid);

				await Promise.all(
					Array.from({ length: 5 }, () => source.verify(token)),
				);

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
				// refetches it, then fails against that older set.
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

	it.each([
		["has", true],
		["lacks", false],
	] as const)(
		"should verify a token without kid when a late fetch's set %s its key while a replacement is in flight",
		async (_, lateHasKey) => {
			vi.resetModules();
			const { verifyJwsAccessToken: verify } = await import("./verify");
			const original = await createTestJWKS();
			const rotated = await createTestJWKS();
			const lateFetch = Promise.withResolvers<{ keys: JWK[] }>();
			const replacementFetch = Promise.withResolvers<{ keys: JWK[] }>();
			const options = {
				jwksFetch: vi
					.fn<() => Promise<{ keys: JWK[] }>>()
					.mockResolvedValueOnce({ keys: [original.publicJWK] })
					.mockReturnValueOnce(lateFetch.promise)
					.mockReturnValueOnce(replacementFetch.promise),
				jwksCacheKey: {},
				verifyOptions: { issuer, audience },
			};
			const originalToken = await createSignedToken(
				original.privateKey,
				original.kid,
			);
			const withKid = await createSignedToken(rotated.privateKey, rotated.kid);
			const withoutKidToken = await createSignedToken(
				rotated.privateKey,
				undefined,
			);
			// Only Date is faked: each fetch's timeout stays real and is cleared once
			// its fetch settles.
			vi.useFakeTimers({ toFake: ["Date"] });
			await verify(originalToken, options);

			// The first refetch outlives its timeout, so after the cooldown another
			// request replaces it with a fetch that is still in flight.
			const first = verify(withKid, options);
			vi.setSystemTime(Date.now() + 31 * 1000);
			const second = verify(withKid, options);
			const settled = Promise.allSettled([first, second]);

			// This verification reads the original set, then the late fetch lands a
			// newer set before it asks for a refresh.
			const withoutKid = verify(withoutKidToken, options);
			lateFetch.resolve({
				keys: [lateHasKey ? rotated.publicJWK : original.publicJWK],
			});

			// A newer set with the key verifies without waiting for the replacement.
			// One without it must wait for the replacement, so hold the replacement
			// until the verification has had time to fail against the late set.
			if (!lateHasKey) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				replacementFetch.resolve({ keys: [rotated.publicJWK] });
			}
			await expect(withoutKid).resolves.toMatchObject({ sub: "user-123" });
			replacementFetch.resolve({ keys: [rotated.publicJWK] });
			const [firstResult, secondResult] = await settled;
			// The first verification joined the late fetch, so it fails when that
			// set lacks its key; the second joined the replacement.
			expect(firstResult).toMatchObject(
				lateHasKey
					? { status: "fulfilled" }
					: {
							status: "rejected",
							reason: { code: "ERR_JWKS_NO_MATCHING_KEY" },
						},
			);
			expect(secondResult).toMatchObject({ status: "fulfilled" });
		},
		10_000,
	);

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
			// a refetch that stays in flight.
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 - 1000 });
			const refetch = Promise.withResolvers<Response>();
			mockedFetch.mockReturnValueOnce(refetch.promise);
			const whileFresh = expect(
				verify(otherKeyToken, options),
			).rejects.toMatchObject({ message: "JWKS fetch failed" });
			await vi.advanceTimersByTimeAsync(0);

			// Once the set expires, the refetch cooldown keeps serving it as the
			// stale set, and its refresh joins the refetch in flight.
			await vi.advanceTimersByTimeAsync(2_000);
			const whileStale = expectUnauthorized(verify(otherKeyToken, options));
			await vi.advanceTimersByTimeAsync(0);
			refetch.reject(new TypeError("fetch failed"));

			await Promise.all([whileFresh, whileStale]);
			expect(mockedFetch).toHaveBeenCalledTimes(2);

			vi.useRealTimers();
			mockedFetch.mockReset();
			vi.resetModules();
		});

		it("should join a refetch in flight for an unknown kid once the set has expired", async () => {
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
			// refetch that stays in flight.
			vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 - 1000 });
			const refetch = Promise.withResolvers<Response>();
			mockedFetch.mockReturnValueOnce(refetch.promise);
			const first = verify(newKeyToken, options);
			await vi.advanceTimersByTimeAsync(0);

			// Once the set has expired, the same kid joins that fetch instead of
			// failing for want of a key the fetch may be about to return.
			await vi.advanceTimersByTimeAsync(2_000);
			const second = verify(newKeyToken, options);
			await vi.advanceTimersByTimeAsync(0);
			refetch.resolve(jwksResponse(oldKey.publicJWK, newKey.publicJWK));

			await expect(first).resolves.toMatchObject({ sub: "user-123" });
			await expect(second).resolves.toMatchObject({ sub: "user-123" });
			expect(mockedFetch).toHaveBeenCalledTimes(2);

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

				vi.useFakeTimers({ now: Date.now() + 5 * 60 * 1000 + 1 });
				const slowRefresh = Promise.withResolvers<Response>();
				mockedFetch.mockReturnValueOnce(slowRefresh.promise);
				const currentVerification =
					Promise.withResolvers<Awaited<ReturnType<typeof verify>>>();
				setTimeout(() => {
					currentVerification.resolve(verify(currentToken, options));
				}, 5_000);
				mockedFetch.mockReturnValueOnce(
					Promise.resolve(jwksResponse(oldKey.publicJWK, currentKey.publicJWK)),
				);
				const oldVerification = verify(oldToken, options);

				await vi.advanceTimersByTimeAsync(5_000);
				await expect(currentVerification.promise).resolves.toMatchObject({
					sub: "user-123",
				});
				await expect(oldVerification).resolves.toMatchObject({
					sub: "user-123",
				});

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
			it("allows a key-miss refresh after a newer fetch succeeds during the failure cooldown", async () => {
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
				await vi.advanceTimersByTimeAsync(1);

				// A replacement can start once the first fetch's lease has expired,
				// before the first wait's timeout callback runs.
				vi.setSystemTime(expiredAt + 5_000);
				const newerFetch = Promise.withResolvers<Response>();
				mockedFetch.mockReturnValueOnce(newerFetch.promise);
				const currentVerification = verify(currentToken, options);
				await vi.advanceTimersByTimeAsync(4_999);
				await expect(oldVerification).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(mockedFetch).toHaveBeenCalledTimes(3);

				newerFetch.resolve(jwksResponse(currentKey.publicJWK));
				await expect(currentVerification).resolves.toMatchObject({
					sub: "user-123",
				});

				mockJWKSResponse(currentKey.publicJWK, rotatedKey.publicJWK);
				await expect(verify(rotatedToken, options)).resolves.toMatchObject({
					sub: "user-123",
				});
				expect(mockedFetch).toHaveBeenCalledTimes(4);
			});

			it("should reject a key the landed set dropped as an invalid token while that set is fresh", async () => {
				const { verify, token, options, fetchedAt, currentKey } =
					await seedKeySet();

				// Nine minutes in, a refetch outlives its 5 s wait and the expired set
				// still verifies the token.
				vi.useFakeTimers({ now: fetchedAt + 9 * 60 * 1000 });
				const slowRefetch = Promise.withResolvers<Response>();
				mockedFetch.mockReturnValueOnce(slowRefetch.promise);
				const servedFromExpiredSet = verify(token, options);
				await vi.advanceTimersByTimeAsync(5_000);
				await expect(servedFromExpiredSet).resolves.toMatchObject({
					sub: "user-123",
				});

				// Near the end of the window another refetch hangs, and meanwhile the
				// slow refetch lands with a set the issuer rotated the key out of.
				vi.setSystemTime(fetchedAt + 10 * 60 * 1000 - 2_000);
				mockedFetch.mockReturnValueOnce(new Promise(() => {}));
				const rejection = expectUnauthorized(verify(token, options));
				await vi.advanceTimersByTimeAsync(0);
				expect(mockedFetch).toHaveBeenCalledTimes(3);
				slowRefetch.resolve(jwksResponse(currentKey.publicJWK));
				await vi.advanceTimersByTimeAsync(5_000);

				await rejection;
			});

			it("should report the failed refetch for a key the landed set dropped once that set has expired", async () => {
				const { verify, token, options, fetchedAt, currentKey } =
					await seedKeySet();

				// Just after the set expires, a refetch outlives its 5 s wait and the
				// expired set still verifies the token.
				vi.useFakeTimers({ now: fetchedAt + 5 * 60 * 1000 + 1_000 });
				const slowRefetch = Promise.withResolvers<Response>();
				mockedFetch.mockReturnValueOnce(slowRefetch.promise);
				const servedFromExpiredSet = verify(token, options);
				await vi.advanceTimersByTimeAsync(5_000);
				await expect(servedFromExpiredSet).resolves.toMatchObject({
					sub: "user-123",
				});

				// Near the end of the window another refetch hangs, and meanwhile the
				// slow refetch lands with a set the issuer rotated the key out of. That
				// set is already more than five minutes old when the refetch times out.
				vi.setSystemTime(fetchedAt + 10 * 60 * 1000 - 2_000);
				mockedFetch.mockReturnValueOnce(new Promise(() => {}));
				const rejection = expect(verify(token, options)).rejects.toMatchObject({
					code: "ERR_JWKS_TIMEOUT",
				});
				await vi.advanceTimersByTimeAsync(0);
				expect(mockedFetch).toHaveBeenCalledTimes(3);
				slowRefetch.resolve(jwksResponse(currentKey.publicJWK));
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
			const validKey = await createTestJWKS();
			const otherKey = await createTestJWKS();
			mockJWKSResponse(validKey.publicJWK);
			await expect(
				verifyBearerToken(
					await createSignedToken(validKey.privateKey, undefined),
					{ jwksUrl, verifyOptions: { issuer, audience } },
				),
			).resolves.toMatchObject({ sub: "user-123" });

			// Another key's signature misses the fresh set, so verification refetches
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
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc9449#section-7.1
	 */
	describe("verifyAccessTokenRequest DPoP introspection merge and required policy", () => {
		const introspectUrl = `${issuer}/oauth2/introspect`;
		const remoteVerify = {
			introspectUrl,
			clientId: "rs-client",
			clientSecret: "rs-secret",
		};

		async function createDpopKeyPair() {
			const { publicKey, privateKey } = await generateKeyPair("ES256", {
				extractable: true,
			});
			const publicJwk = await exportJWK(publicKey);
			const jkt = await deriveDpopJkt(publicJwk);
			return { publicJwk, privateKey, jkt };
		}

		async function createDpopProof(params: {
			privateKey: CryptoKey;
			publicJwk: JWK;
			token: string;
			jti?: string;
		}) {
			return new SignJWT({
				htm: "GET",
				htu: audience,
				jti: params.jti ?? `jti-${Math.random().toString(36).slice(2)}`,
				ath: await deriveDpopAth(params.token),
			})
				.setProtectedHeader({
					alg: "ES256",
					typ: "dpop+jwt",
					jwk: params.publicJwk,
				})
				.setIssuedAt()
				.sign(params.privateKey);
		}

		async function createAccessToken(extraClaims?: Record<string, unknown>) {
			const { publicJWK, privateKey, kid } = await createTestJWKS();
			const token = await new SignJWT({
				sub: "user-123",
				azp: "client-123",
				scope: "read",
				...extraClaims,
			})
				.setProtectedHeader({ alg: "RS256", kid, typ: "at+jwt" })
				.setIssuer(issuer)
				.setAudience(audience)
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(privateKey);
			return { publicJWK, token };
		}

		it("preserves locally verified cnf.jkt when remote introspection omits cnf", async () => {
			const dpopKey = await createDpopKeyPair();
			const { publicJWK, token } = await createAccessToken({
				cnf: { jkt: dpopKey.jkt },
			});

			// Bearer presentation must fail because local cnf.jkt is preserved
			mockJWKSResponse(publicJWK);
			mockJSONResponse({
				active: true,
				iss: issuer,
				aud: audience,
				sub: "user-123",
				client_id: "client-123",
				scope: "read",
			});
			await expectUnauthorized(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `Bearer ${token}`,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
						remoteVerify,
					},
				),
				"DPoP-bound access token requires the DPoP authorization scheme",
			);

			// verifyBearerToken also rejects it
			mockJSONResponse({
				active: true,
				iss: issuer,
				aud: audience,
				sub: "user-123",
				client_id: "client-123",
				scope: "read",
			});
			await expectUnauthorized(
				verifyBearerToken(token, {
					jwksUrl,
					verifyOptions: { issuer, audience },
					remoteVerify,
				}),
				"DPoP-bound access token requires verifyAccessTokenRequest",
			);

			// Matching DPoP proof succeeds and returns the preserved cnf.jkt
			mockJSONResponse({
				active: true,
				iss: issuer,
				aud: audience,
				sub: "user-123",
				client_id: "client-123",
				scope: "read",
			});
			const proof = await createDpopProof({
				privateKey: dpopKey.privateKey,
				publicJwk: dpopKey.publicJwk,
				token,
			});
			await expect(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `DPoP ${token}`,
						dpopProofJwt: proof,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
						remoteVerify,
					},
				),
			).resolves.toMatchObject({
				sub: "user-123",
				cnf: { jkt: dpopKey.jkt },
			});
		});

		it.each([
			["mismatched jkt", { jkt: "different-thumbprint" }],
			["empty jkt", { jkt: "" }],
			["null cnf", null],
		])(
			"rejects a locally DPoP-bound JWT when remote introspection returns %s",
			async (_label, remoteCnf) => {
				const dpopKey = await createDpopKeyPair();
				const { publicJWK, token } = await createAccessToken({
					cnf: { jkt: dpopKey.jkt },
				});
				mockJWKSResponse(publicJWK);
				mockJSONResponse({
					active: true,
					iss: issuer,
					aud: audience,
					sub: "user-123",
					cnf: remoteCnf,
				});
				const proof = await createDpopProof({
					privateKey: dpopKey.privateKey,
					publicJwk: dpopKey.publicJwk,
					token,
				});

				await expectUnauthorized(
					verifyAccessTokenRequest(
						{
							authorizationHeader: `DPoP ${token}`,
							dpopProofJwt: proof,
							method: "GET",
							url: audience,
						},
						{
							jwksUrl,
							verifyOptions: { issuer, audience },
							remoteVerify,
						},
					),
					"conflicting DPoP confirmation in introspection response",
				);
			},
		);

		it("enforces remote-only cnf.jkt monotonically when local JWT has no cnf", async () => {
			const dpopKey = await createDpopKeyPair();
			const { publicJWK, token } = await createAccessToken();
			mockJWKSResponse(publicJWK);
			mockJSONResponse({
				active: true,
				iss: issuer,
				aud: audience,
				sub: "user-123",
				cnf: { jkt: dpopKey.jkt },
			});

			await expectUnauthorized(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `Bearer ${token}`,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
						remoteVerify,
					},
				),
				"DPoP-bound access token requires the DPoP authorization scheme",
			);
		});

		it("rejects unbound bearer tokens when dpop.required is true while keeping default permissive", async () => {
			const { publicJWK, token } = await createAccessToken();
			mockJWKSResponse(publicJWK);

			// Default (dpop.required omitted) accepts bearer tokens
			await expect(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `Bearer ${token}`,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
					},
				),
			).resolves.toMatchObject({ sub: "user-123" });

			// Mandatory DPoP rejects unbound bearer tokens
			await expectUnauthorized(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `Bearer ${token}`,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
						dpop: { required: true },
					},
				),
				"DPoP-bound access token is required",
			);

			// Mandatory DPoP accepts DPoP-bound token with valid proof
			const dpopKey = await createDpopKeyPair();
			const bound = await createAccessToken({ cnf: { jkt: dpopKey.jkt } });
			jwksCache.clear();
			mockJWKSResponse(bound.publicJWK);
			const proof = await createDpopProof({
				privateKey: dpopKey.privateKey,
				publicJwk: dpopKey.publicJwk,
				token: bound.token,
			});
			await expect(
				verifyAccessTokenRequest(
					{
						authorizationHeader: `DPoP ${bound.token}`,
						dpopProofJwt: proof,
						method: "GET",
						url: audience,
					},
					{
						jwksUrl,
						verifyOptions: { issuer, audience },
						dpop: { required: true },
					},
				),
			).resolves.toMatchObject({
				sub: "user-123",
				cnf: { jkt: dpopKey.jkt },
			});
		});
	});
});
