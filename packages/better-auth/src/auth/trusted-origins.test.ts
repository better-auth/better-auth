import { createAuthEndpoint } from "@better-auth/core/api";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { getTrustedOrigins } from "../context/helpers";
import { getTestInstance } from "../test-utils";
import type { BetterAuthOptions } from "../types";
import { matchesOriginPattern } from "./trusted-origins";

async function createAuthTestInstance(overrides?: Partial<BetterAuthOptions>) {
	const testServerPlugin = {
		id: "test-plugin",
		endpoints: {
			testTrustedOrigin: createAuthEndpoint(
				"/test-trusted-origin",
				{
					method: "GET",
					query: z.object({
						url: z.string(),
						allowRelativePaths: z.stringbool().optional(),
					}),
				},
				async (ctx) => {
					const settings =
						typeof ctx.query.allowRelativePaths === "boolean"
							? { allowRelativePaths: ctx.query.allowRelativePaths }
							: undefined;
					return ctx.context.isTrustedOrigin(ctx.query.url, settings);
				},
			),
		},
	};

	const testClientPlugin = {
		id: "test-client-plugin",
		$InferServerPlugin: {} as typeof testServerPlugin,
	};

	const { auth, client } = await getTestInstance(
		{
			...overrides,
			plugins: [testServerPlugin, ...(overrides?.plugins || [])],
		},
		{ clientOptions: { plugins: [testClientPlugin] } },
	);

	const isTrustedOrigin = async (
		url: string,
		settings?: { allowRelativePaths: boolean },
	) => {
		const result = await client.testTrustedOrigin({
			query: {
				url,
				allowRelativePaths: settings?.allowRelativePaths.toString(),
			},
		});

		if (result.error) {
			throw result.error;
		}

		return result.data;
	};

	return { auth, client, isTrustedOrigin };
}

describe("trusted origins", () => {
	describe("trusted origins list support", () => {
		it("should always allow the app's origin", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(isTrustedOrigin("http://localhost:3000")).resolves.toBe(
				true,
			);

			await expect(
				isTrustedOrigin("http://localhost:3000/some/path"),
			).resolves.toBe(true);
		});

		it("should always allow the app's origin (inferred from baseURL)", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				baseURL: undefined,
			});

			await expect(isTrustedOrigin("http://localhost:3000")).resolves.toBe(
				true,
			);

			await expect(
				isTrustedOrigin("http://localhost:3000/some/path"),
			).resolves.toBe(true);
		});

		it("should always allow the app's origin (even if context is updated)", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				baseURL: undefined,
				plugins: [
					{
						id: "test-init-plugin",
						init() {
							return {
								context: {},
							};
						},
					},
				],
			});

			await expect(isTrustedOrigin("http://localhost:3000")).resolves.toBe(
				true,
			);

			await expect(
				isTrustedOrigin("http://localhost:3000/some/path"),
			).resolves.toBe(true);
		});

		it("should reject origins that start with a trusted origin", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["https://trusted.com"],
			});

			await expect(
				isTrustedOrigin("https://trusted.com.malicious.com"),
			).resolves.toBe(false);
		});

		it("should reject untrusted origin subdomains", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["https://trusted.com"],
			});

			await expect(
				isTrustedOrigin("http://sub-domain.trusted.com"),
			).resolves.toBe(false);
		});

		it("should allow origins that directly match a trusted origin", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["https://trusted.com"],
			});

			await expect(isTrustedOrigin("https://trusted.com")).resolves.toBe(true);

			await expect(
				isTrustedOrigin("https://trusted.com/some/path"),
			).resolves.toBe(true);
		});
	});

	describe("relative paths support", () => {
		it("should reject relative paths by default", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(isTrustedOrigin("/")).resolves.toBe(false);
			await expect(isTrustedOrigin("/some-absolute-url")).resolves.toBe(false);
		});

		it("should allow relative paths", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			try {
				await isTrustedOrigin("/", { allowRelativePaths: true });
			} catch (error) {
				console.log(error);
			}

			await expect(
				isTrustedOrigin("/", { allowRelativePaths: true }),
			).resolves.toBe(true);
			await expect(
				isTrustedOrigin("/dashboard", { allowRelativePaths: true }),
			).resolves.toBe(true);
		});

		it("should allow relative paths with query params", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(
				isTrustedOrigin("/dashboard?email=123@email.com", {
					allowRelativePaths: true,
				}),
			).resolves.toBe(true);
		});

		it("should allow relative paths with plus signs", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(
				isTrustedOrigin("/dashboard+page?test=123+456", {
					allowRelativePaths: true,
				}),
			).resolves.toBe(true);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10022
		 */
		it("should reject relative paths with tildes when relative paths are disabled", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(isTrustedOrigin("/my-team/~settings/account")).resolves.toBe(
				false,
			);
			await expect(
				isTrustedOrigin("/my-team/~settings/account", {
					allowRelativePaths: false,
				}),
			).resolves.toBe(false);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10022
		 */
		it("should allow relative paths with tildes", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			await expect(
				isTrustedOrigin("/my-team/~settings/account", {
					allowRelativePaths: true,
				}),
			).resolves.toBe(true);

			await expect(
				isTrustedOrigin("/~settings?next=/~account", {
					allowRelativePaths: true,
				}),
			).resolves.toBe(true);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10022
		 */
		it("should allow standards-compliant relative URLs", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();
			const relativeURLs = [
				"/docs/!$&'()*+,;=:@~",
				"/café#profile",
				"/search?next=/settings?tab=security",
				"/callback?next=%2Fdashboard",
				"/profile#section?tab=security",
				"/#%2f%2fevil.com",
			];

			for (const url of relativeURLs) {
				await expect(
					isTrustedOrigin(url, { allowRelativePaths: true }),
				).resolves.toBe(true);
			}
		});

		it("should reject URLs with ambiguous path prefixes", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();
			const ambiguousURLs = ["//evil.com", "///evil.com", `/\\evil.com`];

			for (const url of ambiguousURLs) {
				await expect(
					isTrustedOrigin(url, { allowRelativePaths: true }),
				).resolves.toBe(false);
			}
		});

		it("should reject urls with encoded malicious content", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance();

			const maliciousPatterns = [
				"/%2f/evil.com",
				"/%2F/evil.com",
				"/%5c/evil.com",
				"/%5C/evil.com",
				"/safe/%2f/evil.com",
				"/safe/%2F/evil.com",
				"/safe/%5c/evil.com",
				"/safe/%5C/evil.com",
				"/%2f/evil.com#section",
				`/\\/\\/evil.com`,
				"/..%2F..%2Fevil.com",
				`/\u0000evil.com`,
				`/\u007fevil.com`,
				`/\u0085evil.com`,
				`/\t/evil.com`,
				`/\n/evil.com`,
				`/\r/evil.com`,
				"javascript:alert('xss')",
				"data:text/html,<script>alert('xss')</script>",
			];

			for (const pattern of maliciousPatterns) {
				await expect(
					isTrustedOrigin(pattern, { allowRelativePaths: true }),
				).resolves.toBe(false);
			}
		});
	});

	describe("wildcards support", () => {
		it("should allow origins that match a wildcard trusted origin", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["*.my-site.com"],
			});

			await expect(
				isTrustedOrigin("https://sub-domain.my-site.com"),
			).resolves.toBe(true);

			await expect(
				isTrustedOrigin("https://sub-domain.my-site.com/callback"),
			).resolves.toBe(true);

			await expect(
				isTrustedOrigin("https://another-sub.my-site.com"),
			).resolves.toBe(true);

			await expect(
				isTrustedOrigin("https://another-sub.my-site.com/callback"),
			).resolves.toBe(true);
		});

		it("should reject urls with malicious domain with wildcard trusted origins", async (ctx) => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["*.example.com"],
			});
			await expect(isTrustedOrigin("malicious.com?.example.com")).resolves.toBe(
				false,
			);
		});

		it("should work with protocol specific wildcard trusted origins", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["https://*.protocol-site.com"],
			});

			// Test HTTPS protocol specific wildcard - should work
			await expect(
				isTrustedOrigin("https://api.protocol-site.com"),
			).resolves.toBe(true);

			// Test HTTP with HTTPS protocol wildcard - should fail
			await expect(
				isTrustedOrigin("http://api.protocol-site.com"),
			).resolves.toBe(false);
		});

		it("should work with custom scheme wildcards (e.g. exp:// for Expo)", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: [
					"exp://10.0.0.*:*/*",
					"exp://192.168.*.*:*/*",
					"exp://172.*.*.*:*/*",
				],
			});

			// Test with IP matching the wildcard pattern
			await expect(isTrustedOrigin("exp://10.0.0.29:8081/--/")).resolves.toBe(
				true,
			);

			// Test with different IP range that matches
			await expect(
				isTrustedOrigin("exp://192.168.1.100:8081/--/"),
			).resolves.toBe(true);

			// Test with different IP range that matches
			await expect(isTrustedOrigin("exp://172.16.0.1:8081/--/")).resolves.toBe(
				true,
			);

			// Test with IP that doesn't match any pattern - should fail
			await expect(isTrustedOrigin("exp://203.0.113.0:8081/--/")).resolves.toBe(
				false,
			);
		});
	});

	describe("custom-scheme origin matching", () => {
		it.for([
			["myapp://h?st/cb", "myapp://h/other", false],
			["myapp://h?st/cb", "myapp://h/cb", false],
			["myapp://h?st/cb", "myapp://host/cb", true],
			["myapp://h?st/cb", "myapp://host/cb?next=/other", true],
			["myapp://h?st/cb", "myapp://host/cb/../other", false],
			["myapp://h?st/cb", "myapp://host@other/cb", false],
			["myapp://host/c?b", "myapp://host/c", false],
			["myapp://host/c?b", "myapp://host/cab", true],
			["myapp://host/c?b", "myapp://host/c/b", false],
		] as const)(
			"keeps question-mark wildcard restrictions for %s and %s (%s)",
			async ([pattern, url, trusted]) => {
				const { isTrustedOrigin } = await createAuthTestInstance({
					trustedOrigins: [pattern],
				});

				await expect(isTrustedOrigin(url)).resolves.toBe(trusted);
			},
		);

		it.for([
			["exp://192.168.*.*:*/**", "exp://192.168.attacker.com:80/--/", false],
			["exp://192.168.*.*:*/**", "exp://192.168.1.attacker.com:80/--/", false],
			["exp://192.168.*.*:*/**", "exp://10.0.0.29:8081/path", false],
			["exp://192.168.*.*:*/**", "exp://192.168.1.100:8081/path", true],
			[
				"exp://192.168.*.*:*/**",
				"exp://192.168.50.200:19000/auth/callback",
				true,
			],
			["http://192.168.*.*:*", "http://192.168.attacker.com:8080", false],
			["http://192.168.*.*:*", "http://192.168.1.20:8080", true],
			["192.168.*.*:*", "https://192.168.attacker.com:8080", false],
			["192.168.*.*:*", "https://192.168.1.20:8080", true],
			["exp://192.168.*:*/**", "exp://192.168.attacker.com:80/--/", false],
			["exp://192.168.*:*/**", "exp://192.168.1.20:8081/--/", true],
			["exp://192.168.*.*:*/**", "exp://192.168.999.999:8081/--/", false],
			["exp://192.168.*.*:*/**", "exp://192.168.1.256:8081/--/", false],
			["exp://192.168.*.*:*/**", "exp://192.168.010.1:8081/--/", false],
			["exp://192.168.*.*:*/**", "exp://192.168.255.0:8081/--/", true],
			["http://192.168.*.*:*", "http://192.168.999.999:8080", false],
			["10.*", "https://10.attacker.com", false],
			["10.*", "https://10.0.0.5", true],
			["http://*.example.com", "http://api.app.example.com", true],
			["https://**.example.com", "https://api.app.example.com", true],
		] as const)(
			"matches IP wildcard hosts only against IPv4 addresses for %s and %s (%s)",
			async ([pattern, url, trusted]) => {
				const { isTrustedOrigin } = await createAuthTestInstance({
					trustedOrigins: [pattern],
				});

				await expect(isTrustedOrigin(url)).resolves.toBe(trusted);
			},
		);

		it.for([
			["http://192.168.*.*\\/**", "http://192.168.attacker.com"],
			["http://192.168.*.*\\/**", "http://192.168.1.20"],
			["http://\\192.168.*.*", "http://192.168.attacker.com"],
			["http://\\192.168.*.*", "http://192.168.1.20"],
			["http://192.168.*.*\\x", "http://192.168.attacker.tax"],
			["192.168.*.*\\/**", "https://192.168.attacker.com"],
			["https://*.example.com\\x", "https://api.example.comx"],
			["exp://192.168.*.*\\:*/**", "exp://192.168.attacker.com:80/--/"],
			["exp://192.168.*.*\\:*/**", "exp://192.168.1.20:8081/--/"],
			["http://[2001:db8::*\\]", "http://[2001:db8::1]"],
		] as const)(
			"never matches a wildcard pattern whose host contains a backslash for %s and %s",
			async ([pattern, url]) => {
				const { isTrustedOrigin } = await createAuthTestInstance({
					trustedOrigins: [pattern],
				});

				await expect(isTrustedOrigin(url)).resolves.toBe(false);
			},
		);

		it("should reject URLs where the host extends the trusted pattern", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://callback"],
			});

			await expect(
				isTrustedOrigin("myapp://callback.attacker.tld"),
			).resolves.toBe(false);

			await expect(
				isTrustedOrigin("myapp://callback.attacker.tld/path"),
			).resolves.toBe(false);
		});

		it("should allow exact custom-scheme origin match", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://callback"],
			});

			await expect(isTrustedOrigin("myapp://callback")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp://callback/")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp://callback/path")).resolves.toBe(
				true,
			);
			// A query or fragment directly on the host is not part of the
			// authority, so the host still matches exactly.
			await expect(isTrustedOrigin("myapp://callback?token=x")).resolves.toBe(
				true,
			);
			await expect(isTrustedOrigin("myapp://callback#frag")).resolves.toBe(
				true,
			);
		});

		it("should reject control characters in custom-scheme URLs", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://callback"],
			});

			await expect(
				isTrustedOrigin(`myapp://callback?${"#".repeat(10_000)}\n\n`),
			).resolves.toBe(false);
		});

		it("should match custom-scheme with empty host (myapp:/)", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp:/"],
			});

			await expect(isTrustedOrigin("myapp:/")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp://")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp:/auth/callback")).resolves.toBe(true);
		});

		it("should reject different custom schemes", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://callback"],
			});

			await expect(isTrustedOrigin("otherapp://callback")).resolves.toBe(false);
		});

		it("should still support wildcard matching for custom schemes", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["exp://192.168.*.*:*/*"],
			});

			await expect(
				isTrustedOrigin("exp://192.168.1.100:8081/--/"),
			).resolves.toBe(true);

			await expect(isTrustedOrigin("exp://10.0.0.1:8081/--/")).resolves.toBe(
				false,
			);
		});

		it("should trust any host for a host-less custom-scheme pattern", async () => {
			// The Expo plugin registers a bare `exp://` in development to trust
			// every Expo Go dev origin, and apps register `myapp://` to trust any
			// deep link. A host-less pattern matches any host of the scheme.
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["exp://", "myapp://"],
			});

			await expect(isTrustedOrigin("exp://192.168.1.5:8081/--/")).resolves.toBe(
				true,
			);
			await expect(isTrustedOrigin("exp://localhost:8081/--/")).resolves.toBe(
				true,
			);
			await expect(isTrustedOrigin("myapp://callback")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp://other-host/path")).resolves.toBe(
				true,
			);
			await expect(isTrustedOrigin("evil://anything")).resolves.toBe(false);
		});

		it("should match custom-scheme host case-insensitively", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://callback"],
			});

			await expect(isTrustedOrigin("myapp://CALLBACK")).resolves.toBe(true);
			await expect(isTrustedOrigin("MyApp://Callback")).resolves.toBe(true);
		});

		it("should pin the path when the pattern includes one", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://host/cb"],
			});

			await expect(isTrustedOrigin("myapp://host/cb")).resolves.toBe(true);
			await expect(isTrustedOrigin("myapp://host/cb/extra")).resolves.toBe(
				true,
			);
			await expect(isTrustedOrigin("myapp://host/cbx")).resolves.toBe(false);
			await expect(isTrustedOrigin("myapp://host/other")).resolves.toBe(false);
		});

		it("should not let a path-pinned pattern be bypassed with traversal", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: ["myapp://host/cb"],
			});

			await expect(isTrustedOrigin("myapp://host/cb/../evil")).resolves.toBe(
				false,
			);
			await expect(
				isTrustedOrigin("myapp://host/cb/%2e%2e/evil"),
			).resolves.toBe(false);
			await expect(
				isTrustedOrigin("myapp://host/cb%2f..%2fevil"),
			).resolves.toBe(false);
		});
	});

	describe("dynamic trusted origins", () => {
		it("should allow dynamically computed trusted origins", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: async (request: Request | undefined) => {
					if (!request) return [];
					const url = new URL(
						new URL(request.url).searchParams.get("url") ?? "unknown",
					);
					return [url.origin];
				},
			});

			await expect(
				isTrustedOrigin("http://localhost:5000/callback"),
			).resolves.toBe(true);
		});

		it("should not allow dynamically computed trusted origins", async () => {
			const { isTrustedOrigin } = await createAuthTestInstance({
				trustedOrigins: async (request) => {
					return []; // no additional trusted origins
				},
			});

			await expect(
				isTrustedOrigin("http://localhost:5000/callback"),
			).resolves.toBe(false);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9634
	 */
	describe("dynamic baseURL protocol option", () => {
		it("should add http:// origins when protocol is 'http'", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: ["staging.example.com", "dev.example.local"],
					protocol: "http",
					fallback: "https://app.example.com",
				},
			});
			expect(origins).toContain("http://staging.example.com");
			expect(origins).toContain("http://dev.example.local");
			expect(origins).not.toContain("https://staging.example.com");
			expect(origins).not.toContain("https://dev.example.local");
			expect(origins).toContain("https://app.example.com");
		});

		it("should add only https:// origins when protocol is 'https'", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: ["staging.example.com", "app.example.com"],
					protocol: "https",
				},
			});
			expect(origins).toContain("https://staging.example.com");
			expect(origins).toContain("https://app.example.com");
			expect(origins).not.toContain("http://staging.example.com");
			expect(origins).not.toContain("http://app.example.com");
		});

		it("should add both http:// and https:// origins when protocol is 'auto'", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: ["staging.example.com"],
					protocol: "auto",
				},
			});
			expect(origins).toContain("https://staging.example.com");
			expect(origins).toContain("http://staging.example.com");
		});

		it("should default to https:// with http:// for loopback when protocol is undefined", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: ["staging.example.com", "localhost:3000"],
				},
			});
			expect(origins).toContain("https://staging.example.com");
			expect(origins).not.toContain("http://staging.example.com");
			expect(origins).toContain("https://localhost:3000");
			expect(origins).toContain("http://localhost:3000");
		});

		it("should still allow hosts with explicit protocol in the host string", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: [
						"http://already-specified.example.com",
						"staging.example.com",
					],
					protocol: "http",
				},
			});
			expect(origins).toContain("http://already-specified.example.com");
			expect(origins).toContain("http://staging.example.com");
		});

		it("should add http:// for loopback hosts even when protocol is 'https'", async () => {
			const { trustedOrigins: origins } = await getTrustedOrigins({
				baseURL: {
					allowedHosts: ["localhost:3000", "127.0.0.1:8080"],
					protocol: "https",
				},
			});
			expect(origins).toContain("https://localhost:3000");
			expect(origins).toContain("http://localhost:3000");
			expect(origins).toContain("https://127.0.0.1:8080");
			expect(origins).toContain("http://127.0.0.1:8080");
		});
	});

	it("should merge trustedOrigins from plugins using init() with user config", async () => {
		const { isTrustedOrigin } = await createAuthTestInstance({
			trustedOrigins: async () => ["https://user-dynamic.com"],
			plugins: [
				{
					id: "plugin-a",
					init() {
						return {
							options: {
								trustedOrigins: ["https://plugin-static.com"],
							},
						};
					},
				},
				{
					id: "plugin-b",
					init() {
						return {
							options: {
								trustedOrigins: () => ["https://plugin-fn.com"],
							},
						};
					},
				},
			],
		});

		await expect(isTrustedOrigin("https://user-dynamic.com")).resolves.toBe(
			true,
		);
		await expect(isTrustedOrigin("https://plugin-static.com")).resolves.toBe(
			true,
		);
		await expect(isTrustedOrigin("https://plugin-fn.com")).resolves.toBe(true);
		await expect(isTrustedOrigin("https://unknown.com")).resolves.toBe(false);
	});
});

describe("matchesOriginPattern", () => {
	it.for([
		["https://example.com/**", "https://example.com", true],
		["https://example.com/**", "https://example.com/any/path", true],
		["https://example.com/**", "https://example.com.other.test", false],
		["https://example.com/**", "https://example.com:8443", false],
		["https://*.example.com/*", "https://api.example.com", true],
		["http://*.example.com", "http://api.app.example.com", true],
		["*://example.com", "https://example.com", true],
		["https://*.example.com", "http://api.example.com", false],
		["https://app?.example.com", "https://app1.example.com", true],
	] as const)(
		"matches an HTTP(S) pattern by scheme and authority for %s and %s (%s)",
		([pattern, url, trusted]) => {
			expect(matchesOriginPattern(url, pattern)).toBe(trusted);
		},
	);

	it.for([
		["https://192.168.*.*/**", "https://192.168.1.1", true],
		["https://192.168.*.*/**", "https://192.168.example.com", false],
		["192.168.*.*/**", "https://192.168.example.com", false],
		["http://192.168.*.*", "http://192.168.1.1", true],
		["http://192.168.*.*", "http://192.168.1.1:9999", false],
		["http://192.168.*.*:*", "http://192.168.1.1:9999", true],
		["http://192.168.*.*:3000", "http://192.168.1.1:3000", true],
		["http://192.168.*.*:3000", "http://192.168.1.1:3001", false],
		["192.168.*.*", "https://192.168.1.1:8443", false],
		["192.168.*.*:*", "https://192.168.1.1:8443", true],
		["https://192.168.*.*", "https://192.168.1.1:443", true],
		["https://192.168.*.*:*", "https://192.168.1.1:443", false],
		["exp://192.168.*.*", "exp://192.168.1.1:8081/--/", false],
		["exp://192.168.*.*:*/**", "exp://192.168.1.1:8081/--/", true],
	] as const)(
		"matches IPv4 range patterns by address and port for %s and %s (%s)",
		([pattern, url, trusted]) => {
			expect(matchesOriginPattern(url, pattern)).toBe(trusted);
		},
	);

	it.for([
		["com.example.app:/oauth", "com.example.app:/oauth", true],
		["com.example.app:/oauth", "com.example.app:/oauth/callback", true],
		["com.example.app:/oauth", "com.example.app:///oauth", true],
		["com.example.app:/oauth", "com.example.app://other.test/oauth", false],
		["com.example.app:///oauth/*", "com.example.app:/oauth/callback", true],
		[
			"com.example.app:///oauth/*",
			"com.example.app://other.test/oauth/callback",
			false,
		],
		["myapp://", "myapp://other-host/path", true],
		["myapp://", "myapp://user@other.test/cb", false],
		["myapp:/", "myapp://user@other.test", false],
		["myapp://callback", "myapp://callback@other.test/cb", false],
	] as const)(
		"keeps custom-scheme authority and userinfo boundaries for %s and %s (%s)",
		([pattern, url, trusted]) => {
			expect(matchesOriginPattern(url, pattern)).toBe(trusted);
		},
	);

	it("rejects custom-scheme userinfo under a host-only wildcard", () => {
		const longPath = "/a".repeat(10_000);
		expect(
			matchesOriginPattern("app://api.example.com/cb", "*.example.com"),
		).toBe(true);
		expect(
			matchesOriginPattern(`app://api.example.com${longPath}`, "*.example.com"),
		).toBe(true);
		expect(
			matchesOriginPattern("app://user@api.example.com/cb", "*.example.com"),
		).toBe(false);
		expect(
			matchesOriginPattern(
				`app://user@api.example.com${longPath}`,
				"*.example.com",
			),
		).toBe(false);
	});

	it("matches a long custom-scheme callback path against a wildcard", () => {
		const segment = "a".repeat(5_000);

		expect(
			matchesOriginPattern(`myapp://host/cb/${segment}`, "myapp://host/cb/**"),
		).toBe(true);
		expect(
			matchesOriginPattern(
				`myapp://host/other/${segment}`,
				"myapp://host/cb/**",
			),
		).toBe(false);
	});

	it("does not match an overlong host against a wildcard", () => {
		const label = "a".repeat(5_000);

		expect(
			matchesOriginPattern(
				`https://${label}.example.com`,
				"https://*.example.com",
			),
		).toBe(false);
		expect(
			matchesOriginPattern(
				`https://${"a".repeat(200)}.example.com`,
				"https://*.example.com",
			),
		).toBe(true);
	});
});

describe("origin patterns in requests", () => {
	async function createSignIn(trustedOrigins: string[]) {
		const { auth, testUser } = await getTestInstance({
			trustedOrigins,
			advanced: { disableCSRFCheck: false, disableOriginCheck: false },
		});
		return (body: { callbackURL?: string }, origin = "http://localhost:3000") =>
			auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json", origin },
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
						...body,
					}),
				}),
			);
	}

	it("rejects a custom-scheme callbackURL with userinfo under a host-only wildcard", async () => {
		const signIn = await createSignIn(["*.example.com"]);

		const trusted = await signIn({ callbackURL: "app://api.example.com/cb" });
		expect(trusted.status).toBe(200);
		await expect(trusted.json()).resolves.toMatchObject({
			url: "app://api.example.com/cb",
		});

		const rejected = await signIn({
			callbackURL: "app://user@api.example.com/cb",
		});
		expect(rejected.status).toBe(403);
		await expect(rejected.json()).resolves.toMatchObject({
			code: "INVALID_CALLBACK_URL",
		});
	});

	it("matches the Origin header against an HTTP(S) wildcard pattern with a path", async () => {
		const signIn = await createSignIn(["https://*.example.com/*"]);

		const trusted = await signIn({}, "https://api.example.com");
		expect(trusted.status).toBe(200);
		await expect(trusted.json()).resolves.toHaveProperty("user");

		const otherPort = await signIn({}, "https://api.example.com:8443");
		expect(otherPort.status).toBe(403);
		await expect(otherPort.json()).resolves.toMatchObject({
			code: "INVALID_ORIGIN",
		});
	});
});

describe("operator-configured origins", () => {
	it.each([
		{ trustedOrigins: ["https://configured.example"], grantsAuthority: true },
		{ trustedOrigins: ["https://*.example"], grantsAuthority: false },
		{
			trustedOrigins: () => ["https://configured.example"],
			grantsAuthority: false,
		},
		{
			trustedOrigins: ["https://configured.example"],
			pluginOrigins: () => ["https://app.example"],
			grantsAuthority: true,
		},
	])(
		"requires an exact static origin (grants authority: $grantsAuthority)",
		async ({ trustedOrigins, pluginOrigins, grantsAuthority }) => {
			const { auth } = await getTestInstance({
				baseURL: undefined,
				trustedOrigins,
				plugins: [
					{
						id: "origin-authority",
						init: () => ({ options: { trustedOrigins: pluginOrigins } }),
						endpoints: {
							originAuthority: createAuthEndpoint(
								"/origin-authority",
								{ method: "GET" },
								async ({ context }) => ({
									source: context.baseURLSource,
									request: context.isTrustedOrigin("https://app.example"),
									configured: context.isTrustedOrigin(
										"https://configured.example",
									),
									configuredAuthority: context.isConfiguredTrustedOrigin(
										"https://configured.example",
									),
									requestAuthority: context.isConfiguredTrustedOrigin(
										"https://app.example",
									),
								}),
							),
						},
					},
				],
			});
			const response = await auth.handler(
				new Request("https://app.example/api/auth/origin-authority"),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				source: "inferred",
				request: true,
				configured: true,
				configuredAuthority: grantsAuthority,
				requestAuthority: false,
			});
		},
	);

	it("includes static trustedOrigins added during plugin init in configuredTrustedOrigins", async () => {
		const { auth } = await getTestInstance({
			baseURL: "https://app.example",
			trustedOrigins: () => ["https://dynamic.example"],
			plugins: [
				{
					id: "plugin-static-origins",
					init: () => ({
						options: {
							trustedOrigins: ["https://plugin-configured.example"],
						},
					}),
				},
			],
		});

		const ctx = await auth.$context;
		expect(ctx.configuredTrustedOrigins).toContain(
			"https://plugin-configured.example",
		);
		expect(
			ctx.isConfiguredTrustedOrigin("https://plugin-configured.example"),
		).toBe(true);
		expect(ctx.isConfiguredTrustedOrigin("https://dynamic.example")).toBe(
			false,
		);
		expect(ctx.isTrustedOrigin("https://plugin-configured.example")).toBe(true);
		expect(ctx.isTrustedOrigin("https://dynamic.example")).toBe(true);
	});

	it("rejects lone UTF-16 surrogates in trusted origin checks while allowing valid surrogate pairs", async () => {
		const { auth, testUser } = await getTestInstance({
			baseURL: "https://app.example",
			trustedOrigins: ["https://app.example"],
			advanced: {
				disableOriginCheck: false,
			},
			emailAndPassword: {
				enabled: true,
				async sendResetPassword() {},
			},
		});
		const ctx = await auth.$context;

		expect(
			ctx.isTrustedOrigin("/reset?\uD800", { allowRelativePaths: true }),
		).toBe(false);
		expect(ctx.isTrustedOrigin("https://app.example/\uDFFF")).toBe(false);
		expect(
			ctx.isTrustedOrigin("/reset?q=🚀", { allowRelativePaths: true }),
		).toBe(true);

		const existingRes = await auth.handler(
			new Request("https://app.example/api/auth/request-password-reset", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://app.example",
				},
				body: `{"email":${JSON.stringify(testUser.email)},"redirectTo":"/reset?\\ud800"}`,
			}),
		);
		const missingRes = await auth.handler(
			new Request("https://app.example/api/auth/request-password-reset", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://app.example",
				},
				body: `{"email":"missing-http-surrogate@example.com","redirectTo":"/reset?\\ud800"}`,
			}),
		);

		expect(existingRes.status).toBe(403);
		expect(missingRes.status).toBe(403);
		expect((await existingRes.json()).code).toBe("INVALID_REDIRECT_URL");
		expect((await missingRes.json()).code).toBe("INVALID_REDIRECT_URL");
	});
});
