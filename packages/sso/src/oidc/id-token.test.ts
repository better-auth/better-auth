import { exportJWK, generateKeyPair, SignJWT } from "jose";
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
});

describe("OIDC JWKS caching and hardening", async () => {
	const issuer = "https://idp.example.com";
	const clientId = "workforce-client";
	const endpoint = "https://idp.example.com/jwks";
	const first = await generateKeyPair("RS256");
	const second = await generateKeyPair("RS256");
	const firstJwk = { ...(await exportJWK(first.publicKey)), alg: "RS256" };
	const secondJwk = { ...(await exportJWK(second.publicKey)), alg: "RS256" };

	const sign = (privateKey: CryptoKey, kid?: string) =>
		new SignJWT({})
			.setProtectedHeader(kid ? { alg: "RS256", kid } : { alg: "RS256" })
			.setIssuer(issuer)
			.setAudience(clientId)
			.setSubject("user-1")
			.setExpirationTime("1h")
			.setIssuedAt()
			.sign(privateKey);

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("reuses cached keys for 5 minutes and refetches once expired without stale fallback", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({ keys: [{ ...firstJwk, kid: "k1" }] }),
			)
			.mockRejectedValueOnce(new TypeError("idp down"));
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const token = await sign(first.privateKey, "k1");

		await expect(
			validateOIDCIdToken(
				token,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		await expect(
			validateOIDCIdToken(
				token,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Past 5-minute TTL, a failed fetch must never serve stale keys for sign-in.
		vi.setSystemTime(Date.now() + 5 * 60 * 1000);
		await expect(
			validateOIDCIdToken(
				token,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).rejects.toThrow("idp down");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("isolates cached keys per cache instance", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({ keys: [{ ...firstJwk, kid: "k1" }] }),
			)
			.mockResolvedValueOnce(
				Response.json({ keys: [{ ...secondJwk, kid: "k2" }] }),
			);
		vi.stubGlobal("fetch", fetchMock);
		const cacheA = createOIDCJWKSCache();
		const cacheB = createOIDCJWKSCache();

		await expect(
			validateOIDCIdToken(
				await sign(first.privateKey, "k1"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cacheA,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		await expect(
			validateOIDCIdToken(
				await sign(second.privateKey, "k2"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cacheB,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("runs endpoint trust authorization on cache hits", async () => {
		const internalEndpoint = "http://127.0.0.1:8080/jwks";
		const fetchMock = vi.fn(async () =>
			Response.json({ keys: [{ ...firstJwk, kid: "k1" }] }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const token = await sign(first.privateKey, "k1");

		await validateOIDCIdToken(
			token,
			internalEndpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await expect(
			validateOIDCIdToken(
				token,
				internalEndpoint,
				{ audience: clientId, issuer },
				() => false,
				cache,
			),
		).rejects.toThrow(DiscoveryError);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("reloads keys once on signature failure after cooldown and keeps cached keys if reload fails", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({ keys: [{ ...firstJwk, kid: "k1" }] }),
			)
			.mockResolvedValueOnce(new Response("err", { status: 500 }))
			.mockResolvedValueOnce(
				Response.json({ keys: [{ ...secondJwk, kid: "k1" }] }),
			);
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();

		await validateOIDCIdToken(
			await sign(first.privateKey, "k1"),
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);

		vi.setSystemTime(Date.now() + 30_000);
		// Reload fails -> error surfaces, cooldown consumed, original keys retained.
		await expect(
			validateOIDCIdToken(
				await sign(second.privateKey, "k1"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).rejects.toThrow(/500/);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Original key still verifies from cache without fetching.
		await expect(
			validateOIDCIdToken(
				await sign(first.privateKey, "k1"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// After another 30 s cooldown, reload succeeds with rotated key under same kid.
		vi.setSystemTime(Date.now() + 30_000);
		await expect(
			validateOIDCIdToken(
				await sign(second.privateKey, "k1"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("reserves cooldown before I/O, orders overlapping publishes, and never shares hung promises", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const fetchA = Promise.withResolvers<Response>();
		const fetchB = Promise.withResolvers<Response>();
		const fetchC = Promise.withResolvers<Response>();
		const fetchMock = vi
			.fn()
			.mockReturnValueOnce(fetchA.promise)
			.mockReturnValueOnce(fetchB.promise)
			.mockReturnValueOnce(fetchC.promise);
		vi.stubGlobal("fetch", fetchMock);
		const cache = createOIDCJWKSCache();
		const tokenA = await sign(first.privateKey, "old");
		const tokenB = await sign(second.privateKey, "new");

		// Two cold requests do not share a promise; fetchB resolves even while fetchA is hung.
		const reqA = validateOIDCIdToken(
			tokenA,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);
		void reqA.catch(() => {});
		const reqB = validateOIDCIdToken(
			tokenB,
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);
		void reqB.catch(() => {});
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

		fetchB.resolve(Response.json({ keys: [{ ...secondJwk, kid: "new" }] }));
		await expect(reqB).resolves.toMatchObject({ payload: { sub: "user-1" } });

		// Older fetchA finishes later and must not overwrite newer set B.
		fetchA.resolve(Response.json({ keys: [{ ...firstJwk, kid: "old" }] }));
		await reqA.catch(() => {});

		await expect(
			validateOIDCIdToken(
				tokenB,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).resolves.toMatchObject({ payload: { sub: "user-1" } });
		await expect(
			validateOIDCIdToken(
				tokenA,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Past cooldown: first unknown-kid miss starts fetchC and reserves cooldown before I/O.
		vi.setSystemTime(Date.now() + 30_000);
		const inFlightMiss = validateOIDCIdToken(
			await sign(first.privateKey, "missing-1"),
			endpoint,
			{ audience: clientId, issuer },
			() => true,
			cache,
		);
		void inFlightMiss.catch(() => {});
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

		// Concurrent miss while fetchC is still in flight sees reserved cooldown and makes no fetch.
		await expect(
			validateOIDCIdToken(
				await sign(first.privateKey, "missing-2"),
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				cache,
			),
		).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
		expect(fetchMock).toHaveBeenCalledTimes(3);

		fetchC.resolve(Response.json({ keys: [{ ...secondJwk, kid: "new" }] }));
		await expect(inFlightMiss).rejects.toMatchObject({
			code: "ERR_JWKS_NO_MATCHING_KEY",
		});
	});

	it("refuses redirects and enforces the 64 KiB cap without Content-Length", async () => {
		const token = await sign(first.privateKey, "k1");

		const opaque = new Response(null);
		Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => opaque),
		);
		await expect(
			validateOIDCIdToken(
				token,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				createOIDCJWKSCache(),
			),
		).rejects.toThrow(DiscoveryError);

		let cancelled = false;
		const hugeStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(32 * 1024).fill(0x20));
			},
			cancel() {
				cancelled = true;
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(hugeStream, {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		await expect(
			validateOIDCIdToken(
				token,
				endpoint,
				{ audience: clientId, issuer },
				() => true,
				createOIDCJWKSCache(),
			),
		).rejects.toMatchObject({ code: "ERR_JWKS_INVALID" });
		expect(cancelled).toBe(true);
	});
});
