import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_OAUTH_FETCH_TIMEOUT_MS,
	fetchRefusingRedirects,
} from "./reject-redirects";

/**
 * @see https://fetch.spec.whatwg.org/#concept-filtered-response-opaque-redirect
 */
describe("fetchRefusingRedirects", () => {
	const endpoint = "https://idp.example/token";
	const mockedFetch = vi.fn<typeof fetch>();
	beforeEach(() => {
		mockedFetch.mockReset();
		vi.stubGlobal("fetch", mockedFetch);
	});
	afterEach(() => vi.unstubAllGlobals());

	it.each([301, 302, 303, 307, 308])(
		"refuses HTTP %s without following it",
		async (status) => {
			mockedFetch.mockResolvedValueOnce(
				new Response("", {
					status,
					headers: { location: "http://internal.example" },
				}),
			);

			await expect(fetchRefusingRedirects(endpoint)).rejects.toThrow(
				/refuse redirects/,
			);
			expect(mockedFetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
		},
	);

	it("refuses an opaque redirect response", async () => {
		const response = new Response("", { status: 302 });
		Object.defineProperties(response, {
			type: { value: "opaqueredirect" },
			status: { value: 0 },
		});
		mockedFetch.mockResolvedValueOnce(response);

		await expect(fetchRefusingRedirects(endpoint)).rejects.toThrow(
			/refuse redirects/,
		);
	});

	it.each([200, 304, 400, 401])(
		"preserves HTTP %s responses",
		async (status) => {
			mockedFetch.mockResolvedValueOnce(new Response(null, { status }));

			await expect(fetchRefusingRedirects(endpoint)).resolves.toBeDefined();
		},
	);

	it("preserves redirect refusal when an error callback throws", async () => {
		mockedFetch.mockResolvedValueOnce(new Response("", { status: 302 }));

		await expect(
			fetchRefusingRedirects(endpoint, {
				onError: () => {
					throw new Error("custom callback");
				},
			}),
		).rejects.toThrow(/refuse redirects/);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13086
	 */
	it("applies a default timeout when neither timeout nor signal is provided", async () => {
		vi.useFakeTimers();
		try {
			mockedFetch.mockImplementationOnce(
				(_url, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(init.signal?.reason ?? new Error("aborted"));
						});
					}),
			);

			const pending = fetchRefusingRedirects(endpoint);
			const expectation = expect(pending).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(DEFAULT_OAUTH_FETCH_TIMEOUT_MS + 10);
			await expectation;
		} finally {
			vi.useRealTimers();
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13086
	 */
	it("aborts a stalled request when timeout is configured", async () => {
		mockedFetch.mockImplementationOnce(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(init.signal?.reason ?? new Error("aborted"));
					});
				}),
		);

		await expect(
			fetchRefusingRedirects(endpoint, { timeout: 25 }),
		).rejects.toThrow();
	});

	it.each([Number.NaN, -1])(
		"falls back to default timeout when timeout is %s",
		async (invalidTimeout) => {
			vi.useFakeTimers();
			try {
				mockedFetch.mockImplementationOnce(
					(_url, init) =>
						new Promise((_resolve, reject) => {
							init?.signal?.addEventListener("abort", () => {
								reject(init.signal?.reason ?? new Error("aborted"));
							});
						}),
				);

				const pending = fetchRefusingRedirects(endpoint, {
					timeout: invalidTimeout,
				});
				const expectation = expect(pending).rejects.toThrow(/timed out/i);
				await vi.advanceTimersByTimeAsync(DEFAULT_OAUTH_FETCH_TIMEOUT_MS + 10);
				await expectation;
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("clamps timeouts exceeding 32-bit setTimeout max without firing immediately", async () => {
		vi.useFakeTimers();
		try {
			let aborted = false;
			let resolveFetch!: (value: Response) => void;
			mockedFetch.mockImplementationOnce((_url, init) => {
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise<Response>((resolve) => {
					resolveFetch = resolve;
				});
			});

			const pending = fetchRefusingRedirects(endpoint, {
				timeout: Number.POSITIVE_INFINITY,
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(aborted).toBe(false);

			resolveFetch(new Response(null, { status: 200 }));
			await pending;
			expect(aborted).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});
