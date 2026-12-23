import type { GoogleProfile } from "@better-auth/core/social-providers";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createAuthMiddleware } from "../../api";
import { parseCookies, parseSetCookieHeader } from "../../cookies";
import { signJWT } from "../../crypto";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { emailOTP } from "../email-otp";
import { emailOTPClient } from "../email-otp/client";
import { genericOAuth } from "../generic-oauth/index";
import { magicLink } from "../magic-link";
import { magicLinkClient } from "../magic-link/client";
import { phoneNumber } from "../phone-number";
import { siwe } from "../siwe";
import { siweClient } from "../siwe/client";
import { username } from "../username";
import { usernameClient } from "../username/client";
import { lastLoginMethod } from ".";
import { lastLoginMethodClient } from "./client";

let testIdToken: string;
let handlers: ReturnType<typeof http.post>[];

const server = setupServer();

const SIWE_WALLET = "0x000000000000000000000000000000000000dEaD";
const SIWE_CHAIN_ID = 1;
const SIWE_DOMAIN = "example.com";
const SIWE_NONCE = "A1b2C3d4E5f6G7h8J";
// The siwe plugin now parses and validates the ERC-4361 message body (binding it
// to the server-issued nonce), so these tests must sign a real SIWE message
// rather than an arbitrary placeholder string.
const siweMessage = () =>
	`${SIWE_DOMAIN} wants you to sign in with your Ethereum account:\n` +
	`${SIWE_WALLET}\n\n` +
	`Sign in.\n\n` +
	`URI: https://${SIWE_DOMAIN}\n` +
	`Version: 1\n` +
	`Chain ID: ${SIWE_CHAIN_ID}\n` +
	`Nonce: ${SIWE_NONCE}\n` +
	`Issued At: 2024-01-01T00:00:00.000Z`;

beforeAll(async () => {
	const data: GoogleProfile = {
		email: "github-issue-demo@example.com",
		email_verified: true,
		name: "OAuth Test User",
		picture: "https://lh3.googleusercontent.com/a-/AOh14GjQ4Z7Vw",
		exp: 1234567890,
		sub: "1234567890",
		iat: 1234567890,
		aud: "test",
		azp: "test",
		nbf: 1234567890,
		iss: "test",
		locale: "en",
		jti: "test",
		given_name: "OAuth",
		family_name: "Test",
	};
	testIdToken = await signJWT(data, DEFAULT_SECRET);

	handlers = [
		http.post("https://oauth2.googleapis.com/token", () => {
			return HttpResponse.json({
				access_token: "test-access-token",
				refresh_token: "test-refresh-token",
				id_token: testIdToken,
			});
		}),
		http.post("https://provider.example.com/oauth/token", () => {
			return HttpResponse.json({});
		}),
	];

	server.listen({ onUnhandledRequest: "bypass" });
	server.use(...handlers);
});

afterEach(() => {
	server.resetHandlers();
	server.use(...handlers);
});

afterAll(() => server.close());

describe("lastLoginMethod", async () => {
	const { client, cookieSetter, testUser } = await getTestInstance(
		{
			plugins: [
				lastLoginMethod(),
				siwe({
					domain: "example.com",
					async getNonce() {
						return SIWE_NONCE;
					},
					async verifyMessage({ signature }) {
						return signature === "valid_signature";
					},
				}),
			],
		},
		{
			clientOptions: {
				plugins: [lastLoginMethodClient(), siweClient()],
			},
		},
	);

	it("should set the last login method cookie", async () => {
		const headers = new Headers();
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onSuccess(context) {
					cookieSetter(headers)(context);
				},
			},
		);
		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
	});

	it("should set the last login method cookie for email OTP", async () => {
		const otp = "123456";
		const { client, cookieSetter, testUser } = await getTestInstance(
			{
				plugins: [
					lastLoginMethod(),
					emailOTP({
						generateOTP: () => otp,
						async sendVerificationOTP() {},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [lastLoginMethodClient(), emailOTPClient()],
				},
			},
		);

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "sign-in",
		});

		const headers = new Headers();
		await client.signIn.emailOtp(
			{
				email: testUser.email,
				otp,
			},
			{
				onSuccess: cookieSetter(headers),
			},
		);

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("email-otp");
	});

	it("should set the last login method cookie for username sign-in", async () => {
		const { client, cookieSetter } = await getTestInstance(
			{ plugins: [lastLoginMethod(), username()] },
			{
				clientOptions: {
					plugins: [lastLoginMethodClient(), usernameClient()],
				},
			},
		);
		await client.signUp.email({
			email: "uname@test.com",
			password: "password123",
			name: "Uname",
			username: "uname_user",
		});

		const headers = new Headers();
		await client.signIn.username(
			{ username: "uname_user", password: "password123" },
			{ onSuccess: cookieSetter(headers) },
		);

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("username");
	});

	it("should set the last login method cookie for phone number sign-in", async () => {
		const { auth, client, cookieSetter } = await getTestInstance({
			plugins: [lastLoginMethod(), phoneNumber()],
		});
		const created = await auth.api.signUpEmail({
			body: {
				email: "phone@test.com",
				password: "password123",
				name: "Phone",
			},
		});
		await (await auth.$context).internalAdapter.updateUser(created.user.id, {
			phoneNumber: "+251911121314",
			phoneNumberVerified: true,
		});

		const headers = new Headers();
		await client.$fetch("/sign-in/phone-number", {
			method: "POST",
			body: { phoneNumber: "+251911121314", password: "password123" },
			onSuccess: cookieSetter(headers),
		});

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe(
			"phone-number",
		);
	});

	it("should set the last login method for social ID token sign-in", async () => {
		const { auth, client, cookieSetter } = await getTestInstance({
			plugins: [lastLoginMethod({ storeInDatabase: true })],
			socialProviders: {
				google: {
					clientId: "test",
					clientSecret: "test",
					verifyIdToken: async () => true,
				},
			},
		});

		const headers = new Headers();
		const { data } = await client.signIn.social(
			{ provider: "google", idToken: { token: testIdToken } },
			{ onSuccess: cookieSetter(headers) },
		);

		expect(data?.redirect).toBe(false);
		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("google");
		const session = await auth.api.getSession({ headers });
		expect(session?.user.lastLoginMethod).toBe("google");
	});

	it("should set the last login method cookie for siwe", async () => {
		const headers = new Headers();
		await client.siwe.nonce();
		await client.siwe.verify(
			{
				message: siweMessage(),
				signature: "valid_signature",
				email: "user@example.com",
			},
			{
				onSuccess(context) {
					cookieSetter(headers)(context);
				},
			},
		);
		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("siwe");
	});

	it("should set the last login method cookie for magic-link", async () => {
		let magicLinkEmail = { email: "", token: "", url: "" };
		const { client, cookieSetter, testUser } = await getTestInstance(
			{
				plugins: [
					lastLoginMethod(),
					magicLink({
						async sendMagicLink(data) {
							magicLinkEmail = data;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [lastLoginMethodClient(), magicLinkClient()],
				},
			},
		);
		await client.signIn.magicLink({
			email: testUser.email,
		});
		const token = new URL(magicLinkEmail.url).searchParams.get("token") || "";
		const headers = new Headers();
		await client.$fetch("/magic-link/verify", {
			method: "GET",
			query: {
				token,
				callbackURL: "/callback",
			},
			onError(context) {
				expect(context.response.status).toBe(302);
				cookieSetter(headers)(context as any);
				const cookies = parseSetCookieHeader(
					context.response.headers.get("set-cookie") || "",
				);
				const lastMethod = cookies.get(
					"better-auth.last_used_login_method",
				)?.value;
				expect(lastMethod).toBe("magic-link");
			},
		});
	});

	it("should set the last login method for magic-link in the database", async () => {
		let magicLinkEmail = { email: "", token: "", url: "" };
		const { client, auth, testUser } = await getTestInstance(
			{
				plugins: [
					lastLoginMethod({ storeInDatabase: true }),
					magicLink({
						async sendMagicLink(data) {
							magicLinkEmail = data;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [magicLinkClient()],
				},
			},
		);
		await client.signIn.magicLink({
			email: testUser.email,
		});
		const token = new URL(magicLinkEmail.url).searchParams.get("token") || "";
		let sessionToken = "";
		await client.magicLink.verify(
			{
				query: { token },
			},
			{
				onSuccess(context) {
					const data = context.data as { token?: string };
					if (data?.token) {
						sessionToken = data.token;
					}
				},
				onError(context) {
					// magic-link verify redirects with 302, extract session from set-cookie
					if (context.response.status === 302) {
						const cookies = parseSetCookieHeader(
							context.response.headers.get("set-cookie") || "",
						);
						const sessionCookie = cookies.get("better-auth.session_token");
						if (sessionCookie?.value) {
							sessionToken = sessionCookie.value;
						}
					}
				},
			},
		);
		expect(sessionToken).toBeTruthy();
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${sessionToken}`,
			}),
		});
		expect((session?.user as any).lastLoginMethod).toBe("magic-link");
	});

	it("should set the last login method in the database", async () => {
		const { client, auth } = await getTestInstance({
			plugins: [lastLoginMethod({ storeInDatabase: true })],
		});
		const data = await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ throw: true },
		);
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${data.token}`,
			}),
		});
		expect(session?.user.lastLoginMethod).toBe("email");
	});

	it("should set the last login method for siwe in the database", async () => {
		const { client, auth } = await getTestInstance(
			{
				plugins: [
					lastLoginMethod({ storeInDatabase: true }),
					siwe({
						domain: SIWE_DOMAIN,
						async getNonce() {
							return SIWE_NONCE;
						},
						async verifyMessage({ signature }) {
							return signature === "valid_signature";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [siweClient()],
				},
			},
		);
		await client.siwe.nonce();
		const { data } = await client.siwe.verify({
			message: siweMessage(),
			signature: "valid_signature",
			email: "user@example.com",
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${data?.token}`,
			}),
		});
		expect(session?.user.lastLoginMethod).toBe("siwe");
	});

	it("should NOT set the last login method cookie on failed authentication", async () => {
		const headers = new Headers();
		const response = await client.signIn.email(
			{
				email: testUser.email,
				password: "wrong-password",
			},
			{
				onError(context) {
					cookieSetter(headers)(context);
				},
			},
		);

		expect(response.error).toBeDefined();

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
	});

	it("should NOT set the last login method cookie on failed OAuth callback", async () => {
		const headers = new Headers();
		const response = await client.$fetch("/callback/google", {
			method: "GET",
			query: {
				code: "invalid-code",
				state: "invalid-state",
			},
			onError(context) {
				cookieSetter(headers)(context);
			},
		});

		expect(response.error).toBeDefined();

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
	});

	it("should ignore missing path in after hooks", async () => {
		const plugin = lastLoginMethod();
		const handler = plugin.hooks?.after?.[0]?.handler;
		const setCookie = vi.fn();

		await expect(
			handler?.({
				path: undefined,
				setCookie,
				context: {
					responseHeaders: undefined,
					authCookies: {
						sessionToken: {
							name: "better-auth.session_token",
							attributes: {},
						},
					},
				},
			} as any),
		).resolves.toBeUndefined();

		expect(setCookie).not.toHaveBeenCalled();
	});

	it("should ignore missing path in database hooks", async () => {
		const updateUser = vi.fn();
		const plugin = lastLoginMethod({ storeInDatabase: true });
		const initResult = await plugin.init?.({
			internalAdapter: {
				updateUser,
			},
			logger: {
				error: vi.fn(),
			},
		} as any);
		const userCreateBefore =
			initResult?.options?.databaseHooks?.user?.create?.before;
		const sessionCreateAfter =
			initResult?.options?.databaseHooks?.session?.create?.after;

		await expect(
			userCreateBefore?.(
				{
					email: "test@example.com",
				} as any,
				{
					path: undefined,
				} as any,
			),
		).resolves.toBeUndefined();

		await expect(
			sessionCreateAfter?.(
				{
					userId: "user-123",
				} as any,
				{
					path: undefined,
				} as any,
			),
		).resolves.toBeUndefined();

		expect(updateUser).not.toHaveBeenCalled();
	});

	it("should normalize missing path for custom resolver in database hooks", async () => {
		const customResolveMethod = vi.fn((ctx) => {
			return ctx.path.startsWith("/magic-link") ? "magic-link" : null;
		});
		const updateUser = vi.fn();
		const plugin = lastLoginMethod({
			storeInDatabase: true,
			customResolveMethod,
		});
		const initResult = await plugin.init?.({
			internalAdapter: {
				updateUser,
			},
			logger: {
				error: vi.fn(),
			},
		} as any);
		const userCreateBefore =
			initResult?.options?.databaseHooks?.user?.create?.before;
		const sessionCreateAfter =
			initResult?.options?.databaseHooks?.session?.create?.after;

		await expect(
			userCreateBefore?.(
				{
					email: "test@example.com",
				} as any,
				{
					path: undefined,
				} as any,
			),
		).resolves.toBeUndefined();

		await expect(
			sessionCreateAfter?.(
				{
					userId: "user-123",
				} as any,
				{
					path: undefined,
				} as any,
			),
		).resolves.toBeUndefined();

		expect(customResolveMethod).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				path: "",
			}),
		);
		expect(customResolveMethod).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				path: "",
			}),
		);
		expect(updateUser).not.toHaveBeenCalled();
	});

	it("should update the last login method in the database on subsequent logins", async () => {
		const { client, auth } = await getTestInstance({
			plugins: [lastLoginMethod({ storeInDatabase: true })],
		});

		await client.signUp.email(
			{
				email: "test@example.com",
				password: "password123",
				name: "Test User",
			},
			{ throw: true },
		);

		const emailSignInData = await client.signIn.email(
			{
				email: "test@example.com",
				password: "password123",
			},
			{ throw: true },
		);

		let session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${emailSignInData.token}`,
			}),
		});
		expect((session?.user as any).lastLoginMethod).toBe("email");

		await client.signOut();

		const emailSignInData2 = await client.signIn.email(
			{
				email: "test@example.com",
				password: "password123",
			},
			{ throw: true },
		);

		session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${emailSignInData2.token}`,
			}),
		});

		expect((session?.user as any).lastLoginMethod).toBe("email");
	});

	it("should update the last login method in the database on subsequent logins with email and OAuth", async () => {
		const { client, auth, cookieSetter } = await getTestInstance({
			plugins: [lastLoginMethod({ storeInDatabase: true })],
			account: {
				accountLinking: {
					enabled: true,
					trustedProviders: ["google"],
				},
			},
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: { ...user, emailVerified: true },
						}),
					},
				},
			},
		});

		await client.signUp.email(
			{
				email: "github-issue-demo@example.com",
				password: "password123",
				name: "GitHub Issue Demo User",
			},
			{ throw: true },
		);

		const emailSignInData = await client.signIn.email(
			{
				email: "github-issue-demo@example.com",
				password: "password123",
			},
			{ throw: true },
		);

		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${emailSignInData.token}`,
			}),
		});

		expect((session?.user as any).lastLoginMethod).toBe("email");

		await client.signOut();

		const oAuthHeaders = new Headers();
		const signInRes = await client.signIn.social({
			provider: "google",
			callbackURL: "/callback",
			fetchOptions: {
				onSuccess: cookieSetter(oAuthHeaders),
			},
		});
		expect(signInRes.data).toMatchObject({
			url: expect.stringContaining("google.com"),
			redirect: true,
		});
		const state = new URL(signInRes.data!.url!).searchParams.get("state") || "";

		const headers = new Headers();
		await client.$fetch("/callback/google", {
			query: {
				state,
				code: "test",
			},
			headers: oAuthHeaders,
			method: "GET",
			onError(context) {
				expect(context.response.status).toBe(302);
				const location = context.response.headers.get("location");
				expect(location).toBeDefined();

				cookieSetter(headers)(context as any);

				const cookies = parseSetCookieHeader(
					context.response.headers.get("set-cookie") || "",
				);
				const lastLoginMethod = cookies.get(
					"better-auth.last_used_login_method",
				)?.value;
				if (lastLoginMethod) {
					expect(lastLoginMethod).toBe("google");
				}
			},
		});

		const oauthSession = await client.getSession({
			fetchOptions: {
				headers: headers,
			},
		});
		expect((oauthSession?.data?.user as any).lastLoginMethod).toBe("google");
	});

	it("should set the last login method for generic OAuth provider with /callback/:providerId", async () => {
		const { client, cookieSetter } = await getTestInstance(
			{
				plugins: [
					lastLoginMethod({ storeInDatabase: true }),
					genericOAuth({
						config: [
							{
								providerId: "my-provider-id",
								clientId: "test-client-id",
								clientSecret: "test-client-secret",
								authorizationUrl:
									"https://provider.example.com/oauth/authorize",
								tokenUrl: "https://provider.example.com/oauth/token",
								scopes: ["openid", "profile", "email"],
								async getUserInfo(token) {
									return {
										id: "provider-user-123",
										name: "Generic OAuth User",
										email: "generic@example.com",
										image: "https://example.com/avatar.jpg",
										emailVerified: true,
									};
								},
							},
						],
					}),
				],
			},
			{
				clientOptions: {
					plugins: [lastLoginMethodClient()],
				},
			},
		);

		const oAuthHeaders = new Headers();
		const signInRes = await client.signIn.social({
			provider: "my-provider-id",
			fetchOptions: {
				onSuccess: cookieSetter(oAuthHeaders),
			},
		});
		const state = new URL(signInRes.data!.url!).searchParams.get("state") || "";

		const headers = new Headers();
		await client.$fetch("/callback/my-provider-id", {
			query: {
				state,
				code: "test",
			},
			headers: oAuthHeaders,
			method: "GET",
			onError(context) {
				expect(context.response.status).toBe(302);
				const location = context.response.headers.get("location");
				expect(location).toBeDefined();

				cookieSetter(headers)(context as any);

				const cookies = parseSetCookieHeader(
					context.response.headers.get("set-cookie") || "",
				);
				const lastLoginMethod = cookies.get(
					"better-auth.last_used_login_method",
				)?.value;
				if (lastLoginMethod) {
					expect(lastLoginMethod).toBe("my-provider-id");
				}
			},
		});

		const oauthSession = await client.getSession({
			fetchOptions: {
				headers: headers,
			},
		});
		expect((oauthSession?.data?.user as any).lastLoginMethod).toBe(
			"my-provider-id",
		);
	});

	describe("beforeStoreCookie hook", () => {
		it("should set cookie when beforeStoreCookie returns true", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => true,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should NOT set cookie when beforeStoreCookie returns false", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => false,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
		});

		it("should set cookie when beforeStoreCookie returns Promise<true>", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: async () => {
								await new Promise((resolve) => setTimeout(resolve, 10));
								return true;
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should NOT set cookie when beforeStoreCookie returns Promise<false>", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: async () => {
								await new Promise((resolve) => setTimeout(resolve, 10));
								return false;
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
		});

		it("should set cookie when beforeStoreCookie is undefined (default behavior)", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [lastLoginMethod()],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should conditionally set cookie based on login method", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: (_ctx, lastUsedLoginMethod) => {
								// Only allow storing for email logins
								return lastUsedLoginMethod === "email";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Email login should set cookie
			const emailHeaders = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(emailHeaders)(context);
					},
				},
			);

			const emailCookies = parseCookies(emailHeaders.get("cookie") || "");
			expect(emailCookies.get("better-auth.last_used_login_method")).toBe(
				"email",
			);

			// OAuth login should NOT set cookie
			const oAuthHeaders = new Headers();
			const signInRes = await client.signIn.social({
				provider: "google",
				callbackURL: "/callback",
				fetchOptions: {
					onSuccess: cookieSetter(oAuthHeaders),
				},
			});
			const state =
				new URL(signInRes.data!.url!).searchParams.get("state") || "";

			const oauthHeaders = new Headers();
			await client.$fetch("/callback/google", {
				query: {
					state,
					code: "test",
				},
				headers: oAuthHeaders,
				method: "GET",
				onError(context) {
					cookieSetter(oauthHeaders)(context as any);
				},
			});

			const oauthCookies = parseCookies(oauthHeaders.get("cookie") || "");
			expect(
				oauthCookies.get("better-auth.last_used_login_method"),
			).toBeUndefined();
		});

		it("should conditionally set cookie based on context properties", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: (ctx) => {
								// Only allow storing if path contains "sign-in"
								return ctx.path.includes("sign-in");
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Sign-in should set cookie
			const signInHeaders = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(signInHeaders)(context);
					},
				},
			);

			const signInCookies = parseCookies(signInHeaders.get("cookie") || "");
			expect(signInCookies.get("better-auth.last_used_login_method")).toBe(
				"email",
			);
		});

		it("should allow different behavior for different login methods", async () => {
			const allowedMethods = new Set(["email", "google"]);
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: (_ctx, lastUsedLoginMethod) => {
								return allowedMethods.has(lastUsedLoginMethod);
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Email login should set cookie
			const emailHeaders = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(emailHeaders)(context);
					},
				},
			);

			const emailCookies = parseCookies(emailHeaders.get("cookie") || "");
			expect(emailCookies.get("better-auth.last_used_login_method")).toBe(
				"email",
			);

			// Google OAuth should set cookie
			const oAuthHeaders = new Headers();
			const signInRes = await client.signIn.social({
				provider: "google",
				callbackURL: "/callback",
				fetchOptions: {
					onSuccess: cookieSetter(oAuthHeaders),
				},
			});
			const state =
				new URL(signInRes.data!.url!).searchParams.get("state") || "";

			const oauthHeaders = new Headers();
			await client.$fetch("/callback/google", {
				query: {
					state,
					code: "test",
				},
				headers: oAuthHeaders,
				method: "GET",
				onError(context) {
					cookieSetter(oauthHeaders)(context as any);
					const cookies = parseSetCookieHeader(
						context.response.headers.get("set-cookie") || "",
					);
					const lastLoginMethodCookie = cookies.get(
						"better-auth.last_used_login_method",
					)?.value;
					if (lastLoginMethodCookie) {
						expect(lastLoginMethodCookie).toBe("google");
					}
				},
			});

			const oauthCookies = parseCookies(oauthHeaders.get("cookie") || "");
			expect(oauthCookies.get("better-auth.last_used_login_method")).toBe(
				"google",
			);
		});

		it("should handle dynamic consent changes between logins", async () => {
			let consentGiven = false;
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => consentGiven,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// First login without consent - cookie should NOT be set
			const headers1 = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers1)(context);
					},
				},
			);

			const cookies1 = parseCookies(headers1.get("cookie") || "");
			expect(
				cookies1.get("better-auth.last_used_login_method"),
			).toBeUndefined();

			// Simulate user giving consent
			consentGiven = true;

			// Second login with consent - cookie should be set
			await client.signOut({ fetchOptions: { headers: headers1 } });
			const headers2 = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers2)(context);
					},
				},
			);

			const cookies2 = parseCookies(headers2.get("cookie") || "");
			expect(cookies2.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should handle falsy return values correctly", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => {
								// Test various falsy values
								return 0 as any; // TypeScript allows this, but runtime will treat as false
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			// 0 is falsy, so cookie should NOT be set
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
		});

		it("should handle truthy return values correctly", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => {
								// Test truthy value
								return 1 as any; // TypeScript allows this, runtime will treat as true
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			// 1 is truthy, so cookie should be set
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should receive correct context and lastUsedLoginMethod parameters", async () => {
			let receivedContext: any = null;
			let receivedMethod: string | null = null;

			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: (ctx, lastUsedLoginMethod) => {
								receivedContext = ctx;
								receivedMethod = lastUsedLoginMethod;
								return true;
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			expect(receivedContext).toBeDefined();
			expect(receivedContext.path).toBe("/sign-in/email");
			expect(receivedMethod).toBe("email");
		});

		it("should work correctly with sign-up flow", async () => {
			const { client, cookieSetter } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: (_ctx, lastUsedLoginMethod) => {
								// Only allow for sign-up
								return lastUsedLoginMethod === "email";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signUp.email(
				{
					email: "newuser@example.com",
					password: "password123",
					name: "New User",
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should handle async operations in beforeStoreCookie", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: async (_ctx, lastUsedLoginMethod) => {
								// Simulate async GDPR check
								await new Promise((resolve) => setTimeout(resolve, 50));
								// Simulate checking user consent from database
								return lastUsedLoginMethod === "email";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should NOT set cookie when beforeStoreCookie throws an error", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: () => {
								throw new Error("GDPR check failed");
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Error should be caught gracefully, authentication should succeed, but cookie should not be set
			const headers = new Headers();
			let responseHeaders: Headers | null = null;
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
						responseHeaders = context.response.headers;
					},
				},
			);

			// Verify cookie is not set
			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();

			// Also check response headers
			if (responseHeaders) {
				const setCookieHeader =
					(responseHeaders as Headers).get("set-cookie") || "";
				const setCookie = parseSetCookieHeader(setCookieHeader);
				expect(
					setCookie.get("better-auth.last_used_login_method"),
				).toBeUndefined();
			}
		});

		it("should NOT set cookie when beforeStoreCookie returns a rejected promise", async () => {
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: async () => {
								await new Promise((resolve) => setTimeout(resolve, 10));
								throw new Error("GDPR check failed");
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Error should be caught gracefully, authentication should succeed, but cookie should not be set
			const headers = new Headers();
			let responseHeaders: Headers | null = null;
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
						responseHeaders = context.response.headers;
					},
				},
			);

			// Verify cookie is not set
			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();

			// Also check response headers
			if (responseHeaders) {
				const setCookieHeader =
					(responseHeaders as Headers).get("set-cookie") || "";
				const setCookie = parseSetCookieHeader(setCookieHeader);
				expect(
					setCookie.get("better-auth.last_used_login_method"),
				).toBeUndefined();
			}
		});

		it("should handle complex GDPR consent logic", async () => {
			const userConsents = new Map<string, boolean>();
			userConsents.set("test-gdpr@example.com", true);

			const { client, cookieSetter } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							beforeStoreCookie: async (ctx, lastUsedLoginMethod) => {
								// Simulate checking user consent from database
								// Since ctx.body might not be available in the hook context,
								// we'll use a simpler approach: check based on login method
								// In a real scenario, you'd look up the user's consent from the database
								// based on the session or user ID from ctx
								return lastUsedLoginMethod === "email";
							},
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			// Create user with consent first
			await client.signUp.email(
				{
					email: "test-gdpr@example.com",
					password: "password123",
					name: "Test GDPR User",
				},
				{ throw: true },
			);

			// User with consent - email login should work
			const headers1 = new Headers();
			await client.signIn.email(
				{
					email: "test-gdpr@example.com",
					password: "password123",
				},
				{
					onSuccess(context) {
						cookieSetter(headers1)(context);
					},
				},
			);

			const cookies1 = parseCookies(headers1.get("cookie") || "");
			expect(cookies1.get("better-auth.last_used_login_method")).toBe("email");
		});

		it("should work correctly with custom cookie name", async () => {
			const customCookieName = "custom.last_login_method";
			const { client, cookieSetter, testUser } = await getTestInstance(
				{
					plugins: [
						lastLoginMethod({
							cookieName: customCookieName,
							beforeStoreCookie: () => true,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [lastLoginMethodClient()],
					},
				},
			);

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess(context) {
						cookieSetter(headers)(context);
					},
				},
			);

			const cookies = parseCookies(headers.get("cookie") || "");
			expect(cookies.get(customCookieName)).toBe("email");
			expect(cookies.get("better-auth.last_used_login_method")).toBeUndefined();
		});

		it("should combine beforeStoreCookie with storeInDatabase correctly", async () => {
			const { client, auth } = await getTestInstance({
				plugins: [
					lastLoginMethod({
						storeInDatabase: true,
						beforeStoreCookie: (_ctx, lastUsedLoginMethod) => {
							// Only store cookie for email, but database will store anyway
							return lastUsedLoginMethod === "email";
						},
					}),
				],
			});

			const data = await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{ throw: true },
			);

			const session = await auth.api.getSession({
				headers: new Headers({
					authorization: `Bearer ${data.token}`,
				}),
			});

			// Database should still store even if cookie is blocked
			expect(session?.user.lastLoginMethod).toBe("email");
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9276
	 */
	it("should clear cross-subdomain cookies by including the domain attribute", async () => {
		const { client, testUser } = await getTestInstance(
			{
				baseURL: "https://auth.example.com",
				advanced: {
					crossSubDomainCookies: {
						enabled: true,
						domain: "example.com",
					},
				},
				plugins: [lastLoginMethod()],
			},
			{
				clientOptions: {
					plugins: [lastLoginMethodClient({ domain: "example.com" })],
				},
			},
		);

		// Step 1: Sign in to get the cookie set with domain attribute
		let setCookieHeader = "";
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onResponse(context) {
					setCookieHeader = context.response.headers.get("set-cookie") || "";
				},
			},
		);

		// Verify the server sets the cookie with Domain=example.com
		expect(setCookieHeader).toContain(
			"better-auth.last_used_login_method=email",
		);
		expect(setCookieHeader).toContain("Domain=example.com");

		// Step 2: Simulate clearing the cookie on the client side.
		// Mock document.cookie to capture the string the client writes.
		let writtenCookie = "";
		const originalDescriptor = Object.getOwnPropertyDescriptor(
			globalThis,
			"document",
		);

		Object.defineProperty(globalThis, "document", {
			value: {},
			writable: true,
			configurable: true,
		});

		Object.defineProperty(globalThis.document, "cookie", {
			get() {
				return "better-auth.last_used_login_method=email";
			},
			set(val: string) {
				writtenCookie = val;
			},
			configurable: true,
		});

		client.clearLastUsedLoginMethod();

		// Restore
		if (originalDescriptor) {
			Object.defineProperty(globalThis, "document", originalDescriptor);
		} else {
			globalThis.document = undefined as any;
		}

		// The written cookie MUST include the domain to properly expire
		// a cross-subdomain cookie.
		expect(writtenCookie).toContain("domain=example.com");
	});

	it("should handle multiple set-cookie headers correctly", async () => {
		const multiCookiePlugin = {
			id: "multi-cookie-test",
			hooks: {
				after: [
					{
						matcher() {
							return true;
						},
						handler: createAuthMiddleware(async (ctx) => {
							const setCookieHeaders =
								ctx.context.responseHeaders?.getSetCookie?.() || [];
							const sessionTokenName =
								ctx.context.authCookies.sessionToken.name;
							const hasSessionToken = setCookieHeaders.some((cookie) =>
								cookie.includes(sessionTokenName),
							);
							if (hasSessionToken) {
								ctx.setCookie("additional-test-cookie", "test-value", {
									maxAge: 60 * 60 * 24 * 30,
									httpOnly: false,
								});
							}
						}),
					},
				],
			},
		};

		const { client, cookieSetter } = await getTestInstance(
			{
				plugins: [multiCookiePlugin, lastLoginMethod()],
			},
			{
				clientOptions: {
					plugins: [lastLoginMethodClient()],
				},
			},
		);

		const headers = new Headers();
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onSuccess(context) {
					cookieSetter(headers)(context);

					const setCookieHeaders =
						context.response.headers.getSetCookie?.() || [];
					expect(setCookieHeaders.length).toBeGreaterThan(1);

					const cookieStrings = setCookieHeaders.join(";");
					expect(cookieStrings).toContain("additional-test-cookie=test-value");
					expect(cookieStrings).toContain(
						"better-auth.last_used_login_method=email",
					);
				},
			},
		);

		const cookies = parseCookies(headers.get("cookie") || "");
		expect(cookies.get("better-auth.last_used_login_method")).toBe("email");
		expect(cookies.get("additional-test-cookie")).toBe("test-value");
	});
});
