import type { JSONWebKeySet, JWK } from "jose";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteJwksFetch } from "./jwks";
import {
	createJwksCache,
	DEFAULT_JWKS_COOLDOWN_MS,
	DEFAULT_JWKS_TTL_MS,
	getJwksErrorMetadata,
	MAX_JWKS_RESPONSE_BYTES,
	remoteJwks,
	resolveJwksSet,
	verifyJwtWithRefresh,
} from "./jwks";
import { verifyIdToken } from "./verify-id-token";

const ISSUER = "https://idp.example.com";
const AUDIENCE = "client-123";
const JWKS_URL = "https://idp.example.com/.well-known/jwks.json";

let keySeq = 0;

async function makeKey(kid = `key-${++keySeq}`) {
	const { publicKey, privateKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const publicJwk = await exportJWK(publicKey);
	publicJwk.kid = kid;
	publicJwk.alg = "RS256";
	publicJwk.use = "sig";
	return { publicJwk, privateKey, kid };
}

async function signJwt(
	privateKey: CryptoKey,
	kid: string | undefined,
	claims: Record<string, unknown> = {},
) {
	const header = kid ? { alg: "RS256", kid } : { alg: "RS256" };
	return new SignJWT({ sub: "user-1", ...claims })
		.setProtectedHeader(header)
		.setIssuer(ISSUER)
		.setAudience(AUDIENCE)
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);
}

function jwksResponse(...keys: JWK[]) {
	return new Response(JSON.stringify({ keys }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("shared remote JWKS fetcher", () => {
	describe("caching, LRU, and isolation", () => {
		it("caches keys for the TTL and refetches once expired", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const key2 = await makeKey("k2");
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key2.publicJwk));
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			const token1 = await signJwt(key1.privateKey, key1.kid);
			await expect(jwtVerify(token1, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			await expect(jwtVerify(token1, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchMock).toHaveBeenCalledTimes(1);

			vi.setSystemTime(Date.now() + DEFAULT_JWKS_TTL_MS);
			const token2 = await signJwt(key2.privateKey, key2.kid);
			await expect(jwtVerify(token2, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("evicts the least recently used entry when maxEntries is exceeded", async () => {
			const kA = await makeKey("a");
			const kB = await makeKey("b");
			const kC = await makeKey("c");
			const byUrl = new Map<string, JWK>([
				["https://a.example/jwks", kA.publicJwk],
				["https://b.example/jwks", kB.publicJwk],
				["https://c.example/jwks", kC.publicJwk],
			]);
			const fetchMock = vi.fn<RemoteJwksFetch>(async (input) => {
				const url = String(input);
				return jwksResponse(byUrl.get(url)!);
			});
			const cache = createJwksCache({ maxEntries: 2 });
			const getA = remoteJwks(cache, {
				url: "https://a.example/jwks",
				fetch: fetchMock,
			});
			const getB = remoteJwks(cache, {
				url: "https://b.example/jwks",
				fetch: fetchMock,
			});
			const getC = remoteJwks(cache, {
				url: "https://c.example/jwks",
				fetch: fetchMock,
			});

			const tA = await signJwt(kA.privateKey, kA.kid);
			const tB = await signJwt(kB.privateKey, kB.kid);
			const tC = await signJwt(kC.privateKey, kC.kid);

			await jwtVerify(tA, getA); // cache: [A]
			await jwtVerify(tB, getB); // cache: [A, B]
			await jwtVerify(tA, getA); // touch A -> cache: [B, A]
			await jwtVerify(tC, getC); // evict B -> cache: [A, C]
			expect(cache.size).toBe(2);
			expect(fetchMock).toHaveBeenCalledTimes(3);

			// A is still cached; B was evicted and must refetch.
			await jwtVerify(tA, getA);
			expect(fetchMock).toHaveBeenCalledTimes(3);
			await jwtVerify(tB, getB);
			expect(fetchMock).toHaveBeenCalledTimes(4);
		});

		it("isolates cached keys per cache instance", async () => {
			const key1 = await makeKey("inst-1");
			const key2 = await makeKey("inst-2");
			const fetch1 = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(key1.publicJwk),
			);
			const fetch2 = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(key2.publicJwk),
			);
			const cache1 = createJwksCache();
			const cache2 = createJwksCache();

			const token1 = await signJwt(key1.privateKey, key1.kid);
			const token2 = await signJwt(key2.privateKey, key2.kid);

			await jwtVerify(
				token1,
				remoteJwks(cache1, { url: JWKS_URL, fetch: fetch1 }),
			);
			await jwtVerify(
				token2,
				remoteJwks(cache2, { url: JWKS_URL, fetch: fetch2 }),
			);

			expect(fetch1).toHaveBeenCalledTimes(1);
			expect(fetch2).toHaveBeenCalledTimes(1);
		});

		it("partitions cache entries by headers and scope, normalizing header order and case", async () => {
			const keyA = await makeKey("hdr-a");
			const keyB = await makeKey("hdr-b");
			const fetchMock = vi.fn<RemoteJwksFetch>(async (_input, init) => {
				const tenant = new Headers(init?.headers).get("x-tenant");
				return jwksResponse(tenant === "a" ? keyA.publicJwk : keyB.publicJwk);
			});
			const cache = createJwksCache();

			const tA = await signJwt(keyA.privateKey, keyA.kid);
			const tB = await signJwt(keyB.privateKey, keyB.kid);

			await jwtVerify(
				tA,
				remoteJwks(cache, {
					url: JWKS_URL,
					headers: { "X-Tenant": "a", "X-Other": "1" },
					fetch: fetchMock,
				}),
			);
			// Different header value -> separate cache entry.
			await jwtVerify(
				tB,
				remoteJwks(cache, {
					url: JWKS_URL,
					headers: { "X-Tenant": "b", "X-Other": "1" },
					fetch: fetchMock,
				}),
			);
			// Equivalent headers with different case and order -> cache hit.
			await jwtVerify(
				tA,
				remoteJwks(cache, {
					url: JWKS_URL,
					headers: { "x-other": "1", "x-tenant": "a" },
					fetch: fetchMock,
				}),
			);
			// Explicit scope partitions the same URL even without headers.
			await jwtVerify(
				tB,
				remoteJwks(cache, {
					url: JWKS_URL,
					scope: "discovery-2",
					fetch: fetchMock,
				}),
			);

			expect(fetchMock).toHaveBeenCalledTimes(3);
			expect(cache.size).toBe(3);
		});

		it("does not negatively cache cold failures", async () => {
			const key = await makeKey();
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockRejectedValueOnce(new TypeError("offline"))
				.mockResolvedValueOnce(jwksResponse(key.publicJwk));
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });
			const token = await signJwt(key.privateKey, key.kid);

			await expect(jwtVerify(token, getKey)).rejects.toThrow("offline");
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});
	});

	describe("cooldown and key rotation", () => {
		it("reserves the cooldown before I/O so concurrent misses and failures consume it", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const unknown = await makeKey("unknown");
			const refetch = Promise.withResolvers<Response>();
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockReturnValueOnce(refetch.promise);
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			await jwtVerify(await signJwt(key1.privateKey, key1.kid), getKey);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Still inside cooldown from the initial fetch: must not refetch.
			vi.setSystemTime(Date.now() + DEFAULT_JWKS_COOLDOWN_MS - 1);
			await expect(
				jwtVerify(await signJwt(unknown.privateKey, "made-up-0"), getKey),
			).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Past cooldown: first unknown kid starts a refetch and reserves cooldown before I/O.
			vi.setSystemTime(Date.now() + 1);
			const inFlight = jwtVerify(
				await signJwt(unknown.privateKey, "made-up-1"),
				getKey,
			);
			void inFlight.catch(() => {});
			await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

			// Concurrent second unknown kid sees the reserved cooldown and makes no fetch.
			await expect(
				jwtVerify(await signJwt(unknown.privateKey, "made-up-2"), getKey),
			).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
			expect(fetchMock).toHaveBeenCalledTimes(2);

			// Even when the first refetch fails, the cooldown remains consumed.
			refetch.resolve(new Response("boom", { status: 500 }));
			await expect(inFlight).rejects.toThrow(/500/);
			await expect(
				jwtVerify(await signJwt(unknown.privateKey, "made-up-3"), getKey),
			).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
			expect(fetchMock).toHaveBeenCalledTimes(2);

			// Original cached key still verifies without refetching.
			await expect(
				jwtVerify(await signJwt(key1.privateKey, key1.kid), getKey),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("honors a custom cooldownMs", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const key2 = await makeKey("k2");
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk, key2.publicJwk));
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, {
				url: JWKS_URL,
				fetch: fetchMock,
				cooldownMs: 60_000,
			});

			await jwtVerify(await signJwt(key1.privateKey, key1.kid), getKey);

			vi.setSystemTime(Date.now() + 59_999);
			await expect(
				jwtVerify(await signJwt(key2.privateKey, key2.kid), getKey),
			).rejects.toMatchObject({ code: "ERR_JWKS_NO_MATCHING_KEY" });
			expect(fetchMock).toHaveBeenCalledTimes(1);

			vi.setSystemTime(Date.now() + 1);
			await expect(
				jwtVerify(await signJwt(key2.privateKey, key2.kid), getKey),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("retries once through refresh() in verifyIdToken on signature failure after cooldown", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("same-kid");
			const key2 = await makeKey("same-kid");
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key2.publicJwk));
			const cache = createJwksCache();
			const jwks = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			await verifyIdToken(await signJwt(key1.privateKey, "same-kid"), {
				jwks,
				issuer: ISSUER,
				audience: AUDIENCE,
			});

			// Inside cooldown: signature failure does not refetch.
			vi.setSystemTime(Date.now() + DEFAULT_JWKS_COOLDOWN_MS - 1);
			await expect(
				verifyIdToken(await signJwt(key2.privateKey, "same-kid"), {
					jwks,
					issuer: ISSUER,
					audience: AUDIENCE,
				}),
			).rejects.toMatchObject({
				code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
			});
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Outside cooldown: retries once through refresh() and succeeds.
			vi.setSystemTime(Date.now() + 1);
			await expect(
				verifyIdToken(await signJwt(key2.privateKey, "same-kid"), {
					jwks,
					issuer: ISSUER,
					audience: AUDIENCE,
				}),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("refetches at most once per verification when an unknown kid also fails signature verification", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const key2 = await makeKey("k2");
			const attacker = await makeKey("k2");
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk, key2.publicJwk));
			const cache = createJwksCache();
			const jwks = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			await verifyIdToken(await signJwt(key1.privateKey, "k1"), {
				jwks,
				issuer: ISSUER,
				audience: AUDIENCE,
			});

			vi.setSystemTime(Date.now() + DEFAULT_JWKS_COOLDOWN_MS);
			await expect(
				verifyIdToken(await signJwt(attacker.privateKey, "k2"), {
					jwks,
					issuer: ISSUER,
					audience: AUDIENCE,
				}),
			).rejects.toMatchObject({
				code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("reuses the refreshed entry without refetching if it is evicted between refresh and retry", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const keyOld = await makeKey("same-kid");
			const keyNew = await makeKey("same-kid");
			const keyOther = await makeKey("other");
			const tokenOld = await signJwt(keyOld.privateKey, "same-kid");
			const tokenNew = await signJwt(keyNew.privateKey, "same-kid");
			const tokenOther = await signJwt(keyOther.privateKey, "other");
			const cache = createJwksCache({ maxEntries: 1 });
			let targetFetches = 0;
			const fetchMock = vi.fn<RemoteJwksFetch>(async (input) => {
				if (String(input).endsWith("/other")) {
					return jwksResponse(keyOther.publicJwk);
				}
				targetFetches += 1;
				return jwksResponse(
					targetFetches === 1 ? keyOld.publicJwk : keyNew.publicJwk,
				);
			});
			const otherJwks = remoteJwks(cache, {
				url: "https://idp.example.com/other",
				fetch: fetchMock,
			});
			let authorizeCalls = 0;
			const targetJwks = remoteJwks(cache, {
				url: JWKS_URL,
				fetch: fetchMock,
				async authorize() {
					authorizeCalls += 1;
					// Call 1: initial verify (keyOld). Call 2: first attempt of rotated token.
					// Call 3: attempt.refresh(). Call 4: retry getKey -> evict target right before retry reads cache.
					if (authorizeCalls === 4) {
						await jwtVerify(tokenOther, otherJwks);
					}
				},
			});

			await verifyIdToken(tokenOld, {
				jwks: targetJwks,
				issuer: ISSUER,
				audience: AUDIENCE,
			});
			expect(targetFetches).toBe(1);

			vi.setSystemTime(Date.now() + DEFAULT_JWKS_COOLDOWN_MS);
			await expect(
				verifyIdToken(tokenNew, {
					jwks: targetJwks,
					issuer: ISSUER,
					audience: AUDIENCE,
				}),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			// Initial fetch (1) + single refresh fetch (2); eviction before retry must not trigger a 3rd fetch.
			expect(targetFetches).toBe(2);
		});

		it("iterates JWKSMultipleMatchingKeys candidates for kid-less tokens and refreshes once after cooldown", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const key2 = await makeKey("k2");
			const key3 = await makeKey("k3");
			const fetchMock = vi
				.fn<RemoteJwksFetch>()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk, key2.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key2.publicJwk, key3.publicJwk));
			const jwks = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
			});

			// Kid-less token signed by second key in a multi-key set verifies without refetching.
			const token2 = await signJwt(key2.privateKey, undefined);
			await expect(
				verifyJwtWithRefresh(token2, jwks, {
					issuer: ISSUER,
					audience: AUDIENCE,
					algorithms: ["RS256"],
				}),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Kid-less token signed by rotated key3 triggers one refresh after cooldown and verifies.
			vi.setSystemTime(Date.now() + DEFAULT_JWKS_COOLDOWN_MS);
			const token3 = await signJwt(key3.privateKey, undefined);
			await expect(
				verifyJwtWithRefresh(token3, jwks, {
					issuer: ISSUER,
					audience: AUDIENCE,
					algorithms: ["RS256"],
				}),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});
	});

	describe("concurrency and Workers safety", () => {
		it("does not share in-flight promises so a hung fetch never blocks another request", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockReturnValueOnce(new Promise(() => {}))
				.mockResolvedValueOnce(jwksResponse(key.publicJwk));
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, {
				url: JWKS_URL,
				fetch: fetchMock,
				timeoutMs: 5_000,
			});

			vi.useFakeTimers();
			const hung = jwtVerify(token, getKey);
			void hung.catch(() => {});
			await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

			// Second request must resolve immediately via its own fetch.
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);

			// First request eventually times out on its own deadline.
			const hungExpect = expect(hung).rejects.toMatchObject({
				code: "ERR_JWKS_TIMEOUT",
			});
			await vi.advanceTimersByTimeAsync(5_000);
			await hungExpect;
		});

		it("publishes results in fetch-start order so an older fetch cannot overwrite a newer set", async () => {
			const keyA = await makeKey("old");
			const keyB = await makeKey("new");
			const fetchA = Promise.withResolvers<Response>();
			const fetchB = Promise.withResolvers<Response>();
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockReturnValueOnce(fetchA.promise)
				.mockReturnValueOnce(fetchB.promise);
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			const tokenA = await signJwt(keyA.privateKey, keyA.kid);
			const tokenB = await signJwt(keyB.privateKey, keyB.kid);

			// Start fetch A first (sequence 1), then fetch B (sequence 2).
			const reqA = jwtVerify(tokenA, getKey);
			void reqA.catch(() => {});
			const reqB = jwtVerify(tokenB, getKey);
			void reqB.catch(() => {});
			await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

			// Fetch B finishes first and publishes keyB.
			fetchB.resolve(jwksResponse(keyB.publicJwk));
			await expect(reqB).resolves.toMatchObject({ payload: { sub: "user-1" } });

			// Fetch A finishes later with keyA: must NOT overwrite keyB in the cache.
			fetchA.resolve(jwksResponse(keyA.publicJwk));
			await reqA.catch(() => {});

			// Cache must still hold keyB (verifies without fetching) and NOT keyA.
			await expect(jwtVerify(tokenB, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			await expect(jwtVerify(tokenA, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});
	});

	describe("authorize hook", () => {
		it("runs authorize on initial fetch, cache hits, stale fallback, and refresh", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			let allowed = true;
			const authorize = vi.fn(async (_url: string) => {
				if (!allowed) throw new Error("untrusted jwks url");
			});
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key.publicJwk))
				.mockRejectedValueOnce(new TypeError("upstream down"));
			const cache = createJwksCache();
			const getKey = remoteJwks(cache, {
				url: JWKS_URL,
				fetch: fetchMock,
				authorize,
				staleIfError: { maxAgeMs: 10 * 60 * 1000 },
			});

			// Initial fetch calls authorize.
			await jwtVerify(token, getKey);
			expect(authorize).toHaveBeenCalledTimes(1);

			// Cache hit calls authorize without fetching.
			await jwtVerify(token, getKey);
			expect(authorize).toHaveBeenCalledTimes(2);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Revoking policy rejects a cache hit before returning cached keys.
			allowed = false;
			await expect(jwtVerify(token, getKey)).rejects.toThrow(
				"untrusted jwks url",
			);
			expect(authorize).toHaveBeenCalledTimes(3);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Re-allow, advance past TTL, fail refresh -> stale fallback ran authorize.
			allowed = true;
			vi.setSystemTime(Date.now() + DEFAULT_JWKS_TTL_MS + 1);
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(authorize).toHaveBeenCalledTimes(4);

			// Revoking policy rejects stale fallback during cooldown too.
			allowed = false;
			await expect(jwtVerify(token, getKey)).rejects.toThrow(
				"untrusted jwks url",
			);
			expect(authorize).toHaveBeenCalledTimes(5);

			// refresh() also runs authorize before touching cooldown or fetch.
			await expect(getKey.refresh()).rejects.toThrow("untrusted jwks url");
			expect(authorize).toHaveBeenCalledTimes(6);
		});
	});

	describe("transport hardening", () => {
		it.each([301, 302, 303, 307, 308])(
			"refuses HTTP %i redirect responses with redirect: manual",
			async (status) => {
				const key = await makeKey();
				const token = await signJwt(key.privateKey, key.kid);
				const fetchMock = vi.fn<RemoteJwksFetch>(
					async () =>
						new Response(null, {
							status,
							headers: { location: "http://169.254.169.254/latest" },
						}),
				);
				const getKey = remoteJwks(createJwksCache(), {
					url: JWKS_URL,
					fetch: fetchMock,
				});

				await expect(jwtVerify(token, getKey)).rejects.toThrow(
					/refuse redirects/,
				);
				expect(fetchMock).toHaveBeenCalledWith(
					JWKS_URL,
					expect.objectContaining({ redirect: "manual" }),
				);
			},
		);

		it("refuses opaque redirect responses and redirected responses", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);

			const opaque = new Response(null);
			Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
			const fetchOpaque = vi.fn<RemoteJwksFetch>(async () => opaque);
			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), { url: JWKS_URL, fetch: fetchOpaque }),
				),
			).rejects.toThrow(/refuse redirects/);

			const redirected = jwksResponse(key.publicJwk);
			Object.defineProperty(redirected, "redirected", { value: true });
			const fetchRedirected = vi.fn<RemoteJwksFetch>(async () => redirected);
			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), {
						url: JWKS_URL,
						fetch: fetchRedirected,
					}),
				),
			).rejects.toThrow(/refuse redirects/);
		});

		it.each([201, 204, 404, 500])(
			"rejects non-200 status %i",
			async (status) => {
				const key = await makeKey();
				const token = await signJwt(key.privateKey, key.kid);
				const fetchMock = vi.fn<RemoteJwksFetch>(
					async () => new Response(null, { status }),
				);
				const getKey = remoteJwks(createJwksCache(), {
					url: JWKS_URL,
					fetch: fetchMock,
				});

				await expect(jwtVerify(token, getKey)).rejects.toThrow(
					new RegExp(`${status}`),
				);
			},
		);

		it("requires a JSON content-type and accepts application/jwk-set+json", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);

			const badTypeFetch = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(JSON.stringify({ keys: [key.publicJwk] }), {
						status: 200,
						headers: { "content-type": "text/plain" },
					}),
			);
			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), { url: JWKS_URL, fetch: badTypeFetch }),
				),
			).rejects.toMatchObject({ code: "ERR_JWKS_INVALID" });

			const missingTypeFetch = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(JSON.stringify({ keys: [key.publicJwk] }), {
						status: 200,
					}),
			);
			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), {
						url: JWKS_URL,
						fetch: missingTypeFetch,
					}),
				),
			).rejects.toMatchObject({ code: "ERR_JWKS_INVALID" });

			const jwkSetTypeFetch = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(JSON.stringify({ keys: [key.publicJwk] }), {
						status: 200,
						headers: {
							"content-type": "application/jwk-set+json; charset=utf-8",
						},
					}),
			);
			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), {
						url: JWKS_URL,
						fetch: jwkSetTypeFetch,
					}),
				),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
		});

		it("enforces the 64 KiB cap while streaming without a Content-Length header", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			let chunksRead = 0;
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					chunksRead++;
					controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
				},
				cancel() {
					cancelled = true;
				},
			});
			const fetchMock = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(stream, {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			);
			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
			});

			await expect(jwtVerify(token, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
			});
			expect(cancelled).toBe(true);
			// Stopped right after crossing 64 KiB (5 x 16 KiB = 80 KiB).
			expect(chunksRead).toBeLessThanOrEqual(6);
		});

		it("accepts a response at the exact 64 KiB boundary", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const base = JSON.stringify({ keys: [key.publicJwk] });
			const padded = base + " ".repeat(MAX_JWKS_RESPONSE_BYTES - base.length);
			expect(new TextEncoder().encode(padded).byteLength).toBe(
				MAX_JWKS_RESPONSE_BYTES,
			);
			const fetchMock = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(padded, {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			);

			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), { url: JWKS_URL, fetch: fetchMock }),
				),
			).resolves.toMatchObject({ payload: { sub: "user-1" } });
		});

		it("applies the 5 s deadline to the response body read", async () => {
			vi.useFakeTimers();
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			let aborted = false;
			const fetchMock = vi.fn<RemoteJwksFetch>(async (_input, init) => {
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				const stalledBody = new ReadableStream<Uint8Array>({
					start() {
						// Never enqueues or closes.
					},
				});
				return new Response(stalledBody, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			});
			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
			});

			const pending = expect(jwtVerify(token, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_TIMEOUT",
			});
			await vi.advanceTimersByTimeAsync(5_000);
			await pending;
			expect(aborted).toBe(true);
		});

		it("preserves an async transport abort cause on JWKSTimeout", async () => {
			vi.useFakeTimers();
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const abortCause = Object.assign(new Error("request aborted"), {
				code: "ERR_CIMD_REQUEST_ABORTED",
			});
			const fetchMock = vi.fn<RemoteJwksFetch>(
				(_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener(
							"abort",
							() => {
								// Reject after more than three microtasks to verify the macrotask wait.
								void Promise.resolve()
									.then(() => Promise.resolve())
									.then(() => Promise.resolve())
									.then(() => Promise.resolve())
									.then(() => Promise.resolve())
									.then(() => reject(abortCause));
							},
							{ once: true },
						);
					}),
			);
			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
			});

			let caught: unknown;
			const pending = jwtVerify(token, getKey).catch((error) => {
				caught = error;
			});
			await vi.advanceTimersByTimeAsync(5_000);
			await pending;
			expect(caught).toMatchObject({
				code: "ERR_JWKS_TIMEOUT",
				cause: abortCause,
			});
		});

		it("records unified error metadata for HTTP status, redirect, and body timeout failures", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);

			const statusErr = await jwtVerify(
				token,
				remoteJwks(createJwksCache(), {
					url: JWKS_URL,
					fetch: async () => new Response(null, { status: 503 }),
				}),
			).catch((error) => error);
			expect(getJwksErrorMetadata(statusErr)).toEqual({
				kind: "http-status",
				status: 503,
			});

			const redirectErr = await jwtVerify(
				token,
				remoteJwks(createJwksCache(), {
					url: JWKS_URL,
					fetch: async () =>
						new Response(null, {
							status: 302,
							headers: { location: "https://other.example/jwks" },
						}),
				}),
			).catch((error) => error);
			expect(getJwksErrorMetadata(redirectErr)).toEqual({
				kind: "redirect",
				status: 302,
				location: "https://other.example/jwks",
			});

			vi.useFakeTimers();
			const bodyTimeoutPromise = jwtVerify(
				token,
				remoteJwks(createJwksCache(), {
					url: JWKS_URL,
					fetch: async () =>
						new Response(new ReadableStream<Uint8Array>({ start() {} }), {
							status: 200,
							headers: { "content-type": "application/json" },
						}),
				}),
			).catch((error) => error);
			await vi.advanceTimersByTimeAsync(5_000);
			const bodyTimeoutErr = await bodyTimeoutPromise;
			expect(getJwksErrorMetadata(bodyTimeoutErr)).toEqual({
				kind: "body-timeout",
			});
		});

		it("rejects malformed JWKS JSON without caching it", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const cache = createJwksCache();
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(
					new Response("{not-json", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				)
				.mockResolvedValueOnce(
					new Response(JSON.stringify({ keys: [null] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				)
				.mockResolvedValueOnce(jwksResponse(key.publicJwk));
			const getKey = remoteJwks(cache, { url: JWKS_URL, fetch: fetchMock });

			await expect(jwtVerify(token, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
			});
			expect(cache.size).toBe(0);
			await expect(jwtVerify(token, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
			});
			expect(cache.size).toBe(0);
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(cache.size).toBe(1);
		});

		it("applies custom validate before caching", async () => {
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const cache = createJwksCache();
			const fetchMock = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(key.publicJwk),
			);
			const getKey = remoteJwks(cache, {
				url: JWKS_URL,
				fetch: fetchMock,
				validate: (_body): JSONWebKeySet => {
					throw new Error("rejected by custom validator");
				},
			});

			await expect(jwtVerify(token, getKey)).rejects.toThrow(
				"rejected by custom validator",
			);
			expect(cache.size).toBe(0);
		});
	});

	describe("stale-if-error", () => {
		it("never serves expired keys when staleIfError is omitted", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key.publicJwk))
				.mockRejectedValue(new TypeError("network error"));
			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
			});

			await jwtVerify(token, getKey);
			vi.setSystemTime(Date.now() + DEFAULT_JWKS_TTL_MS + 1);
			await expect(jwtVerify(token, getKey)).rejects.toThrow("network error");
			// No negative caching when no usable keys remain.
			await expect(jwtVerify(token, getKey)).rejects.toThrow("network error");
			expect(fetchMock).toHaveBeenCalledTimes(3);
		});

		it("serves stale keys within maxAgeMs and stops once maxAgeMs passes", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key = await makeKey();
			const token = await signJwt(key.privateKey, key.kid);
			const onStale = vi.fn();
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key.publicJwk))
				.mockRejectedValue(new TypeError("upstream down"));
			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
				staleIfError: {
					maxAgeMs: 10 * 60 * 1000,
					onStale,
				},
			});

			const start = Date.now();
			await jwtVerify(token, getKey);

			// Expired but within 10m grace -> falls back and serves stale.
			vi.setSystemTime(start + 6 * 60 * 1000);
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(onStale).toHaveBeenCalledTimes(1);

			// Inside cooldown -> serves stale without refetching.
			vi.setSystemTime(start + 6 * 60 * 1000 + 5_000);
			await expect(jwtVerify(token, getKey)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);

			// Past maxAgeMs -> rejects with the fetch error.
			vi.setSystemTime(start + 10 * 60 * 1000 + 1);
			await expect(jwtVerify(token, getKey)).rejects.toThrow("upstream down");
		});

		it("records lastError only for non-stale fetches and clears it on publish", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const start = Date.now();
			const key = await makeKey("k1");
			const token = await signJwt(key.privateKey, "k1");
			const missingToken = await signJwt(key.privateKey, "missing");
			let releaseOlder!: () => void;
			const olderHeld = new Promise<void>((resolve) => {
				releaseOlder = resolve;
			});
			const seenCooldownErrors: unknown[] = [];
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(jwksResponse(key.publicJwk))
				.mockImplementationOnce(async () => {
					await olderHeld;
					return new Response("older failure", { status: 404 });
				})
				.mockResolvedValueOnce(jwksResponse(key.publicJwk))
				.mockResolvedValueOnce(new Response("newer outage", { status: 503 }));

			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				ttlMs: 20_000,
				cooldownMs: 10_000,
				fetch: fetchMock,
				staleIfError: {
					maxAgeMs: 120_000,
					canFallback({ error, fromCooldown }) {
						if (fromCooldown) seenCooldownErrors.push(error);
						return true;
					},
				},
			});

			// T=0: seq 1 caches k1.
			await jwtVerify(token, getKey);
			// T=11s: seq 2 (older refetch) starts and is held.
			vi.setSystemTime(start + 11_000);
			const older = jwtVerify(missingToken, getKey).catch(() => {});
			await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

			// T=22s: seq 1 expired; seq 3 publishes newer entry (clears lastError).
			vi.setSystemTime(start + 22_000);
			await jwtVerify(token, getKey);
			expect(fetchMock).toHaveBeenCalledTimes(3);

			// Older seq 2 now fails with 404; must NOT record lastError onto newer seq 3.
			releaseOlder();
			await older;

			// T=43s: seq 3 expired; no lastError from seq 2, so fetch #4 runs and fails with 503.
			vi.setSystemTime(start + 43_000);
			await jwtVerify(token, getKey);
			expect(fetchMock).toHaveBeenCalledTimes(4);

			// T=45s: inside cooldown -> serves stale with seq 4's 503 error (not seq 2's 404).
			vi.setSystemTime(start + 45_000);
			await jwtVerify(token, getKey);
			expect(seenCooldownErrors).toHaveLength(1);
			expect((seenCooldownErrors[0] as Error)?.message).toContain("503");
		});

		it("snapshots headers at resolver creation so later Headers mutation cannot cross-contaminate partitions", async () => {
			const keyA = await makeKey("tenant-a");
			const keyB = await makeKey("tenant-b");
			const tokenA = await signJwt(keyA.privateKey, "tenant-a");
			const tokenB = await signJwt(keyB.privateKey, "tenant-b");
			const seenTenants: (string | null)[] = [];
			const fetchMock = vi.fn<RemoteJwksFetch>(async (_input, init) => {
				const tenant = new Headers(init?.headers).get("x-tenant");
				seenTenants.push(tenant);
				return jwksResponse(tenant === "a" ? keyA.publicJwk : keyB.publicJwk);
			});

			const cache = createJwksCache();
			const sharedHeaders = new Headers({ "x-tenant": "a" });
			const resolverA = remoteJwks(cache, {
				url: JWKS_URL,
				headers: sharedHeaders,
				fetch: fetchMock,
			});
			// Mutate the caller's Headers object before resolverA ever fetches.
			sharedHeaders.set("x-tenant", "b");

			await expect(jwtVerify(tokenA, resolverA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(seenTenants).toEqual(["a"]);
			// A fresh resolver for tenant A must not have received tenant B's keys.
			const anotherA = remoteJwks(cache, {
				url: JWKS_URL,
				headers: { "x-tenant": "a" },
				fetch: fetchMock,
			});
			await expect(jwtVerify(tokenB, anotherA)).rejects.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("does not serve expired stale keys during cooldown while an expiry refresh is still in flight with no failure yet", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const revokedKey = await makeKey("revoked-key");
			const replacementKey = await makeKey("replacement-key");
			const revokedToken = await signJwt(revokedKey.privateKey, "revoked-key");
			let releasePending!: () => void;
			const pendingHeld = new Promise<void>((resolve) => {
				releasePending = resolve;
			});
			const fetchMock = vi
				.fn<RemoteJwksFetch>()
				.mockResolvedValueOnce(jwksResponse(revokedKey.publicJwk))
				.mockImplementationOnce(async () => {
					await pendingHeld;
					return jwksResponse(replacementKey.publicJwk);
				})
				.mockResolvedValueOnce(jwksResponse(replacementKey.publicJwk));

			const getKey = remoteJwks(createJwksCache(), {
				url: JWKS_URL,
				fetch: fetchMock,
				staleIfError: {
					maxAgeMs: 10 * 60 * 1000,
				},
			});

			await jwtVerify(revokedToken, getKey);

			// Expire the entry (still within 10m stale grace). Start refresh #2 and hold it.
			vi.setSystemTime(Date.now() + 6 * 60 * 1000);
			const first = jwtVerify(revokedToken, getKey).catch((e) => e);
			await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

			// While refresh #2 is still pending with no failure, a concurrent request must NOT
			// serve the expired revoked key via cooldown fallback; it refreshes and rejects.
			await expect(jwtVerify(revokedToken, getKey)).rejects.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			expect(fetchMock).toHaveBeenCalledTimes(3);

			releasePending();
			await first;
		});

		it("does not reinstate superseded keys when a newer entry is evicted while an older fetch is still in flight", async () => {
			const oldKey = await makeKey("dropped-key");
			const newKey = await makeKey("current-key");
			const otherKey = await makeKey("other-issuer-key");
			const oldToken = await signJwt(oldKey.privateKey, "dropped-key");
			const newToken = await signJwt(newKey.privateKey, "current-key");
			const otherToken = await signJwt(otherKey.privateKey, "other-issuer-key");

			let releaseOlder!: () => void;
			const olderHeld = new Promise<void>((resolve) => {
				releaseOlder = resolve;
			});
			let urlACalls = 0;
			const fetchA = vi.fn<RemoteJwksFetch>(async () => {
				urlACalls += 1;
				if (urlACalls === 1) {
					await olderHeld;
					return jwksResponse(oldKey.publicJwk);
				}
				return jwksResponse(newKey.publicJwk);
			});
			const fetchB = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(otherKey.publicJwk),
			);

			const cache = createJwksCache({ maxEntries: 1 });
			const getKeyA = remoteJwks(cache, {
				url: "https://issuer-a.example.com/.well-known/jwks.json",
				fetch: fetchA,
			});
			const getKeyB = remoteJwks(cache, {
				url: "https://issuer-b.example.com/.well-known/jwks.json",
				fetch: fetchB,
			});

			// Fetch #1 for A starts first (older sequence) and hangs.
			const olderVerify = jwtVerify(oldToken, getKeyA).catch((e) => e);
			await vi.waitFor(() => expect(fetchA).toHaveBeenCalledTimes(1));

			// Fetch #2 for A starts later and publishes current-key (dropping dropped-key).
			await expect(jwtVerify(newToken, getKeyA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchA).toHaveBeenCalledTimes(2);

			// Evict A from the 1-entry LRU by caching B.
			await expect(jwtVerify(otherToken, getKeyB)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});

			// Older fetch #1 now resolves with dropped-key after A's newer entry was
			// evicted; it must retry once with a fresh sequence so neither the
			// pending verification nor the cache trusts dropped-key.
			releaseOlder();
			await expect(olderVerify).resolves.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			expect(fetchA).toHaveBeenCalledTimes(3);

			// Subsequent verifications use the retried post-rotation keys.
			await expect(jwtVerify(oldToken, getKeyA)).rejects.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			await expect(jwtVerify(newToken, getKeyA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchA).toHaveBeenCalledTimes(3);
		});

		it("retries a stale-after-eviction fetch so a pending verification accepts the newly rotated key", async () => {
			const oldKey = await makeKey("dropped-key");
			const newKey = await makeKey("current-key");
			const otherKey = await makeKey("other-issuer-key");
			const newToken = await signJwt(newKey.privateKey, "current-key");
			const otherToken = await signJwt(otherKey.privateKey, "other-issuer-key");

			let releaseOlder!: () => void;
			const olderHeld = new Promise<void>((resolve) => {
				releaseOlder = resolve;
			});
			let urlACalls = 0;
			const fetchA = vi.fn<RemoteJwksFetch>(async () => {
				urlACalls += 1;
				if (urlACalls === 1) {
					await olderHeld;
					return jwksResponse(oldKey.publicJwk);
				}
				return jwksResponse(newKey.publicJwk);
			});
			const fetchB = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(otherKey.publicJwk),
			);

			const cache = createJwksCache({ maxEntries: 1 });
			const getKeyA = remoteJwks(cache, {
				url: "https://issuer-a-accept.example.com/.well-known/jwks.json",
				fetch: fetchA,
			});
			const getKeyB = remoteJwks(cache, {
				url: "https://issuer-b-accept.example.com/.well-known/jwks.json",
				fetch: fetchB,
			});

			// Fetch #1 for A starts first (returns oldKey) while verifying newToken.
			const pendingVerify = jwtVerify(newToken, getKeyA);
			await vi.waitFor(() => expect(fetchA).toHaveBeenCalledTimes(1));

			// Fetch #2 for A publishes newKey, then B evicts A.
			await expect(jwtVerify(newToken, getKeyA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			await expect(jwtVerify(otherToken, getKeyB)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});

			// Releasing fetch #1 triggers the single post-eviction retry (call #3)
			// which loads newKey and lets pendingVerify accept newToken.
			releaseOlder();
			await expect(pendingVerify).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchA).toHaveBeenCalledTimes(3);
		});

		it("discards the retry if the cache invalidates both loads", async () => {
			const cache = createJwksCache();
			const key = await makeKey();
			const fetch = vi.fn<RemoteJwksFetch>(async () => {
				cache.clear();
				return jwksResponse(key.publicJwk);
			});
			const resolver = remoteJwks(cache, { url: JWKS_URL, fetch });

			await expect(resolveJwksSet(resolver, key.kid)).rejects.toMatchObject({
				code: "ERR_JWKS_NO_MATCHING_KEY",
			});
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(cache.size).toBe(0);

			fetch.mockResolvedValueOnce(jwksResponse(key.publicJwk));
			await expect(resolveJwksSet(resolver, key.kid)).resolves.toEqual({
				keys: [key.publicJwk],
			});
		});

		it("reports onFetchError once when a stale-after-eviction retry rejects", async () => {
			const oldKey = await makeKey("dropped-key");
			const newKey = await makeKey("current-key");
			const otherKey = await makeKey("other-issuer-key");
			const newToken = await signJwt(newKey.privateKey, "current-key");
			const otherToken = await signJwt(otherKey.privateKey, "other-issuer-key");

			let releaseOlder!: () => void;
			const olderHeld = new Promise<void>((resolve) => {
				releaseOlder = resolve;
			});
			const retryError = new TypeError("post-eviction retry failed");
			let urlACalls = 0;
			const fetchA = vi.fn<RemoteJwksFetch>(async () => {
				urlACalls += 1;
				if (urlACalls === 1) {
					await olderHeld;
					return jwksResponse(oldKey.publicJwk);
				}
				if (urlACalls === 2) {
					return jwksResponse(newKey.publicJwk);
				}
				throw retryError;
			});
			const fetchB = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(otherKey.publicJwk),
			);
			const onFetchError = vi.fn();

			const cache = createJwksCache({ maxEntries: 1 });
			const getKeyA = remoteJwks(cache, {
				url: "https://issuer-a-retry-err.example.com/.well-known/jwks.json",
				fetch: fetchA,
				onFetchError,
			});
			const getKeyB = remoteJwks(cache, {
				url: "https://issuer-b-retry-err.example.com/.well-known/jwks.json",
				fetch: fetchB,
			});

			const pendingVerify = jwtVerify(newToken, getKeyA).catch((e) => e);
			await vi.waitFor(() => expect(fetchA).toHaveBeenCalledTimes(1));

			await expect(jwtVerify(newToken, getKeyA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			await expect(jwtVerify(otherToken, getKeyB)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});

			releaseOlder();
			await expect(pendingVerify).resolves.toBe(retryError);
			expect(fetchA).toHaveBeenCalledTimes(3);
			expect(onFetchError).toHaveBeenCalledTimes(1);
			expect(onFetchError).toHaveBeenCalledWith(
				expect.objectContaining({
					error: retryError,
					stale: false,
					cached: false,
				}),
			);
		});

		it("preserves terminal-failure ordering across eviction so an older pending refresh retries instead of publishing", async () => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const start = Date.now();
			const oldKey = await makeKey("pre-terminal-key");
			const otherKey = await makeKey("evictor-key");
			const oldToken = await signJwt(oldKey.privateKey, "pre-terminal-key");
			const missingToken = await signJwt(oldKey.privateKey, "unknown-kid");
			const otherToken = await signJwt(otherKey.privateKey, "evictor-key");

			let releaseRefresh2!: () => void;
			const refresh2Held = new Promise<void>((resolve) => {
				releaseRefresh2 = resolve;
			});
			let callsA = 0;
			const fetchA = vi.fn<RemoteJwksFetch>(async () => {
				callsA += 1;
				if (callsA === 1) {
					return jwksResponse(oldKey.publicJwk);
				}
				if (callsA === 2) {
					await refresh2Held;
					return jwksResponse(oldKey.publicJwk);
				}
				return new Response("removed", { status: 404 });
			});
			const fetchB = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(otherKey.publicJwk),
			);

			const cache = createJwksCache({ maxEntries: 1 });
			const getKeyA = remoteJwks(cache, {
				url: "https://terminal-a.example.com/.well-known/jwks.json",
				ttlMs: 20_000,
				cooldownMs: 10_000,
				fetch: fetchA,
				staleIfError: {
					maxAgeMs: 120_000,
					isTerminalError(error) {
						const metadata = getJwksErrorMetadata(error);
						return metadata?.kind === "http-status" && metadata.status === 404;
					},
					canFallback: () => false,
				},
			});
			const getKeyB = remoteJwks(cache, {
				url: "https://terminal-b.example.com/.well-known/jwks.json",
				fetch: fetchB,
			});

			// 1. Sequence 1 populates URL A with oldKey.
			await expect(jwtVerify(oldToken, getKeyA)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchA).toHaveBeenCalledTimes(1);

			// 2. Sequence 2 starts a refresh (past cooldown) and hangs.
			vi.setSystemTime(start + 11_000);
			const refresh2 = jwtVerify(missingToken, getKeyA).catch((e) => e);
			await vi.waitFor(() => expect(fetchA).toHaveBeenCalledTimes(2));

			// 3. Sequence 3 fails terminally (HTTP 404), recording terminalSequence = 3 on entry 1.
			vi.setSystemTime(start + 22_000);
			await expect(jwtVerify(oldToken, getKeyA)).rejects.toThrow("404");
			expect(fetchA).toHaveBeenCalledTimes(3);

			// Evict URL A from the 1-entry LRU by caching URL B.
			await expect(jwtVerify(otherToken, getKeyB)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});

			// Release refresh 2: it must not publish oldKey over the evicted terminal
			// sequence; it must retry once (call #4) and receive the retry's 404.
			releaseRefresh2();
			const refresh2Result = await refresh2;
			expect(getJwksErrorMetadata(refresh2Result)).toEqual({
				kind: "http-status",
				status: 404,
			});
			expect(fetchA).toHaveBeenCalledTimes(4);

			// No entry with refresh 2's keys was published: verifying oldToken must
			// hit upstream (call #5) rather than succeeding from cache.
			await expect(jwtVerify(oldToken, getKeyA)).rejects.toThrow("404");
			expect(fetchA).toHaveBeenCalledTimes(5);
		});

		it("still publishes a cold fetch for a fresh key when no eviction happened after it started", async () => {
			const keyA = await makeKey("issuer-a-key");
			const keyB = await makeKey("issuer-b-key");
			const keyC = await makeKey("issuer-c-key");
			const tokenA = await signJwt(keyA.privateKey, "issuer-a-key");
			const tokenB = await signJwt(keyB.privateKey, "issuer-b-key");
			const tokenC = await signJwt(keyC.privateKey, "issuer-c-key");

			const fetchA = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(keyA.publicJwk),
			);
			const fetchB = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(keyB.publicJwk),
			);
			const fetchC = vi.fn<RemoteJwksFetch>(async () =>
				jwksResponse(keyC.publicJwk),
			);

			const cache = createJwksCache({ maxEntries: 1 });
			const getKeyA = remoteJwks(cache, {
				url: "https://fresh-a.example.com/.well-known/jwks.json",
				fetch: fetchA,
			});
			const getKeyB = remoteJwks(cache, {
				url: "https://fresh-b.example.com/.well-known/jwks.json",
				fetch: fetchB,
			});
			const getKeyC = remoteJwks(cache, {
				url: "https://fresh-c.example.com/.well-known/jwks.json",
				fetch: fetchC,
			});

			// Populate A, then evict A by caching B (raises evictedThroughSequence).
			await jwtVerify(tokenA, getKeyA);
			await jwtVerify(tokenB, getKeyB);

			// A fresh cold fetch for C starting after that eviction must still publish
			// without a retry and serve subsequent requests from cache.
			await expect(jwtVerify(tokenC, getKeyC)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			await expect(jwtVerify(tokenC, getKeyC)).resolves.toMatchObject({
				payload: { sub: "user-1" },
			});
			expect(fetchA).toHaveBeenCalledTimes(1);
			expect(fetchB).toHaveBeenCalledTimes(1);
			expect(fetchC).toHaveBeenCalledTimes(1);
		});

		it("preserves the size-limit error when response cancellation rejects", async () => {
			const key = await makeKey("oversized-cancel");
			const token = await signJwt(key.privateKey, "oversized-cancel");

			const contentLengthFetch = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							cancel() {
								throw new Error("cancel failed on content-length");
							},
						}),
						{
							status: 200,
							headers: {
								"content-type": "application/json",
								"content-length": String(MAX_JWKS_RESPONSE_BYTES + 1),
							},
						},
					),
			);
			const streamedFetch = vi.fn<RemoteJwksFetch>(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							pull(controller) {
								controller.enqueue(new Uint8Array(MAX_JWKS_RESPONSE_BYTES + 1));
							},
							cancel() {
								throw new Error("cancel failed on stream");
							},
						}),
						{
							status: 200,
							headers: { "content-type": "application/json" },
						},
					),
			);

			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), {
						url: JWKS_URL,
						fetch: contentLengthFetch,
					}),
				),
			).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
				message: "JWKS response exceeds 64 KiB",
			});

			await expect(
				jwtVerify(
					token,
					remoteJwks(createJwksCache(), {
						url: JWKS_URL,
						fetch: streamedFetch,
					}),
				),
			).rejects.toMatchObject({
				code: "ERR_JWKS_INVALID",
				message: "JWKS response exceeds 64 KiB",
			});
		});
	});
});
