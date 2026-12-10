import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertOIDCAuthorizedParty,
	createOIDCJWKSCache,
	validateOIDCIdToken,
} from "./discovery";
import { DiscoveryError } from "./types";

describe("OIDC authorized party validation", () => {
	it("accepts the configured client as azp for a multi-audience token", () => {
		expect(() =>
			assertOIDCAuthorizedParty(
				{ aud: ["workforce-client", "api"], azp: "workforce-client" },
				"workforce-client",
			),
		).not.toThrow();
	});

	it.each([
		[{ aud: ["workforce-client", "api"] }, "missing azp"],
		[
			{ aud: ["workforce-client", "api"], azp: "another-client" },
			"incorrect azp",
		],
		[{ aud: "workforce-client", azp: "another-client" }, "incorrect azp"],
	])(
		"rejects %s (%s)",
		(payload: {
			aud: string | string[];
			azp?: string;
		}, _label) => {
			expect(() =>
				assertOIDCAuthorizedParty(payload, "workforce-client"),
			).toThrow("OIDC ID token authorized party does not match the client");
		},
	);
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
 */
describe("OIDC ID token claim validation", async () => {
	const jwksEndpoint = "https://idp.example.com/jwks";
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const jwks = { keys: [{ ...(await exportJWK(publicKey)), alg: "RS256" }] };

	const signIdToken = (claims: { exp?: string; iat?: boolean }) => {
		const jwt = new SignJWT({})
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1");
		if (claims.exp) jwt.setExpirationTime(claims.exp);
		if (claims.iat) jwt.setIssuedAt();
		return jwt.sign(privateKey);
	};
	const validate = (token: string, audience = clientId) =>
		validateOIDCIdToken(
			token,
			jwksEndpoint,
			{
				audience,
				issuer,
			},
			() => true,
			createOIDCJWKSCache(),
		);

	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(jwks)),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("accepts an ID token with exp and iat", async () => {
		const token = await signIdToken({ exp: "5m", iat: true });

		await expect(validate(token)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
	});

	it.each([
		{ claim: "exp", claims: { iat: true } },
		{ claim: "iat", claims: { exp: "5m" } },
	])("rejects an ID token without $claim", async ({ claim, claims }) => {
		const token = await signIdToken(claims);

		await expect(validate(token)).rejects.toThrow(`"${claim}" claim`);
	});

	it("rejects an ID token when the provider has no client ID", async () => {
		const token = await signIdToken({ exp: "5m", iat: true });

		await expect(validate(token, "")).rejects.toThrow(
			"ID token audience is not configured",
		);
	});

	it("rejects symmetric (HS256) and unsigned (none) ID tokens on the JWKS path", async () => {
		const hs256Token = await new SignJWT({})
			.setProtectedHeader({ alg: "HS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(new TextEncoder().encode("shared-secret"));
		const noneToken = new UnsecuredJWT({})
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.encode();

		await expect(validate(hs256Token)).rejects.toMatchObject({
			code: "ERR_JOSE_NOT_SUPPORTED",
		});
		await expect(validate(noneToken)).rejects.toMatchObject({
			code: "ERR_JOSE_NOT_SUPPORTED",
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13071
 */
describe("OIDC JWKS caching", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const firstJwk = {
		...(await exportJWK(first.publicKey)),
		alg: "RS256",
		kid: "k1",
	};
	const secondJwk = {
		...(await exportJWK(second.publicKey)),
		alg: "RS256",
		kid: "k2",
	};

	const sign = (privateKey: CryptoKey, kid: string) =>
		new SignJWT({})
			.setProtectedHeader({ alg: "RS256", kid })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(privateKey);
	const validate = (
		token: string,
		endpoint: string,
		cache: ReturnType<typeof createOIDCJWKSCache>,
		isTrustedOrigin: (url: string) => boolean = () => true,
	) =>
		validateOIDCIdToken(
			token,
			endpoint,
			{ audience: clientId, issuer },
			isTrustedOrigin,
			cache,
		);

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("fetches the keys once across sign-ins that share a cache", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks";
		const cache = createOIDCJWKSCache();

		await validate(await sign(first.privateKey, "k1"), endpoint, cache);
		await validate(await sign(first.privateKey, "k1"), endpoint, cache);

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps endpoints and caches apart", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const token = await sign(first.privateKey, "k1");
		const cache = createOIDCJWKSCache();

		await validate(token, "https://idp.example.com/jwks-a", cache);
		await validate(token, "https://idp.example.com/jwks-b", cache);
		await validate(
			token,
			"https://idp.example.com/jwks-a",
			createOIDCJWKSCache(),
		);

		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("rejects cached keys from an endpoint the current policy refuses", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "http://10.0.0.5/jwks";
		const token = await sign(first.privateKey, "k1");
		const cache = createOIDCJWKSCache();

		await expect(
			validate(token, endpoint, cache, () => true),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		await expect(
			validate(token, endpoint, cache, () => false),
		).rejects.toBeInstanceOf(DiscoveryError);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("refetches for an unknown kid once the cooldown has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		let keys = [firstJwk];
		const fetchMock = vi.fn(async () => Response.json({ keys }));
		vi.stubGlobal("fetch", fetchMock);
		const endpoint = "https://idp.example.com/jwks";
		const cache = createOIDCJWKSCache();

		await validate(await sign(first.privateKey, "k1"), endpoint, cache);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		keys = [firstJwk, secondJwk];
		const rotated = await sign(second.privateKey, "k2");
		await expect(validate(rotated, endpoint, cache)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 31_000);
		await expect(validate(rotated, endpoint, cache)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

describe("OIDC JWKS refresh after a signature failure", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const endpoint = "https://idp.example.com/jwks";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const firstJwk = { ...(await exportJWK(first.publicKey)), alg: "RS256" };
	const secondJwk = { ...(await exportJWK(second.publicKey)), alg: "RS256" };

	const signWithoutKid = (privateKey: CryptoKey) =>
		new SignJWT({})
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(privateKey);
	const validate = (
		token: string,
		cache: ReturnType<typeof createOIDCJWKSCache>,
	) =>
		validateOIDCIdToken(
			token,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("reloads the keys once after the provider replaces its key", async () => {
		let keys = [firstJwk];
		const fetchMock = vi.fn(async () => Response.json({ keys }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();

		await validate(await signWithoutKid(first.privateKey), cache);
		keys = [secondJwk];
		vi.setSystemTime(Date.now() + 31_000);

		await expect(
			validate(await signWithoutKid(second.privateKey), cache),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("reloads the keys when the provider replaces a key under the same kid", async () => {
		const sign = (privateKey: CryptoKey) =>
			new SignJWT({})
				.setProtectedHeader({ alg: "RS256", kid: "k1" })
				.setIssuer(issuer)
				.setAudience(clientId)
				.setSubject("user-1")
				.setExpirationTime("5m")
				.setIssuedAt()
				.sign(privateKey);
		let keys = [{ ...firstJwk, kid: "k1" }];
		const fetchMock = vi.fn(async () => Response.json({ keys }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();

		await validate(await sign(first.privateKey), cache);
		keys = [{ ...secondJwk, kid: "k1" }];
		vi.setSystemTime(Date.now() + 31_000);

		await expect(
			validate(await sign(second.privateKey), cache),
		).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("keeps the cached keys when the reload fails", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const valid = await signWithoutKid(first.privateKey);
		await validate(valid, cache);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		const forged = await signWithoutKid(second.privateKey);
		await expect(validate(forged, cache)).rejects.toThrow("fetch failed");

		await expect(validate(valid, cache)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not refetch for tokens without kid inside the cooldown", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		await validate(await signWithoutKid(first.privateKey), cache);

		const forged = await signWithoutKid(second.privateKey);
		await expect(validate(forged, cache)).rejects.toThrow();
		await expect(validate(forged, cache)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13071
 */
describe("OIDC JWKS failure cooldown", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const endpoint = "https://idp.example.com/jwks";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const firstJwk = {
		...(await exportJWK(first.publicKey)),
		alg: "RS256",
		kid: "k1",
	};
	const secondJwk = {
		...(await exportJWK(second.publicKey)),
		alg: "RS256",
		kid: "k2",
	};

	const sign = (privateKey: CryptoKey, kid?: string) =>
		new SignJWT({})
			.setProtectedHeader(kid ? { alg: "RS256", kid } : { alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("5m")
			.setIssuedAt()
			.sign(privateKey);

	const validate = (
		token: string,
		cache: ReturnType<typeof createOIDCJWKSCache>,
	) =>
		validateOIDCIdToken(
			token,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("cools down after a failed reload for consecutive signature-failing tokens", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		await validate(await sign(first.privateKey, "k1"), cache);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		const forged = await sign(second.privateKey, "k1");

		await expect(validate(forged, cache)).rejects.toThrow("fetch failed");
		const secondError = await validate(forged, cache).catch((e: unknown) => e);
		expect(secondError).toBeInstanceOf(Error);
		expect(secondError).not.toBeInstanceOf(DiscoveryError);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("cools down after a failed reload for consecutive unknown-kid tokens", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		await validate(await sign(first.privateKey, "k1"), cache);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		const unknownKid = await sign(second.privateKey, "k2");

		await expect(validate(unknownKid, cache)).rejects.toThrow("fetch failed");
		const secondError = await validate(unknownKid, cache).catch(
			(e: unknown) => e,
		);
		expect(secondError).toBeInstanceOf(Error);
		expect(secondError).not.toBeInstanceOf(DiscoveryError);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("fetches again once 30 seconds have passed after a failure and clears cooldown on recovery", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		await validate(await sign(first.privateKey, "k1"), cache);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		const unknownKid = await sign(second.privateKey, "k2");

		await expect(validate(unknownKid, cache)).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Still inside the 30 s window: skipped without a new attempt.
		vi.setSystemTime(Date.now() + 15_000);
		await expect(validate(unknownKid, cache)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// 30 s after the failure: retries the fetch.
		vi.setSystemTime(Date.now() + 15_000);
		await expect(validate(unknownKid, cache)).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(3);

		// 30 s later the endpoint recovers and serves the rotated key.
		vi.setSystemTime(Date.now() + 30_000);
		fetchMock.mockImplementation(async () =>
			Response.json({ keys: [firstJwk, secondJwk] }),
		);
		await expect(validate(unknownKid, cache)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(4);
		const recovered = cache.get(endpoint);
		expect(recovered?.jwks.uat).toBeGreaterThanOrEqual(
			recovered?.attemptedAt ?? Number.POSITIVE_INFINITY,
		);
	});

	it("fetches on every attempt when no keys are cached and the endpoint is down", async () => {
		const fetchMock = vi.fn(async () => {
			throw new TypeError("fetch failed");
		});
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const token = await sign(first.privateKey, "k1");

		await expect(validate(token, cache)).rejects.toThrow("fetch failed");
		await expect(validate(token, cache)).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("continues verifying tokens matched by cached keys while the endpoint is down", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const valid = await sign(first.privateKey, "k1");
		await validate(valid, cache);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		const unknownKid = await sign(second.privateKey, "k2");
		await expect(validate(unknownKid, cache)).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(2);

		await expect(validate(valid, cache)).resolves.toMatchObject({
			payload: { sub: "user-1" },
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			label: "non-OK status",
			response: () => new Response("unavailable", { status: 503 }),
		},
		{
			label: "non-JSON body",
			response: () => new Response("<html>502</html>", { status: 200 }),
		},
		{
			label: "malformed JWKS JSON",
			response: () => Response.json({ error: "maintenance" }),
		},
		{
			label: "timeout",
			response: () => {
				const err = new Error("The operation was aborted due to timeout");
				err.name = "TimeoutError";
				return Promise.reject(err);
			},
		},
	])("engages failure cooldown on $label", async ({ response }) => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		await validate(await sign(first.privateKey, "k1"), cache);

		vi.setSystemTime(Date.now() + 31_000);
		fetchMock.mockImplementation(async () => response());
		const unknownKid = await sign(second.privateKey, "k2");

		await expect(validate(unknownKid, cache)).rejects.toThrow();
		await expect(validate(unknownKid, cache)).rejects.toThrow();
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("does not apply failure cooldown once cached keys have expired", async () => {
		const fetchMock = vi.fn(async () => Response.json({ keys: [firstJwk] }));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const valid = await sign(first.privateKey, "k1");
		await validate(valid, cache);

		// Past jose's 10-minute cacheMaxAge, no usable cached keys remain.
		vi.setSystemTime(Date.now() + 601_000);
		fetchMock.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});

		await expect(validate(valid, cache)).rejects.toThrow("fetch failed");
		await expect(validate(valid, cache)).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});
});
