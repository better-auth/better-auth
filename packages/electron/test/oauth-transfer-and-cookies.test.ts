import { randomBytes } from "node:crypto";
import { createAuthMiddleware } from "@better-auth/core/api";
import { base64, base64Url } from "@better-auth/utils/base64";
import { parseSetCookieHeader } from "better-auth/cookies";
import { generateRandomString, makeSignature } from "better-auth/crypto";
import { generateCodeChallenge } from "better-auth/oauth2";
import { captcha, oAuthProxy } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, vi } from "vitest";
import { electronClient } from "../src/client";
import { getSetCookie, isAuthEndpointPath } from "../src/cookies";
import { electron } from "../src/index";
import { hashSessionToken } from "../src/routes";
import { it } from "./utils";

const mockElectron = vi.hoisted(() => {
	let readyResolver: (() => void) | null = null;
	let readyPromise = Promise.resolve();

	const BrowserWindow = {
		webContents: {
			send: vi.fn(),
		},
	};

	const electron = {
		ipcMain: {
			handle: vi.fn(),
		},
		app: {
			userAgentFallback: "test-user-agent",
			whenReady: vi.fn(() => readyPromise),
			setAsDefaultProtocolClient: vi.fn(() => true),
			requestSingleInstanceLock: vi.fn(() => true),
			on: vi.fn(),
			quit: vi.fn(),
		},
		shell: {
			openExternal: vi.fn(),
		},
		safeStorage: {
			isEncryptionAvailable: vi.fn(() => true),
			encryptString: vi.fn((str: string) =>
				Buffer.from(str, "utf8").toString("base64"),
			),
			decryptString: vi.fn((buf: Buffer) =>
				Buffer.from(buf.toString("utf8"), "base64").toString("utf8"),
			),
		},
		webContents: {
			getFocusedWebContents: vi.fn(() => BrowserWindow),
		},
		session: {
			defaultSession: {
				webRequest: {
					onBeforeSendHeaders: vi.fn(),
					onHeadersReceived: vi.fn(),
				},
			},
		},
		net: {
			fetch: vi.fn(),
		},
		protocol: {
			registerSchemesAsPrivileged: vi.fn(),
			handle: vi.fn(),
		},
		BrowserWindow,
		__deferReady: () => {
			readyPromise = new Promise<void>((resolve) => {
				readyResolver = resolve;
			});
		},
		__resolveReady: () => {
			readyResolver?.();
			readyResolver = null;
		},
		__resetReady: () => {
			readyResolver = null;
			readyPromise = Promise.resolve();
		},
	};

	return {
		...electron,
		default: electron,
	};
});

vi.mock("electron", () => mockElectron);

async function signCookieValue(name: string, value: string, secret: string) {
	const signature = await makeSignature(value, secret);
	return `${name}=${encodeURIComponent(`${value}.${signature}`)}`;
}

describe("electron OAuth initiation, transfer binding, session age, and cookies", () => {
	afterEach(() => {
		mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
		mockElectron.__resetReady();
		vi.restoreAllMocks();
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc8252#section-8.1
	 */
	describe("in-process /electron/init-oauth-proxy", () => {
		it("invokes social sign-in in-process with only user-agent and accept-language headers", async () => {
			const observedHeaders: Record<string, string | null> = {};
			const { auth } = await getTestInstance({
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron(), oAuthProxy()],
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						if (ctx.path === "/sign-in/social") {
							const headers = ctx.headers ?? ctx.request?.headers;
							observedHeaders["user-agent"] =
								headers?.get("user-agent") ?? null;
							observedHeaders["accept-language"] =
								headers?.get("accept-language") ?? null;
							observedHeaders.cookie = headers?.get("cookie") ?? null;
							observedHeaders.authorization =
								headers?.get("authorization") ?? null;
							observedHeaders.origin = headers?.get("origin") ?? null;
							observedHeaders["x-forwarded-for"] =
								headers?.get("x-forwarded-for") ?? null;
						}
					}),
				},
			});

			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const challenge = await generateCodeChallenge("verifier-1");
			const res = await auth.handler(
				new Request(
					`http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=google&state=st-1&code_challenge=${encodeURIComponent(challenge)}`,
					{
						method: "GET",
						headers: {
							"user-agent": "ElectronBrowser/1.0",
							"accept-language": "en-US,en;q=0.9",
							cookie: "better-auth.session_token=ambient-session",
							authorization: "Bearer ambient-secret",
							origin: "https://untrusted.example",
							"x-forwarded-for": "203.0.113.42",
						},
					},
				),
			);

			expect(fetchSpy).not.toHaveBeenCalled();
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toContain(
				"https://accounts.google.com/o/oauth2/v2/auth",
			);
			const setCookies = res.headers.getSetCookie();
			expect(setCookies.some((c) => c.startsWith("better-auth.state="))).toBe(
				true,
			);
			expect(
				setCookies.some((c) => c.startsWith("better-auth.transfer_token=")),
			).toBe(true);
			expect(observedHeaders).toEqual({
				"user-agent": "ElectronBrowser/1.0",
				"accept-language": "en-US,en;q=0.9",
				cookie: null,
				authorization: null,
				origin: null,
				"x-forwarded-for": null,
			});
		});

		it("propagates provider errors and honors disabledPaths for /sign-in/social", async () => {
			const { auth } = await getTestInstance({
				plugins: [electron()],
			});

			const missingProviderRes = await auth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=nonexistent&state=s1&code_challenge=c1",
					{ method: "GET" },
				),
			);
			expect(missingProviderRes.status).toBe(404);

			const { auth: disabledAuth } = await getTestInstance({
				disabledPaths: ["/sign-in/social"],
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			const disabledRes = await disabledAuth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=google&state=s1&code_challenge=c1",
					{ method: "GET" },
				),
			);
			expect(disabledRes.status).toBe(404);
		});

		it("rate-limits /electron/init-oauth-proxy when rate limiting is enabled", async () => {
			const { auth } = await getTestInstance({
				rateLimit: {
					enabled: true,
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});

			const makeReq = () =>
				auth.handler(
					new Request(
						"http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=google&state=rl-1&code_challenge=rl-c1",
						{
							method: "GET",
							headers: {
								"x-forwarded-for": "198.51.100.10",
							},
						},
					),
				);

			expect((await makeReq()).status).toBe(302);
			expect((await makeReq()).status).toBe(302);
			expect((await makeReq()).status).toBe(302);
			expect((await makeReq()).status).toBe(429);
		});

		it("enforces CAPTCHA plugin onRequest checks configured for /sign-in/social and forwards valid proof", async () => {
			const { auth } = await getTestInstance({
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [
					electron(),
					captcha({
						provider: "cloudflare-turnstile",
						secretKey: "test-turnstile-secret",
						endpoints: ["/sign-in/social"],
					}),
				],
			});

			const missingRes = await auth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=google&state=cap-1&code_challenge=cap-c1",
					{ method: "GET" },
				),
			);
			expect(missingRes.status).toBe(400);
			expect((await missingRes.json()).code).toBe("MISSING_RESPONSE");

			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(
					new Response(JSON.stringify({ success: true }), { status: 200 }),
				);
			const validRes = await auth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/init-oauth-proxy?provider=google&state=cap-2&code_challenge=cap-c2",
					{
						method: "GET",
						headers: {
							"x-captcha-response": "valid-turnstile-token",
						},
					},
				),
			);
			expect(validRes.status).toBe(302);
			expect(validRes.headers.get("location")).toContain(
				"https://accounts.google.com/o/oauth2/v2/auth",
			);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe("/electron/init-oauth-proxy social sign-in rate limits", () => {
		let rateLimitIpOctet = 20;
		const nextRateLimitIp = () => `198.51.100.${++rateLimitIpOctet}`;

		const makeDirectSocialRequest = (
			auth: { handler: (req: Request) => Promise<Response> },
			ip: string,
		) =>
			auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/social", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: "http://localhost:3000",
						"x-forwarded-for": ip,
					},
					body: JSON.stringify({
						provider: "google",
						disableRedirect: true,
					}),
				}),
			);

		const makeProxyRequest = (
			auth: { handler: (req: Request) => Promise<Response> },
			ip: string,
			extraHeaders?: Record<string, string>,
			baseURL = "http://localhost:3000/api/auth",
		) =>
			auth.handler(
				new Request(
					`${baseURL}/electron/init-oauth-proxy?provider=google&state=rl-state&code_challenge=rl-challenge`,
					{
						method: "GET",
						headers: {
							"x-forwarded-for": ip,
							...extraHeaders,
						},
					},
				),
			);

		it("enforces exact custom /sign-in/social rate limit before dispatch and skips OAuth state writes on 429", async () => {
			const ip = nextRateLimitIp();
			const { auth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			const ctx = await auth.$context;

			expect((await makeProxyRequest(auth, ip)).status).toBe(302);
			const verificationsAfterFirst = await ctx.adapter.findMany({
				model: "verification",
			});

			const secondRes = await makeProxyRequest(auth, ip);
			expect(secondRes.status).toBe(429);
			expect(secondRes.headers.get("content-type")).toContain(
				"application/json",
			);
			expect(Number(secondRes.headers.get("x-retry-after"))).toBeGreaterThan(
				10,
			);
			const verificationsAfterSecond = await ctx.adapter.findMany({
				model: "verification",
			});
			expect(verificationsAfterSecond).toHaveLength(
				verificationsAfterFirst.length,
			);
		});

		it("enforces wildcard and dynamic /sign-in/social custom rules with canonical request metadata", async () => {
			const wildcardIp = nextRateLimitIp();
			const { auth: wildcardAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/*": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(wildcardAuth, wildcardIp)).status).toBe(
				302,
			);
			const wildcardSecond = await makeProxyRequest(wildcardAuth, wildcardIp);
			expect(wildcardSecond.status).toBe(429);
			expect(
				Number(wildcardSecond.headers.get("x-retry-after")),
			).toBeGreaterThan(10);

			const dynamicIp = nextRateLimitIp();
			let observedRuleReq: {
				pathname: string;
				method: string;
				ip: string | null;
				provider: unknown;
			} | null = null;
			const { auth: dynamicAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": async (req) => {
							const body = await req.clone().json();
							observedRuleReq = {
								pathname: new URL(req.url).pathname,
								method: req.method,
								ip: req.headers.get("x-forwarded-for"),
								provider: body?.provider,
							};
							return { window: 60, max: 1 };
						},
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(dynamicAuth, dynamicIp)).status).toBe(302);
			expect(observedRuleReq).toEqual({
				pathname: "/api/auth/sign-in/social",
				method: "POST",
				ip: dynamicIp,
				provider: "google",
			});
			expect((await makeProxyRequest(dynamicAuth, dynamicIp)).status).toBe(429);
		});

		it.each(["memory", "database"] as const)(
			"shares the /sign-in/social bucket with direct social sign-in in %s storage",
			async (storage) => {
				const ipA = nextRateLimitIp();
				const ipB = nextRateLimitIp();
				const { auth } = await getTestInstance({
					rateLimit: {
						enabled: true,
						storage,
						customRules: {
							"/sign-in/social": { window: 60, max: 1 },
						},
					},
					socialProviders: {
						google: {
							clientId: "test-client",
							clientSecret: "test-secret",
						},
					},
					plugins: [electron()],
				});

				// Direct -> proxy shares bucket
				expect((await makeDirectSocialRequest(auth, ipA)).status).toBe(200);
				expect((await makeProxyRequest(auth, ipA)).status).toBe(429);

				// Proxy -> direct shares bucket, isolated from ipA
				expect((await makeProxyRequest(auth, ipB)).status).toBe(302);
				expect((await makeDirectSocialRequest(auth, ipB)).status).toBe(429);
			},
		);

		it("shares the /sign-in/social bucket across secondary-storage and customStorage with single consumption", async () => {
			const secondaryIp = nextRateLimitIp();
			const secondaryCounts = new Map<string, number>();
			const { auth: secondaryAuth } = await getTestInstance({
				secondaryStorage: {
					get: async () => null,
					set: async () => {},
					delete: async () => {},
					increment: async (key) => {
						const next = (secondaryCounts.get(key) ?? 0) + 1;
						secondaryCounts.set(key, next);
						return next;
					},
				},
				rateLimit: {
					enabled: true,
					storage: "secondary-storage",
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(secondaryAuth, secondaryIp)).status).toBe(
				302,
			);
			expect(
				(await makeDirectSocialRequest(secondaryAuth, secondaryIp)).status,
			).toBe(429);
			expect(secondaryCounts.get(`${secondaryIp}|/sign-in/social`)).toBe(2);

			const customIp = nextRateLimitIp();
			const consumedKeys: string[] = [];
			const customCounts = new Map<string, number>();
			const { auth: customAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customStorage: {
						consume: async (key, rule) => {
							consumedKeys.push(key);
							const count = (customCounts.get(key) ?? 0) + 1;
							customCounts.set(key, count);
							return {
								allowed: count <= rule.max,
								retryAfter: count <= rule.max ? null : rule.window,
							};
						},
					},
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(customAuth, customIp)).status).toBe(302);
			expect(consumedKeys).toEqual([
				`${customIp}|/electron/init-oauth-proxy`,
				`${customIp}|/sign-in/social`,
			]);
			expect((await makeProxyRequest(customAuth, customIp)).status).toBe(429);
		});

		it("preserves trusted client IP identity without leaking IP headers downstream", async () => {
			const cfIp = nextRateLimitIp();
			const observedDownstreamHeaders: Record<string, string | null> = {};
			const { auth: customIpAuth } = await getTestInstance({
				advanced: {
					ipAddress: {
						ipAddressHeaders: ["cf-connecting-ip"],
					},
				},
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						if (ctx.path === "/sign-in/social") {
							const h = ctx.headers ?? ctx.request?.headers;
							observedDownstreamHeaders["cf-connecting-ip"] =
								h?.get("cf-connecting-ip") ?? null;
							observedDownstreamHeaders["x-forwarded-for"] =
								h?.get("x-forwarded-for") ?? null;
						}
					}),
				},
			});

			const firstCf = await makeProxyRequest(customIpAuth, "203.0.113.1", {
				"cf-connecting-ip": cfIp,
			});
			expect(firstCf.status).toBe(302);
			expect(observedDownstreamHeaders).toEqual({
				"cf-connecting-ip": null,
				"x-forwarded-for": null,
			});

			const secondCf = await makeProxyRequest(customIpAuth, "203.0.113.2", {
				"cf-connecting-ip": cfIp,
			});
			expect(secondCf.status).toBe(429);

			// trustedProxies chain stripping prevents left-most spoofed hop escape
			const trustedClientIp = nextRateLimitIp();
			const { auth: trustedProxyAuth } = await getTestInstance({
				advanced: {
					ipAddress: {
						trustedProxies: ["10.0.0.0/8"],
					},
				},
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect(
				(
					await makeProxyRequest(
						trustedProxyAuth,
						`203.0.113.10, ${trustedClientIp}, 10.0.0.5`,
					)
				).status,
			).toBe(302);
			expect(
				(
					await makeProxyRequest(
						trustedProxyAuth,
						`203.0.113.11, ${trustedClientIp}, 10.0.0.5`,
					)
				).status,
			).toBe(429);
		});

		it("honors independent proxy and /sign-in/social custom rule opt-outs", async () => {
			// Disabling proxy rule still enforces default /sign-in/social rule (max 3)
			const proxyOffIp = nextRateLimitIp();
			const { auth: proxyOffAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/electron/init-oauth-proxy": false,
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(proxyOffAuth, proxyOffIp)).status).toBe(
				302,
			);
			expect((await makeProxyRequest(proxyOffAuth, proxyOffIp)).status).toBe(
				302,
			);
			expect((await makeProxyRequest(proxyOffAuth, proxyOffIp)).status).toBe(
				302,
			);
			expect((await makeProxyRequest(proxyOffAuth, proxyOffIp)).status).toBe(
				429,
			);

			// Disabling /sign-in/social rule via function invokes it and still enforces proxy wrapper limit
			const socialOffIp = nextRateLimitIp();
			const socialRuleSpy = vi.fn(() => false as const);
			const { auth: socialOffAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": socialRuleSpy,
						"/electron/init-oauth-proxy": { window: 10, max: 2 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect((await makeProxyRequest(socialOffAuth, socialOffIp)).status).toBe(
				302,
			);
			expect((await makeProxyRequest(socialOffAuth, socialOffIp)).status).toBe(
				302,
			);
			expect(socialRuleSpy).toHaveBeenCalledTimes(2);
			expect((await makeProxyRequest(socialOffAuth, socialOffIp)).status).toBe(
				429,
			);
			expect(socialRuleSpy).toHaveBeenCalledTimes(2);
		});

		it("enforces /sign-in/social rate limit before CAPTCHA onRequest and handles trailing-slash baseURL", async () => {
			const captchaIp = nextRateLimitIp();
			const { auth: captchaAuth } = await getTestInstance({
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [
					electron(),
					captcha({
						provider: "cloudflare-turnstile",
						secretKey: "test-turnstile-secret",
						endpoints: ["/sign-in/social"],
					}),
				],
			});

			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(
					async () =>
						new Response(JSON.stringify({ success: true }), { status: 200 }),
				);
			expect(
				(
					await makeProxyRequest(captchaAuth, captchaIp, {
						"x-captcha-response": "valid-turnstile-token",
					})
				).status,
			).toBe(302);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			expect(
				(
					await makeProxyRequest(captchaAuth, captchaIp, {
						"x-captcha-response": "valid-turnstile-token",
					})
				).status,
			).toBe(429);
			expect(fetchSpy).toHaveBeenCalledTimes(1);

			// Trailing-slash baseURL still resolves /sign-in/social rate limit
			const trailingIp = nextRateLimitIp();
			const { auth: trailingSlashAuth } = await getTestInstance({
				baseURL: "http://localhost:3000/custom/auth/",
				rateLimit: {
					enabled: true,
					customRules: {
						"/sign-in/social": { window: 60, max: 1 },
					},
				},
				socialProviders: {
					google: {
						clientId: "test-client",
						clientSecret: "test-secret",
					},
				},
				plugins: [electron()],
			});
			expect(
				(
					await makeProxyRequest(
						trailingSlashAuth,
						trailingIp,
						undefined,
						"http://localhost:3000/custom/auth",
					)
				).status,
			).toBe(302);
			expect(
				(
					await makeProxyRequest(
						trailingSlashAuth,
						trailingIp,
						undefined,
						"http://localhost:3000/custom/auth",
					)
				).status,
			).toBe(429);
		});
	});

	describe("direct request precedence and transfer cookie expiry", () => {
		it("prefers direct sign-in query parameters over a stale transfer cookie and clears the cookie", async () => {
			const { auth, testUser } = await getTestInstance({
				plugins: [electron()],
			});
			const ctx = await auth.$context;
			const staleChallenge = await generateCodeChallenge("stale-verifier");
			const directChallenge = await generateCodeChallenge("direct-verifier");

			const staleCookie = await signCookieValue(
				"better-auth.transfer_token",
				JSON.stringify({
					client_id: "electron",
					code_challenge: staleChallenge,
					state: "stale-state",
					expiresAt: Date.now() + 60_000,
				}),
				ctx.secret,
			);

			const res = await auth.handler(
				new Request(
					`http://localhost:3000/api/auth/sign-in/email?client_id=electron&state=direct-state&code_challenge=${encodeURIComponent(directChallenge)}`,
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							cookie: staleCookie,
						},
						body: JSON.stringify({
							email: testUser.email,
							password: testUser.password,
						}),
					},
				),
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.electron_authorization_code).toBeTypeOf("string");

			const [stored] = await ctx.adapter.findMany<{ value: string }>({
				model: "verification",
				where: [
					{
						field: "identifier",
						value: `electron:${body.electron_authorization_code}`,
					},
				],
			});
			expect(JSON.parse(stored!.value)).toMatchObject({
				codeChallenge: directChallenge,
				state: "direct-state",
			});

			const transferSetCookies = res.headers
				.getSetCookie()
				.filter((c) => c.startsWith("better-auth.transfer_token="));
			expect(transferSetCookies).toHaveLength(1);
			expect(transferSetCookies[0]).toMatch(/Max-Age=0/i);
		});

		it("ignores an expired transfer cookie and clears it without issuing a code", async () => {
			const { auth, testUser } = await getTestInstance({
				plugins: [electron()],
			});
			const ctx = await auth.$context;
			const expiredCookie = await signCookieValue(
				"better-auth.transfer_token",
				JSON.stringify({
					client_id: "electron",
					code_challenge: "expired-challenge",
					state: "expired-state",
					expiresAt: Date.now() - 1000,
				}),
				ctx.secret,
			);

			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						cookie: expiredCookie,
					},
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.electron_authorization_code).toBeUndefined();
			expect(
				res.headers
					.getSetCookie()
					.some(
						(c) =>
							c.startsWith("better-auth.transfer_token=") &&
							/Max-Age=0/i.test(c),
					),
			).toBe(true);
		});

		it("rejects a transfer cookie bound to a different userId", async () => {
			const { auth, testUser } = await getTestInstance({
				plugins: [electron()],
			});
			const ctx = await auth.$context;
			const boundCookie = await signCookieValue(
				"better-auth.transfer_token",
				JSON.stringify({
					client_id: "electron",
					code_challenge: "bound-challenge",
					state: "bound-state",
					userId: "different-user-id",
					expiresAt: Date.now() + 60_000,
				}),
				ctx.secret,
			);

			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						cookie: boundCookie,
					},
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.electron_authorization_code).toBeUndefined();
			expect(
				res.headers
					.getSetCookie()
					.some(
						(c) =>
							c.startsWith("better-auth.transfer_token=") &&
							/Max-Age=0/i.test(c),
					),
			).toBe(true);
		});

		it("preserves transfer cookie deadline under __Secure- cookies without extending it", async () => {
			const { auth, testUser } = await getTestInstance({
				baseURL: "https://app.example.com",
				advanced: {
					useSecureCookies: true,
				},
				plugins: [electron({ codeExpiresIn: 300 })],
			});
			const ctx = await auth.$context;
			const signInRes = await auth.handler(
				new Request("https://app.example.com/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
			const sessionCookieHeader = signInRes.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			const expiresAt = Date.now() + 40_000;
			const payload = JSON.stringify({
				client_id: "electron",
				code_challenge: "secure-challenge",
				state: "secure-state",
				expiresAt,
			});
			const secureTransferCookie = await signCookieValue(
				"__Secure-better-auth.transfer_token",
				payload,
				ctx.secret,
			);

			const res = await auth.handler(
				new Request("https://app.example.com/api/auth/change-password", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						cookie: [sessionCookieHeader, secureTransferCookie].join("; "),
					},
					body: JSON.stringify({
						currentPassword: testUser.password,
						newPassword: testUser.password,
						revokeOtherSessions: true,
					}),
				}),
			);
			expect(res.status).toBe(200);
			const refreshed = res.headers
				.getSetCookie()
				.find((c) => c.startsWith("__Secure-better-auth.transfer_token="));
			expect(refreshed).toBeDefined();
			const maxAgeMatch = refreshed!.match(/Max-Age=(\d+)/i);
			expect(maxAgeMatch).not.toBeNull();
			expect(Number(maxAgeMatch![1])).toBeLessThanOrEqual(40);
		});
	});

	describe("session age preservation and sensitiveSessionMiddleware", () => {
		it("preserves source session createdAt and caps expiresAt and cookie Max-Age on /electron/token", async () => {
			const { auth, testUser } = await getTestInstance({
				user: {
					deleteUser: {
						enabled: true,
					},
				},
				session: {
					expiresIn: 60 * 60 * 24 * 7, // 7 days
					freshAge: 60 * 5, // 5 minutes
				},
				plugins: [electron()],
			});
			const ctx = await auth.$context;
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});

			const oldCreatedAt = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago (> freshAge)
			const shortExpiresAt = new Date(Date.now() + 120 * 1000); // 2 minutes remaining (< 7 days)
			await ctx.adapter.update({
				model: "session",
				where: [{ field: "token", value: signInRes.token }],
				update: {
					createdAt: oldCreatedAt,
					expiresAt: shortExpiresAt,
				},
			});

			const verifier = base64Url.encode(randomBytes(32), { padding: false });
			const challenge = await generateCodeChallenge(verifier);
			const identifier = generateRandomString(24, "a-z", "A-Z", "0-9");
			await ctx.internalAdapter.createVerificationValue({
				identifier: `electron:${identifier}`,
				value: JSON.stringify({
					userId: signInRes.user.id,
					sourceSessionTokenHash: await hashSessionToken(signInRes.token),
					codeChallenge: challenge,
					state: "age-state",
				}),
				expiresAt: new Date(Date.now() + 60_000),
			});

			const tokenRes = await auth.handler(
				new Request("http://localhost:3000/api/auth/electron/token", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						token: identifier,
						state: "age-state",
						code_verifier: verifier,
					}),
				}),
			);
			expect(tokenRes.status).toBe(200);
			expect(tokenRes.headers.get("cache-control")).toContain("no-store");
			const tokenBody = await tokenRes.json();

			const transferred = await ctx.internalAdapter.findSession(
				tokenBody.token,
			);
			expect(transferred).not.toBeNull();
			expect(new Date(transferred!.session.createdAt).getTime()).toBe(
				oldCreatedAt.getTime(),
			);
			expect(
				new Date(transferred!.session.expiresAt).getTime(),
			).toBeLessThanOrEqual(shortExpiresAt.getTime());

			const parsedCookies = parseSetCookieHeader(
				tokenRes.headers.get("set-cookie") ?? "",
			);
			const sessionCookie = parsedCookies.get("better-auth.session_token");
			expect(sessionCookie?.["max-age"]).toBeDefined();
			expect(sessionCookie!["max-age"]!).toBeLessThanOrEqual(120);

			// Transferred session is older than freshAge so fresh-gated routes must reject it.
			const deleteRes = await auth.handler(
				new Request("http://localhost:3000/api/auth/delete-user", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						cookie: `better-auth.session_token=${sessionCookie!.value}`,
					},
					body: JSON.stringify({}),
				}),
			);
			expect(deleteRes.status).toBe(400);
			expect((await deleteRes.json()).code).toBe("SESSION_EXPIRED");
		});

		it("rejects revoked sessions with live cookie cache on /electron/transfer-user and sends no-store", async () => {
			const { auth, testUser } = await getTestInstance({
				session: {
					cookieCache: {
						enabled: true,
						maxAge: 300,
					},
				},
				plugins: [electron()],
			});
			const ctx = await auth.$context;
			const signInRes = await auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
			expect(signInRes.status).toBe(200);
			const signInBody = await signInRes.json();
			const cookieHeader = signInRes.headers
				.getSetCookie()
				.map((c) => c.split(";")[0])
				.join("; ");
			expect(cookieHeader).toContain("better-auth.session_data=");

			// Valid authoritative session succeeds and sets Cache-Control: no-store
			const okRes = await auth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/transfer-user?client_id=electron&state=st-ok&code_challenge=ch-ok",
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							cookie: cookieHeader,
						},
						body: JSON.stringify({}),
					},
				),
			);
			expect(okRes.status).toBe(200);
			expect(okRes.headers.get("cache-control")).toContain("no-store");

			// Revoke the exact session in DB while keeping the signed cookie cache intact
			await ctx.internalAdapter.deleteSession(signInBody.token);

			// Confirm cookie cache is still live on regular /get-session
			const cachedSessionRes = await auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					method: "GET",
					headers: { cookie: cookieHeader },
				}),
			);
			expect(cachedSessionRes.status).toBe(200);
			expect((await cachedSessionRes.json())?.session?.token).toBe(
				signInBody.token,
			);

			const revokedRes = await auth.handler(
				new Request(
					"http://localhost:3000/api/auth/electron/transfer-user?client_id=electron&state=st-revoked&code_challenge=ch-revoked",
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							cookie: cookieHeader,
						},
						body: JSON.stringify({}),
					},
				),
			);
			expect(revokedRes.status).toBe(401);
		});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc6265#section-5.3
	 */
	describe("in-memory session-only cookies, startup purge, and pathname matching", () => {
		it("keeps expires === null cookies in memory without writing to storage, and removes prior persistent cookies on disk", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const backing = new Map<string, unknown>();
			const setItemSpy = vi.fn((name: string, value: unknown) => {
				backing.set(name, value);
			});

			const { client, testUser } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: setItemSpy,
								},
							}),
						],
					},
				},
			);

			// Session-only cookies (rememberMe: false -> no Max-Age / Expires)
			const sessionOnlyRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: false,
			});
			expect(sessionOnlyRes.error).toBeNull();
			expect(client.getCookie()).toContain("better-auth.session_token=");
			expect(client.getCookie()).toContain("better-auth.dont_remember=");
			expect(setItemSpy).not.toHaveBeenCalled();
			expect(backing.has("better-auth.cookie")).toBe(false);

			// Persistent sign-in writes to encrypted storage
			const persistentRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: true,
			});
			expect(persistentRes.error).toBeNull();
			expect(backing.has("better-auth.cookie")).toBe(true);

			// Subsequent rememberMe: false sign-in removes prior persistent session_token from disk
			const sessionOnlyRes2 = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: false,
			});
			expect(sessionOnlyRes2.error).toBeNull();
			expect(client.getCookie()).toContain("better-auth.session_token=");
			const raw = backing.get("better-auth.cookie") as string;
			const decrypted = mockElectron.safeStorage.decryptString(
				Buffer.from(base64.decode(raw)),
			);
			expect(JSON.parse(decrypted)).toEqual({});
		});

		it("purges previously persisted expires: null entries on startup (immediate and deferred) and legacy local_cache", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const future = new Date(Date.now() + 3600_000).toISOString();
			const seedEncrypted = (obj: Record<string, unknown>) =>
				base64.encode(
					mockElectron.safeStorage.encryptString(JSON.stringify(obj)),
				);

			// Case 1: immediate purge when encryption is already available
			const immediateBacking = new Map<string, unknown>([
				[
					"better-auth.cookie",
					seedEncrypted({
						"better-auth.session_token": {
							value: "leaked-session",
							expires: null,
						},
						"better-auth.persistent": { value: "keep-me", expires: future },
					}),
				],
				["better-auth.local_cache", seedEncrypted({ user: { id: "u1" } })],
			]);

			const { client: client1 } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => immediateBacking.get(name) ?? null,
									setItem: (name, value) => {
										immediateBacking.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			expect(client1.getCookie()).toBe("better-auth.persistent=keep-me");
			expect(immediateBacking.get("better-auth.local_cache")).toBeNull();
			const rewritten1 = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(immediateBacking.get("better-auth.cookie") as string),
					),
				),
			);
			expect(rewritten1).toEqual({
				"better-auth.persistent": { value: "keep-me", expires: future },
			});

			// /get-session must never write to local_cache
			await client1.getSession();
			expect(immediateBacking.get("better-auth.local_cache")).toBeNull();

			// Case 2: deferred purge when encryption becomes available after app.whenReady()
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
			mockElectron.__deferReady();
			const deferredBacking = new Map<string, unknown>([
				[
					"better-auth.cookie",
					seedEncrypted({
						"better-auth.session_token": {
							value: "deferred-leaked",
							expires: null,
						},
						"better-auth.persistent": { value: "still-here", expires: future },
					}),
				],
			]);

			const { client: client2 } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => deferredBacking.get(name) ?? null,
									setItem: (name, value) => {
										deferredBacking.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
			mockElectron.__resolveReady();
			await Promise.resolve();
			await Promise.resolve();

			// Verify the deferred app.whenReady() callback rewrote storage BEFORE any getCookie() call.
			const rewritten2 = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(deferredBacking.get("better-auth.cookie") as string),
					),
				),
			);
			expect(rewritten2).toEqual({
				"better-auth.persistent": { value: "still-here", expires: future },
			});
			expect(client2.getCookie()).toBe("better-auth.persistent=still-here");
		});

		it("preserves and migrates fallback persistent cookies when encryption becomes available", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const backing = new Map<string, unknown>();
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
			mockElectron.__deferReady();

			const { client, testUser } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: (name, value) => {
										backing.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			// Sign in persistently while encryption is unavailable
			const signInRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: true,
			});
			expect(signInRes.error).toBeNull();
			const preReadyCookie = client.getCookie();
			expect(preReadyCookie).toContain("better-auth.session_token=");
			expect(backing.has("better-auth.cookie")).toBe(false);

			// Once encryption becomes available, the fallback cookie must survive and migrate to disk
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
			mockElectron.__resolveReady();
			await Promise.resolve();
			await Promise.resolve();

			expect(client.getCookie()).toBe(preReadyCookie);
			expect(backing.has("better-auth.cookie")).toBe(true);
			const persisted = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(backing.get("better-auth.cookie") as string),
					),
				),
			);
			expect(persisted["better-auth.session_token"]?.value).toBeTypeOf(
				"string",
			);
		});

		it("evicts prior persistent cookie from disk when replaced by rememberMe: false before encryption is ready", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const future = new Date(Date.now() + 3600_000).toISOString();
			const seedEncrypted = base64.encode(
				mockElectron.safeStorage.encryptString(
					JSON.stringify({
						"better-auth.session_token": {
							value: "old-persistent-token",
							expires: future,
						},
					}),
				),
			);
			const backing = new Map<string, unknown>([
				["better-auth.cookie", seedEncrypted],
			]);
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
			mockElectron.__deferReady();

			const { client, testUser } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: (name, value) => {
										backing.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			// Sign in with rememberMe: false before encryption becomes available
			const signInRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: false,
			});
			expect(signInRes.error).toBeNull();
			expect(client.getCookie()).not.toContain("old-persistent-token");

			// Once encryption becomes available, the old persistent session_token must be evicted from disk
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
			mockElectron.__resolveReady();
			await Promise.resolve();
			await Promise.resolve();

			const persisted = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(backing.get("better-auth.cookie") as string),
					),
				),
			);
			expect(persisted["better-auth.session_token"]).toBeUndefined();

			// Signing in persistently afterward must not be deleted by stale eviction markers
			const persistentRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: true,
			});
			expect(persistentRes.error).toBeNull();
			expect(client.getCookie()).toContain("better-auth.session_token=");
			const persistedAfter = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(backing.get("better-auth.cookie") as string),
					),
				),
			);
			expect(persistedAfter["better-auth.session_token"]?.value).toBeTypeOf(
				"string",
			);
		});

		it("clears pre-ready eviction markers when disk was empty so a later persistent sign-in survives", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const backing = new Map<string, unknown>();
			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
			mockElectron.__deferReady();

			const { client, testUser } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: (name, value) => {
										backing.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			// Sign in with rememberMe: false before encryption is ready (disk is empty)
			const sessionRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: false,
			});
			expect(sessionRes.error).toBeNull();

			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
			mockElectron.__resolveReady();
			await Promise.resolve();
			await Promise.resolve();

			// Subsequent persistent sign-in must survive reads and stay persisted on disk
			const persistentRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: true,
			});
			expect(persistentRes.error).toBeNull();
			const persistedCookie = client.getCookie();
			expect(persistedCookie).toContain("better-auth.session_token=");
			// Second read must still return the persisted cookie (not delete it)
			expect(client.getCookie()).toBe(persistedCookie);
			const persisted = JSON.parse(
				mockElectron.safeStorage.decryptString(
					Buffer.from(
						base64.decode(backing.get("better-auth.cookie") as string),
					),
				),
			);
			expect(persisted["better-auth.session_token"]?.value).toBeTypeOf(
				"string",
			);
		});

		it("creates electronClient outside the main process without throwing when safeStorage is unavailable", ({
			setProcessType,
		}) => {
			setProcessType("renderer");
			const originalSafeStorage = mockElectron.safeStorage;
			(mockElectron as any).safeStorage = undefined;
			(mockElectron.default as any).safeStorage = undefined;
			try {
				expect(() =>
					electronClient({
						signInURL: "http://localhost:3000/sign-in",
						protocol: "com.example.app",
						storage: {
							getItem: () => null,
							setItem: () => {},
						},
					}),
				).not.toThrow();
			} finally {
				mockElectron.safeStorage = originalSafeStorage;
				mockElectron.default.safeStorage = originalSafeStorage;
			}
		});

		it("clears previously persisted cookies on sign-out even before encryption is available", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			const future = new Date(Date.now() + 3600_000).toISOString();
			const seedEncrypted = base64.encode(
				mockElectron.safeStorage.encryptString(
					JSON.stringify({
						"better-auth.session_token": {
							value: "persisted-before-ready",
							expires: future,
						},
					}),
				),
			);
			const backing = new Map<string, unknown>([
				["better-auth.cookie", seedEncrypted],
			]);

			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
			mockElectron.__deferReady();
			const { client } = await getTestInstance(
				{
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: (name, value) => {
										backing.set(name, value);
									},
								},
							}),
						],
					},
				},
			);

			await client.signOut();
			expect(backing.get("better-auth.cookie")).toBeNull();

			mockElectron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
			mockElectron.__resolveReady();
			await Promise.resolve();
			expect(client.getCookie()).toBe("");
		});

		it("deletes cookies on Max-Age=0 and past Expires instead of storing expires: null", () => {
			const future = new Date(Date.now() + 3600_000).toISOString();
			const prev = JSON.stringify({
				"better-auth.session_token": { value: "tok", expires: future },
				"better-auth.other": { value: "val", expires: null },
			});

			const afterMaxAge0 = JSON.parse(
				getSetCookie(
					"better-auth.session_token=; Max-Age=0; Path=/; HttpOnly",
					prev,
				),
			);
			expect(afterMaxAge0).toEqual({
				"better-auth.other": { value: "val", expires: null },
			});

			const afterPastExpires = JSON.parse(
				getSetCookie(
					"better-auth.other=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
					JSON.stringify(afterMaxAge0),
				),
			);
			expect(afterPastExpires).toEqual({});
		});

		it("matches /sign-out on parsed URL.pathname and keeps optimistic sign-out behavior", async ({
			setProcessType,
		}) => {
			setProcessType("browser");
			expect(
				isAuthEndpointPath(
					"http://localhost:3000/api/auth/sign-in/email?callbackURL=https://app.test/sign-out",
					"http://localhost:3000/api/auth",
					"/sign-out",
				),
			).toBe(false);
			expect(
				isAuthEndpointPath(
					"https://evil.example/api/auth/sign-out",
					"http://localhost:3000/api/auth",
					"/sign-out",
				),
			).toBe(false);
			expect(
				isAuthEndpointPath(
					"//evil.example/custom/auth/sign-out",
					"http://localhost:3000/custom/auth",
					"/sign-out",
				),
			).toBe(false);
			expect(
				isAuthEndpointPath(
					"http://localhost:3000/admin/sign-out",
					"http://localhost:3000",
					"/sign-out",
				),
			).toBe(false);
			expect(
				isAuthEndpointPath(
					"/sign-out?foo=bar",
					"http://localhost:3000/custom/auth",
					"/sign-out",
				),
			).toBe(true);
			expect(
				isAuthEndpointPath(
					"http://localhost:3000/custom/auth/sign-out/?foo=bar",
					"http://localhost:3000/custom/auth",
					"/sign-out",
				),
			).toBe(true);

			const backing = new Map<string, unknown>();
			let observedSignOutCookie: string | null = null;
			let cookieDuringSignOutRequest: string | null = null;

			const { auth, client, testUser } = await getTestInstance(
				{
					basePath: "/custom/auth",
					plugins: [electron()],
					trustedOrigins: ["com.example.app:/"],
					hooks: {
						before: createAuthMiddleware(async (ctx) => {
							if (ctx.path === "/sign-out") {
								observedSignOutCookie =
									(ctx.headers ?? ctx.request?.headers)?.get("cookie") ?? null;
								cookieDuringSignOutRequest = client.getCookie();
							}
						}),
					},
				},
				{
					clientOptions: {
						plugins: [
							electronClient({
								signInURL: "http://localhost:3000/sign-in",
								protocol: "com.example.app",
								storage: {
									getItem: (name) => backing.get(name) ?? null,
									setItem: (name, value) => {
										backing.set(name, value);
									},
								},
							}),
						],
					},
				},
			);
			expect(auth).toBeDefined();

			// Seed session cookie via real sign-in
			const signInRes = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				rememberMe: true,
			});
			expect(signInRes.error).toBeNull();
			const liveCookie = client.getCookie();
			expect(liveCookie).toContain("better-auth.session_token=");

			// A request whose query string contains "/sign-out" must NOT clear the session
			await client.$fetch(
				"/get-session?callbackURL=https://app.test/sign-out",
				{ method: "GET" },
			);
			expect(client.getCookie()).toBe(liveCookie);

			// Actual /sign-out with query params sends the session cookie AND clears optimistically before response
			await client.$fetch("/sign-out?redirect=false", {
				method: "POST",
				body: {},
			});
			expect(observedSignOutCookie).toBe(liveCookie);
			expect(cookieDuringSignOutRequest).toBe("");
			expect(client.getCookie()).toBe("");
		});
	});
});
