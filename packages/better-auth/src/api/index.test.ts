import type {
	AuthContext,
	BetterAuthOptions,
	BetterAuthPlugin,
} from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { APIError, createAuthEndpoint, getEndpoints } from "./index";

describe("getEndpoints", () => {
	it("should await promise-based context before passing to middleware", async () => {
		const mockContext: AuthContext = {
			baseURL: "http://localhost:3000",
			options: {},
		} as any;

		const middlewareFn = vi.fn().mockResolvedValue({});

		const testPlugin: BetterAuthPlugin = {
			id: "test-plugin",
			middlewares: [
				{
					path: "/test",
					middleware: createAuthMiddleware(async (ctx) => {
						middlewareFn(ctx);
						return {};
					}),
				},
			],
		};

		const options: BetterAuthOptions = {
			plugins: [testPlugin],
		};

		const promiseContext = new Promise<AuthContext>((resolve) => {
			setTimeout(() => resolve(mockContext), 10);
		});

		const { middlewares } = getEndpoints(promiseContext, options);

		const testCtx = {
			request: new Request("http://localhost:3000/test"),
			context: { customProp: "value" },
		};

		await middlewares[0]!.middleware(testCtx);

		expect(middlewareFn).toHaveBeenCalled();
		const call = middlewareFn.mock.calls[0]![0];
		expect(call.context).toMatchObject({
			baseURL: "http://localhost:3000",
			options: {},
			customProp: "value",
		});
	});
});

describe("onRequest chain", () => {
	it("should execute all plugins onRequest handlers in chain", async () => {
		const onRequestOrder: string[] = [];

		const pluginA: BetterAuthPlugin = {
			id: "plugin-a",
			async onRequest(request, _ctx) {
				onRequestOrder.push("plugin-a");
				// Return a modified request - this should NOT stop the chain
				const newHeaders = new Headers(request.headers);
				newHeaders.set("x-plugin-a", "true");
				return {
					request: new Request(request, { headers: newHeaders }),
				};
			},
		};

		const pluginB: BetterAuthPlugin = {
			id: "plugin-b",
			async onRequest(request, _ctx) {
				onRequestOrder.push("plugin-b");
				// This should also execute and see the modified request from plugin-a
				const newHeaders = new Headers(request.headers);
				newHeaders.set("x-plugin-b", "true");
				return {
					request: new Request(request, { headers: newHeaders }),
				};
			},
		};

		const pluginC: BetterAuthPlugin = {
			id: "plugin-c",
			async onRequest(_request, _ctx) {
				onRequestOrder.push("plugin-c");
				// Just observe, don't modify
				return;
			},
		};

		const { client, testUser } = await getTestInstance({
			plugins: [pluginA, pluginB, pluginC],
		});

		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});

		// All three plugins should have their onRequest called
		expect(onRequestOrder).toEqual(["plugin-a", "plugin-b", "plugin-c"]);
	});

	it("should pass modified request from previous plugin to next plugin", async () => {
		let pluginBReceivedHeader: string | null = null;

		const pluginA: BetterAuthPlugin = {
			id: "plugin-a",
			async onRequest(request, _ctx) {
				const newHeaders = new Headers(request.headers);
				newHeaders.set("x-from-plugin-a", "hello");
				return {
					request: new Request(request, { headers: newHeaders }),
				};
			},
		};

		const pluginB: BetterAuthPlugin = {
			id: "plugin-b",
			async onRequest(request, _ctx) {
				// Should receive the header set by plugin-a
				pluginBReceivedHeader = request.headers.get("x-from-plugin-a");
				return;
			},
		};

		const { client, testUser } = await getTestInstance({
			plugins: [pluginA, pluginB],
		});

		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});

		expect(pluginBReceivedHeader).toBe("hello");
	});

	it("should stop chain when response is returned", async () => {
		const onRequestOrder: string[] = [];

		const pluginA: BetterAuthPlugin = {
			id: "plugin-a",
			async onRequest(_request, _ctx) {
				onRequestOrder.push("plugin-a");
				// Return a response - this SHOULD stop the chain
				return {
					response: new Response("Blocked by plugin-a", { status: 403 }),
				};
			},
		};

		const pluginB: BetterAuthPlugin = {
			id: "plugin-b",
			async onRequest(_request, _ctx) {
				onRequestOrder.push("plugin-b");
				return {
					response: new Response("ok", { status: 200 }),
				};
			},
		};

		const { client, testUser } = await getTestInstance({
			plugins: [pluginA, pluginB],
		});

		const result = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});

		// Only plugin-a should execute, plugin-b should NOT execute
		expect(onRequestOrder).toEqual(["plugin-a"]);
		// Response should be from plugin-a
		expect(result.error?.status).toBe(403);
	});
});

describe("skipTrailingSlashes option", () => {
	it("should return 404 for trailing slash requests by default", async () => {
		const { auth } = await getTestInstance({});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/ok/", {
				method: "GET",
			}),
		);

		expect(response.status).toBe(404);
	});

	it("should handle trailing slash requests when skipTrailingSlashes is enabled", async () => {
		const { auth } = await getTestInstance({
			advanced: {
				skipTrailingSlashes: true,
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/ok/", {
				method: "GET",
			}),
		);

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toEqual({ ok: true });
	});

	it("should work with POST requests with trailing slash", async () => {
		const { auth } = await getTestInstance({
			advanced: {
				skipTrailingSlashes: true,
			},
		});

		// POST to sign-up endpoint with trailing slash
		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-up/email/", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					email: "test2@example.com",
					password: "password123",
					name: "Test User 2",
				}),
			}),
		);

		// Should reach the endpoint (probably fail validation, but not 404)
		expect(response.status).not.toBe(404);
	});
});

describe("base path leading-prefix enforcement", () => {
	it("rejects a path where basePath is not a leading prefix", async () => {
		const { auth } = await getTestInstance({
			basePath: "/api/auth",
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/x/api/auth/ok", {
				method: "GET",
			}),
		);

		expect(response.status).toBe(404);
	});

	it("rejects a path before basePath that targets a disabled route", async () => {
		const { auth } = await getTestInstance({
			basePath: "/api/auth",
			disabledPaths: ["/sign-up/email"],
		});

		const body = JSON.stringify({
			email: "user@example.com",
			password: "password12345",
			name: "Test User",
		});

		// The canonical path is rejected by `disabledPaths` in onRequest.
		const blocked = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			}),
		);
		expect(blocked.status).toBe(404);

		// The confused variant resolves to `/sign-up/email` on a router that
		// strips basePath anywhere. The leading-prefix router rejects it before
		// routing, so it never reaches the endpoint or the deny-list.
		const confused = await auth.handler(
			new Request("http://localhost:3000/x/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			}),
		);
		expect(confused.status).toBe(404);
	});
});

const failingPlugin = {
	id: "failing",
	endpoints: {
		fail: createAuthEndpoint("/fail", { method: "GET" }, async () => {
			throw new Error("unexpected failure");
		}),
	},
} satisfies BetterAuthPlugin;

describe("onAPIError.onError", () => {
	it("waits for an async hook before responding", async () => {
		let hookFinished = false;
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				async onError() {
					await new Promise((resolve) => setTimeout(resolve, 10));
					hookFinished = true;
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(500);
		expect(hookFinished).toBe(true);
	});

	it("logs a rejected hook and keeps the original error response", async () => {
		const log = vi.fn();
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			logger: { log },
			onAPIError: {
				async onError() {
					throw new Error("reporter unavailable");
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(500);
		expect(log).toHaveBeenCalledWith(
			"error",
			expect.stringContaining("onAPIError.onError"),
			expect.anything(),
		);
	});

	it("returns a custom Response returned synchronously by the hook", async () => {
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				onError(error) {
					return Response.json(
						{
							code: "DB_CONSTRAINT",
							message: error instanceof Error ? error.message : "unknown",
						},
						{
							status: 400,
							headers: { "x-handled-by": "onError" },
						},
					);
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(400);
		expect(response.headers.get("x-handled-by")).toBe("onError");
		expect(await response.json()).toEqual({
			code: "DB_CONSTRAINT",
			message: "unexpected failure",
		});
	});

	it("returns a custom Response returned asynchronously by the hook", async () => {
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				async onError() {
					await new Promise((resolve) => setTimeout(resolve, 5));
					return Response.redirect(
						"http://localhost:3000/error?code=email_change_blocked",
						302,
					);
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			"http://localhost:3000/error?code=email_change_blocked",
		);
	});

	it("converts a synchronously returned APIError into a Response", async () => {
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				onError() {
					return new APIError(
						"CONFLICT",
						{
							code: "EMAIL_TRIGGER_REJECTED",
							message: "Email cannot be updated",
						},
						{ "x-error-source": "db-trigger" },
					);
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(409);
		expect(response.headers.get("x-error-source")).toBe("db-trigger");
		expect(await response.json()).toEqual({
			code: "EMAIL_TRIGGER_REJECTED",
			message: "Email cannot be updated",
		});
	});

	it("converts an asynchronously returned APIError into a Response", async () => {
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				async onError() {
					await new Promise((resolve) => setTimeout(resolve, 5));
					return new APIError(
						"SERVICE_UNAVAILABLE",
						{
							code: "DB_UNAVAILABLE",
							message: "Database temporarily unavailable",
						},
						{ "retry-after": "30" },
					);
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(await response.json()).toEqual({
			code: "DB_UNAVAILABLE",
			message: "Database temporarily unavailable",
		});
	});

	it("keeps the original 500 response when a sync hook returns undefined", async () => {
		const observed: unknown[] = [];
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				onError(error) {
					observed.push(error);
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(500);
		expect(observed).toHaveLength(1);
		expect(observed[0]).toBeInstanceOf(Error);
	});

	it("logs a synchronously thrown error from the hook and keeps the original 500 response", async () => {
		const log = vi.fn();
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			logger: { log },
			onAPIError: {
				onError() {
					throw new Error("sync hook crash");
				},
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/fail"),
		);

		expect(response.status).toBe(500);
		expect(log).toHaveBeenCalledWith(
			"error",
			expect.stringContaining("onAPIError.onError"),
			expect.anything(),
		);
	});

	it("still rethrows when onAPIError.throw is true", async () => {
		const onError = vi.fn(() => new Response("handled", { status: 400 }));
		const { auth } = await getTestInstance({
			plugins: [failingPlugin],
			onAPIError: {
				throw: true,
				onError,
			},
		});

		await expect(
			auth.handler(new Request("http://localhost:3000/api/auth/fail")),
		).rejects.toThrow("unexpected failure");
		expect(onError).not.toHaveBeenCalled();
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-8.6
 * @see https://github.com/better-auth/better-auth/issues/10588
 */
describe("requests without content", () => {
	const emptyStream = () =>
		new ReadableStream({
			start(controller) {
				controller.close();
			},
		});
	const post = (path: string, init: RequestInit) =>
		new Request(`http://localhost:3000/api/auth${path}`, {
			method: "POST",
			duplex: "half",
			...init,
		} as RequestInit);

	it.each([
		["without Content-Length", undefined],
		[
			"with Content-Length: 0",
			{
				"content-length": "0",
			},
		],
	])(
		"accepts a POST whose empty body arrives as a stream %s",
		async (_, headers) => {
			const { auth } = await getTestInstance({});

			const response = await auth.handler(
				post("/sign-out", {
					headers,
					body: emptyStream(),
				}),
			);

			expect(response.status).toBe(200);
		},
	);

	it("refuses a cross-site POST without content that carries cookies", async () => {
		const { auth } = await getTestInstance({
			advanced: {
				disableOriginCheck: false,
			},
		});

		const response = await auth.handler(
			post("/sign-out", {
				headers: {
					cookie: "better-auth.session_token=token",
					origin: "https://attacker.example",
				},
				body: emptyStream(),
			}),
		);

		expect(response.status).toBe(403);
	});

	it("rejects content without Content-Type", async () => {
		const { auth } = await getTestInstance({});

		const response = await auth.handler(
			post("/sign-out", {
				body: new Blob(["{}"]),
			}),
		);

		expect(response.status).toBe(415);
	});
});
