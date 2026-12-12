import type { JWK } from "jose";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OAuthProvider } from "../oauth2";
import { verifyProviderIdToken } from "../oauth2";
import { apple, getApplePublicKey } from "./apple";
import { cognito, getCognitoPublicKey } from "./cognito";
import { facebook } from "./facebook";
import { getGooglePublicKey, google } from "./google";
import { kakao } from "./kakao";
import { getMicrosoftPublicKey, microsoft } from "./microsoft-entra-id";

const CLIENT_ID = "test-client-id";
const WORK_TENANT_ID = "11111111-2222-3333-4444-555555555555";

interface ProviderSpec {
	name: string;
	create: () => OAuthProvider;
	issuer: string;
	extraClaims?: Record<string, unknown>;
}

const providerSpecs: ProviderSpec[] = [
	{
		name: "google",
		create: () => google({ clientId: CLIENT_ID, clientSecret: "secret" }),
		issuer: "https://accounts.google.com",
	},
	{
		name: "apple",
		create: () => apple({ clientId: CLIENT_ID, clientSecret: "secret" }),
		issuer: "https://appleid.apple.com",
	},
	{
		name: "cognito",
		create: () =>
			cognito({
				clientId: CLIENT_ID,
				clientSecret: "secret",
				domain: "example.auth.us-east-1.amazoncognito.com",
				region: "us-east-1",
				userPoolId: "us-east-1_example",
			}),
		issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
	},
	{
		name: "microsoft",
		create: () =>
			microsoft({
				clientId: CLIENT_ID,
				clientSecret: "secret",
				tenantId: WORK_TENANT_ID,
			}),
		issuer: `https://login.microsoftonline.com/${WORK_TENANT_ID}/v2.0`,
		extraClaims: { tid: WORK_TENANT_ID },
	},
	{
		name: "facebook",
		create: () => facebook({ clientId: CLIENT_ID, clientSecret: "secret" }),
		issuer: "https://www.facebook.com",
	},
	{
		name: "kakao",
		create: () => kakao({ clientId: CLIENT_ID, clientSecret: "secret" }),
		issuer: "https://kauth.kakao.com",
	},
];

async function makeKey(kid: string) {
	const { publicKey, privateKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const publicJwk: JWK = {
		...(await exportJWK(publicKey)),
		kid,
		alg: "RS256",
		use: "sig",
	};
	return { publicJwk, privateKey, kid };
}

async function signFor(spec: ProviderSpec, privateKey: CryptoKey, kid: string) {
	return new SignJWT({ sub: "user-1", ...(spec.extraClaims ?? {}) })
		.setProtectedHeader({ alg: "RS256", kid })
		.setIssuer(spec.issuer)
		.setAudience(CLIENT_ID)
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
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("social providers shared remote JWKS verification", () => {
	it.each(providerSpecs)(
		"$name caches keys for 5 minutes, isolates per instance, and never serves expired keys on error",
		async (spec) => {
			vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
			const key1 = await makeKey("k1");
			const key2 = await makeKey("k2");
			const fetchMock = vi
				.fn()
				.mockResolvedValueOnce(jwksResponse(key1.publicJwk))
				.mockResolvedValueOnce(jwksResponse(key2.publicJwk))
				.mockRejectedValueOnce(new TypeError("idp down"));
			vi.stubGlobal("fetch", fetchMock);

			const instanceA = spec.create();
			const instanceB = spec.create();
			const token1 = await signFor(spec, key1.privateKey, key1.kid);
			const token2 = await signFor(spec, key2.privateKey, key2.kid);

			// First and second verification on instanceA reuse the cache.
			await expect(verifyProviderIdToken(instanceA, token1)).resolves.toBe(
				true,
			);
			await expect(verifyProviderIdToken(instanceA, token1)).resolves.toBe(
				true,
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			// Separate provider instance has its own isolated cache.
			await expect(verifyProviderIdToken(instanceB, token2)).resolves.toBe(
				true,
			);
			expect(fetchMock).toHaveBeenCalledTimes(2);

			// After 5-minute TTL, failed refresh rejects rather than serving stale keys.
			vi.setSystemTime(Date.now() + 5 * 60 * 1000);
			await expect(verifyProviderIdToken(instanceA, token1)).resolves.toBe(
				false,
			);
			expect(fetchMock).toHaveBeenCalledTimes(3);
		},
	);

	it.each(providerSpecs)(
		"$name refuses redirects and enforces the 64 KiB streaming cap without Content-Length",
		async (spec) => {
			const key = await makeKey("k1");
			const token = await signFor(spec, key.privateKey, key.kid);

			const redirectFetch = vi.fn(
				async () =>
					new Response(null, {
						status: 302,
						headers: { location: "http://169.254.169.254/latest" },
					}),
			);
			vi.stubGlobal("fetch", redirectFetch);
			await expect(verifyProviderIdToken(spec.create(), token)).resolves.toBe(
				false,
			);
			expect(redirectFetch).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ redirect: "manual" }),
			);

			let cancelled = false;
			const chunks = [
				new TextEncoder().encode(
					`{"keys":[${JSON.stringify(key.publicJwk)}],"pad":"`,
				),
				new Uint8Array(32 * 1024).fill(0x78),
				new Uint8Array(36 * 1024).fill(0x78),
				new TextEncoder().encode('"}'),
			];
			let idx = 0;
			const hugeStream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (idx < chunks.length) {
						controller.enqueue(chunks[idx++]!);
					} else {
						controller.close();
					}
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
			await expect(verifyProviderIdToken(spec.create(), token)).resolves.toBe(
				false,
			);
			expect(cancelled).toBe(true);
		},
	);

	it("reserves cooldown before I/O, orders overlapping publishes, never shares hung promises, and reloads on signature failure", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const spec = providerSpecs[0]!; // google
		const keyA = await makeKey("same-kid");
		const keyB = await makeKey("same-kid");
		const keyC = await makeKey("same-kid");
		const fetchA = Promise.withResolvers<Response>();
		const fetchB = Promise.withResolvers<Response>();
		const fetchMiss = Promise.withResolvers<Response>();
		const fetchMock = vi
			.fn()
			.mockReturnValueOnce(fetchA.promise)
			.mockReturnValueOnce(fetchB.promise)
			.mockReturnValueOnce(fetchMiss.promise)
			.mockResolvedValueOnce(jwksResponse(keyC.publicJwk));
		vi.stubGlobal("fetch", fetchMock);

		const provider = spec.create();
		const tokenA = await signFor(spec, keyA.privateKey, "same-kid");
		const tokenB = await signFor(spec, keyB.privateKey, "same-kid");
		const tokenC = await signFor(spec, keyC.privateKey, "same-kid");

		// Two cold requests do not share a promise; fetchB resolves while fetchA is hung.
		const reqA = verifyProviderIdToken(provider, tokenA);
		const reqB = verifyProviderIdToken(provider, tokenB);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

		fetchB.resolve(jwksResponse(keyB.publicJwk));
		await expect(reqB).resolves.toBe(true);

		// Older fetchA finishes later and must not overwrite newer keyB.
		fetchA.resolve(jwksResponse(keyA.publicJwk));
		await reqA;

		await expect(verifyProviderIdToken(provider, tokenB)).resolves.toBe(true);
		await expect(verifyProviderIdToken(provider, tokenA)).resolves.toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Past cooldown: an unknown-kid miss starts fetch #3 and reserves cooldown before I/O.
		vi.setSystemTime(Date.now() + 30_000);
		const inFlightMiss = verifyProviderIdToken(
			provider,
			await signFor(spec, keyA.privateKey, "missing-1"),
		);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

		// Concurrent miss during in-flight refresh sees reserved cooldown and makes no fetch.
		await expect(
			verifyProviderIdToken(
				provider,
				await signFor(spec, keyA.privateKey, "missing-2"),
			),
		).resolves.toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(3);

		fetchMiss.resolve(jwksResponse(keyB.publicJwk));
		await expect(inFlightMiss).resolves.toBe(false);

		// After another 30 s cooldown, a replaced key under the same kid reloads once via refresh().
		vi.setSystemTime(Date.now() + 30_000);
		await expect(verifyProviderIdToken(provider, tokenC)).resolves.toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it("cognito refreshes only the issuer resolver selected by the failing token", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
		const originalKey = await makeKey("orig-k1");
		const updatedOldKey = await makeKey("upd-k1");
		const updatedNewKey = await makeKey("upd-k1");
		const originalIssuer =
			"https://cognito-idp.us-east-1.amazonaws.com/us-east-1_POOL";
		const updatedIssuer =
			"https://issuer-cognito-idp.us-east-1.amazonaws.com/us-east-1_POOL";

		let originalOutage = false;
		let updatedRotated = false;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.startsWith(originalIssuer)) {
				if (originalOutage) {
					return new Response("down", { status: 503 });
				}
				return jwksResponse(originalKey.publicJwk);
			}
			return jwksResponse(
				updatedRotated ? updatedNewKey.publicJwk : updatedOldKey.publicJwk,
			);
		});
		vi.stubGlobal("fetch", fetchMock);

		const provider = cognito({
			clientId: "cognito-client",
			clientSecret: "s",
			domain: "auth.example.com",
			region: "us-east-1",
			userPoolId: "us-east-1_POOL",
		});

		const signCognito = (issuer: string, key: CryptoKey, kid: string) =>
			new SignJWT({ sub: "user-1" })
				.setProtectedHeader({ alg: "RS256", kid })
				.setIssuer(issuer)
				.setAudience("cognito-client")
				.setIssuedAt()
				.setExpirationTime("5m")
				.sign(key);

		// Populate both issuer caches.
		await expect(
			verifyProviderIdToken(
				provider,
				await signCognito(originalIssuer, originalKey.privateKey, "orig-k1"),
			),
		).resolves.toBe(true);
		await expect(
			verifyProviderIdToken(
				provider,
				await signCognito(updatedIssuer, updatedOldKey.privateKey, "upd-k1"),
			),
		).resolves.toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Original issuer goes down while updated issuer rotates keys under the same kid.
		originalOutage = true;
		updatedRotated = true;
		vi.setSystemTime(Date.now() + 30_000);

		await expect(
			verifyProviderIdToken(
				provider,
				await signCognito(updatedIssuer, updatedNewKey.privateKey, "upd-k1"),
			),
		).resolves.toBe(true);
		// Only updatedIssuer's JWKS was refetched; originalIssuer was not touched.
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
			`${updatedIssuer}/.well-known/jwks.json`,
		);
	});

	it.each([
		{ name: "google", call: (kid: string) => getGooglePublicKey(kid) },
		{ name: "apple", call: (kid: string) => getApplePublicKey(kid) },
		{
			name: "cognito",
			call: (kid: string) => getCognitoPublicKey(kid, "us-east-1", "pool-1"),
		},
		{
			name: "microsoft",
			call: (kid: string) =>
				getMicrosoftPublicKey(
					kid,
					WORK_TENANT_ID,
					"https://login.microsoftonline.com",
				),
		},
	])(
		"getPublicKey helper ($name) fetches per call without a persistent module cache",
		async ({ call }) => {
			const key = await makeKey("helper-kid");
			const fetchMock = vi.fn(async () => jwksResponse(key.publicJwk));
			vi.stubGlobal("fetch", fetchMock);

			await call("helper-kid");
			await call("helper-kid");
			expect(fetchMock).toHaveBeenCalledTimes(2);
		},
	);
});
