import { logger } from "@better-auth/core/env";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { magicLinkClient } from "better-auth/client/plugins";
import { magicLink, oAuthProxy } from "better-auth/plugins";
import { getTestInstance } from "better-auth/test";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	test,
	vi,
} from "vitest";
import { getAuthStateVerificationIdentifier } from "../../better-auth/src/state";
import { expo } from "../src";
import { expoClient, normalizeCookieName, storageAdapter } from "../src/client";
import * as clientStorage from "../src/client-storage";

vi.mock("expo-web-browser", async () => {
	return {
		openAuthSessionAsync: vi.fn(async (...args) => {
			fn(...args);
			return {
				type: "success",
				url: "better-auth://?cookie=better-auth.session_token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IjYxMzQwZj",
			};
		}),
	};
});

vi.mock("react-native", async () => {
	return {
		AppState: {
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		},
		Platform: {
			OS: "android",
		},
	};
});

vi.mock("expo-constants", async () => {
	return {
		default: {
			platform: {
				scheme: "better-auth",
			},
		},
	};
});

vi.mock("expo-linking", async () => {
	return {
		createURL: vi.fn((url) => `better-auth://${url}`),
	};
});

const fn = vi.fn();

it("should preserve the public storage exports", () => {
	expect(storageAdapter).toBe(clientStorage.storageAdapter);
	expect(normalizeCookieName).toBe(clientStorage.normalizeCookieName);
});

describe("expo", async () => {
	const storage = new Map<string, string>();

	const { auth, client, testUser } = await getTestInstance(
		{
			emailAndPassword: {
				enabled: true,
			},
			socialProviders: {
				google: {
					clientId: "test",
					clientSecret: "test",
				},
			},
			plugins: [expo(), oAuthProxy()],
			trustedOrigins: ["better-auth://"],
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
				],
			},
		},
	);

	beforeAll(async () => {
		vi.useFakeTimers();
	});
	afterAll(() => {
		vi.useRealTimers();
	});

	it("should store cookie with expires date", async () => {
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		const storedCookie = storage.get("better-auth_cookie");
		expect(storedCookie).toBeDefined();
		const parsedCookie = JSON.parse(storedCookie || "");
		expect(parsedCookie["better-auth.session_token"]).toMatchObject({
			value: expect.stringMatching(/.+/),
			expires: expect.any(String),
		});
	});

	it("should send cookie and get session", async () => {
		const signIn = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(signIn.error).toBeNull();

		const { data } = await client.getSession();
		expect(data).toMatchObject({
			session: expect.any(Object),
			user: expect.any(Object),
		});
	});

	it("should use the scheme to open the browser", async () => {
		const { data: res } = await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});
		const stateId = res?.url?.split("state=")[1]!.split("&")[0];
		const ctx = await auth.$context;
		if (!stateId) {
			throw new Error("State ID not found");
		}
		const state = await ctx.internalAdapter.findVerificationValue(
			getAuthStateVerificationIdentifier(stateId),
		);
		const callbackURL = JSON.parse(state?.value || "{}").callbackURL;
		expect(callbackURL).toBe("better-auth:///dashboard");
		expect(res).toMatchObject({
			url: expect.stringContaining("accounts.google"),
		});
		expect(fn).toHaveBeenCalledWith(
			expect.stringContaining("accounts.google"),
			"better-auth:///dashboard",
			undefined,
		);
	});

	it("should pass webBrowserOptions to openAuthSessionAsync", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [expo()],
				trustedOrigins: ["better-auth://"],
				socialProviders: {
					google: {
						clientId: "GOOGLE_CLIENT_ID",
						clientSecret: "GOOGLE_CLIENT_SECRET",
					},
				},
			},
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem: (key) => storage.get(key) || null,
								setItem: async (key, value) => storage.set(key, value),
								getItemAsync: async (key) => storage.get(key) || null,
								setItemAsync: async (key, value) => {
									storage.set(key, value);
								},
							},
							webBrowserOptions: {
								preferEphemeralSession: true,
							},
						}),
					],
				},
			},
		);
		await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});
		expect(fn).toHaveBeenCalledWith(
			expect.stringContaining("accounts.google"),
			"better-auth:///dashboard",
			{
				preferEphemeralSession: true,
			},
		);
	});

	it("should get cookies", async () => {
		const c = await client.getCookie();
		expect(c).includes("better-auth.session_token");
	});

	it("should remove expired cookies from store when Max-Age=0", async () => {
		const { getSetCookie } = await import("../src/client");
		const prevCookie = JSON.stringify({
			"better-auth.session_token": { value: "abc123", expires: null },
			"better-auth.session_data": { value: "xyz789", expires: null },
		});
		// Server sends Max-Age=0 to delete the cookies
		const header =
			"better-auth.session_token=; Max-Age=0, better-auth.session_data=; Max-Age=0";
		const result = JSON.parse(getSetCookie(header, prevCookie));
		expect(result["better-auth.session_token"]).toBeUndefined();
		expect(result["better-auth.session_data"]).toBeUndefined();
	});

	it("should remove cookies with past Expires from store", async () => {
		const { getSetCookie } = await import("../src/client");
		const prevCookie = JSON.stringify({
			"better-auth.session_token": { value: "abc123", expires: null },
		});
		const pastDate = new Date(Date.now() - 1000).toUTCString();
		const header = `better-auth.session_token=; Expires=${pastDate}`;
		const result = JSON.parse(getSetCookie(header, prevCookie));
		expect(result["better-auth.session_token"]).toBeUndefined();
	});

	it("should correctly parse multiple Set-Cookie headers with Expires commas", async () => {
		const header =
			"better-auth.session_token=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/, better-auth.session_data=xyz; Expires=Thu, 22 Oct 2015 07:28:00 GMT; Path=/";
		const map = (await import("../src/client")).parseSetCookieHeader(header);
		expect(map.get("better-auth.session_token")?.value).toBe("abc");
		expect(map.get("better-auth.session_data")?.value).toBe("xyz");
	});

	it("should skip cookies with empty names", async () => {
		const { parseSetCookieHeader, getSetCookie } = await import(
			"../src/client"
		);

		// Simulate malformed cookie header starting with semicolon
		const malformedHeader = "; abc.state=xyz; Path=/";
		const parsed = parseSetCookieHeader(malformedHeader);
		expect(parsed.has("")).toBe(false);

		// Test with proper cookie format containing empty-name pattern
		const header2 = "=empty-value; Path=/, valid-cookie=value; Path=/";
		const parsed2 = parseSetCookieHeader(header2);
		expect(parsed2.has("")).toBe(false);
		expect(parsed2.get("valid-cookie")?.value).toBe("value");

		// Test that existing session cookies are preserved when malformed cookies arrive
		const prevCookie = JSON.stringify({
			"abc.session_token": {
				value: "valid-token",
				expires: new Date(Date.now() + 1000 * 60 * 60).toISOString(),
			},
		});
		const result = getSetCookie(malformedHeader, prevCookie);
		const resultParsed = JSON.parse(result);
		expect(resultParsed["abc.session_token"]).toBeDefined();
		expect(resultParsed["abc.session_token"].value).toBe("valid-token");
	});

	it("should not trigger infinite refetch with non-better-auth cookies", async () => {
		const { hasBetterAuthCookies } = await import("../src/client");

		const betterAuthOnlyHeader = "better-auth.session_token=abc; Path=/";
		expect(hasBetterAuthCookies(betterAuthOnlyHeader, "better-auth")).toBe(
			true,
		);

		const sessionDataHeader = "better-auth.session_data=xyz; Path=/";
		expect(hasBetterAuthCookies(sessionDataHeader, "better-auth")).toBe(true);

		const secureBetterAuthHeader =
			"__Secure-better-auth.session_token=abc; Path=/";
		expect(hasBetterAuthCookies(secureBetterAuthHeader, "better-auth")).toBe(
			true,
		);

		const secureSessionDataHeader =
			"__Secure-better-auth.session_data=xyz; Path=/";
		expect(hasBetterAuthCookies(secureSessionDataHeader, "better-auth")).toBe(
			true,
		);

		const nonBetterAuthHeader = "__cf_bm=abc123; Path=/; HttpOnly; Secure";
		expect(hasBetterAuthCookies(nonBetterAuthHeader, "better-auth")).toBe(
			false,
		);

		const mixedHeader =
			"__cf_bm=abc123; Path=/; HttpOnly; Secure, better-auth.session_token=xyz; Path=/";
		expect(hasBetterAuthCookies(mixedHeader, "better-auth")).toBe(true);

		const customPrefixHeader = "my-app.session_token=abc; Path=/";
		expect(hasBetterAuthCookies(customPrefixHeader, "my-app")).toBe(true);
		expect(hasBetterAuthCookies(customPrefixHeader, "better-auth")).toBe(false);

		const customPrefixDataHeader = "my-app.session_data=abc; Path=/";
		expect(hasBetterAuthCookies(customPrefixDataHeader, "my-app")).toBe(true);

		const emptyPrefixHeader = "session_token=abc; Path=/";
		expect(hasBetterAuthCookies(emptyPrefixHeader, "")).toBe(true);

		const customFullNameHeader = "my_custom_session_token=abc; Path=/";
		expect(hasBetterAuthCookies(customFullNameHeader, "")).toBe(true);

		const customFullDataHeader = "my_custom_session_data=xyz; Path=/";
		expect(hasBetterAuthCookies(customFullDataHeader, "")).toBe(true);

		const multipleNonBetterAuthHeader =
			"__cf_bm=abc123; Path=/, _ga=GA1.2.123456789.1234567890; Path=/";
		expect(
			hasBetterAuthCookies(multipleNonBetterAuthHeader, "better-auth"),
		).toBe(false);

		// Non-session better-auth cookies should still be detected (e.g., passkey cookies)
		const nonSessionBetterAuthHeader = "better-auth.other_cookie=abc; Path=/";
		expect(
			hasBetterAuthCookies(nonSessionBetterAuthHeader, "better-auth"),
		).toBe(true);

		// Passkey cookie should be detected
		const passkeyHeader = "better-auth-passkey=xyz; Path=/";
		expect(hasBetterAuthCookies(passkeyHeader, "better-auth")).toBe(true);

		// Secure passkey cookie should be detected
		const securePasskeyHeader = "__Secure-better-auth-passkey=xyz; Path=/";
		expect(hasBetterAuthCookies(securePasskeyHeader, "better-auth")).toBe(true);

		// Custom passkey cookie name should be detected
		const customPasskeyHeader = "better-auth-custom-challenge=xyz; Path=/";
		expect(hasBetterAuthCookies(customPasskeyHeader, "better-auth")).toBe(true);
	});

	it("should preserve unchanged client store session properties on signout", async () => {
		const before = client.$store.atoms.session!.get();
		await client.signOut();
		const after = client.$store.atoms.session!.get();

		expect(after).toMatchObject({
			...before,
			data: null,
			error: null,
			isPending: false,
		});
	});

	it("should modify origin header to expo origin if origin is not set", async () => {
		let originalOrigin = null;
		let origin = null;
		const storage = new Map<string, string>();
		const { client, testUser } = await getTestInstance(
			{
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						origin = ctx.request?.headers.get("origin");
					}),
				},
				plugins: [
					{
						id: "test",
						async onRequest(request, ctx) {
							const origin = request.headers.get("origin");
							originalOrigin = origin;
						},
					},
					expo(),
				],
			},
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem: (key) => storage.get(key) || null,
								setItem: async (key, value) => storage.set(key, value),
								getItemAsync: async (key) => storage.get(key) || null,
								setItemAsync: async (key, value) => {
									storage.set(key, value);
								},
							},
						}),
					],
				},
			},
		);
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			callbackURL: "http://localhost:3000/callback",
		});
		expect(origin).toBe("better-auth://");
		expect(originalOrigin).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8404
	 * @see https://github.com/better-auth/better-auth/issues/7014
	 */
	describe("origin override regression", () => {
		it("should preserve the incoming request instance when headers are mutable", async () => {
			let originalRequest: Request | undefined;
			let currentRequest: Request | undefined;
			const storage = new Map<string, string>();
			const { client, testUser } = await getTestInstance(
				{
					hooks: {
						before: createAuthMiddleware(async (ctx) => {
							currentRequest = ctx.request;
						}),
					},
					plugins: [
						{
							id: "test",
							async onRequest(request) {
								originalRequest = request;
							},
						},
						expo(),
					],
				},
				{
					clientOptions: {
						plugins: [
							expoClient({
								storage: {
									getItem: (key) => storage.get(key) || null,
									setItem: async (key, value) => storage.set(key, value),
									getItemAsync: async (key) => storage.get(key) || null,
									setItemAsync: async (key, value) => {
										storage.set(key, value);
									},
								},
							}),
						],
					},
				},
			);
			await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				callbackURL: "http://localhost:3000/callback",
			});
			expect(currentRequest).toBe(originalRequest);
		});

		it("should clone the request when origin header mutation fails", async () => {
			let origin = null;
			let originalRequest: Request | undefined;
			let currentRequest: Request | undefined;
			const storage = new Map<string, string>();
			const { client, testUser } = await getTestInstance(
				{
					hooks: {
						before: createAuthMiddleware(async (ctx) => {
							currentRequest = ctx.request;
							origin = ctx.request?.headers.get("origin");
						}),
					},
					plugins: [
						{
							id: "test",
							async onRequest(request) {
								originalRequest = request;
								Object.defineProperty(request.headers, "set", {
									configurable: true,
									value: () => {
										throw new Error("immutable headers");
									},
								});
							},
						},
						expo(),
					],
				},
				{
					clientOptions: {
						plugins: [
							expoClient({
								storage: {
									getItem: (key) => storage.get(key) || null,
									setItem: async (key, value) => storage.set(key, value),
									getItemAsync: async (key) => storage.get(key) || null,
									setItemAsync: async (key, value) => {
										storage.set(key, value);
									},
								},
							}),
						],
					},
				},
			);
			await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				callbackURL: "http://localhost:3000/callback",
			});
			expect(origin).toBe("better-auth://");
			expect(currentRequest).toBeDefined();
			expect(currentRequest).not.toBe(originalRequest);
		});
	});

	it("should not modify origin header if origin is set", async () => {
		const originalOrigin = "test.com";
		let origin = null;
		const { client, testUser } = await getTestInstance({
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					origin = ctx.request?.headers.get("origin");
				}),
			},
			plugins: [expo()],
		});
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
				callbackURL: "http://localhost:3000/callback",
			},
			{
				headers: {
					origin: originalOrigin,
				},
			},
		);
		expect(origin).toBe(originalOrigin);
	});

	it("should not modify origin header if disableOriginOverride is set", async () => {
		let origin = null;
		const { client, testUser } = await getTestInstance({
			plugins: [
				expo({
					disableOriginOverride: true,
				}),
			],
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					origin = ctx.request?.headers.get("origin");
				}),
			},
		});
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			callbackURL: "http://localhost:3000/callback",
		});
		expect(origin).toBe(null);
	});

	it("should not send cookie or expo-origin headers for ID token requests", async () => {
		let cookieHeader: string | null | undefined;
		let expoOriginHeader: string | null | undefined;
		let originHeader: string | null | undefined;
		const storage = new Map<string, string>();

		// Pre-populate storage with a cookie to verify it's NOT sent
		storage.set(
			"better-auth_cookie",
			JSON.stringify({
				"better-auth.session_token": {
					value: "existing-token",
					expires: new Date(Date.now() + 1000 * 60 * 60).toISOString(),
				},
			}),
		);

		const { client } = await getTestInstance(
			{
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						cookieHeader = ctx.request?.headers.get("cookie");
						expoOriginHeader = ctx.request?.headers.get("expo-origin");
						originHeader = ctx.request?.headers.get("origin");
					}),
				},
				socialProviders: {
					google: {
						clientId: "test",
						clientSecret: "test",
					},
				},
				plugins: [expo()],
			},
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem: (key) => storage.get(key) || null,
								setItem: async (key, value) => storage.set(key, value),
								getItemAsync: async (key) => storage.get(key) || null,
								setItemAsync: async (key, value) => {
									storage.set(key, value);
								},
							},
						}),
					],
				},
			},
		);

		// ID token request - should NOT have cookie or expo-origin headers
		await client.signIn.social({
			provider: "google",
			idToken: {
				token: "fake-id-token",
			},
		});

		expect(cookieHeader).toBeNull();
		expect(expoOriginHeader).toBeNull();
		expect(originHeader).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9900
	 */
	it("should send cookie and expo-origin for link-social ID token requests", async () => {
		let cookieHeader: string | null | undefined = null;
		let expoOriginHeader: string | null | undefined = null;
		const storage = new Map<string, string>();

		storage.set(
			"better-auth_cookie",
			JSON.stringify({
				"better-auth.session_token": {
					value: "existing-token",
					expires: new Date(Date.now() + 1000 * 60 * 60).toISOString(),
				},
			}),
		);

		const { client } = await getTestInstance(
			{
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						cookieHeader = ctx.request?.headers.get("cookie");
						expoOriginHeader = ctx.request?.headers.get("expo-origin");
					}),
				},
				socialProviders: {
					google: {
						clientId: "test",
						clientSecret: "test",
					},
				},
				plugins: [expo()],
			},
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem: (key) => storage.get(key) || null,
								setItem: async (key, value) => storage.set(key, value),
								getItemAsync: async (key) => storage.get(key) || null,
								setItemAsync: async (key, value) => {
									storage.set(key, value);
								},
							},
						}),
					],
				},
			},
		);

		await client.linkSocial({
			provider: "google",
			idToken: {
				token: "fake-id-token",
			},
		});

		expect(cookieHeader).toContain("better-auth.session_token=existing-token");
		expect(expoOriginHeader).toBe("better-auth://");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9900
	 */
	it.each([
		{
			trust: "trusted",
			trustedOrigins: ["better-auth://"],
			expectedError: null,
			expectedData: expect.objectContaining({ status: true, redirect: false }),
			expectedAccounts: [
				expect.objectContaining({
					providerId: "google",
					accountId: "google-user",
				}),
			],
		},
		{
			trust: "untrusted",
			trustedOrigins: [],
			expectedError: expect.objectContaining({
				status: 403,
				code: "INVALID_ORIGIN",
			}),
			expectedData: null,
			expectedAccounts: [],
		},
	])(
		"should enforce origin validation for link-social ID token requests with $trust origins",
		async ({
			trustedOrigins,
			expectedError,
			expectedData,
			expectedAccounts,
		}) => {
			const storage = new Map<string, string>();
			const profile = {
				sub: "google-user",
				name: "Expo User",
				email: "expo-linking@example.com",
				email_verified: true,
				aud: "test",
				azp: "test",
				iss: "https://accounts.google.com",
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 3600,
				given_name: "Expo",
				family_name: "User",
				picture: "https://example.com/avatar.png",
			};
			const { client, testUser } = await getTestInstance(
				{
					plugins: [expo()],
					trustedOrigins,
					advanced: {
						disableOriginCheck: false,
						disableCSRFCheck: false,
					},
					socialProviders: {
						google: {
							clientId: "test",
							clientSecret: "test",
							verifyIdToken: async (token) => token === "valid-id-token",
							getUserInfo: async () => ({
								user: {
									name: profile.name,
									email: profile.email,
									emailVerified: profile.email_verified,
								},
								data: profile,
							}),
						},
					},
				},
				{
					testUser: { email: profile.email },
					clientOptions: {
						plugins: [
							expoClient({
								storage: {
									getItem: (key) => storage.get(key) ?? null,
									setItem: (key, value) => {
										storage.set(key, value);
									},
									getItemAsync: async (key) => storage.get(key) ?? null,
									setItemAsync: async (key, value) => {
										storage.set(key, value);
									},
								},
							}),
						],
					},
				},
			);

			const signIn = await client.signIn.email(
				{ email: testUser.email, password: testUser.password },
				{ headers: { origin: "http://localhost:3000" } },
			);
			expect(signIn.error).toBeNull();

			const linked = await client.linkSocial({
				provider: "google",
				idToken: { token: "valid-id-token" },
			});
			expect(linked.error).toEqual(expectedError);
			expect(linked.data).toEqual(expectedData);

			const accounts = await client.listAccounts();
			expect(accounts.error).toBeNull();
			expect(
				accounts.data?.filter((account) => account.providerId === "google"),
			).toEqual(expectedAccounts);
		},
	);

	it("should preserve existing cookies on link-social", async () => {
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		const testCookie = "better-auth.test-key";
		const testCookieValue = "abc";

		const storedCookieBefore = storage.get("better-auth_cookie");
		expect(storedCookieBefore).toBeDefined();
		const parsedCookieBefore = JSON.parse(storedCookieBefore || "");
		expect(parsedCookieBefore[testCookie]).toBeUndefined();

		const expoWebBrowser = await import("expo-web-browser");
		vi.mocked(expoWebBrowser.openAuthSessionAsync).mockResolvedValueOnce({
			type: "success",
			url: `better-auth://?cookie=${testCookie}=${testCookieValue}`,
		});

		await client.linkSocial({ provider: "google" });

		const storedCookieAfter = storage.get("better-auth_cookie");
		expect(storedCookieAfter).toBeDefined();
		const parsedCookieAfter = JSON.parse(storedCookieAfter || "");
		expect(parsedCookieAfter[testCookie]?.value).toBe(testCookieValue);
		Object.keys(parsedCookieBefore).forEach((key) => {
			expect(
				parsedCookieAfter[key]?.value,
				`cookie "${key}" value is preserved`,
			).toBe(parsedCookieBefore[key]?.value);
		});
	});

	it("should not corrupt cookies when redirect URL has no cookie param", async () => {
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});

		const storedCookieBefore = storage.get("better-auth_cookie");
		expect(storedCookieBefore).toBeDefined();
		const parsedCookieBefore = JSON.parse(storedCookieBefore || "");
		expect(parsedCookieBefore["better-auth.session_token"]).toBeDefined();

		const expoWebBrowser = await import("expo-web-browser");

		vi.mocked(expoWebBrowser.openAuthSessionAsync).mockResolvedValueOnce({
			type: "success",
			url: "better-auth:///dashboard", // No cookie param
		});

		await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});

		// Cookies should be preserved, not corrupted with "null" key
		const storedCookieAfter = storage.get("better-auth_cookie");
		expect(storedCookieAfter).toBeDefined();
		const parsedCookieAfter = JSON.parse(storedCookieAfter || "");

		// Should NOT have "null" as a cookie key
		expect(parsedCookieAfter["null"]).toBeUndefined();

		// Original session_token should still exist
		expect(parsedCookieAfter["better-auth.session_token"]).toBeDefined();
		expect(parsedCookieAfter["better-auth.session_token"]?.value).toBe(
			parsedCookieBefore["better-auth.session_token"]?.value,
		);
	});

	it("should NOT include oauthState param in proxy URL when using database strategy", async () => {
		await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});

		expect(fn).toHaveBeenCalled();
		const [url] = fn.mock.calls.at(-1)!;
		const proxyUrl = new URL(String(url));

		expect(proxyUrl.pathname).toContain("expo-authorization-proxy");
		expect(proxyUrl.searchParams.has("authorizationURL")).toBe(true);
		expect(proxyUrl.searchParams.has("oauthState")).toBe(false);
	});
});

describe("expo with cookieCache", async () => {
	const storage = new Map<string, string>();

	const { client, testUser } = await getTestInstance(
		{
			session: {
				expiresIn: 5,
				cookieCache: {
					enabled: true,
					maxAge: 1,
				},
			},
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
				],
			},
		},
	);
	beforeAll(async () => {
		vi.useFakeTimers();
	});
	afterAll(() => {
		vi.useRealTimers();
	});

	it("should store cookie with expires date", async () => {
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		const storedCookie = storage.get("better-auth_cookie");
		expect(storedCookie).toBeDefined();
		const parsedCookie = JSON.parse(storedCookie || "");
		expect(parsedCookie["better-auth.session_token"]).toMatchObject({
			value: expect.stringMatching(/.+/),
			expires: expect.any(String),
		});
		expect(parsedCookie["better-auth.session_data"]).toMatchObject({
			value: expect.stringMatching(/.+/),
			expires: expect.any(String),
		});
	});
	it("should refresh session_data when it expired without erasing session_token", async () => {
		vi.advanceTimersByTime(1000);
		const { data } = await client.getSession();
		expect(data).toMatchObject({
			session: expect.any(Object),
			user: expect.any(Object),
		});
		const storedCookie = storage.get("better-auth_cookie");
		expect(storedCookie).toBeDefined();
		const parsedCookie = JSON.parse(storedCookie || "");
		expect(parsedCookie["better-auth.session_token"]).toMatchObject({
			value: expect.any(String),
			expires: expect.any(String),
		});
		expect(parsedCookie["better-auth.session_data"]).toMatchObject({
			value: expect.any(String),
			expires: expect.any(String),
		});
	});

	it("should erase both session_data and session_token when token expired", async () => {
		vi.advanceTimersByTime(5000);
		const { data } = await client.getSession();
		expect(data).toBeNull();
		const storedCookie = storage.get("better-auth_cookie");
		expect(storedCookie).toBeDefined();
		const parsedCookie = JSON.parse(storedCookie || "");
		expect(parsedCookie["better-auth.session_token"]).toMatchObject({
			value: expect.any(String),
			expires: expect.any(String),
		});
		expect(parsedCookie["better-auth.session_data"]).toMatchObject({
			value: expect.any(String),
			expires: expect.any(String),
		});
	});

	it("should add `exp://` to trusted origins", async () => {
		vi.stubEnv("NODE_ENV", "development");
		const { auth } = await getTestInstance({
			plugins: [expo()],
			trustedOrigins: ["http://localhost:3000"],
		});
		const ctx = await auth.$context;
		expect(ctx.options.trustedOrigins).toContain("exp://");
		expect(ctx.options.trustedOrigins).toContain("http://localhost:3000");
	});

	it("should allow independent cookiePrefix configuration", async () => {
		const { hasBetterAuthCookies } = await import("../src/client");

		const customCookieHeader = "my-app.session_token=abc; Path=/";

		expect(hasBetterAuthCookies(customCookieHeader, "my-app")).toBe(true);

		expect(hasBetterAuthCookies(customCookieHeader, "better-auth")).toBe(false);
	});

	it("should support array of cookie prefixes", async () => {
		const { hasBetterAuthCookies } = await import("../src/client");

		// Test with multiple prefixes - should match any of them
		const betterAuthHeader = "better-auth.session_token=abc; Path=/";
		expect(
			hasBetterAuthCookies(betterAuthHeader, ["better-auth", "my-app"]),
		).toBe(true);

		const myAppHeader = "my-app.session_data=xyz; Path=/";
		expect(hasBetterAuthCookies(myAppHeader, ["better-auth", "my-app"])).toBe(
			true,
		);

		const otherAppHeader = "other-app.session_token=def; Path=/";
		expect(
			hasBetterAuthCookies(otherAppHeader, ["better-auth", "my-app"]),
		).toBe(false);

		// Test with passkey cookies
		const passkeyHeader1 = "better-auth-passkey=xyz; Path=/";
		expect(
			hasBetterAuthCookies(passkeyHeader1, ["better-auth", "my-app"]),
		).toBe(true);

		const passkeyHeader2 = "my-app-passkey=xyz; Path=/";
		expect(
			hasBetterAuthCookies(passkeyHeader2, ["better-auth", "my-app"]),
		).toBe(true);

		// Test with __Secure- prefix
		const secureHeader = "__Secure-my-app.session_token=abc; Path=/";
		expect(hasBetterAuthCookies(secureHeader, ["better-auth", "my-app"])).toBe(
			true,
		);

		// Test with empty array (should check for suffixes)
		const sessionTokenHeader = "session_token=abc; Path=/";
		expect(hasBetterAuthCookies(sessionTokenHeader, [])).toBe(false);
		expect(hasBetterAuthCookies(sessionTokenHeader, [""])).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11082
	 */
	describe("chunked storage consistency", () => {
		function applyCookieResponse(
			plugin: ReturnType<typeof expoClient>,
			setCookie: string,
		) {
			const onSuccess = plugin.fetchPlugins[0]?.hooks?.onSuccess;
			if (!onSuccess) {
				throw new Error("Expo response hook is unavailable");
			}
			return onSuccess({
				request: { url: "https://example.com/api/auth/test" },
				response: new Response(null, { headers: { "set-cookie": setCookie } }),
			} as Parameters<typeof onSuccess>[0]);
		}

		it("should update a value without losing concurrent changes", async () => {
			const map = new Map<string, string>();
			const backingStorage = {
				getItem: (name: string) => map.get(name) ?? null,
				setItem: (name: string, value: string) => map.set(name, value),
				getItemAsync: async (name: string) => map.get(name) ?? null,
				setItemAsync: async (name: string, value: string) => {
					await new Promise<void>((resolve) => queueMicrotask(resolve));
					map.set(name, value);
				},
			};
			const first = expoClient({ scheme: "test", storage: backingStorage });
			const second = expoClient({ scheme: "test", storage: backingStorage });

			await Promise.all([
				applyCookieResponse(first, "better-auth.first=value; Path=/"),
				applyCookieResponse(second, "better-auth.second=value; Path=/"),
			]);

			const stored =
				await storageAdapter(backingStorage).getItemAsync("better-auth_cookie");
			expect(JSON.parse(stored ?? "{}")).toMatchObject({
				"better-auth.first": { value: "value" },
				"better-auth.second": { value: "value" },
			});
		});

		it("should not notify when a cookie update cannot be stored", async () => {
			const previousValue = JSON.stringify({
				"better-auth.session_token": { value: "previous", expires: null },
			});
			const plugin = expoClient({
				scheme: "test",
				storage: {
					getItem: () => previousValue,
					setItem: () => {},
					getItemAsync: async () => previousValue,
					setItemAsync: async () => {
						throw new Error("keychain rejected write");
					},
				},
			});
			const notify = vi.fn();
			plugin.getActions(undefined, { notify } as unknown as Parameters<
				typeof plugin.getActions
			>[1]);
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});

			await applyCookieResponse(
				plugin,
				"better-auth.session_token=next; Path=/",
			);

			expect(error).toHaveBeenCalledTimes(1);
			expect(notify).not.toHaveBeenCalled();
		});
	});
});

describe("expo with cookie storeStateStrategy", async () => {
	const storage = new Map<string, string>();

	const { client, auth } = await getTestInstance(
		{
			account: {
				storeStateStrategy: "cookie",
			},
			socialProviders: {
				google: {
					clientId: "test",
					clientSecret: "test",
				},
			},
			plugins: [expo(), oAuthProxy()],
			trustedOrigins: ["better-auth://"],
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
				],
			},
		},
	);

	beforeAll(async () => {
		vi.useFakeTimers();
	});

	afterAll(() => {
		vi.useRealTimers();
	});

	it("should include oauthState param in proxy URL", async () => {
		await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});

		expect(fn).toHaveBeenCalled();
		const [url] = fn.mock.calls.at(-1)!;

		expect(String(url)).toContain("/expo-authorization-proxy");
		expect(String(url)).toContain("authorizationURL=");
		expect(String(url)).toContain("oauthState=");
	});

	it("should set oauth_state cookie in browser context via expo-authorization-proxy (cookie strategy)", async () => {
		const expoWebBrowser = await import("expo-web-browser");
		const { parseSetCookieHeader } = await import("../src/client");

		vi.mocked(expoWebBrowser.openAuthSessionAsync).mockImplementationOnce(
			async (proxyURL, to, webBrowserOptions) => {
				const proxyUrlStr = String(proxyURL);

				const oauthStateParam = new URL(proxyUrlStr).searchParams.get(
					"oauthState",
				);
				expect(oauthStateParam).toBeTruthy();

				const res = await auth.handler(
					new Request(proxyUrlStr, { method: "GET" }),
				);

				expect(res.status).toBe(302);

				const setCookie = res.headers.get("set-cookie");
				expect(setCookie).toBeTruthy();

				const cookieMap = parseSetCookieHeader(setCookie!);
				const oauthStateCookie = [...cookieMap.entries()].find(([name]) =>
					name.includes("oauth_state"),
				);

				expect(oauthStateCookie).toBeTruthy();
				expect(oauthStateCookie![1].value).toBe(oauthStateParam);

				fn(proxyURL, to, webBrowserOptions);
				return {
					type: "success",
					url: "better-auth://?cookie=better-auth.session_token=dummy",
				};
			},
		);

		await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
		});
		expect(fn).toHaveBeenCalled();
	});
});

describe("expo deep link cookie injection", async () => {
	let magicLinkToken = "";
	const storage = new Map<string, string>();

	const { client } = await getTestInstance(
		{
			plugins: [
				expo(),
				magicLink({
					async sendMagicLink({ token }) {
						magicLinkToken = token;
					},
				}),
			],
			trustedOrigins: ["myapp://"],
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
					magicLinkClient(),
				],
			},
		},
	);

	it("should inject cookie into deep link for magic-link verify", async () => {
		await client.signIn.magicLink({
			email: "test@example.com",
			callbackURL: "myapp:///dashboard",
		});

		let redirectHandled = false;
		const { error } = await client.magicLink.verify({
			query: {
				token: magicLinkToken,
				callbackURL: "myapp:///dashboard",
			},
			fetchOptions: {
				onError(context) {
					redirectHandled = true;
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("myapp://");

					const url = new URL(location!);
					const cookie = url.searchParams.get("cookie");
					expect(cookie).toBeDefined();
					expect(cookie).toContain("better-auth.session_token");
				},
			},
		});
		expect(redirectHandled).toBe(true);
		expect(error?.status).toBe(302);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/6810
 */
describe("expo deep link cookie injection with wildcard trustedOrigins", async () => {
	let magicLinkToken = "";
	const storage = new Map<string, string>();

	const { client } = await getTestInstance(
		{
			plugins: [
				expo(),
				magicLink({
					async sendMagicLink({ token }) {
						magicLinkToken = token;
					},
				}),
			],
			trustedOrigins: ["myapp://*"],
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
					magicLinkClient(),
				],
			},
		},
	);

	it("should inject cookie into deep link for wildcard trusted origin", async () => {
		await client.signIn.magicLink({
			email: "wildcard-test@example.com",
			callbackURL: "myapp:///dashboard",
		});

		let redirectHandled = false;
		const { error } = await client.magicLink.verify({
			query: {
				token: magicLinkToken,
				callbackURL: "myapp:///dashboard",
			},
			fetchOptions: {
				onError(context) {
					redirectHandled = true;
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("myapp://");

					const url = new URL(location!);
					const cookie = url.searchParams.get("cookie");
					expect(cookie).toBeDefined();
					expect(cookie).toContain("better-auth.session_token");
				},
			},
		});
		expect(redirectHandled).toBe(true);
		expect(error?.status).toBe(302);
	});
});

describe("expo deep link cookie injection for verify-email", async () => {
	let verificationToken = "";
	const storage = new Map<string, string>();

	const { client } = await getTestInstance(
		{
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
			emailVerification: {
				autoSignInAfterVerification: true,
				async sendVerificationEmail({ token }: { token: string }) {
					verificationToken = token;
				},
			},
			plugins: [expo()],
			trustedOrigins: ["myapp://"],
		},
		{
			clientOptions: {
				plugins: [
					expoClient({
						storage: {
							getItem: (key) => storage.get(key) || null,
							setItem: async (key, value) => storage.set(key, value),
							getItemAsync: async (key) => storage.get(key) || null,
							setItemAsync: async (key, value) => {
								storage.set(key, value);
							},
						},
					}),
				],
			},
		},
	);

	it("should inject cookie into deep link for verify-email", async () => {
		await client.signUp.email({
			email: "verify-test@example.com",
			password: "password123",
			name: "Verify Test",
		});

		expect(verificationToken).toBeTruthy();

		let redirectHandled = false;
		const { error } = await client.verifyEmail(
			{
				query: {
					token: verificationToken,
					callbackURL: "myapp:///verified",
				},
			},
			{
				onError(context) {
					redirectHandled = true;
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("myapp://");

					const url = new URL(location!);
					const cookie = url.searchParams.get("cookie");
					expect(cookie).toBeDefined();
					expect(cookie).toContain("better-auth.session_token");
				},
			},
		);
		expect(redirectHandled).toBe(true);
		expect(error?.status).toBe(302);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10382
 */
describe("expo secure storage availability", () => {
	it("rejects asynchronously when SecureStore is unavailable", async () => {
		const storageError = new Error("User interaction is not allowed");
		const getItem = vi.fn(() => {
			throw storageError;
		});
		const getItemAsync = vi.fn().mockRejectedValue(storageError);
		const { client } = await getTestInstance(
			{ plugins: [expo()], trustedOrigins: ["better-auth://"] },
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem,
								getItemAsync,
								setItem: vi.fn(),
								setItemAsync: vi.fn(async () => {}),
							},
						}),
					],
				},
			},
		);

		expect(getItemAsync).not.toHaveBeenCalled();
		expect(getItem).not.toHaveBeenCalled();
		await expect(client.getSession()).rejects.toBe(storageError);
		expect(getItemAsync).toHaveBeenCalled();
		expect(getItem).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8952
 */
describe("expo session cache hydration", async () => {
	it("shares cold-start hydration without restoring stale session data", async () => {
		let resolveSessionCacheRead: (value: string | null) => void = () => {};
		const sessionCacheRead = new Promise<string | null>((resolve) => {
			resolveSessionCacheRead = resolve;
		});
		const getItemAsync = vi.fn((key: string) => {
			if (key === "better-auth_session_data") {
				return sessionCacheRead;
			}
			return Promise.resolve(null);
		});
		const setItemAsync = vi.fn(async (_key: string, _value: string) => {});
		const { client } = await getTestInstance(
			{ plugins: [expo()], trustedOrigins: ["better-auth://"] },
			{
				clientOptions: {
					plugins: [
						expoClient({
							storage: {
								getItem: () => null,
								setItem: () => {},
								getItemAsync,
								setItemAsync,
							},
						}),
					],
				},
			},
		);

		const firstRequest = client.getSession();
		const secondRequest = client.getSession();
		await vi.waitFor(() => {
			expect(getItemAsync).toHaveBeenCalledWith("better-auth_session_data");
		});

		const sessionAtom = client.$store.atoms.session!;
		const now = new Date();
		const serverSession = {
			user: {
				id: "server-user",
				name: "Server User",
				email: "server@example.com",
				emailVerified: true,
				createdAt: now,
				updatedAt: now,
			},
			session: {
				id: "server-session",
				userId: "server-user",
				token: "server-token",
				expiresAt: new Date(now.getTime() + 60_000),
				createdAt: now,
				updatedAt: now,
			},
		};
		sessionAtom.set({
			...sessionAtom.get(),
			data: serverSession,
			error: null,
		});
		resolveSessionCacheRead(
			JSON.stringify({
				user: { id: "cached-user" },
				session: {
					id: "cached-session",
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
			}),
		);
		await Promise.all([firstRequest, secondRequest]);

		const sessionCacheReads = getItemAsync.mock.calls.filter(
			([key]) => key === "better-auth_session_data",
		);
		const sessionCacheWrites = setItemAsync.mock.calls.filter(
			([key]) => key === "better-auth_session_data",
		);
		expect(sessionAtom.get().data).toEqual(serverSession);
		expect(sessionCacheReads).toHaveLength(sessionCacheWrites.length + 1);
	});

	it("preserves additional fields through the cache round-trip", async () => {
		const storage = new Map<string, string>();
		const getItemAsync = vi.fn(async (key: string) => storage.get(key) || null);
		const setItemAsync = vi.fn(async (key: string, value: string) => {
			storage.set(key, value);
		});
		const sharedClientOptions = {
			storage: {
				getItem: (key: string) => storage.get(key) || null,
				setItem: (key: string, value: string) => storage.set(key, value),
				getItemAsync,
				setItemAsync,
			},
		};
		const serverConfig = {
			emailAndPassword: { enabled: true },
			user: {
				additionalFields: {
					favoriteColor: {
						type: "string" as const,
						defaultValue: "blue",
					},
				},
			},
			session: {
				additionalFields: {
					deviceLabel: {
						type: "string" as const,
						defaultValue: "test-device",
					},
				},
			},
			plugins: [expo()],
			trustedOrigins: ["better-auth://"],
		};

		const { client: writer, testUser } = await getTestInstance(serverConfig, {
			clientOptions: { plugins: [expoClient(sharedClientOptions)] },
		});
		await writer.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		await writer.getSession();

		const { client: coldStart } = await getTestInstance(serverConfig, {
			clientOptions: { plugins: [expoClient(sharedClientOptions)] },
		});
		getItemAsync.mockClear();
		await coldStart.getSession();
		expect(getItemAsync).toHaveBeenCalledWith("better-auth_session_data");
		const atom = coldStart.$store.atoms.session!.get();
		expect(atom.data).toMatchObject({
			user: { favoriteColor: "blue" },
			session: { deviceLabel: "test-device" },
		});

		getItemAsync.mockClear();
		setItemAsync.mockClear();
		await coldStart.getSession();
		const sessionCacheReads = getItemAsync.mock.calls.filter(
			([key]) => key === "better-auth_session_data",
		);
		const sessionCacheWrites = setItemAsync.mock.calls.filter(
			([key]) => key === "better-auth_session_data",
		);
		expect(sessionCacheReads).toHaveLength(sessionCacheWrites.length);
	});

	it.each([
		["expired", new Date(Date.now() - 60_000).toISOString()],
		["missing", undefined],
		["invalid", "not-a-date"],
	])(
		"does not hydrate when session.expiresAt is %s",
		async (_label, expiresAt) => {
			const storage = new Map<string, string>();
			storage.set(
				"better-auth_session_data",
				JSON.stringify({
					user: { id: "u1" },
					session: { id: "s1", expiresAt },
				}),
			);

			const { client } = await getTestInstance(
				{ plugins: [expo()], trustedOrigins: ["better-auth://"] },
				{
					clientOptions: {
						plugins: [
							expoClient({
								storage: {
									getItem: (k) => storage.get(k) || null,
									setItem: (k, v) => storage.set(k, v),
									getItemAsync: async (k) => storage.get(k) || null,
									setItemAsync: async (k, v) => {
										storage.set(k, v);
									},
								},
							}),
						],
					},
				},
			);

			await client.getSession();
			expect(client.$store.atoms.session!.get().data).toBeNull();
		},
	);

	it("does not hydrate when disableCache is set", async () => {
		const storage = new Map<string, string>();
		const getItemAsync = vi.fn(async (key: string) => storage.get(key) || null);
		storage.set(
			"better-auth_session_data",
			JSON.stringify({
				user: { id: "u1" },
				session: {
					id: "s1",
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
			}),
		);

		const { client } = await getTestInstance(
			{ plugins: [expo()], trustedOrigins: ["better-auth://"] },
			{
				clientOptions: {
					plugins: [
						expoClient({
							disableCache: true,
							storage: {
								getItem: (k) => storage.get(k) || null,
								setItem: (k, v) => storage.set(k, v),
								getItemAsync,
								setItemAsync: async (k, v) => {
									storage.set(k, v);
								},
							},
						}),
					],
				},
			},
		);

		await client.getSession();
		expect(getItemAsync).not.toHaveBeenCalledWith("better-auth_session_data");
		expect(client.$store.atoms.session!.get().data).toBeNull();
	});
});

describe("ExpoFocusManager duplicate notification prevention", () => {
	it("should not notify listeners when setFocused is called with the same value", async () => {
		const { setupExpoFocusManager } = await import("../src/focus-manager");
		const focusManager = setupExpoFocusManager();

		const listener = vi.fn();
		focusManager.subscribe(listener);

		focusManager.setFocused(true);
		expect(listener).toHaveBeenCalledTimes(1);

		focusManager.setFocused(true);
		expect(listener).toHaveBeenCalledTimes(1);

		focusManager.setFocused(false);
		expect(listener).toHaveBeenCalledTimes(2);

		focusManager.setFocused(false);
		expect(listener).toHaveBeenCalledTimes(2);
	});
});

describe("ExpoOnlineManager duplicate notification prevention", () => {
	it("should not notify listeners when setOnline is called with the same value", async () => {
		const { setupExpoOnlineManager } = await import("../src/online-manager");
		const onlineManager = setupExpoOnlineManager();

		const listener = vi.fn();
		onlineManager.subscribe(listener);

		onlineManager.setOnline(false);
		expect(listener).toHaveBeenCalledTimes(1);

		onlineManager.setOnline(false);
		expect(listener).toHaveBeenCalledTimes(1);

		onlineManager.setOnline(true);
		expect(listener).toHaveBeenCalledTimes(2);

		onlineManager.setOnline(true);
		expect(listener).toHaveBeenCalledTimes(2);
	});
});

describe("expo authorization proxy", async () => {
	const { auth } = await getTestInstance({
		baseURL: "https://app.example",
		socialProviders: {
			google: { clientId: "test", clientSecret: "test" },
		},
		plugins: [expo()],
	});

	const proxy = (authorizationURL: string) =>
		auth.handler(
			new Request(
				`https://app.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
					authorizationURL,
				)}`,
			),
		);

	it("rejects a same-origin authorizationURL (login-CSRF bounce)", async () => {
		const res = await proxy(
			"https://app.example/api/auth/callback/google?state=x",
		);
		expect(res.status).toBe(400);
	});

	it("rejects a non-https authorizationURL", async () => {
		const res = await proxy(
			"http://accounts.google.com/o/oauth2/v2/auth?state=x",
		);
		expect(res.status).toBe(400);
	});

	it("rejects a malformed authorizationURL", async () => {
		const res = await proxy("not-a-url");
		expect(res.status).toBe(400);
	});

	it("rejects an authorizationURL with a fragment", async () => {
		const withFragment = await proxy(
			"https://accounts.google.com/o/oauth2/v2/auth?state=x#fragment",
		);
		expect(withFragment.status).toBe(400);
		const bareFragment = await proxy(
			"https://accounts.google.com/o/oauth2/v2/auth?state=x#",
		);
		expect(bareFragment.status).toBe(400);
	});

	it("redirects to an external https provider authorization endpoint", async () => {
		const target =
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=abc";
		const res = await proxy(target);
		expect(res.headers.get("location")).toBe(target);
	});

	it.for([
		"https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
		"https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=",
	])(
		"rejects a provider authorizationURL without state before setting the oauth_state cookie: %s",
		async (authorizationURL) => {
			const res = await auth.handler(
				new Request(
					`https://app.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
						authorizationURL,
					)}&oauthState=planted`,
				),
			);
			expect(res.status).toBe(400);
			expect(res.headers.get("location")).toBeNull();
			expect(res.headers.get("set-cookie")).toBeNull();
		},
	);

	it("rejects an unconfigured authorization origin without setting cookies", async () => {
		const res = await proxy("https://unconfigured.example/authorize?state=abc");
		expect(res.status).toBe(400);
		expect(res.headers.get("location")).toBeNull();
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	test.for([false, true])(
		"rejects provider URL generation failures with asynchronous=%s",
		async (asynchronous) => {
			const { auth } = await getTestInstance({
				baseURL: "https://app.example",
				socialProviders: {
					google: {
						clientId: "test",
						clientSecret: "test",
					},
				},
				plugins: [
					expo(),
					{
						id: "unavailable-authorization-provider",
						init(ctx) {
							return {
								context: {
									socialProviders: ctx.socialProviders.map((provider) => ({
										...provider,
										createAuthorizationURL: asynchronous
											? async () => {
													throw new Error("Authorization URL unavailable");
												}
											: () => {
													throw new Error("Authorization URL unavailable");
												},
									})),
								},
							};
						},
					},
				],
			});
			const res = await auth.handler(
				new Request(
					"https://app.example/api/auth/expo-authorization-proxy?authorizationURL=https%3A%2F%2Faccounts.google.com%2Fauthorize%3Fstate%3Dabc",
				),
			);
			expect(res.status).toBe(400);
			expect(res.headers.get("location")).toBeNull();
			expect(res.headers.get("set-cookie")).toBeNull();
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12307
	 */
	describe("provider configured for ID token sign-in only", () => {
		const cases = [
			{
				name: "apple",
				socialProviders: {
					apple: {
						clientId: "com.example.app",
						appBundleIdentifier: "com.example.app",
					},
					google: { clientId: "test", clientSecret: "test" },
				},
				authorizationURL:
					"https://accounts.google.com/o/oauth2/v2/auth?state=x",
				unavailableURL: "https://appleid.apple.com/auth/authorize?state=x",
			},
			{
				name: "google",
				socialProviders: {
					google: { clientId: "test" },
					github: { clientId: "test", clientSecret: "test" },
				},
				authorizationURL: "https://github.com/login/oauth/authorize?state=x",
				unavailableURL: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
			},
		];

		const createProxy = async ({ socialProviders }: (typeof cases)[number]) => {
			const { auth } = await getTestInstance(
				{
					baseURL: "https://app.example",
					socialProviders,
					plugins: [expo()],
				},
				{
					disableTestUser: true,
				},
			);
			return (authorizationURL: string) =>
				auth.handler(
					new Request(
						`https://app.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
							authorizationURL,
						)}`,
					),
				);
		};

		it.for(cases)(
			"does not log on every proxy request: $name",
			async (testCase) => {
				const proxy = await createProxy(testCase);
				const error = vi.spyOn(logger, "error").mockImplementation(() => {});

				const responses = await Promise.all([
					proxy(testCase.authorizationURL),
					proxy(testCase.authorizationURL),
					proxy(testCase.authorizationURL),
				]);
				responses.push(await proxy(testCase.authorizationURL));
				responses.push(await proxy(testCase.authorizationURL));

				for (const res of responses) {
					expect(res.headers.get("location")).toBe(testCase.authorizationURL);
				}
				expect(error.mock.calls.length).toBeLessThanOrEqual(1);
			},
		);

		it.for(cases)(
			"keeps rejecting the provider that cannot build an authorization URL: $name",
			async (testCase) => {
				const proxy = await createProxy(testCase);
				vi.spyOn(logger, "error").mockImplementation(() => {});

				for (let i = 0; i < 2; i++) {
					const res = await proxy(testCase.unavailableURL);
					expect(res.status).toBe(400);
					expect(res.headers.get("location")).toBeNull();
					expect(res.headers.get("set-cookie")).toBeNull();
				}
			},
		);
	});

	it("rejects a trusted origin that is not a provider authorization endpoint", async () => {
		const { auth } = await getTestInstance({
			baseURL: "https://app.example",
			trustedOrigins: ["https://web.app.example"],
			socialProviders: {
				google: { clientId: "test", clientSecret: "test" },
			},
			plugins: [expo()],
		});
		const res = await auth.handler(
			new Request(
				`https://app.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
					"https://web.app.example/api/auth/callback/google?state=abc",
				)}`,
			),
		);
		expect(res.status).toBe(400);
		expect(res.headers.get("location")).toBeNull();
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	describe("authorization endpoints issued at sign-in", () => {
		const issuing = (path: string, authorizationURL: string) => ({
			id: `issue${path.replaceAll("/", "-")}`,
			endpoints: {
				issue: createAuthEndpoint(path, { method: "POST" }, async (ctx) =>
					ctx.json({ url: authorizationURL, redirect: true }),
				),
			},
		});
		const createIssuer = async (path: string, authorizationURL: string) => {
			const { auth } = await getTestInstance({
				baseURL: "https://app.example",
				trustedOrigins: ["https://idp.example", "https://web.app.example"],
				plugins: [expo(), issuing(path, authorizationURL)],
			});
			await auth.handler(
				new Request(`https://app.example/api/auth${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				}),
			);
			return (target: string) =>
				auth.handler(
					new Request(
						`https://app.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
							target,
						)}`,
					),
				);
		};

		it("redirects to the authorization endpoint an SSO sign-in issued", async () => {
			const issued = "https://idp.example/authorize?state=sso-state";
			const proxyFor = await createIssuer("/sign-in/sso", issued);
			const res = await proxyFor(issued);
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe(issued);
		});

		it("does not accept an SSO origin for a state it was not issued with", async () => {
			const proxyFor = await createIssuer(
				"/sign-in/sso",
				"https://idp.example/authorize?state=sso-state",
			);
			const res = await proxyFor(
				"https://idp.example/authorize?state=other-state",
			);
			expect(res.status).toBe(400);
			expect(res.headers.get("set-cookie")).toBeNull();
		});

		it("does not accept an SSO origin that is not trusted", async () => {
			const issued = "https://unlisted-idp.example/authorize?state=sso-state";
			const proxyFor = await createIssuer("/sign-in/sso", issued);
			const res = await proxyFor(issued);
			expect(res.status).toBe(400);
			expect(res.headers.get("location")).toBeNull();
			expect(res.headers.get("set-cookie")).toBeNull();
		});

		it("does not accept a URL another sign-in route returned", async () => {
			const returned = "https://web.app.example/welcome?state=email-state";
			const proxyFor = await createIssuer("/sign-in/email-link", returned);
			const res = await proxyFor(returned);
			expect(res.status).toBe(400);
			expect(res.headers.get("set-cookie")).toBeNull();
		});
	});

	const signIn = () =>
		auth.api.signInSocial({
			body: {
				provider: "google",
				callbackURL: "/",
				disableRedirect: true,
			},
		});

	it("sets the signed state cookie for a state the server issued", async () => {
		const { url } = await signIn();
		const state = new URL(url!).searchParams.get("state");
		const res = await proxy(url!);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(url);
		expect(res.headers.get("set-cookie")).toContain(
			`better-auth.state=${state}.`,
		);
	});

	it("does not sign a state the server did not issue", async () => {
		const res = await proxy(
			"https://accounts.google.com/o/oauth2/v2/auth?state=Zx9fA1bC2dE3fG4hI5jK6lM7nO8pQ9rS",
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it("does not sign an expired state", async () => {
		const { url } = await signIn();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(Date.now() + 11 * 60 * 1000);
		const res = await proxy(url!);
		expect(res.status).toBe(302);
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it("redirects without a state cookie when oauth-proxy rewrites the state", async () => {
		const { auth } = await getTestInstance({
			baseURL: "https://preview.example",
			socialProviders: {
				google: {
					clientId: "test",
					clientSecret: "test",
				},
			},
			plugins: [
				expo(),
				oAuthProxy({
					productionURL: "https://prod.example",
					currentURL: "https://preview.example",
				}),
			],
		});
		const { url } = await auth.api.signInSocial({
			body: {
				provider: "google",
				callbackURL: "/",
				disableRedirect: true,
			},
		});
		const res = await auth.handler(
			new Request(
				`https://preview.example/api/auth/expo-authorization-proxy?authorizationURL=${encodeURIComponent(
					url!,
				)}`,
			),
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(url);
		expect(res.headers.get("set-cookie")).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12887
 */
describe("expo in-memory cookie jar cache", () => {
	function createTrackedStorage(initial?: Record<string, string>) {
		const map = new Map<string, string>(Object.entries(initial ?? {}));
		const getItem = vi.fn((key: string) => map.get(key) ?? null);
		const setItem = vi.fn((key: string, value: string) => {
			map.set(key, value);
		});
		const getItemAsync = vi.fn(async (key: string) => map.get(key) ?? null);
		const setItemAsync = vi.fn(async (key: string, value: string) => {
			map.set(key, value);
		});
		const storage = { getItem, setItem, getItemAsync, setItemAsync };
		const cookieReads = () =>
			getItemAsync.mock.calls.filter(([key]) =>
				key.startsWith("better-auth_cookie"),
			).length;
		return {
			map,
			storage,
			getItem,
			setItem,
			getItemAsync,
			setItemAsync,
			cookieReads,
		};
	}

	it("reads SecureStore once across repeated getCookie() calls and native requests", async () => {
		const initialJar = JSON.stringify({
			"better-auth.session_token": {
				value: "persisted-token",
				expires: new Date(Date.now() + 60_000).toISOString(),
			},
		});
		const tracked = createTrackedStorage({
			"better-auth_cookie": initialJar,
		});
		const receivedCookies: (string | null)[] = [];
		const { client } = await getTestInstance(
			{
				plugins: [expo()],
				trustedOrigins: ["better-auth://"],
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						receivedCookies.push(ctx.request?.headers.get("cookie") ?? null);
					}),
				},
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [expoClient({ storage: tracked.storage })],
				},
			},
		);

		expect(await client.getCookie()).toBe(
			"better-auth.session_token=persisted-token",
		);
		expect(await client.getCookie()).toBe(
			"better-auth.session_token=persisted-token",
		);
		await client.getSession();
		await client.getSession();

		expect(tracked.cookieReads()).toBe(1);
		expect(receivedCookies).toEqual([
			"better-auth.session_token=persisted-token",
			"better-auth.session_token=persisted-token",
		]);
	});

	it("shares the initial load across concurrent callers on the same storage instance", async () => {
		let resolveRead: ((value: string | null) => void) | null = null;
		const map = new Map<string, string>([
			[
				"better-auth_cookie",
				JSON.stringify({
					"better-auth.session_token": {
						value: "shared-token",
						expires: null,
					},
				}),
			],
		]);
		const getItemAsync = vi.fn(
			(key: string) =>
				new Promise<string | null>((resolve) => {
					if (key === "better-auth_cookie" && !resolveRead) {
						resolveRead = resolve;
						return;
					}
					resolve(map.get(key) ?? null);
				}),
		);
		const backingStorage = {
			getItem: (key: string) => map.get(key) ?? null,
			setItem: (key: string, value: string) => {
				map.set(key, value);
			},
			getItemAsync,
			setItemAsync: async (key: string, value: string) => {
				map.set(key, value);
			},
		};

		const first = expoClient({
			scheme: "better-auth",
			storage: backingStorage,
		});
		const second = expoClient({
			scheme: "better-auth",
			storage: backingStorage,
		});
		const firstActions = first.getActions(undefined, null as never);
		const secondActions = second.getActions(undefined, null as never);

		const pending = Promise.all([
			firstActions.getCookie(),
			firstActions.getCookie(),
			secondActions.getCookie(),
		]);
		await vi.waitFor(() => {
			expect(resolveRead).not.toBeNull();
		});
		resolveRead!(map.get("better-auth_cookie") ?? null);

		const results = await pending;
		expect(results).toEqual([
			"better-auth.session_token=shared-token",
			"better-auth.session_token=shared-token",
			"better-auth.session_token=shared-token",
		]);
		expect(getItemAsync).toHaveBeenCalledTimes(1);
	});

	it("caches chunked cookie jars in memory after the first load", async () => {
		const tracked = createTrackedStorage();
		const largeValue = "a".repeat(4_000);
		const largeJar = JSON.stringify({
			"better-auth.session_token": {
				value: largeValue,
				expires: null,
			},
		});
		await storageAdapter(tracked.storage).setItemAsync(
			"better-auth_cookie",
			largeJar,
		);

		// Simulate a cold restart with a fresh storage object over the same persisted map.
		const coldTracked = createTrackedStorage(Object.fromEntries(tracked.map));
		const plugin = expoClient({
			scheme: "better-auth",
			storage: coldTracked.storage,
		});
		const actions = plugin.getActions(undefined, null as never);

		expect(await actions.getCookie()).toBe(
			`better-auth.session_token=${largeValue}`,
		);
		const readsAfterFirstLoad = coldTracked.cookieReads();
		expect(readsAfterFirstLoad).toBeGreaterThan(1);

		expect(await actions.getCookie()).toBe(
			`better-auth.session_token=${largeValue}`,
		);
		expect(await actions.getCookie()).toBe(
			`better-auth.session_token=${largeValue}`,
		);
		expect(coldTracked.cookieReads()).toBe(readsAfterFirstLoad);
	});

	it("continues filtering expired cookies from the in-memory jar", async () => {
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const tracked = createTrackedStorage({
			"better-auth_cookie": JSON.stringify({
				"better-auth.short": {
					value: "expires-soon",
					expires: new Date("2026-01-01T00:01:00.000Z").toISOString(),
				},
				"better-auth.long": {
					value: "stays-valid",
					expires: new Date("2026-01-01T01:00:00.000Z").toISOString(),
				},
			}),
		});
		const plugin = expoClient({
			scheme: "better-auth",
			storage: tracked.storage,
		});
		const actions = plugin.getActions(undefined, null as never);

		expect(await actions.getCookie()).toBe(
			"better-auth.short=expires-soon; better-auth.long=stays-valid",
		);
		vi.advanceTimersByTime(120_000);
		expect(await actions.getCookie()).toBe("better-auth.long=stays-valid");
		expect(tracked.cookieReads()).toBe(1);
	});

	it("updates the in-memory jar on sign-in, OAuth callback, and sign-out without extra reads", async () => {
		const tracked = createTrackedStorage();
		const { client, testUser } = await getTestInstance(
			{
				emailAndPassword: { enabled: true },
				socialProviders: {
					google: { clientId: "test", clientSecret: "test" },
				},
				plugins: [expo()],
				trustedOrigins: ["better-auth://"],
			},
			{
				clientOptions: {
					plugins: [expoClient({ storage: tracked.storage })],
				},
			},
		);

		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		tracked.getItemAsync.mockClear();

		const signedInCookie = await client.getCookie();
		expect(signedInCookie).toContain("better-auth.session_token=");
		const { data: sessionData } = await client.getSession();
		expect(sessionData?.user.email).toBe(testUser.email);
		expect(tracked.cookieReads()).toBe(0);

		const expoWebBrowser = await import("expo-web-browser");
		vi.mocked(expoWebBrowser.openAuthSessionAsync).mockResolvedValueOnce({
			type: "success",
			url: "better-auth://?cookie=better-auth.oauth_extra=from-oauth",
		});
		await client.linkSocial({ provider: "google" });
		tracked.getItemAsync.mockClear();

		expect(await client.getCookie()).toContain(
			"better-auth.oauth_extra=from-oauth",
		);
		expect(tracked.cookieReads()).toBe(0);

		await client.signOut();
		tracked.getItemAsync.mockClear();

		expect(await client.getCookie()).toBe("");
		expect(tracked.map.get("better-auth_cookie")).toBe("{}");
		expect(tracked.cookieReads()).toBe(0);
	});

	it("does not let an earlier in-flight load restore an old jar over a write or sign-out", async () => {
		let resolveInitialRead: ((value: string | null) => void) | null = null;
		const oldJar = JSON.stringify({
			"better-auth.session_token": { value: "old-token", expires: null },
		});
		const map = new Map<string, string>([["better-auth_cookie", oldJar]]);
		let readCount = 0;
		const backingStorage = {
			getItem: (key: string) => map.get(key) ?? null,
			setItem: (key: string, value: string) => {
				map.set(key, value);
			},
			getItemAsync: vi.fn((key: string) => {
				if (key === "better-auth_cookie" && readCount === 0) {
					readCount++;
					return new Promise<string | null>((resolve) => {
						resolveInitialRead = resolve;
					});
				}
				return Promise.resolve(map.get(key) ?? null);
			}),
			setItemAsync: vi.fn(async (key: string, value: string) => {
				map.set(key, value);
			}),
		};

		const plugin = expoClient({
			scheme: "better-auth",
			storage: backingStorage,
		});
		const actions = plugin.getActions(undefined, null as never);
		const onSuccess = plugin.fetchPlugins[0]!.hooks!.onSuccess!;

		const earlyRead = actions.getCookie();
		await vi.waitFor(() => {
			expect(resolveInitialRead).not.toBeNull();
		});

		// Queue a sign-out clear while the initial cold-start read is still in flight.
		const signOut = onSuccess({
			request: { url: "https://example.com/api/auth/sign-out" },
			response: new Response(null),
		} as Parameters<typeof onSuccess>[0]);

		// Queue a subsequent read after sign-out.
		const afterSignOutRead = actions.getCookie();

		// Finish the initial read with the stale pre-sign-out jar.
		resolveInitialRead!(oldJar);

		expect(await earlyRead).toBe("better-auth.session_token=old-token");
		await signOut;
		expect(await afterSignOutRead).toBe("");
		const readsAfterSignOut = backingStorage.getItemAsync.mock.calls.filter(
			([key]) => key === "better-auth_cookie",
		).length;
		expect(await actions.getCookie()).toBe("");
		expect(
			backingStorage.getItemAsync.mock.calls.filter(
				([key]) => key === "better-auth_cookie",
			).length,
		).toBe(readsAfterSignOut);
	});

	it("retries SecureStore after a transient read error and does not cache failed writes", async () => {
		const map = new Map<string, string>([
			[
				"better-auth_cookie",
				JSON.stringify({
					"better-auth.session_token": { value: "persisted", expires: null },
				}),
			],
		]);
		let failRead = true;
		let failWrite = false;
		const getItemAsync = vi.fn(async (key: string) => {
			if (failRead) {
				throw new Error("SecureStore locked");
			}
			return map.get(key) ?? null;
		});
		const setItemAsync = vi.fn(async (key: string, value: string) => {
			if (failWrite) {
				throw new Error("keychain write rejected");
			}
			map.set(key, value);
		});
		const plugin = expoClient({
			scheme: "better-auth",
			storage: {
				getItem: (key) => map.get(key) ?? null,
				setItem: (key, value) => {
					map.set(key, value);
				},
				getItemAsync,
				setItemAsync,
			},
		});
		const actions = plugin.getActions(undefined, null as never);
		const onSuccess = plugin.fetchPlugins[0]!.hooks!.onSuccess!;
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		onTestFinished(() => {
			errorSpy.mockRestore();
		});

		await expect(actions.getCookie()).rejects.toThrow("SecureStore locked");

		failRead = false;
		expect(await actions.getCookie()).toBe(
			"better-auth.session_token=persisted",
		);
		expect(getItemAsync).toHaveBeenCalledTimes(2);

		// A failed cookie write must not leak the uncommitted value into memory.
		failWrite = true;
		await onSuccess({
			request: { url: "https://example.com/api/auth/test" },
			response: new Response(null, {
				headers: {
					"set-cookie": "better-auth.session_token=uncommitted; Path=/",
				},
			}),
		} as Parameters<typeof onSuccess>[0]);

		expect(await actions.getCookie()).toBe(
			"better-auth.session_token=persisted",
		);
	});
});
