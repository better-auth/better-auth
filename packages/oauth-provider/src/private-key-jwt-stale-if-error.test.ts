import type { GenericEndpointContext } from "@better-auth/core";
import { CLIENT_ASSERTION_TYPE } from "@better-auth/core/oauth2";
import { createJwksCache, remoteJwks } from "@better-auth/core/oauth2/internal";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";
import type {
	ClientDiscovery,
	ClientMetadataResourceFetch,
	OAuthOptions,
	SchemaClient,
	Scope,
} from "./types";
import { verifyClientAssertion } from "./utils/client-assertion";

const START_MS = Math.ceil(Date.now() / 1_000) * 1_000;
const MINUTE_MS = 60_000;

let sequence = 0;

type KeyAnswer = (init?: RequestInit) => Response | Promise<Response>;

function withCode(message: string, code: string): Error {
	return Object.assign(new Error(message), { code });
}

async function createVerifier(
	discovery: Pick<ClientDiscovery, "jwksStaleIfError"> = {},
) {
	sequence += 1;
	const name = `stale-keys-${sequence}`;
	const clientId = `https://${name}.example.com/client.json`;
	const jwksUri = `https://${name}.example.com/jwks.json`;
	const audience = `https://${name}-provider.example.com/oauth2/token`;
	const clientDiscoveryId = `${name}-discovery`;
	const { privateKey, publicKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const publicJwk = await exportJWK(publicKey);
	const keys = {
		answer: (() =>
			Response.json({
				keys: [{ ...publicJwk, kid: "stale-key", alg: "RS256" }],
			})) as KeyAnswer,
	};
	const transport = vi.fn<ClientMetadataResourceFetch>(async (_input, init) =>
		keys.answer(init),
	);
	const opts = {
		loginPage: "/login",
		consentPage: "/consent",
		extensions: [
			{
				clientDiscovery: {
					id: clientDiscoveryId,
					matches: (candidateClientId: string) =>
						candidateClientId === clientId,
					resolve: (
						_ctx: GenericEndpointContext,
						_clientId: string,
						existingClient: SchemaClient<Scope[]> | null,
					) => existingClient,
					fetchClientMetadataResource: transport,
					...discovery,
				},
			},
		],
	} satisfies OAuthOptions<Scope[]>;
	const instance = await getTestInstance({
		baseURL: new URL(audience).origin,
		plugins: [jwt(), oauthProvider(opts)],
	});
	const context = await instance.auth.$context;
	await context.adapter.create<SchemaClient<Scope[]>>({
		model: "oauthClient",
		data: {
			clientId,
			clientDiscoveryId,
			name: "Discovered private_key_jwt client",
			redirectUris: ["https://client.example.com/callback"],
			tokenEndpointAuthMethod: "private_key_jwt",
			applicationType: "web",
			grantTypes: ["authorization_code"],
			responseTypes: ["code"],
			jwksUri,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	const verify = async (
		kid: string | null = "stale-key",
		signingKey = privateKey,
	) =>
		verifyClientAssertion(
			{ context } as unknown as GenericEndpointContext,
			opts,
			await new SignJWT({})
				.setProtectedHeader({ alg: "RS256", kid: kid ?? undefined })
				.setIssuer(clientId)
				.setSubject(clientId)
				.setAudience(context.baseURL)
				.setIssuedAt()
				.setExpirationTime("2m")
				.setJti(crypto.randomUUID())
				.sign(signingKey),
			CLIENT_ASSERTION_TYPE,
			clientId,
			audience,
		);
	return { clientId, jwksUri, context, keys, transport, verify };
}

/**
 * Rejects once the key fetch timeout fires, as a transport whose request had
 * reached the host does.
 */
function untilAborted(init?: RequestInit): Promise<Response> {
	return new Promise((_resolve, reject) => {
		init?.signal?.addEventListener(
			"abort",
			() =>
				reject(
					Object.assign(new Error("request aborted"), {
						code: "ERR_CIMD_REQUEST_ABORTED",
					}),
				),
			{ once: true },
		);
	});
}

const transientFailures: { failure: string; answer: KeyAnswer }[] = [
	{ failure: "the fetch timeout", answer: untilAborted },
	{
		failure: "an async abort rejection after the fetch timeout",
		answer: (init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => {
						void Promise.resolve()
							.then(() => Promise.resolve())
							.then(() => Promise.resolve())
							.then(() => Promise.resolve())
							.then(() =>
								reject(
									Object.assign(new Error("request aborted"), {
										code: "ERR_CIMD_REQUEST_ABORTED",
									}),
								),
							);
					},
					{ once: true },
				);
			}),
	},
	...[500, 502, 503, 504].map((status) => ({
		failure: `HTTP ${status}`,
		answer: () => new Response(null, { status }),
	})),
	{
		failure: "a reset connection",
		answer: () => {
			throw new TypeError("fetch failed", {
				cause: withCode("socket hang up", "ECONNRESET"),
			});
		},
	},
	{
		failure: "a reset connection wrapped ten times",
		answer: () => {
			let error = withCode("socket hang up", "ECONNRESET");
			for (let wrapper = 0; wrapper < 10; wrapper += 1) {
				error = new TypeError("fetch failed", { cause: error });
			}
			throw error;
		},
	},
];

const nonTransientFailures: { failure: string; answer: KeyAnswer }[] = [
	{
		failure: "HTTP 404",
		answer: () => new Response(null, { status: 404 }),
	},
	...[501, 505].map((status) => ({
		failure: `HTTP ${status}`,
		answer: () => new Response(null, { status }),
	})),
	{
		failure: "a redirect",
		answer: () =>
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example.com/" },
			}),
	},
	{
		failure: "a private-address refusal",
		answer: () => {
			throw new TypeError(
				"metadata hostname must resolve only to public-routable addresses",
			);
		},
	},
	{
		failure: "an unresolvable host",
		answer: () => {
			throw withCode("getaddrinfo ENOTFOUND", "ENOTFOUND");
		},
	},
	{
		failure: "an error a custom transport did not mark",
		answer: () => {
			throw new Error("custom transport failure");
		},
	},
	{
		failure: "an error whose cause chain loops",
		answer: () => {
			const inner = new Error("inner failure");
			const outer = new Error("outer failure", { cause: inner });
			inner.cause = outer;
			throw outer;
		},
	},
];

/** Verifies an assertion, moving fake time past the key fetch timeout. */
async function verifyAfterFetchTimeout(
	verifier: Awaited<ReturnType<typeof createVerifier>>,
	elapsedMs = 5_000,
) {
	const calls = verifier.transport.mock.calls.length;
	const pending = verifier.verify();
	void pending.catch(() => {});
	await vi.waitFor(() => {
		expect(verifier.transport.mock.calls.length).toBeGreaterThan(calls);
	});
	await vi.advanceTimersByTimeAsync(elapsedMs);
	return pending;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11875
 */
describe("jwksStaleIfError on a client discovery", () => {
	it.each(transientFailures)(
		"serves cached keys past twice the cache lifetime after $failure within the bound",
		async ({ answer }) => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "Date"],
				now: START_MS,
			});
			await expect(verifier.verify()).resolves.toMatchObject({
				clientId: verifier.clientId,
			});
			const warn = vi.spyOn(verifier.context.logger, "warn");

			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = answer;

			await expect(verifyAfterFetchTimeout(verifier)).resolves.toMatchObject({
				clientId: verifier.clientId,
			});
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(verifier.jwksUri),
			);
		},
	);

	it.each(nonTransientFailures)(
		"rejects past twice the cache lifetime after $failure",
		async ({ answer }) => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();

			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = answer;

			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
		},
	);

	it.each([
		{
			failure: "the fetch timeout aborts a DNS lookup",
			answer: (init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => {
							reject(
								Object.assign(
									new TypeError("metadata DNS lookup aborted", {
										cause: init.signal?.reason,
									}),
									{ code: "ERR_CIMD_DNS_LOOKUP_ABORTED" },
								),
							);
						},
						{ once: true },
					);
				}),
			elapsedMs: 5_000,
		},
		{
			failure:
				"the fetch timeout aborts a request the transport did not mark as sent",
			answer: (init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(init.signal?.reason),
						{ once: true },
					);
				}),
			elapsedMs: 5_000,
		},
		{
			failure: "a transport ignores the fetch timeout",
			answer: () => new Promise<Response>(() => {}),
			elapsedMs: 6_000,
		},
	])(
		"rejects past twice the cache lifetime when $failure",
		async ({ answer, elapsedMs }) => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "Date"],
				now: START_MS,
			});
			await verifier.verify();

			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = answer;

			await expect(
				verifyAfterFetchTimeout(verifier, elapsedMs),
			).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
		},
	);

	it("rejects a transient failure once the cached keys are older than the bound", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();

		vi.setSystemTime(START_MS + 60 * MINUTE_MS + 1);
		verifier.keys.answer = () => new Response(null, { status: 503 });

		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});
	});

	it("rejects a transient failure past twice the cache lifetime when the discovery sets no bound", async () => {
		const verifier = await createVerifier();
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();

		vi.setSystemTime(START_MS + 11 * MINUTE_MS);
		verifier.keys.answer = () => new Response(null, { status: 503 });

		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});
	});

	it("fetches the keys at most once a minute while serving them past twice the cache lifetime", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();
		verifier.keys.answer = () => new Response(null, { status: 503 });

		for (const elapsedMs of [11 * MINUTE_MS, 11 * MINUTE_MS + 59_999]) {
			vi.setSystemTime(START_MS + elapsedMs);
			await expect(verifier.verify()).resolves.toMatchObject({
				clientId: verifier.clientId,
			});
		}
		expect(verifier.transport).toHaveBeenCalledTimes(2);

		vi.setSystemTime(START_MS + 12 * MINUTE_MS);
		await expect(verifier.verify()).resolves.toMatchObject({
			clientId: verifier.clientId,
		});
		expect(verifier.transport).toHaveBeenCalledTimes(3);
	});

	/**
	 * A client owner can remove the key set to revoke its keys.
	 *
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-6.1
	 */
	it("stops serving cached keys past twice the cache lifetime after a terminal failure until a fetch succeeds", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		const serveKeys = verifier.keys.answer;
		await verifier.verify();
		const unavailable = () => new Response(null, { status: 503 });

		vi.setSystemTime(START_MS + 11 * MINUTE_MS);
		verifier.keys.answer = unavailable;
		await expect(verifier.verify()).resolves.toBeDefined();
		vi.setSystemTime(START_MS + 12 * MINUTE_MS);
		verifier.keys.answer = () => new Response(null, { status: 404 });
		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});
		vi.setSystemTime(START_MS + 13 * MINUTE_MS);
		verifier.keys.answer = unavailable;
		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});

		verifier.keys.answer = serveKeys;
		await expect(verifier.verify()).resolves.toBeDefined();
		vi.setSystemTime(START_MS + 24 * MINUTE_MS);
		verifier.keys.answer = unavailable;
		await expect(verifier.verify()).resolves.toBeDefined();
	});

	/**
	 * A transport error that is not transient can be the transport's own
	 * refusal, so it does not serve cached keys, but it retrieved no key set
	 * and does not stop stale serving either.
	 *
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-6.1
	 */
	it.each([
		{
			failure: "a connection failure with no error code",
			answer: () => {
				throw new TypeError("fetch failed");
			},
		},
		{
			failure: "an unresolvable host",
			answer: () => {
				throw withCode("getaddrinfo ENOTFOUND", "ENOTFOUND");
			},
		},
		{
			failure: "a response body that fails with no error code",
			answer: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new TypeError("terminated"));
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
		},
	] satisfies { failure: string; answer: KeyAnswer }[])(
		"keeps serving cached keys past twice the cache lifetime after a fetch rejected for $failure",
		async ({ answer }) => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();
			const unavailable = () => new Response(null, { status: 503 });
			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = unavailable;
			await expect(verifier.verify()).resolves.toBeDefined();

			vi.setSystemTime(START_MS + 12 * MINUTE_MS);
			verifier.keys.answer = answer;
			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
			// The transient failure no longer lets a local limit refusal stand in.
			verifier.keys.answer = () => {
				throw Object.assign(
					new TypeError("metadata DNS lookup limit exceeded"),
					{ code: "ERR_CIMD_DNS_LOOKUP_LIMIT" },
				);
			};
			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});

			verifier.keys.answer = unavailable;
			await expect(verifier.verify()).resolves.toBeDefined();
			expect(verifier.transport).toHaveBeenCalledTimes(5);
		},
	);

	it.each([
		{
			failure: "a response over 64 KiB",
			answer: () => Response.json({ keys: [], padding: "x".repeat(64 * 1024) }),
		},
		{
			failure: "a response that is not a valid key set",
			answer: () => Response.json({ keys: "none" }),
		},
	] satisfies { failure: string; answer: KeyAnswer }[])(
		"stops serving cached keys past twice the cache lifetime after $failure",
		async ({ answer }) => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();
			const unavailable = () => new Response(null, { status: 503 });
			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = unavailable;
			await expect(verifier.verify()).resolves.toBeDefined();

			vi.setSystemTime(START_MS + 12 * MINUTE_MS);
			verifier.keys.answer = answer;
			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});

			verifier.keys.answer = unavailable;
			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/pull/12824
	 */
	it("uses keys refreshed by another request while its own fetch was pending", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		const rotated = await generateKeyPair("RS256", { extractable: true });
		const publicJwk = await exportJWK(rotated.publicKey);
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();

		vi.setSystemTime(START_MS + 61 * MINUTE_MS);
		const pending = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		verifier.transport.mockImplementationOnce(() => {
			started.resolve();
			return pending.promise;
		});
		const first = verifier.verify("rotated-key", rotated.privateKey);
		try {
			await started.promise;
			vi.setSystemTime(Date.now() + 5_000);
			verifier.transport.mockResolvedValueOnce(
				Response.json({
					keys: [{ ...publicJwk, kid: "rotated-key", alg: "RS256" }],
				}),
			);
			await expect(
				verifier.verify("rotated-key", rotated.privateKey),
			).resolves.toMatchObject({ clientId: verifier.clientId });
		} finally {
			pending.resolve(new Response(null, { status: 503 }));
		}
		await expect(first).resolves.toMatchObject({ clientId: verifier.clientId });
		expect(verifier.transport).toHaveBeenCalledTimes(3);
	});

	it("keeps a terminal failure when an older fetch of the keys succeeds after it", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		const serveKeys = verifier.keys.answer;
		await verifier.verify();

		vi.setSystemTime(START_MS + MINUTE_MS);
		let releaseOlderFetch!: () => void;
		const olderFetchHeld = new Promise<void>((resolve) => {
			releaseOlderFetch = resolve;
		});
		verifier.keys.answer = async () => {
			await olderFetchHeld;
			return serveKeys();
		};
		const olderAssertion = verifier.verify("rotated-key");
		void olderAssertion.catch(() => {});
		await vi.waitFor(() => expect(verifier.transport).toHaveBeenCalledTimes(2));
		vi.setSystemTime(Date.now() + MINUTE_MS);
		verifier.keys.answer = () => new Response(null, { status: 404 });
		await expect(verifier.verify("rotated-key")).rejects.toMatchObject({
			body: { error: "invalid_client" },
		});
		expect(verifier.transport).toHaveBeenCalledTimes(3);
		releaseOlderFetch();
		await olderAssertion.catch(() => {});

		vi.setSystemTime(START_MS + 17 * MINUTE_MS);
		verifier.keys.answer = () => new Response(null, { status: 503 });
		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});
	});

	it("ignores a terminal failure of an older fetch of the keys that ends after a newer fetch succeeded", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		const serveKeys = verifier.keys.answer;
		await verifier.verify();

		vi.setSystemTime(START_MS + MINUTE_MS);
		let releaseOlderFetch!: () => void;
		const olderFetchHeld = new Promise<void>((resolve) => {
			releaseOlderFetch = resolve;
		});
		verifier.keys.answer = async () => {
			await olderFetchHeld;
			return new Response(null, { status: 404 });
		};
		const olderAssertion = verifier.verify("rotated-key");
		void olderAssertion.catch(() => {});
		await vi.waitFor(() => expect(verifier.transport).toHaveBeenCalledTimes(2));
		vi.setSystemTime(Date.now() + MINUTE_MS);
		verifier.keys.answer = serveKeys;
		await expect(verifier.verify("rotated-key")).rejects.toMatchObject({
			body: { error: "invalid_client" },
		});
		expect(verifier.transport).toHaveBeenCalledTimes(3);
		releaseOlderFetch();
		await olderAssertion.catch(() => {});

		vi.setSystemTime(START_MS + 17 * MINUTE_MS);
		verifier.keys.answer = () => new Response(null, { status: 503 });
		await expect(verifier.verify()).resolves.toMatchObject({
			clientId: verifier.clientId,
		});
	});

	describe("a transport's DNS lookup limit refusal", () => {
		const dnsLookupLimit = () => {
			throw Object.assign(new TypeError("metadata DNS lookup limit exceeded"), {
				code: "ERR_CIMD_DNS_LOOKUP_LIMIT",
			});
		};

		it("serves cached keys past twice the cache lifetime within 5 minutes of a transient failure", async () => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();
			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = () => new Response(null, { status: 503 });
			await expect(verifier.verify()).resolves.toBeDefined();

			verifier.keys.answer = dnsLookupLimit;
			vi.setSystemTime(START_MS + 16 * MINUTE_MS);
			await expect(verifier.verify()).resolves.toBeDefined();
			vi.setSystemTime(START_MS + 16 * MINUTE_MS + 1_000);
			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
			expect(verifier.transport).toHaveBeenCalledTimes(4);
		});

		it("rejects past twice the cache lifetime without a transient failure before it", async () => {
			const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();
			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = dnsLookupLimit;

			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
		});
	});

	it.each([Number.POSITIVE_INFINITY, Number.NaN, -1])(
		"adds no stale key window for jwksStaleIfError %s",
		async (jwksStaleIfError) => {
			const verifier = await createVerifier({ jwksStaleIfError });
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();

			vi.setSystemTime(START_MS + 11 * MINUTE_MS);
			verifier.keys.answer = () => new Response(null, { status: 503 });

			await expect(verifier.verify()).rejects.toMatchObject({
				body: { error_description: "failed to fetch client JWKS" },
			});
		},
	);

	it("caps jwksStaleIfError at 24 hours", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 48 * 3_600 });
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();
		verifier.keys.answer = () => new Response(null, { status: 503 });

		vi.setSystemTime(START_MS + 24 * 60 * MINUTE_MS);
		await expect(verifier.verify()).resolves.toBeDefined();
		vi.setSystemTime(START_MS + 24 * 60 * MINUTE_MS + MINUTE_MS);
		await expect(verifier.verify()).rejects.toMatchObject({
			body: { error_description: "failed to fetch client JWKS" },
		});
	});

	it.each([{}, { jwksStaleIfError: 60 }, { jwksStaleIfError: 3_600 }])(
		"keeps serving cached keys within twice the cache lifetime after any failed fetch (%o)",
		async (discovery) => {
			const verifier = await createVerifier(discovery);
			vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
			await verifier.verify();

			vi.setSystemTime(START_MS + 6 * MINUTE_MS);
			verifier.keys.answer = () => new Response(null, { status: 404 });

			await expect(verifier.verify()).resolves.toMatchObject({
				clientId: verifier.clientId,
			});
			await expect(verifier.verify(null)).resolves.toMatchObject({
				clientId: verifier.clientId,
			});
		},
	);

	it("does not serve expired cached keys while an expiry refresh is still in flight with no failure yet", async () => {
		const verifier = await createVerifier({ jwksStaleIfError: 3_600 });
		const replacement = await generateKeyPair("RS256", { extractable: true });
		const replacementJwk = await exportJWK(replacement.publicKey);
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		await verifier.verify();

		// Expire the entry (still inside the 10-minute Tier 1 grace window).
		vi.setSystemTime(START_MS + 6 * MINUTE_MS);
		const pending = Promise.withResolvers<Response>();
		const started = Promise.withResolvers<void>();
		verifier.transport.mockImplementationOnce(() => {
			started.resolve();
			return pending.promise;
		});
		const first = verifier.verify().catch((e) => e);
		await started.promise;

		// While the first expiry refresh has not failed, a concurrent assertion
		// signed with the revoked key must NOT be accepted via cooldown fallback.
		verifier.transport.mockResolvedValueOnce(
			Response.json({
				keys: [{ ...replacementJwk, kid: "replacement-key", alg: "RS256" }],
			}),
		);
		await expect(verifier.verify()).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(verifier.transport).toHaveBeenCalledTimes(3);

		pending.resolve(
			Response.json({
				keys: [{ ...replacementJwk, kid: "replacement-key", alg: "RS256" }],
			}),
		);
		await first;
	});

	it("reports cached: false to onFetchError when a delayed refresh fails after eviction", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: START_MS });
		const keyA = await generateKeyPair("RS256", { extractable: true });
		const keyB = await generateKeyPair("RS256", { extractable: true });
		const jwkA = {
			...(await exportJWK(keyA.publicKey)),
			kid: "k-a",
			alg: "RS256",
		};
		const jwkB = {
			...(await exportJWK(keyB.publicKey)),
			kid: "k-b",
			alg: "RS256",
		};
		const sign = (privateKey: CryptoKey, kid: string) =>
			new SignJWT({ sub: "client" })
				.setProtectedHeader({ alg: "RS256", kid })
				.setIssuedAt()
				.setExpirationTime("2h")
				.sign(privateKey);
		const tokenA = await sign(keyA.privateKey, "k-a");
		const tokenB = await sign(keyB.privateKey, "k-b");

		const recordedErrors: Array<{ cacheKey: string; cached: boolean }> = [];
		const cache = createJwksCache({ maxEntries: 1 });
		const pendingFailure = Promise.withResolvers<Response>();
		const failureStarted = Promise.withResolvers<void>();
		let callsA = 0;
		const getKeyA = remoteJwks(cache, {
			url: "https://client-a.example.com/jwks.json",
			fetch: async () => {
				callsA += 1;
				if (callsA === 1) {
					return Response.json({ keys: [jwkA] });
				}
				failureStarted.resolve();
				return pendingFailure.promise;
			},
			onFetchError({ cacheKey, cached }) {
				recordedErrors.push({ cacheKey, cached });
			},
		});
		const getKeyB = remoteJwks(cache, {
			url: "https://client-b.example.com/jwks.json",
			fetch: async () => Response.json({ keys: [jwkB] }),
		});

		await jwtVerify(tokenA, getKeyA);
		// Expire A and start a refresh that hangs.
		vi.setSystemTime(START_MS + 6 * MINUTE_MS);
		const delayedRefresh = jwtVerify(tokenA, getKeyA).catch((e) => e);
		await failureStarted.promise;

		// Evict A from the 1-entry cache by fetching B.
		await jwtVerify(tokenB, getKeyB);

		// Let A's delayed refresh fail with a transient 503 after eviction.
		pendingFailure.resolve(new Response(null, { status: 503 }));
		await delayedRefresh;

		expect(recordedErrors).toEqual([
			{ cacheKey: "https://client-a.example.com/jwks.json", cached: false },
		]);
	});
});
