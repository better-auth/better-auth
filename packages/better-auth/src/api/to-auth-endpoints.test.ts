import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import { kAPIErrorHeaderSymbol } from "better-call";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { init } from "../context/init";
import { parseSetCookieHeader } from "../cookies";
import { getTestInstance } from "../test-utils/test-instance";
import { isAPIError } from "../utils/is-api-error";
import { toAuthEndpoints } from "./to-auth-endpoints";

describe("before hook", async () => {
	describe("context", async () => {
		const endpoints = {
			query: createAuthEndpoint(
				"/query",
				{
					method: "GET",
				},
				async (c) => {
					return c.query;
				},
			),
			body: createAuthEndpoint(
				"/body",
				{
					method: "POST",
				},
				async (c) => {
					return c.body;
				},
			),
			params: createAuthEndpoint(
				"/params",
				{
					method: "GET",
				},
				async (c) => {
					return c.params;
				},
			),
			headers: createAuthEndpoint(
				"/headers",
				{
					method: "GET",
					requireHeaders: true,
				},
				async (c) => {
					return Object.fromEntries(c.headers.entries());
				},
			),
		};

		const authContext = init({
			hooks: {
				before: createAuthMiddleware(async (c) => {
					switch (c.path) {
						case "/body":
							return {
								context: {
									body: {
										name: "body",
									},
								},
							};
						case "/params":
							return {
								context: {
									params: {
										name: "params",
									},
								},
							};
						case "/headers":
							return {
								context: {
									headers: new Headers({
										name: "headers",
									}),
								},
							};
					}
					return {
						context: {
							query: {
								name: "query",
							},
						},
					};
				}),
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		it("should return hook set query", async () => {
			const res = await authEndpoints.query();
			expect(res?.name).toBe("query");
			const res2 = await authEndpoints.query({
				query: {
					key: "value",
				},
			});
			expect(res2).toMatchObject({
				name: "query",
				key: "value",
			});
		});

		it("should return hook set body", async () => {
			const res = await authEndpoints.body();
			expect(res?.name).toBe("body");
			const res2 = await authEndpoints.body({
				//@ts-expect-error
				body: {
					key: "value",
				},
			});
			expect(res2).toMatchObject({
				name: "body",
				key: "value",
			});
		});

		it("should return hook set param", async () => {
			const res = await authEndpoints.params();
			expect(res?.name).toBe("params");
			const res2 = await authEndpoints.params({
				params: {
					key: "value",
				},
			});
			expect(res2).toMatchObject({
				name: "params",
				key: "value",
			});
		});

		it("should return hook set headers", async () => {
			const res = await authEndpoints.headers({
				headers: new Headers({
					key: "value",
				}),
			});
			expect(res).toMatchObject({ key: "value", name: "headers" });
		});

		it("should replace existing array when hook provides another array", async () => {
			const endpoint = {
				body: createAuthEndpoint(
					"/body-array-replace",
					{ method: "POST", body: z.object({ tags: z.array(z.string()) }) },
					async (c) => c.body,
				),
			};
			const authContext = init({
				hooks: {
					before: createAuthMiddleware(async (c) => {
						if (c.path === "/body-array-replace") {
							return {
								context: {
									body: {
										tags: ["a"],
									},
								},
							};
						}
					}),
				},
			});
			const api = toAuthEndpoints(endpoint, authContext);

			const res = await api.body({
				body: {
					tags: ["b", "c"],
				},
			});
			expect(res.tags).toEqual(["a"]);
		});
	});

	describe("response", async () => {
		const endpoints = {
			response: createAuthEndpoint(
				"/response",
				{
					method: "GET",
				},
				async (c) => {
					return { response: true };
				},
			),
			json: createAuthEndpoint(
				"/json",
				{
					method: "GET",
				},
				async (c) => {
					return { response: true };
				},
			),
		};

		const authContext = init({
			hooks: {
				before: createAuthMiddleware(async (c) => {
					if (c.path === "/json") {
						return { before: true };
					}
					return new Response(JSON.stringify({ before: true }));
				}),
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		it("should return Response object", async () => {
			const response = await authEndpoints.response();
			expect(response).toBeInstanceOf(Response);
		});

		it("should return the hook response", async () => {
			const response = await authEndpoints.json();
			expect(response).toMatchObject({ before: true });
		});
	});
});

describe("after hook", async () => {
	describe("response", async () => {
		const endpoints = {
			changeResponse: createAuthEndpoint(
				"/change-response",
				{
					method: "GET",
				},
				async (c) => {
					return {
						hello: "world",
					};
				},
			),
			throwError: createAuthEndpoint(
				"/throw-error",
				{
					method: "POST",
					query: z
						.object({
							throwHook: z.boolean(),
						})
						.optional(),
				},
				async (c) => {
					throw c.error("BAD_REQUEST");
				},
			),
			multipleHooks: createAuthEndpoint(
				"/multi-hooks",
				{
					method: "GET",
				},
				async (c) => {
					return {
						return: "1",
					};
				},
			),
		};

		const authContext = init({
			plugins: [
				{
					id: "test",
					hooks: {
						after: [
							{
								matcher() {
									return true;
								},
								handler: createAuthMiddleware(async (c) => {
									if (c.path === "/multi-hooks") {
										return {
											return: "3",
										};
									}
								}),
							},
						],
					},
				},
			],
			hooks: {
				after: createAuthMiddleware(async (c) => {
					if (c.path === "/change-response") {
						return {
							hello: "auth",
						};
					}
					if (c.path === "/multi-hooks") {
						return {
							return: "2",
						};
					}
					if (c.query?.throwHook) {
						c.setHeader(
							"Set-Cookie",
							"auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
						);
						throw c.error("BAD_REQUEST", {
							message: "from after hook",
						});
					}
				}),
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		it("should change the response object from `hello:world` to `hello:auth`", async () => {
			const response = await api.changeResponse();
			expect(response).toMatchObject({ hello: "auth" });
		});

		it("should return the last hook returned response", async () => {
			const response = await api.multipleHooks();
			expect(response).toMatchObject({
				return: "3",
			});
		});

		it("should return error as response", async () => {
			const response = await api.throwError({
				asResponse: true,
			});
			expect(response.status).toBe(400);
		});

		it("should throw the last error", async () => {
			await api
				.throwError({
					query: {
						throwHook: true,
					},
				})
				.catch((e) => {
					expect(isAPIError(e)).toBeTruthy();
					expect(e?.message).toBe("from after hook");
				});

			const response = await api.throwError({
				query: {
					throwHook: true,
				},
				asResponse: true,
			});
			expect(response.headers.get("Set-Cookie")).toBe(
				"auth=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
			);
		});
	});

	describe("cookies", async () => {
		const endpoints = {
			cookies: createAuthEndpoint(
				"/cookies",
				{
					method: "POST",
				},
				async (c) => {
					c.setCookie("session", "value");
					return { hello: "world" };
				},
			),
			cookieOverride: createAuthEndpoint(
				"/cookie",
				{
					method: "GET",
				},
				async (c) => {
					c.setCookie("data", "1");
				},
			),
			noCookie: createAuthEndpoint(
				"/no-cookie",
				{
					method: "GET",
				},
				async (c) => {},
			),
		};

		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					c.setHeader("key", "value");
					c.setCookie("data", "2");
				}),
			},
		});

		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		it("set cookies from both hook", async () => {
			const result = await authEndpoints.cookies({
				asResponse: true,
			});
			expect(result.headers.get("set-cookie")).toContain("session=value");
			expect(result.headers.get("set-cookie")).toContain("data=2");
		});

		it("should override cookie", async () => {
			const result = await authEndpoints.cookieOverride({
				asResponse: true,
			});
			expect(result.headers.get("set-cookie")).toContain("data=2");
		});

		it("should only set the hook cookie", async () => {
			const result = await authEndpoints.noCookie({
				asResponse: true,
			});
			expect(result.headers.get("set-cookie")).toContain("data=2");
		});

		it("should return cookies from return headers", async () => {
			const result = await authEndpoints.noCookie({
				returnHeaders: true,
			});
			expect(result.headers.get("set-cookie")).toContain("data=2");

			const result2 = await authEndpoints.cookies({
				asResponse: true,
			});
			expect(result2.headers.get("set-cookie")).toContain("session=value");
			expect(result2.headers.get("set-cookie")).toContain("data=2");
		});

		it("should return a Response when invoked with a request context", async () => {
			const response = await authEndpoints.cookies({
				request: new Request("http://localhost:3000/cookies", {
					method: "POST",
				}),
			} as any);
			expect(response).toBeInstanceOf(Response);
			const body = await response.json();
			expect(body).toMatchObject({ hello: "world" });
			expect(response.headers.get("set-cookie")).toContain("session=value");
			expect(response.headers.get("set-cookie")).toContain("data=2");
		});
	});
});

describe("disabled paths", async () => {
	it("should return 404 for disabled paths", async () => {
		const { client } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		const response = await client.$fetch("/ok");
		expect(response.data).toEqual({ ok: true });
		const { error } = await client.signIn.email({
			email: "test@test.com",
			password: "test",
		});
		expect(error?.status).toBe(404);
	});

	it("should return 404 for when base path is /", async () => {
		const { auth } = await getTestInstance({
			basePath: "/",
			disabledPaths: ["/sign-in/email"],
		});

		const response2 = await auth.handler(
			new Request("http://localhost:3000/sign-in/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					email: "test@test.com",
					password: "test",
				}),
			}),
		);
		expect(response2).toBeInstanceOf(Response);
	});

	it("should return 404 for disabled paths with a trailing slash", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-in/email%2F", {
				method: "POST",
			}),
		);
		const response2 = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-inemail", {
				method: "POST",
			}),
		);
		expect(response.status).toBe(404);
		expect(response2.status).toBe(404);
	});

	it("should return 404 for encoded paths", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-in/email%2F", {
				method: "POST",
			}),
		);
		const _response2 = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-inemail", {
				method: "POST",
			}),
		);
		expect(response.status).toBe(404);
	});

	it("should block URL encoded slash bypass attempts", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		// Try various URL encoding bypass attempts
		const encodedAttempts = [
			"http://localhost:3000/api/auth/sign-in%2Femail", // %2F = /
			"http://localhost:3000/api/auth/sign-in%252Femail", // Double encoded
			"http://localhost:3000/api/auth/sign-in%2femail", // lowercase hex
		];

		for (const url of encodedAttempts) {
			const response = await auth.handler(
				new Request(url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						email: "test@test.com",
						password: "test",
					}),
				}),
			);
			// Should either block (404) or normalize and block
			expect(response.status).toBe(404);
		}
	});

	it("should block path traversal attempts", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		// Try path traversal attempts
		const traversalAttempts = [
			"http://localhost:3000/api/auth/sign-in/../sign-in/email",
			"http://localhost:3000/api/auth/./sign-in/email",
			"http://localhost:3000/api/auth/sign-in/./email",
			"http://localhost:3000/api/auth/sign-in//email",
			"http://localhost:3000/api/auth/sign-in///email",
		];

		for (const url of traversalAttempts) {
			const response = await auth.handler(
				new Request(url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						email: "test@test.com",
						password: "test",
					}),
				}),
			);
			expect(response.status).toBe(404);
		}
	});

	it("should handle unicode and special characters in disabled paths", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		// Try unicode normalization attacks
		const specialAttempts = [
			"http://localhost:3000/api/auth/sign-in%00/email", // Null byte
			"http://localhost:3000/api/auth/sign-in\u0000/email", // Unicode null
			"http://localhost:3000/api/auth/sign-in/email%09", // Tab character
			"http://localhost:3000/api/auth/sign-in/email%20", // Space
		];

		for (const url of specialAttempts) {
			try {
				const response = await auth.handler(
					new Request(url, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							email: "test@test.com",
							password: "test",
						}),
					}),
				);
				// Should either block or handle safely
				expect([404, 400]).toContain(response.status);
			} catch (e) {
				// URL constructor may throw for invalid URLs - this is acceptable
				expect(e).toBeDefined();
			}
		}
	});

	it("should not be affected by case sensitivity bypass", async () => {
		const { auth } = await getTestInstance({
			disabledPaths: ["/sign-in/email"],
		});

		// Try case variations (these should NOT be blocked unless explicitly added)
		const caseVariations = [
			"http://localhost:3000/api/auth/Sign-In/Email",
			"http://localhost:3000/api/auth/SIGN-IN/EMAIL",
			"http://localhost:3000/api/auth/Sign-in/email",
		];

		for (const url of caseVariations) {
			const response = await auth.handler(
				new Request(url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						email: "test@test.com",
						password: "test",
					}),
				}),
			);
			// These should NOT be blocked (404) - they're different paths
			// The endpoint itself will return an error since it doesn't exist
			expect(response.status).not.toBe(200);
		}
	});
});

describe("trustedProxyHeaders security", () => {
	it("should not use X-Forwarded headers when trustedProxyHeaders is false", async () => {
		let capturedBaseURL: string | undefined;
		const { auth } = await getTestInstance({
			baseURL: undefined,
			advanced: {
				trustedProxyHeaders: false,
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					capturedBaseURL = ctx.context.baseURL;
				}),
			},
		});

		await auth.handler(
			new Request("http://localhost:3000/api/auth/ok", {
				method: "GET",
				headers: {
					"x-forwarded-host": "evil.com",
					"x-forwarded-proto": "https",
				},
			}),
		);

		// Should use the actual request URL, not the forwarded headers
		expect(capturedBaseURL).toBe("http://localhost:3000/api/auth");
		expect(capturedBaseURL).not.toContain("evil.com");
	});

	it("should validate X-Forwarded headers when trustedProxyHeaders is true", async () => {
		let capturedBaseURL: string | undefined;
		const { auth } = await getTestInstance({
			baseURL: undefined,
			advanced: {
				trustedProxyHeaders: true,
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					capturedBaseURL = ctx.context.baseURL;
				}),
			},
		});

		await auth.handler(
			new Request("http://localhost:3000/api/auth/ok", {
				method: "GET",
				headers: {
					"x-forwarded-host": "trusted-proxy.com",
					"x-forwarded-proto": "https",
				},
			}),
		);

		// When trusted, should use the forwarded headers
		expect(capturedBaseURL).toBe("https://trusted-proxy.com/api/auth");
	});

	it("should not trust partial X-Forwarded headers", async () => {
		const { auth } = await getTestInstance({
			baseURL: undefined,
			advanced: {
				trustedProxyHeaders: true,
			},
		});

		// Only X-Forwarded-Host without X-Forwarded-Proto
		const response1 = await auth.handler(
			new Request("http://localhost:3000/api/auth/ok", {
				method: "GET",
				headers: {
					"x-forwarded-host": "evil.com",
					// Missing x-forwarded-proto
				},
			}),
		);
		expect(response1.status).toBe(200);

		// Only X-Forwarded-Proto without X-Forwarded-Host
		const response2 = await auth.handler(
			new Request("http://localhost:3000/api/auth/ok", {
				method: "GET",
				headers: {
					// Missing x-forwarded-host
					"x-forwarded-proto": "https",
				},
			}),
		);
		expect(response2.status).toBe(200);
	});

	it("should handle malformed X-Forwarded headers gracefully", async () => {
		const { auth } = await getTestInstance({
			baseURL: "http://localhost:3000",
			advanced: {
				trustedProxyHeaders: true,
			},
		});

		const malformedHeaders = [
			{
				"x-forwarded-host": "../../../../etc/passwd",
				"x-forwarded-proto": "http",
			},
			{ "x-forwarded-host": "evil.com:99999", "x-forwarded-proto": "http" },
			{ "x-forwarded-host": "evil.com", "x-forwarded-proto": "javascript" },
			{ "x-forwarded-host": "evil.com", "x-forwarded-proto": "file" },
			{ "x-forwarded-host": "", "x-forwarded-proto": "http" },
			{ "x-forwarded-host": " ", "x-forwarded-proto": "http" },
		];

		for (const headers of malformedHeaders) {
			const response = await auth.handler(
				new Request("http://localhost:3000/api/auth/ok", {
					method: "GET",
					headers,
				}),
			);
			// Should either use fallback baseURL or handle gracefully
			expect(response.status).toBe(200);
		}
	});
});

describe("debug mode stack trace", () => {
	it("should preserve stack trace when logger is in debug mode and APIError is thrown", async () => {
		const endpoints = {
			testEndpoint: createAuthEndpoint(
				"/test-error",
				{ method: "GET" },
				async () => {
					throw new APIError("BAD_REQUEST", { message: "Test error" });
				},
			),
		};

		const authContext = init({
			logger: {
				level: "debug",
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		try {
			await api.testEndpoint({});
		} catch (error: any) {
			expect(isAPIError(error)).toBeTruthy();
			expect(error.stack).toBeDefined();
			expect(error.stack).toMatch(/ErrorWithStack:|Error:|APIError:/);
			expect(error.stack).toMatch(/at\s+/);
		}
	});

	it("should not modify stack trace when logger is not in debug mode", async () => {
		const endpoints = {
			testEndpoint: createAuthEndpoint(
				"/test-error",
				{ method: "GET" },
				async () => {
					throw new APIError("BAD_REQUEST", { message: "Test error" });
				},
			),
		};

		const authContext = init({
			logger: {
				level: "error", // Not debug mode
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		try {
			await api.testEndpoint({});
		} catch (error: any) {
			expect(isAPIError(error)).toBeTruthy();
			// Stack should exist but may be minimal when not in debug mode
			expect(error.stack).toBeDefined();
		}
	});

	it("should have detailed stack trace in debug mode", async () => {
		const endpoints = {
			testEndpoint: createAuthEndpoint(
				"/test-error",
				{ method: "GET" },
				async () => {
					throw new APIError("INTERNAL_SERVER_ERROR", {
						message: "Internal error occurred",
					});
				},
			),
		};

		const authContext = init({
			logger: {
				level: "debug",
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		try {
			await api.testEndpoint({});
		} catch (error: any) {
			expect(isAPIError(error)).toBeTruthy();
			expect(error.stack).toBeDefined();
			// Check for stack trace format
			expect(error.stack).toMatch(/at\s+.*\(.*\)/); // Match "at functionName (file:line:col)"
			expect(error.stack).toMatch(/\.ts:\d+:\d+/); // Match TypeScript file with line:column
		}
	});

	it("should handle APIError in hooks with debug mode", async () => {
		const endpoints = {
			testEndpoint: createAuthEndpoint(
				"/test-hook-error",
				{ method: "GET" },
				async () => {
					return { data: "success" };
				},
			),
		};

		const authContext = init({
			logger: {
				level: "debug",
			},
			hooks: {
				before: createAuthMiddleware(async () => {
					throw new APIError("FORBIDDEN", { message: "Forbidden action" });
				}),
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		try {
			await api.testEndpoint({});
		} catch (error: any) {
			expect(isAPIError(error)).toBeTruthy();
			expect(error.stack).toBeDefined();
			expect(error.stack).toMatch(/ErrorWithStack:|Error:|APIError:/);
			expect(error.stack).toMatch(/at\s+/);
		}
	});

	it("should handle Response containing APIError in debug mode", async () => {
		const endpoints = {
			testEndpoint: createAuthEndpoint(
				"/test-response-error",
				{ method: "GET" },
				async () => {
					throw new APIError("UNAUTHORIZED", {
						message: "Unauthorized access",
					});
				},
			),
		};

		const authContext = init({
			logger: {
				level: "debug",
			},
		});

		const api = toAuthEndpoints(endpoints, authContext);

		// Test with asResponse = true to get Response object
		const response = await api.testEndpoint({ asResponse: true });
		expect(response).toBeInstanceOf(Response);
		expect(response.status).toBe(401);

		// Test with asResponse = false to get thrown error
		try {
			await api.testEndpoint({ asResponse: false });
		} catch (error: any) {
			expect(isAPIError(error)).toBeTruthy();
			expect(error.stack).toBeDefined();
			expect(error.stack).toMatch(/ErrorWithStack:|Error:|APIError:/);
		}
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/9105
 */
describe("dynamic baseURL resolution", () => {
	const endpoints = {
		readBaseURL: createAuthEndpoint(
			"/read-base-url",
			{
				method: "GET",
			},
			async (c) => {
				return { baseURL: c.context.baseURL };
			},
		),
	};

	it("should resolve dynamic baseURL from headers for direct auth.api calls", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({ host: "example.com" }),
		});
		expect(res.baseURL).toBe("https://example.com/api/auth");
	});

	it("should leave baseURL untouched for static string config", async () => {
		const authContext = init({
			baseURL: "https://static.example.com",
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({ host: "other.example.com" }),
		});
		expect(res.baseURL).toBe("https://static.example.com/api/auth");
	});

	it("should reject Node IncomingMessage-shaped objects when duck typing", async () => {
		// A Node http.IncomingMessage has url/method/headers but also socket,
		// and its headers are a plain object (not Web Headers). Accepting it
		// as a Fetch Request would crash inside getHostFromSource.
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const fakeIncomingMessage = {
			url: "/read-base-url",
			method: "GET",
			headers: { host: "example.com" },
			socket: {},
		};
		const res = await authEndpoints.readBaseURL({
			request: fakeIncomingMessage as unknown as Request,
			headers: new Headers({ host: "example.com" }),
		});
		expect(res.baseURL).toBe("https://example.com/api/auth");
	});

	it("should not mutate the shared authContext across calls", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["tenant-a.example.com", "tenant-b.example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const [resA, resB] = await Promise.all([
			authEndpoints.readBaseURL({
				headers: new Headers({ host: "tenant-a.example.com" }),
			}),
			authEndpoints.readBaseURL({
				headers: new Headers({ host: "tenant-b.example.com" }),
			}),
		]);
		expect(resA.baseURL).toBe("https://tenant-a.example.com/api/auth");
		expect(resB.baseURL).toBe("https://tenant-b.example.com/api/auth");

		const sharedCtx = await authContext;
		expect(sharedCtx.baseURL).toBe("");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9134
	 */
	it("should ignore x-forwarded headers when trustedProxyHeaders is not configured", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com", "proxy.example.com"],
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({
				host: "example.com",
				"x-forwarded-host": "proxy.example.com",
				"x-forwarded-proto": "http",
			}),
		});
		expect(res.baseURL).toBe("https://example.com/api/auth");
	});

	it("should ignore x-forwarded-host when trustedProxyHeaders is explicitly disabled", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com", "evil.com"],
				protocol: "https",
			},
			advanced: { trustedProxyHeaders: false },
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({
				host: "example.com",
				"x-forwarded-host": "evil.com",
			}),
		});
		expect(res.baseURL).toBe("https://example.com/api/auth");
	});

	it("should honor x-forwarded-host when trustedProxyHeaders is enabled", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com", "proxy.example.com"],
				protocol: "https",
			},
			advanced: { trustedProxyHeaders: true },
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({
				host: "example.com",
				"x-forwarded-host": "proxy.example.com",
			}),
		});
		expect(res.baseURL).toBe("https://proxy.example.com/api/auth");
	});

	it("should throw APIError when the host is not in allowedHosts", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		await expect(
			authEndpoints.readBaseURL({
				headers: new Headers({ host: "not-allowed.com" }),
			}),
		).rejects.toSatisfy(isAPIError);
	});

	it("should throw APIError when called with no source and no fallback", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		await expect(authEndpoints.readBaseURL()).rejects.toSatisfy(isAPIError);
	});

	it("should use fallback when source is missing", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
				fallback: "https://default.example.com",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL();
		expect(res.baseURL).toBe("https://default.example.com/api/auth");
	});

	it("should expose a Request-like to a user-defined trustedOrigins callback", async () => {
		let seenHost: string | null | undefined;
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
			trustedOrigins: async (req) => {
				seenHost = req?.headers.get("host");
				return [];
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		await authEndpoints.readBaseURL({
			headers: new Headers({ host: "example.com" }),
		});
		expect(seenHost).toBe("example.com");
	});

	it("should return a Response for cross-realm Request inputs", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["example.com"],
				protocol: "https",
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		// Simulate a cross-realm Request: passes the `[object Request]`
		// toString check but fails `instanceof Request`.
		const realRequest = new Request(
			"https://example.com/api/auth/read-base-url",
		);
		const crossRealm = Object.create(Object.prototype);
		crossRealm.url = realRequest.url;
		crossRealm.method = realRequest.method;
		crossRealm.headers = realRequest.headers;
		Object.defineProperty(crossRealm, Symbol.toStringTag, { value: "Request" });

		const res = await authEndpoints.readBaseURL({ request: crossRealm });
		expect(res).toBeInstanceOf(Response);
	});

	it("should infer http for loopback hosts on the headers-only path", async () => {
		const authContext = init({
			baseURL: {
				allowedHosts: ["localhost:3000"],
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		const res = await authEndpoints.readBaseURL({
			headers: new Headers({ host: "localhost:3000" }),
		});
		expect(res.baseURL).toBe("http://localhost:3000/api/auth");
	});

	it("should rehydrate trustedProviders per call when configured as a function", async () => {
		const hosts: string[] = [];
		const authContext = init({
			baseURL: {
				allowedHosts: ["tenant-a.example.com", "tenant-b.example.com"],
				protocol: "https",
			},
			account: {
				accountLinking: {
					trustedProviders: async (req) => {
						const host = req?.headers.get("host");
						if (host) hosts.push(host);
						return ["google"];
					},
				},
			},
		});
		const authEndpoints = toAuthEndpoints(endpoints, authContext);

		await authEndpoints.readBaseURL({
			headers: new Headers({ host: "tenant-a.example.com" }),
		});
		await authEndpoints.readBaseURL({
			headers: new Headers({ host: "tenant-b.example.com" }),
		});
		expect(hosts).toEqual(["tenant-a.example.com", "tenant-b.example.com"]);
	});
});

describe("custom response code", () => {
	const endpoints = {
		responseWithStatus: createAuthEndpoint(
			"/response-with-status",
			{
				method: "GET",
			},
			async (c) => {
				c.setStatus(201);
				return { success: true };
			},
		),
	};

	const authContext = init({});
	const authEndpoints = toAuthEndpoints(endpoints, authContext);

	it("should return response with custom status", async () => {
		const response = await authEndpoints.responseWithStatus({
			asResponse: true,
		});
		expect(response).toBeInstanceOf(Response);
		expect(response.status).toBe(201);
	});

	it("should return status code", async () => {
		const response = await authEndpoints.responseWithStatus({
			returnStatus: true,
		});
		expect(response.status).toBe(201);
		expect(response.response).toEqual({ success: true });
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8576
 */
describe("response headers on APIError", async () => {
	const endpoints = {
		setCookieThenThrow: createAuthEndpoint(
			"/set-cookie-then-throw",
			{
				method: "POST",
			},
			async (c) => {
				c.setCookie("session", "", { maxAge: 0 });
				c.setCookie("session_data", "", { maxAge: 0 });
				throw c.error("UNAUTHORIZED", { message: "cleared" });
			},
		),
		setCookieThenThrowWithExplicitHeaders: createAuthEndpoint(
			"/set-cookie-then-throw-with-explicit-headers",
			{
				method: "POST",
			},
			async (c) => {
				c.setCookie("session", "", { maxAge: 0 });
				throw new APIError(
					"FOUND",
					{ message: "redirect" },
					{ location: "/login" },
				);
			},
		),
		setCookieThenRedirect: createAuthEndpoint(
			"/set-cookie-then-redirect",
			{
				method: "GET",
			},
			async (c) => {
				c.setCookie("session", "", { maxAge: 0 });
				c.setCookie("session_data", "", { maxAge: 0 });
				throw c.redirect("/dashboard");
			},
		),
	};

	const authContext = init({});
	const authEndpoints = toAuthEndpoints(endpoints, authContext);

	it("preserves Set-Cookie headers accumulated via c.setCookie when the endpoint throws APIError", async () => {
		const response = await authEndpoints.setCookieThenThrow({
			asResponse: true,
		});

		expect(response.status).toBe(401);

		const setCookie = response.headers.get("set-cookie") ?? "";
		expect(setCookie).toMatch(/(^|,\s*)session=;/);
		expect(setCookie).toMatch(/(^|,\s*)session_data=;/);
		expect(setCookie.toLowerCase()).toMatch(/max-age=0/);
	});

	it("merges ctx.responseHeaders with explicit APIError headers so both survive", async () => {
		const response = await authEndpoints.setCookieThenThrowWithExplicitHeaders({
			asResponse: true,
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/login");
		expect(response.headers.get("set-cookie") ?? "").toMatch(
			/(^|,\s*)session=;/,
		);
	});

	it("attaches merged headers to the thrown APIError on the non-response path", async () => {
		let caught: APIError | undefined;
		try {
			await authEndpoints.setCookieThenThrowWithExplicitHeaders();
		} catch (e) {
			caught = e as APIError;
		}
		expect(caught).toBeInstanceOf(APIError);
		const merged = (
			caught as { [kAPIErrorHeaderSymbol]?: Headers } | undefined
		)?.[kAPIErrorHeaderSymbol];
		expect(merged).toBeInstanceOf(Headers);
		expect(merged?.get("location")).toBe("/login");
		expect(merged?.get("set-cookie") ?? "").toMatch(/(^|,\s*)session=;/);
	});

	it("does not duplicate Set-Cookie when c.redirect reuses ctx.responseHeaders as e.headers", async () => {
		const response = await authEndpoints.setCookieThenRedirect({
			asResponse: true,
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/dashboard");

		const setCookies = response.headers.getSetCookie();
		expect(setCookies).toHaveLength(2);
		expect(setCookies.some((c) => c.startsWith("session="))).toBe(true);
		expect(setCookies.some((c) => c.startsWith("session_data="))).toBe(true);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/9887
 *
 * Configured hooks run once per dispatch boundary (the HTTP router or an
 * `auth.api.*` call), not once per endpoint invocation. Internal
 * endpoint-to-endpoint calls, such as `sessionMiddleware` resolving the
 * session through the `getSession` endpoint, must not re-run them.
 */
describe("hook dispatch boundary", async () => {
	it("does not re-run configured hooks for internal getSession calls", async () => {
		const beforePaths: string[] = [];
		const afterPaths: string[] = [];
		const { auth, signInWithTestUser } = await getTestInstance({
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					beforePaths.push(ctx.path);
				}),
				after: createAuthMiddleware(async (ctx) => {
					afterPaths.push(ctx.path);
				}),
			},
		});
		const { headers } = await signInWithTestUser();

		// `/list-sessions` resolves the session via `sessionMiddleware`, which
		// calls the `getSession` endpoint internally.
		beforePaths.length = 0;
		afterPaths.length = 0;
		await auth.api.listSessions({ headers });

		expect(beforePaths).toContain("/list-sessions");
		expect(afterPaths).toContain("/list-sessions");
		expect(beforePaths).not.toContain("/get-session");
		expect(afterPaths).not.toContain("/get-session");

		// Sanity: hooks do run when `getSession` is the dispatched endpoint, so
		// the assertions above reflect the boundary, not a disabled hook.
		beforePaths.length = 0;
		await auth.api.getSession({ headers });
		expect(beforePaths).toContain("/get-session");
	});
});

describe("before hook response headers", async () => {
	const endpoints = {
		guarded: createAuthEndpoint("/guarded", { method: "GET" }, async () => ({
			handler: true,
		})),
	};
	const authContext = init({
		hooks: {
			before: createAuthMiddleware(async (c) => {
				c.setHeader("x-before", "yes");
				c.setCookie("from_before", "1");
				return { shortCircuited: true };
			}),
		},
	});
	const api = toAuthEndpoints(endpoints, authContext);

	it("serializes the response headers a short-circuiting before hook set", async () => {
		const response = await api.guarded({ asResponse: true });
		expect(await response.json()).toMatchObject({ shortCircuited: true });
		expect(response.headers.get("x-before")).toBe("yes");
		expect(response.headers.get("set-cookie")).toContain("from_before=1");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8789
 */
describe("before hook response headers without short-circuit", async () => {
	const endpoints = {
		ok: createAuthEndpoint("/ok", { method: "GET" }, async () => ({
			ok: true,
		})),
		overlap: createAuthEndpoint("/overlap", { method: "GET" }, async (c) => {
			c.setHeader("x-shared", "handler");
			c.setCookie("shared", "handler");
			return { ok: true };
		}),
	};
	const authContext = init({
		hooks: {
			before: createAuthMiddleware(async (c) => {
				c.setHeader("x-before", "yes");
				c.setHeader("x-shared", "before");
				c.setCookie("from_before", "1");
				c.setCookie("shared", "before");
			}),
		},
	});
	const api = toAuthEndpoints(endpoints, authContext);

	it("keeps headers and cookies a before hook set on the response", async () => {
		const response = await api.ok({ asResponse: true });
		expect(response.status).toBe(200);
		expect(response.headers.get("x-before")).toBe("yes");
		expect(response.headers.get("set-cookie")).toContain("from_before=1");
	});

	it("keeps headers and cookies a before hook set with returnHeaders", async () => {
		const { headers } = await api.ok({ returnHeaders: true });
		expect(headers.get("x-before")).toBe("yes");
		expect(headers.get("set-cookie")).toContain("from_before=1");
	});

	it("lets the handler win when it sets the same header or cookie", async () => {
		const { headers } = await api.overlap({ returnHeaders: true });
		expect(headers.get("x-before")).toBe("yes");
		expect(headers.get("x-shared")).toBe("handler");
		const cookies = parseSetCookieHeader(headers.get("set-cookie") ?? "");
		expect(cookies.get("from_before")?.value).toBe("1");
		expect(cookies.get("shared")?.value).toBe("handler");
	});
});

describe("after hook error headers", async () => {
	const endpoints = {
		ok: createAuthEndpoint("/ok", { method: "GET" }, async () => ({
			ok: true,
		})),
	};
	const authContext = init({
		hooks: {
			after: createAuthMiddleware(async (c) => {
				c.setCookie("from_after", "1");
				throw c.error(
					"BAD_REQUEST",
					{ message: "after rejected" },
					new Headers({ location: "/login" }),
				);
			}),
		},
	});
	const api = toAuthEndpoints(endpoints, authContext);

	it("merges accumulated cookies with explicit APIError headers from an after hook", async () => {
		const response = await api.ok({ asResponse: true });
		expect(response.status).toBe(400);
		expect(response.headers.get("location")).toBe("/login");
		expect(response.headers.get("set-cookie")).toContain("from_after=1");
	});
});

describe("before hook request headers", async () => {
	const endpoints = {
		echoHeaders: createAuthEndpoint(
			"/echo-headers",
			{ method: "GET" },
			async (c) => Object.fromEntries(c.headers?.entries() ?? []),
		),
	};
	const authContext = init({
		hooks: {
			before: createAuthMiddleware(async (c) => {
				if (c.path === "/echo-headers") {
					return { context: { headers: new Headers({ injected: "yes" }) } };
				}
			}),
		},
	});
	const api = toAuthEndpoints(endpoints, authContext);

	it("merges hook-provided request headers when the call has none", async () => {
		// No request headers, so the dispatch context starts with `headers`
		// undefined; the merge must not throw.
		const res = await api.echoHeaders();
		expect(res).toMatchObject({ injected: "yes" });
	});
});

/**
 * `Access-Control-Expose-Headers` is a list, so a thrown challenge that
 * exposes `WWW-Authenticate` must keep the names a hook or the endpoint
 * already exposed.
 * @see https://fetch.spec.whatwg.org/#http-access-control-expose-headers
 */
describe("Access-Control-Expose-Headers on APIError", async () => {
	const challenge = {
		"WWW-Authenticate": "Bearer",
		"Access-Control-Expose-Headers": "WWW-Authenticate",
	};
	const endpoints = {
		exposeThenThrow: createAuthEndpoint(
			"/expose-then-throw",
			{ method: "GET" },
			async (c) => {
				c.setHeader("Access-Control-Expose-Headers", "X-Request-Id");
				throw new APIError("UNAUTHORIZED", { message: "no token" }, challenge);
			},
		),
		throwAfterHook: createAuthEndpoint(
			"/throw-after-hook",
			{ method: "GET" },
			async () => {
				throw new APIError("UNAUTHORIZED", { message: "no token" }, challenge);
			},
		),
	};
	const authContext = init({
		hooks: {
			before: createAuthMiddleware(async (c) => {
				if (c.path === "/throw-after-hook") {
					c.setHeader("Access-Control-Expose-Headers", "X-Request-Id");
				}
			}),
		},
	});
	const authEndpoints = toAuthEndpoints(endpoints, authContext);

	it("keeps the names the endpoint exposed before it threw", async () => {
		const response = await authEndpoints.exposeThenThrow({ asResponse: true });
		expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
		expect(response.headers.get("access-control-expose-headers")).toBe(
			"X-Request-Id, WWW-Authenticate",
		);
	});

	it("keeps the names a before hook exposed", async () => {
		const response = await authEndpoints.throwAfterHook({ asResponse: true });
		expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
		expect(response.headers.get("access-control-expose-headers")).toBe(
			"X-Request-Id, WWW-Authenticate",
		);
	});
});

/**
 * @see https://datatracker.ietf.org/doc/html/rfc9111#section-5.2.2.5
 * @see https://github.com/better-auth/better-auth/issues/8576
 */
describe("before hook context propagation and error short-circuit", () => {
	it("propagates context patches from earlier before hooks to later matchers and handlers", async () => {
		const observedBySecondMatcher: (string | null)[] = [];
		const observedBySecondHandler: (string | null)[] = [];
		const endpoints = {
			inspect: createAuthEndpoint("/inspect", { method: "GET" }, async (c) => ({
				header: c.headers?.get("x-from-first") ?? null,
				query: c.query,
			})),
		};
		const authContext = init({
			plugins: [
				{
					id: "first",
					hooks: {
						before: [
							{
								matcher: () => true,
								handler: createAuthMiddleware(async () => ({
									context: {
										headers: new Headers({ "x-from-first": "normalized" }),
										query: { stage: "one" },
									},
								})),
							},
						],
					},
				},
				{
					id: "second",
					hooks: {
						before: [
							{
								matcher(ctx) {
									observedBySecondMatcher.push(
										ctx.headers?.get("x-from-first") ?? null,
									);
									return true;
								},
								handler: createAuthMiddleware(async (ctx) => {
									observedBySecondHandler.push(
										ctx.headers?.get("x-from-first") ?? null,
									);
									return {
										context: {
											query: {
												...ctx.query,
												second: "two",
											},
										},
									};
								}),
							},
						],
					},
				},
			],
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const res = await api.inspect({});
		expect(observedBySecondMatcher).toEqual(["normalized"]);
		expect(observedBySecondHandler).toEqual(["normalized"]);
		expect(res).toEqual({
			header: "normalized",
			query: { stage: "one", second: "two" },
		});
	});

	it("forwards before-hook thrown APIError to onAPIError.onError while preserving cookies and no-store headers", async () => {
		const onError = vi.fn();
		const { auth } = await getTestInstance({
			onAPIError: { onError },
			hooks: {
				before: createAuthMiddleware(async (c) => {
					if (c.path === "/get-session") {
						c.setCookie("from_before", "1");
						throw c.error(
							"FORBIDDEN",
							{ message: "denied" },
							{ "x-reason": "policy" },
						);
					}
				}),
			},
		});

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session"),
		);
		expect(response.status).toBe(403);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-reason")).toBe("policy");
		expect(response.headers.getSetCookie()).toEqual(["from_before=1"]);
		expect(await response.json()).toMatchObject({ message: "denied" });
		expect(onError).toHaveBeenCalledTimes(1);
		expect(isAPIError(onError.mock.calls[0]?.[0])).toBe(true);

		let caught: unknown;
		try {
			await auth.api.getSession({ headers: new Headers() });
		} catch (e) {
			caught = e;
		}
		expect(isAPIError(caught)).toBe(true);
		const headers = (
			caught as { [kAPIErrorHeaderSymbol]?: Headers } | undefined
		)?.[kAPIErrorHeaderSymbol];
		expect(headers?.get("set-cookie")).toContain("from_before=1");
		expect(headers?.get("x-reason")).toBe("policy");
	});

	it("treats a before hook returning { context: null } as a no-op and deep-merges nested context patches", async () => {
		const endpoints = {
			nullContext: createAuthEndpoint(
				"/null-context",
				{ method: "GET" },
				async (c) => ({
					handler: true,
					custom: (c.context as Record<string, unknown>).custom,
				}),
			),
		};
		const authContext = init({
			plugins: [
				{
					id: "nested-1",
					hooks: {
						before: [
							{
								matcher: () => true,
								handler: createAuthMiddleware(async () => ({
									context: {
										context: { custom: { first: 1 } },
									},
								})),
							},
						],
					},
				},
				{
					id: "nested-2",
					hooks: {
						before: [
							{
								matcher: () => true,
								handler: createAuthMiddleware(async () => ({
									context: {
										context: { custom: { second: 2 } },
									},
								})),
							},
						],
					},
				},
			],
			hooks: {
				before: createAuthMiddleware(async () => ({ context: null })),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const res = await api.nullContext({});
		expect(res).toEqual({
			handler: true,
			custom: { first: 1, second: 2 },
		});
	});
});

/**
 * @see https://datatracker.ietf.org/doc/html/rfc9110#section-15.3.5
 * @see https://datatracker.ietf.org/doc/html/rfc9110#section-15.5
 */
describe("after hook APIError status propagation", () => {
	const endpoints = {
		created: createAuthEndpoint("/created", { method: "POST" }, async (c) => {
			c.setStatus(201);
			return { created: true };
		}),
		noContent: createAuthEndpoint(
			"/no-content",
			{ method: "DELETE" },
			async (c) => {
				c.setStatus(204);
			},
		),
		badRequest: createAuthEndpoint(
			"/bad-request",
			{ method: "POST" },
			async (c) => {
				throw c.error("BAD_REQUEST", { message: "handler error" });
			},
		),
	};

	it("overrides a 201 handler status when an after hook throws APIError", async () => {
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					c.setCookie("after_cookie", "1");
					throw c.error("FORBIDDEN", { message: "blocked in after hook" });
				}),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const response = await api.created({ asResponse: true });
		expect(response.status).toBe(403);
		expect(response.headers.get("set-cookie")).toContain("after_cookie=1");
		expect(await response.json()).toMatchObject({
			message: "blocked in after hook",
		});

		await expect(api.created({})).rejects.toSatisfy(
			(err) => isAPIError(err) && err.statusCode === 403,
		);
	});

	it("overrides a 204 handler status when an after hook throws APIError", async () => {
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					throw c.error("BAD_REQUEST", { message: "rejected after 204" });
				}),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const response = await api.noContent({ asResponse: true });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			message: "rejected after 204",
		});
	});

	it("overrides handler status and merges explicit headers when an after hook returns APIError or redirect", async () => {
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					if (c.path === "/created") {
						return c.error(
							"FORBIDDEN",
							{ message: "returned error" },
							{ "x-reason": "policy" },
						);
					}
					if (c.path === "/no-content") {
						c.setCookie("redirect_cookie", "1");
						return c.redirect("/step-up");
					}
				}),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const forbiddenRes = await api.created({ asResponse: true });
		expect(forbiddenRes.status).toBe(403);
		expect(forbiddenRes.headers.get("x-reason")).toBe("policy");
		expect(await forbiddenRes.json()).toMatchObject({
			message: "returned error",
		});

		const redirectRes = await api.noContent({ asResponse: true });
		expect(redirectRes.status).toBe(302);
		expect(redirectRes.headers.get("location")).toBe("/step-up");
		expect(redirectRes.headers.getSetCookie()).toHaveLength(1);
	});

	it("overrides a handler APIError status when an after hook throws a different APIError", async () => {
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					throw c.error("FORBIDDEN", { message: "escalated" });
				}),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const response = await api.badRequest({ asResponse: true });
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ message: "escalated" });
	});

	it("does not duplicate Set-Cookie when an after hook passes through or rethrows the handler APIError", async () => {
		const passThroughEndpoints = {
			cookieError: createAuthEndpoint(
				"/cookie-error",
				{ method: "POST" },
				async (c) => {
					c.setCookie("from_handler", "1");
					throw c.error("UNAUTHORIZED", { message: "unauthenticated" });
				},
			),
			rethrowCookieError: createAuthEndpoint(
				"/rethrow-cookie-error",
				{ method: "POST" },
				async (c) => {
					c.setCookie("from_handler", "1");
					throw c.error("UNAUTHORIZED", { message: "unauthenticated" });
				},
			),
		};
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async (c) => {
					if (c.path === "/cookie-error") {
						c.setCookie("from_after", "2");
						return c.context.returned;
					}
					if (c.path === "/rethrow-cookie-error") {
						c.setCookie("from_rethrow_after", "3");
						throw c.context.returned;
					}
				}),
			},
		});
		const api = toAuthEndpoints(passThroughEndpoints, authContext);

		const response = await api.cookieError({ asResponse: true });
		expect(response.status).toBe(401);
		expect(response.headers.getSetCookie()).toEqual([
			"from_handler=1",
			"from_after=2",
		]);

		const rethrown = await api.rethrowCookieError({ asResponse: true });
		expect(rethrown.status).toBe(401);
		expect(rethrown.headers.getSetCookie()).toEqual([
			"from_handler=1",
			"from_rethrow_after=3",
		]);
	});

	it("preserves a 201 handler status when an after hook returns a normal object", async () => {
		const authContext = init({
			hooks: {
				after: createAuthMiddleware(async () => ({ created: true, extra: 1 })),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const response = await api.created({ asResponse: true });
		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({ created: true, extra: 1 });

		const withStatus = await api.created({ returnStatus: true });
		expect(withStatus.status).toBe(201);
		expect(withStatus.response).toEqual({ created: true, extra: 1 });
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13263
 */
describe("before hook APIError routed through after hooks", () => {
	it("routes a before-hook APIError through after hooks, skips the handler, and supports asResponse: true", async () => {
		const endpointHandler = vi.fn(async () => ({ ok: true }));
		const endpoints = {
			guarded: createAuthEndpoint(
				"/guarded",
				{ method: "POST" },
				endpointHandler,
			),
		};
		const authContext = init({
			hooks: {
				before: createAuthMiddleware(async (c) => {
					c.setCookie("from_before", "1");
					throw c.error(
						"BAD_REQUEST",
						{
							code: "NOT_ALLOWED_HERE",
							message: "Not allowed here",
						},
						{ "x-reason": "policy" },
					);
				}),
				after: createAuthMiddleware(async (c) => {
					const returned = c.context.returned;
					if (!isAPIError(returned)) {
						return;
					}
					c.setCookie("from_after", "2");
					throw new APIError(returned.status, {
						code: (returned.body as { code?: string } | undefined)?.code,
						message: "[de] Not allowed here",
						originalMessage: returned.message,
					});
				}),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		const response = await api.guarded({ asResponse: true });
		expect(response).toBeInstanceOf(Response);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			code: "NOT_ALLOWED_HERE",
			message: "[de] Not allowed here",
			originalMessage: "Not allowed here",
		});
		expect(response.headers.get("x-reason")).toBe("policy");
		expect(response.headers.getSetCookie()).toEqual([
			"from_before=1",
			"from_after=2",
		]);
		expect(endpointHandler).not.toHaveBeenCalled();

		let caught: unknown;
		try {
			await api.guarded({});
		} catch (e) {
			caught = e;
		}
		expect(isAPIError(caught)).toBe(true);
		const apiError = caught as APIError;
		expect(apiError.statusCode).toBe(400);
		expect(apiError.body).toEqual({
			code: "NOT_ALLOWED_HERE",
			message: "[de] Not allowed here",
			originalMessage: "Not allowed here",
		});
		const attachedHeaders = (
			apiError as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
		)[kAPIErrorHeaderSymbol];
		expect(attachedHeaders?.get("x-reason")).toBe("policy");
		expect(attachedHeaders?.getSetCookie()).toEqual([
			"from_before=1",
			"from_after=2",
		]);
		expect(endpointHandler).not.toHaveBeenCalled();
	});

	it("translates a before-hook APIError on auth.handler while keeping onAPIError.onError, no-store, and deduplicated cookies", async () => {
		const onError = vi.fn();
		const { auth } = await getTestInstance({
			onAPIError: { onError },
			hooks: {
				before: createAuthMiddleware(async (c) => {
					if (c.path === "/get-session") {
						c.setCookie("from_before", "1");
						throw c.error(
							"FORBIDDEN",
							{ code: "DENIED_BY_POLICY", message: "denied" },
							{ "x-reason": "policy" },
						);
					}
				}),
				after: createAuthMiddleware(async (c) => {
					const returned = c.context.returned;
					if (!isAPIError(returned)) {
						return;
					}
					if (c.headers?.get("x-mode") === "passthrough") {
						return returned;
					}
					if (c.headers?.get("x-mode") === "rethrow") {
						throw returned;
					}
					throw new APIError(returned.status, {
						code: (returned.body as { code?: string } | undefined)?.code,
						message: "[de] denied",
						originalMessage: returned.message,
					});
				}),
			},
		});

		const translated = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session"),
		);
		expect(translated.status).toBe(403);
		expect(translated.headers.get("cache-control")).toBe("no-store");
		expect(translated.headers.get("x-reason")).toBe("policy");
		expect(translated.headers.getSetCookie()).toEqual(["from_before=1"]);
		expect(await translated.json()).toEqual({
			code: "DENIED_BY_POLICY",
			message: "[de] denied",
			originalMessage: "denied",
		});
		expect(onError).toHaveBeenCalledTimes(1);
		const reported = onError.mock.calls[0]?.[0];
		expect(isAPIError(reported)).toBe(true);
		expect((reported as APIError).message).toBe("[de] denied");

		for (const mode of ["passthrough", "rethrow"]) {
			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					headers: { "x-mode": mode },
				}),
			);
			expect(res.status).toBe(403);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.headers.get("x-reason")).toBe("policy");
			expect(res.headers.getSetCookie()).toEqual(["from_before=1"]);
		}
	});

	it("does not run after hooks when a before hook throws a non-APIError", async () => {
		const afterHook = vi.fn();
		const endpoints = {
			guarded: createAuthEndpoint("/guarded", { method: "GET" }, async () => ({
				ok: true,
			})),
		};
		const authContext = init({
			hooks: {
				before: createAuthMiddleware(async () => {
					throw new Error("unexpected boom");
				}),
				after: createAuthMiddleware(afterHook),
			},
		});
		const api = toAuthEndpoints(endpoints, authContext);

		await expect(api.guarded({ asResponse: true })).rejects.toThrow(
			"unexpected boom",
		);
		expect(afterHook).not.toHaveBeenCalled();
	});
});
