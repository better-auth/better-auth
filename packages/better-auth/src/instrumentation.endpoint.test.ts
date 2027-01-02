import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	ATTR_CONTEXT,
	ATTR_HOOK_TYPE,
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_HTTP_ROUTE,
	ATTR_OPERATION_ID,
} from "@better-auth/core/instrumentation";
import { context, trace } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { APIError, createAuthMiddleware } from "./api";
import { getTestInstance } from "./test-utils";

let exporter: InMemorySpanExporter;
let provider: NodeTracerProvider;

const PLUGIN_ID = "test-plugin";

async function createTestInstance(options: BetterAuthOptions = {}) {
	const otelPlugin: BetterAuthPlugin = {
		id: PLUGIN_ID,
		endpoints: {
			routeWithParams: createAuthEndpoint(
				"/route-with-params/:slug",
				{
					method: "GET",
					operationId: "routeWithParams",
				},
				async () => ({ ok: true as const }),
			),
		},
		middlewares: [
			{
				path: "/**",
				middleware: createAuthMiddleware(async () => {}),
			},
		],
		async onRequest() {
			return;
		},
		async onResponse() {
			return;
		},
	};

	return await getTestInstance({
		hooks: {
			before: createAuthMiddleware(async () => {}),
			after: createAuthMiddleware(async () => {}),
		},
		...options,
		plugins: [otelPlugin, ...(options.plugins ?? [])],
	});
}

async function waitForSpan(
	predicate: (s: ReadableSpan) => boolean,
): Promise<ReadableSpan> {
	return vi.waitUntil(() => exporter.getFinishedSpans().find(predicate), {
		timeout: 10_000,
		interval: 5,
	});
}

describe("endpoints instrumentation", () => {
	beforeAll(() => {
		exporter = new InMemorySpanExporter();
		provider = new NodeTracerProvider({
			spanProcessors: [new SimpleSpanProcessor(exporter)],
		});
		provider.register();
	});

	afterAll(async () => {
		await provider.shutdown();
		context.disable();
		trace.disable();
	});

	beforeEach(() => {
		exporter.reset();
	});

	it("disables instrumentation per instance while preserving application spans", async () => {
		const enabled = await createTestInstance();
		await enabled.client.getSession();
		await waitForSpan((span) => span.name === "GET /get-session");
		exporter.reset();
		const getTracer = vi.spyOn(trace, "getTracer");
		const disabled = await createTestInstance({
			experimental: { instrumentation: { enabled: false } },
			databaseHooks: {
				user: {
					create: {
						before: async (data) => ({ data }),
						after: async () => {},
					},
				},
			},
		});
		const tracer = provider.getTracer("application");
		await tracer.startActiveSpan("server request", async (span) => {
			try {
				const response = await disabled.client.signUp.email({
					email: "disabled@example.com",
					password: "password123456",
					name: "Disabled tracing",
				});
				expect(response.error).toBeNull();
				expect(
					await disabled.auth.api.getSession({ headers: new Headers() }),
				).toBeNull();
				await disabled.auth.$context.then((ctx) =>
					ctx.adapter.findMany({ model: "user" }),
				);
			} finally {
				span.end();
			}
		});
		expect(getTracer).not.toHaveBeenCalled();
		getTracer.mockRestore();
		await provider.forceFlush();
		expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
			"server request",
		]);

		exporter.reset();
		await Promise.all([
			enabled.client.getSession(),
			disabled.client.getSession(),
		]);
		await provider.forceFlush();
		expect(
			exporter
				.getFinishedSpans()
				.filter((span) => span.name === "GET /get-session"),
		).toHaveLength(1);
	});

	it("emits a parent span for each endpoint", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const span = await waitForSpan((s) => s.name === "GET /get-session");
		expect(span.attributes).toMatchObject({
			[ATTR_OPERATION_ID]: "getSession",
			[ATTR_HTTP_ROUTE]: expect.any(String),
		});
	});

	it("emits a span for the endpoint handler", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const span = await waitForSpan((s) => s.name === "handler /get-session");
		expect(span.attributes).toMatchObject({
			[ATTR_HTTP_ROUTE]: expect.any(String),
			[ATTR_OPERATION_ID]: "getSession",
		});
	});

	it("emits spans for plugin-originated hooks", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const afterHookSpan = await waitForSpan(
			(s) => s.name === "hook after /get-session plugin:bearer",
		);
		expect(afterHookSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "after",
			[ATTR_CONTEXT]: "plugin:bearer",
			[ATTR_OPERATION_ID]: "getSession",
		});
	});

	it("emits spans for global hooks", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const beforeHookSpan = await waitForSpan(
			(s) => s.name === "hook before /get-session user",
		);
		expect(beforeHookSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "before",
			[ATTR_CONTEXT]: "user",
			[ATTR_OPERATION_ID]: "getSession",
		});

		const afterHookSpan = await waitForSpan(
			(s) => s.name === "hook after /get-session user",
		);
		expect(afterHookSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "after",
			[ATTR_CONTEXT]: "user",
			[ATTR_OPERATION_ID]: "getSession",
		});
	});

	it("emits a span for each middleware", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const middlewareSpan = await waitForSpan(
			(s) => s.name === "middleware /** test-plugin",
		);
		expect(middlewareSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "middleware",
			[ATTR_CONTEXT]: `plugin:${PLUGIN_ID}`,
			[ATTR_HTTP_ROUTE]: expect.any(String),
		});
	});

	it("emits a span for onRequest hooks", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const onRequestSpan = await waitForSpan(
			(s) => s.name === "onRequest test-plugin",
		);
		expect(onRequestSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "onRequest",
			[ATTR_CONTEXT]: `plugin:${PLUGIN_ID}`,
		});
		expect(onRequestSpan.attributes[ATTR_HTTP_ROUTE]).toBeUndefined();
	});

	it("emits a span for onResponse hooks", async () => {
		const instance = await createTestInstance();
		await instance.client.getSession();

		const onResponseSpan = await waitForSpan(
			(s) => s.name === "onResponse test-plugin",
		);
		expect(onResponseSpan.attributes).toMatchObject({
			[ATTR_HOOK_TYPE]: "onResponse",
			[ATTR_CONTEXT]: `plugin:${PLUGIN_ID}`,
			[ATTR_HTTP_RESPONSE_STATUS_CODE]: expect.any(Number),
		});
		expect(onResponseSpan.attributes[ATTR_HTTP_ROUTE]).toBeUndefined();
	});

	it("uses the route template for http.route on parameterized endpoints", async () => {
		const instance = await createTestInstance();
		await instance.client.$fetch("/route-with-params/acme-segment", {
			method: "GET",
		});

		const span = await waitForSpan(
			(s) => s.name === "GET /route-with-params/:slug",
		);
		expect(span.attributes[ATTR_HTTP_ROUTE]).toBe("/route-with-params/:slug");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9269
	 */
	describe("HTTP lifecycle root span", () => {
		it("emits a root span with 429 status when rate limiting rejects a request", async () => {
			const instance = await createTestInstance({
				rateLimit: {
					enabled: true,
					window: 60,
					max: 1,
					customRules: {
						"/get-session": {
							window: 60,
							max: 1,
						},
					},
				},
			});

			const first = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					method: "GET",
					headers: { "x-forwarded-for": "203.0.113.10" },
				}),
			);
			expect(first.status).toBe(200);
			exporter.reset();

			const limited = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					method: "GET",
					headers: { "x-forwarded-for": "203.0.113.10" },
				}),
			);
			expect(limited.status).toBe(429);

			const span = await waitForSpan((s) => s.name === "GET /get-session");
			expect(span.attributes).toMatchObject({
				[ATTR_HTTP_ROUTE]: "/get-session",
				[ATTR_OPERATION_ID]: "getSession",
				[ATTR_HTTP_RESPONSE_STATUS_CODE]: 429,
			});
		});

		it("emits a root span with 404 status for disabled paths", async () => {
			const instance = await createTestInstance({
				disabledPaths: ["/get-session"],
			});

			const res = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					method: "GET",
				}),
			);
			expect(res.status).toBe(404);

			const span = await waitForSpan((s) => s.name === "GET /get-session");
			expect(span.attributes).toMatchObject({
				[ATTR_HTTP_ROUTE]: "/get-session",
				[ATTR_HTTP_RESPONSE_STATUS_CODE]: 404,
			});
		});

		it("parents onRequest and onResponse plugin spans under the root request span", async () => {
			const instance = await createTestInstance();
			await instance.client.getSession();

			const rootSpan = await waitForSpan((s) => s.name === "GET /get-session");
			const onRequestSpan = await waitForSpan(
				(s) => s.name === "onRequest test-plugin",
			);
			const onResponseSpan = await waitForSpan(
				(s) => s.name === "onResponse test-plugin",
			);

			expect(rootSpan.attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]).toBe(200);
			expect(onRequestSpan.parentSpanContext?.spanId).toBe(
				rootSpan.spanContext().spanId,
			);
			expect(onResponseSpan.parentSpanContext?.spanId).toBe(
				rootSpan.spanContext().spanId,
			);
			expect(onRequestSpan.spanContext().traceId).toBe(
				rootSpan.spanContext().traceId,
			);
			expect(onResponseSpan.spanContext().traceId).toBe(
				rootSpan.spanContext().traceId,
			);
		});

		it("records error status on the root span when rate-limit storage throws in onRequest", async () => {
			const instance = await createTestInstance({
				rateLimit: {
					enabled: true,
					customStorage: {
						consume: async () => {
							throw new Error("rate limit store unavailable");
						},
					},
				},
			});

			await expect(
				instance.auth.handler(
					new Request("http://localhost:3000/api/auth/get-session", {
						method: "GET",
						headers: { "x-forwarded-for": "203.0.113.11" },
					}),
				),
			).rejects.toThrow("rate limit store unavailable");

			const span = await waitForSpan((s) => s.name === "GET /get-session");
			expect(span.status).toMatchObject({
				code: 2,
				message: "rate limit store unavailable",
			});
		});

		it("still emits a span for direct auth.api calls outside the HTTP router", async () => {
			const instance = await createTestInstance();
			await instance.auth.api.getSession({ headers: new Headers() });

			const span = await waitForSpan((s) => s.name === "GET /get-session");
			expect(span.attributes).toMatchObject({
				[ATTR_HTTP_ROUTE]: "/get-session",
				[ATTR_OPERATION_ID]: "getSession",
			});
		});

		it("does not let middleware auth.api calls steal or mislabel the root request span", async () => {
			let instance!: Awaited<ReturnType<typeof createTestInstance>>;
			const targetPlugin: BetterAuthPlugin = {
				id: "middleware-nested-api-test",
				endpoints: {
					nestedTarget: createAuthEndpoint(
						"/nested-target",
						{ method: "GET" },
						async (ctx) => ctx.json({ ok: true }),
					),
				},
				middlewares: [
					{
						path: "/nested-target",
						middleware: createAuthMiddleware(async (ctx) => {
							await instance.auth.api.getSession({
								headers: ctx.headers ?? new Headers(),
								request: ctx.request,
								asResponse: false,
							});
						}),
					},
				],
			};

			instance = await createTestInstance({
				plugins: [targetPlugin],
			});

			const res = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/nested-target", {
					method: "GET",
				}),
			);
			expect(res.status).toBe(200);

			const rootSpan = await waitForSpan(
				(s) => s.name === "GET /nested-target",
			);
			const middlewareSpan = await waitForSpan(
				(s) =>
					s.attributes[ATTR_CONTEXT] === "plugin:middleware-nested-api-test",
			);
			const nestedSessionSpan = await waitForSpan(
				(s) => s.name === "GET /get-session",
			);

			expect(
				exporter
					.getFinishedSpans()
					.filter((s) => s.name === "GET /nested-target"),
			).toHaveLength(1);
			expect(rootSpan.attributes).toMatchObject({
				[ATTR_HTTP_ROUTE]: "/nested-target",
				[ATTR_OPERATION_ID]: "nestedTarget",
				[ATTR_HTTP_RESPONSE_STATUS_CODE]: 200,
			});
			expect(middlewareSpan.parentSpanContext?.spanId).toBe(
				rootSpan.spanContext().spanId,
			);
			expect(nestedSessionSpan.parentSpanContext?.spanId).toBe(
				middlewareSpan.spanContext().spanId,
			);
			expect(nestedSessionSpan.spanContext().traceId).toBe(
				rootSpan.spanContext().traceId,
			);
		});

		it("matches catch-all wildcard routes on rate-limited early exits", async () => {
			const wildcardPlugin: BetterAuthPlugin = {
				id: "wildcard-route-test",
				endpoints: {
					getFile: createAuthEndpoint(
						"/files/**",
						{ method: "GET" },
						async (ctx) => ctx.json({ ok: true }),
					),
				},
			};

			const instance = await createTestInstance({
				plugins: [wildcardPlugin],
				rateLimit: {
					enabled: true,
					customRules: {
						"/files/a/b": {
							window: 60,
							max: 1,
						},
					},
				},
			});

			const first = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/files/a/b", {
					method: "GET",
					headers: { "x-forwarded-for": "203.0.113.12" },
				}),
			);
			expect(first.status).toBe(200);
			exporter.reset();

			const limited = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/files/a/b", {
					method: "GET",
					headers: { "x-forwarded-for": "203.0.113.12" },
				}),
			);
			expect(limited.status).toBe(429);

			const span = await waitForSpan((s) => s.name === "GET /files/**");
			expect(span.attributes).toMatchObject({
				[ATTR_HTTP_ROUTE]: "/files/**",
				[ATTR_OPERATION_ID]: "getFile",
				[ATTR_HTTP_RESPONSE_STATUS_CODE]: 429,
			});
		});

		it("does not attribute trailing-slash 404 requests to non-trailing-slash routes", async () => {
			const instance = await createTestInstance();

			const res = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/ok/", {
					method: "GET",
				}),
			);
			expect(res.status).toBe(404);

			const span = await waitForSpan((s) => s.name === "GET");
			expect(span.attributes[ATTR_HTTP_ROUTE]).toBeUndefined();
			expect(span.attributes[ATTR_OPERATION_ID]).toBeUndefined();
			expect(span.attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]).toBe(404);
		});

		it("records exception and error status on the root span when a before hook throws an APIError", async () => {
			const failingHookPlugin: BetterAuthPlugin = {
				id: "failing-before-hook-test",
				hooks: {
					before: [
						{
							matcher: (ctx) => ctx.path === "/ok",
							handler: createAuthMiddleware(async () => {
								throw new APIError("BAD_REQUEST", {
									message: "blocked by hook",
								});
							}),
						},
					],
				},
			};

			const instance = await createTestInstance({
				plugins: [failingHookPlugin],
			});

			const res = await instance.auth.handler(
				new Request("http://localhost:3000/api/auth/ok", {
					method: "GET",
				}),
			);
			expect(res.status).toBe(400);

			const span = await waitForSpan((s) => s.name === "GET /ok");
			expect(span.attributes[ATTR_HTTP_RESPONSE_STATUS_CODE]).toBe(400);
			expect(span.status).toMatchObject({
				code: 2,
				message: "blocked by hook",
			});
			expect(span.events.some((event) => event.name === "exception")).toBe(
				true,
			);
		});

		it("still records an onResponse error after a before hook throws a redirect", async () => {
			const redirectThenFailPlugin: BetterAuthPlugin = {
				id: "redirect-then-onresponse-error-test",
				hooks: {
					before: [
						{
							matcher: (ctx) => ctx.path === "/ok",
							handler: createAuthMiddleware(async (ctx) => {
								throw ctx.redirect("http://localhost:3000/after-redirect");
							}),
						},
					],
				},
				async onResponse() {
					throw new Error("onResponse failed after redirect");
				},
			};

			const instance = await createTestInstance({
				plugins: [redirectThenFailPlugin],
			});

			await expect(
				instance.auth.handler(
					new Request("http://localhost:3000/api/auth/ok", {
						method: "GET",
					}),
				),
			).rejects.toThrow("onResponse failed after redirect");

			const span = await waitForSpan((s) => s.name === "GET /ok");
			expect(span.status).toMatchObject({
				code: 2,
				message: "onResponse failed after redirect",
			});
			expect(span.events.some((event) => event.name === "exception")).toBe(
				true,
			);
		});
	});
});
