import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { BetterAuthPlugin } from "@better-auth/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { toNodeHandler } from "../integrations/node";
import { getTestInstance } from "../test-utils/test-instance";
import type { Auth } from "../types";
import { APIError, createAuthEndpoint } from "./index";

async function startNodeServer(auth: { handler: Auth["handler"] }) {
	const unhandled = vi.fn();
	process.on("unhandledRejection", unhandled);
	onTestFinished(() => {
		process.off("unhandledRejection", unhandled);
	});

	const server = createServer(toNodeHandler(auth));
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});

	const { port } = server.address() as AddressInfo;
	return {
		port,
		baseURL: `http://127.0.0.1:${port}`,
		unhandled,
	};
}

function sendRawRequest(
	port: number,
	options: {
		method: string;
		path: string;
		headers?: Record<string, string>;
	},
) {
	return new Promise<{ status: number; body: string }>((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method: options.method,
				path: options.path,
				headers: options.headers,
				timeout: 2000,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, body });
				});
			},
		);
		req.on("timeout", () => {
			req.destroy(new Error("request timed out"));
		});
		req.on("error", reject);
		req.end();
	});
}

/**
 * @see https://github.com/better-auth/better-call/pull/244
 */
describe("hook error boundary on node:http", () => {
	it("returns 500, calls onAPIError.onError once, and skips the endpoint when plugin onRequest throws Error", async () => {
		const failure = new Error("onRequest boom");
		const endpointHandler = vi.fn(async () => ({ ok: true }));
		const onError = vi.fn();
		const responseStatuses: number[] = [];
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		onTestFinished(() => {
			consoleError.mockRestore();
		});

		const plugin: BetterAuthPlugin = {
			id: "throwing-on-request",
			endpoints: {
				guarded: createAuthEndpoint(
					"/guarded",
					{ method: "GET" },
					endpointHandler,
				),
			},
			async onRequest(request) {
				if (new URL(request.url).pathname.endsWith("/guarded")) {
					throw failure;
				}
			},
			async onResponse(response) {
				responseStatuses.push(response.status);
			},
		};

		const { auth } = await getTestInstance({
			plugins: [plugin],
			onAPIError: { onError },
		});
		const { baseURL, unhandled } = await startNodeServer(auth);

		const failed = await fetch(`${baseURL}/api/auth/guarded`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(failed.status).toBe(500);
		expect(await failed.text()).toBe("");
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure, expect.anything());
		expect(endpointHandler).not.toHaveBeenCalled();
		// The error response still runs through onResponse.
		expect(responseStatuses).toEqual([500]);
		// Only onAPIError reports the error.
		expect(consoleError).not.toHaveBeenCalled();

		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("returns 401 with its JSON body when plugin onRequest throws APIError(UNAUTHORIZED)", async () => {
		const endpointHandler = vi.fn(async () => ({ ok: true }));
		const onError = vi.fn();

		const plugin: BetterAuthPlugin = {
			id: "unauthorized-on-request",
			endpoints: {
				guarded: createAuthEndpoint(
					"/guarded",
					{ method: "GET" },
					endpointHandler,
				),
			},
			async onRequest(request) {
				if (new URL(request.url).pathname.endsWith("/guarded")) {
					throw new APIError("UNAUTHORIZED", {
						message: "Blocked by onRequest hook",
					});
				}
			},
		};

		const { auth } = await getTestInstance({
			plugins: [plugin],
			onAPIError: { onError },
		});
		const { baseURL, unhandled } = await startNodeServer(auth);

		const failed = await fetch(`${baseURL}/api/auth/guarded`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(failed.status).toBe(401);
		expect(failed.headers.get("content-type")).toContain("application/json");
		expect(await failed.json()).toEqual({
			message: "Blocked by onRequest hook",
		});
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			expect.any(APIError),
			expect.anything(),
		);
		expect(endpointHandler).not.toHaveBeenCalled();

		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("returns 500 and runs onResponse once when plugin onResponse throws", async () => {
		const failure = new Error("onResponse boom");
		const onError = vi.fn();
		let shouldThrow = true;
		const onResponse = vi.fn(async () => {
			if (shouldThrow) {
				throw failure;
			}
		});

		const plugin: BetterAuthPlugin = {
			id: "throwing-on-response",
			onResponse,
		};

		const { auth } = await getTestInstance({
			plugins: [plugin],
			onAPIError: { onError },
		});
		const { baseURL, unhandled } = await startNodeServer(auth);

		const failed = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(failed.status).toBe(500);
		expect(await failed.text()).toBe("");
		expect(onResponse).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure, expect.anything());

		shouldThrow = false;
		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(onResponse).toHaveBeenCalledTimes(2);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("returns 500 when rate-limit customStorage.consume throws", async () => {
		const failure = new Error("rate limit store unavailable");
		const onError = vi.fn();
		let shouldThrow = true;

		const { auth } = await getTestInstance({
			rateLimit: {
				enabled: true,
				customStorage: {
					consume: vi.fn(async () => {
						if (shouldThrow) {
							throw failure;
						}
						return { allowed: true, retryAfter: null };
					}),
				},
			},
			onAPIError: { onError },
		});
		const { baseURL, unhandled } = await startNodeServer(auth);

		const failed = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(failed.status).toBe(500);
		expect(await failed.text()).toBe("");
		expect(onError).toHaveBeenCalledExactlyOnceWith(failure, expect.anything());

		shouldThrow = false;
		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("still rejects auth.handler when onAPIError.throw is true while keeping a Node server alive", async () => {
		const failure = new Error("onRequest throw mode");
		const plugin: BetterAuthPlugin = {
			id: "throwing-on-request-strict",
			async onRequest(request) {
				if (new URL(request.url).pathname.endsWith("/guarded")) {
					throw failure;
				}
			},
		};

		const { auth } = await getTestInstance({
			plugins: [plugin],
			onAPIError: { throw: true },
		});

		await expect(
			auth.handler(new Request("http://localhost:3000/api/auth/guarded")),
		).rejects.toBe(failure);

		const { baseURL, unhandled } = await startNodeServer(auth);
		const failed = await fetch(`${baseURL}/api/auth/guarded`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(failed.status).toBe(500);
		expect(await failed.text()).toBe("");

		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("returns 400 for a malformed request on a Node server and keeps serving", async () => {
		const { auth } = await getTestInstance({});
		const { port, baseURL, unhandled } = await startNodeServer(auth);

		const malformed = await sendRawRequest(port, {
			method: "TRACE",
			path: "/api/auth/ok",
		});
		expect(malformed.status).toBe(400);

		const healthy = await fetch(`${baseURL}/api/auth/ok`, {
			signal: AbortSignal.timeout(2000),
		});
		expect(healthy.status).toBe(200);
		expect(await healthy.json()).toEqual({ ok: true });
		expect(unhandled).not.toHaveBeenCalled();
	});
});
