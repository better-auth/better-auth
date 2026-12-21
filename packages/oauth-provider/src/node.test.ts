import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	lookup: vi.fn(),
	request: vi.fn(),
}));

vi.mock(import("node:dns/promises"), () => ({ lookup: mocks.lookup }));
vi.mock(import("node:https"), () => ({ request: mocks.request }));

import { createPinnedDeliveryFetch } from "./node";
import { deliverBackchannelPost } from "./utils/delivery-target";

interface MockLookupAddress {
	address: string;
	family: number;
}

interface MockResponseOptions {
	body?: string;
	headers?: Record<string, string>;
	lookupOptions?: { all?: boolean };
	onLookup?: (result: string | MockLookupAddress[], family?: number) => void;
	onRequest?: (
		url: URL,
		options: RequestOptions,
		sentBody: Uint8Array | undefined,
	) => void;
	status?: number;
	statusMessage?: string;
	emitUpgrade?: boolean;
}

function mockHttpsResponse(options: MockResponseOptions = {}) {
	mocks.request.mockImplementation(
		(
			url: URL,
			requestOptions: RequestOptions & {
				lookup: (
					hostname: string,
					lookupOptions: { all?: boolean },
					callback: (
						error: Error | null,
						result: string | MockLookupAddress[],
						family?: number,
					) => void,
				) => void;
			},
			onResponse: (response: Readable) => void,
		) => {
			const request = new EventEmitter() as EventEmitter & {
				end: (chunk?: Uint8Array) => void;
				destroy: (error?: Error) => void;
			};
			request.end = (chunk?: Uint8Array) => {
				options.onRequest?.(url, requestOptions, chunk);
				requestOptions.lookup(
					url.hostname,
					options.lookupOptions ?? {},
					(error, result, family) => {
						if (error) {
							request.emit("error", error);
							return;
						}
						options.onLookup?.(result, family);

						if (options.emitUpgrade) {
							const upgradeResponse = new EventEmitter() as EventEmitter & {
								destroy: ReturnType<typeof vi.fn>;
							};
							upgradeResponse.destroy = vi.fn();
							const socket = new EventEmitter() as EventEmitter & {
								destroy: ReturnType<typeof vi.fn>;
							};
							socket.destroy = vi.fn();
							setImmediate(() =>
								request.emit("upgrade", upgradeResponse, socket),
							);
							return;
						}

						const response = Readable.from(
							options.body !== undefined ? [Buffer.from(options.body)] : [],
						) as Readable & {
							headers: Record<string, string>;
							statusCode: number;
							statusMessage: string;
						};
						response.headers = options.headers ?? {};
						response.statusCode = options.status ?? 200;
						response.statusMessage = options.statusMessage ?? "OK";
						setImmediate(() => onResponse(response));
					},
				);
			};
			request.destroy = (error) => {
				if (error) request.emit("error", error);
			};
			return request;
		},
	);
}

beforeEach(() => {
	mocks.lookup.mockReset();
	mocks.request.mockReset();
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12691
 */
describe("Node pinned back-channel delivery transport", () => {
	it("resolves DNS once and pins the socket to the vetted public IP even if a second lookup would rebind to loopback", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup
			.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
			.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);

		let capturedOptions: RequestOptions | undefined;
		let capturedBody: Uint8Array | undefined;
		let connectedAddress: string | MockLookupAddress[] | undefined;
		let connectedFamily: number | undefined;

		mockHttpsResponse({
			status: 204,
			lookupOptions: { all: true },
			onRequest: (_url, opts, body) => {
				capturedOptions = opts;
				capturedBody = body;
			},
			onLookup: (result, family) => {
				connectedAddress = result;
				connectedFamily = family;
			},
		});

		const formBody = new URLSearchParams({
			logout_token: "eyJhbGciOiJFZERTQSJ9.payload.sig",
		});
		const response = await deliveryFetch(
			"https://rp.example.com/backchannel-logout",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: formBody,
				redirect: "manual",
			},
		);

		expect(response.status).toBe(204);
		expect(mocks.lookup).toHaveBeenCalledTimes(1);
		expect(mocks.lookup).toHaveBeenCalledWith("rp.example.com", {
			all: true,
			verbatim: true,
		});
		expect(connectedAddress).toEqual([{ address: "93.184.216.34", family: 4 }]);
		expect(connectedFamily).toBeUndefined();
		expect(capturedOptions?.agent).toBe(false);
		expect(capturedOptions?.servername).toBe("rp.example.com");
		expect(capturedOptions?.method).toBe("POST");
		const headers = capturedOptions?.headers as Record<string, string>;
		expect(headers.host).toBe("rp.example.com");
		const expectedBody = formBody.toString();
		expect(headers["content-length"]).toBe(
			String(new TextEncoder().encode(expectedBody).byteLength),
		);
		expect(new TextDecoder().decode(capturedBody)).toBe(expectedBody);
	});

	it("supports the legacy single-address lookup callback form", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
			{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
		]);

		let connectedAddress: string | MockLookupAddress[] | undefined;
		let connectedFamily: number | undefined;
		mockHttpsResponse({
			status: 200,
			body: "ok",
			lookupOptions: { all: false },
			onLookup: (result, family) => {
				connectedAddress = result;
				connectedFamily = family;
			},
		});

		const response = await deliveryFetch("https://rp.example.com/ping", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ auth_req_id: "req_123" }),
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("ok");
		expect(connectedAddress).toBe("93.184.216.34");
		expect(connectedFamily).toBe(4);
	});

	it("returns 3xx redirects directly without following them", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
		]);
		mockHttpsResponse({
			status: 302,
			statusMessage: "Found",
			headers: { location: "https://127.0.0.1/internal" },
		});

		const response = await deliveryFetch("https://rp.example.com/hook", {
			method: "POST",
			body: "a=1",
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://127.0.0.1/internal");
		expect(mocks.request).toHaveBeenCalledTimes(1);
	});

	it("refuses protocol upgrades", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
		]);
		mockHttpsResponse({ emitUpgrade: true });

		await expect(
			deliveryFetch("https://rp.example.com/hook", {
				method: "POST",
				body: "a=1",
			}),
		).rejects.toThrow("protocol upgrade");
	});

	it("rejects non-HTTPS URLs and non-POST methods without resolving DNS", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();

		await expect(
			deliveryFetch("http://rp.example.com/hook", { method: "POST" }),
		).rejects.toThrow("HTTPS");
		await expect(
			deliveryFetch("https://rp.example.com/hook", { method: "GET" }),
		).rejects.toThrow("POST");
		expect(mocks.lookup).not.toHaveBeenCalled();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("rejects hostnames that resolve to any non-public address without opening a socket", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		]);

		await expect(
			deliveryFetch("https://rp.example.com/hook", {
				method: "POST",
				body: "a=1",
			}),
		).rejects.toThrow("127.0.0.1");
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("connects directly to a public IP literal without DNS lookup or SNI", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		let capturedOptions: RequestOptions | undefined;
		mockHttpsResponse({
			status: 204,
			onRequest: (_url, opts) => {
				capturedOptions = opts;
			},
		});

		const response = await deliveryFetch("https://93.184.216.34/hook", {
			method: "POST",
			body: "a=1",
		});

		expect(response.status).toBe(204);
		expect(mocks.lookup).not.toHaveBeenCalled();
		expect(capturedOptions?.servername).toBeUndefined();
	});

	it("aborts promptly when the caller's signal is aborted during DNS resolution", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		let resolveLookup:
			| ((addresses: Array<{ address: string; family: number }>) => void)
			| undefined;
		mocks.lookup.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveLookup = resolve;
				}),
		);

		const controller = new AbortController();
		const pending = deliveryFetch("https://rp.example.com/hook", {
			method: "POST",
			body: "a=1",
			signal: controller.signal,
		});
		const reason = new Error("timeout");
		controller.abort(reason);

		await expect(pending).rejects.toMatchObject({
			code: "ERR_DELIVERY_DNS_LOOKUP_ABORTED",
			cause: reason,
		});
		expect(mocks.request).not.toHaveBeenCalled();

		// Release the DNS lookup slot cleanly.
		resolveLookup?.([{ address: "93.184.216.34", family: 4 }]);
		await new Promise((resolve) => setImmediate(resolve));
	});

	it("defers the pinned lookup callback so immediate socket errors reach the request error listener", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
		]);

		let lookupCompletedSynchronously = false;
		mocks.request.mockImplementationOnce(
			(
				url: URL,
				requestOptions: RequestOptions & {
					lookup: (
						hostname: string,
						lookupOptions: { all?: boolean },
						callback: (
							error: Error | null,
							result: string | MockLookupAddress[],
							family?: number,
						) => void,
					) => void;
				},
			) => {
				const request = new EventEmitter() as EventEmitter & {
					end: () => void;
					destroy: () => void;
				};
				request.end = vi.fn();
				request.destroy = vi.fn();

				// Simulate Node invoking `lookup` synchronously inside `https.request`
				// before `request.once("error", ...)` is attached by the caller.
				let sync = true;
				requestOptions.lookup(url.hostname, { all: true }, () => {
					if (sync) {
						lookupCompletedSynchronously = true;
					}
					request.emit(
						"error",
						Object.assign(new Error("connect ECONNREFUSED"), {
							code: "ECONNREFUSED",
						}),
					);
				});
				sync = false;
				return request;
			},
		);

		await expect(
			deliveryFetch("https://rp.example.com/hook", {
				method: "POST",
				body: "a=1",
			}),
		).rejects.toMatchObject({ code: "ECONNREFUSED" });
		expect(lookupCompletedSynchronously).toBe(false);
	});

	it("cancels and destroys the underlying Node response stream when used via deliverBackchannelPost", async () => {
		const deliveryFetch = createPinnedDeliveryFetch();
		mocks.lookup.mockResolvedValueOnce([
			{ address: "93.184.216.34", family: 4 },
		]);

		let underlyingResponse: Readable | undefined;
		mocks.request.mockImplementationOnce(
			(
				url: URL,
				requestOptions: RequestOptions & {
					lookup: (
						hostname: string,
						lookupOptions: { all?: boolean },
						callback: (
							error: Error | null,
							result: string | MockLookupAddress[],
							family?: number,
						) => void,
					) => void;
				},
				onResponse: (response: Readable) => void,
			) => {
				const request = new EventEmitter() as EventEmitter & {
					end: () => void;
					destroy: () => void;
				};
				request.end = () => {
					requestOptions.lookup(url.hostname, { all: true }, () => {
						const response = new Readable({
							read() {
								// Keep stream open until consumed or destroyed.
							},
						}) as Readable & {
							headers: Record<string, string>;
							statusCode: number;
							statusMessage: string;
						};
						response.headers = { "content-type": "text/plain" };
						response.statusCode = 200;
						response.statusMessage = "OK";
						underlyingResponse = response;
						setImmediate(() => onResponse(response));
					});
				};
				request.destroy = vi.fn();
				return request;
			},
		);

		const result = await deliverBackchannelPost({
			url: "https://rp.example.com/hook",
			signal: AbortSignal.timeout(5_000),
			deliveryFetch,
			buildRequest: () => ({
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ auth_req_id: "req_123" }),
			}),
		});

		expect(result.status).toBe("delivered");
		if (result.status !== "delivered") {
			throw new Error("expected delivered");
		}
		expect(result.response.status).toBe(200);
		expect(underlyingResponse?.destroyed).toBe(true);
	});
});
