import type { GoogleProfile } from "@better-auth/core/social-providers";
import { betterFetch } from "@better-fetch/fetch";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { OAuth2Server } from "oauth2-mock-server";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import * as apiModule from "../../api";
import { signJWT } from "../../crypto";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { genericOAuth } from "../generic-oauth";
import { siwe } from "../siwe";
import { siweClient } from "../siwe/client";
import { anonymous } from ".";
import { anonymousClient } from "./client";

/**
 * Drops the session cookie while keeping every other cookie (notably the OAuth
 * `state` cookie). This reproduces the callback an Expo in-app browser makes:
 * it carries the state cookie forwarded by the auth proxy but never the
 * `httpOnly` session cookie, which was set on the originating app request.
 */
function stripSessionCookie(
	headers: Headers,
	sessionCookiePrefix = "better-auth.session_token",
): Headers {
	const result = new Headers(headers);
	const kept = (headers.get("cookie") ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part && !part.startsWith(sessionCookiePrefix));
	result.delete("cookie");
	if (kept.length) {
		result.set("cookie", kept.join("; "));
	}
	return result;
}

let testIdToken: string;
let handlers: ReturnType<typeof http.post>[];

const server = setupServer();

beforeAll(async () => {
	const data: GoogleProfile = {
		email: "user@email.com",
		email_verified: true,
		name: "First Last",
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
		given_name: "First",
		family_name: "Last",
	};
	testIdToken = await signJWT(data, DEFAULT_SECRET);

	handlers = [
		http.post("https://oauth2.googleapis.com/token", () => {
			return HttpResponse.json({
				access_token: "test",
				refresh_token: "test",
				id_token: testIdToken,
			});
		}),
	];

	server.listen({ onUnhandledRequest: "bypass" });
	server.use(...handlers);
});

afterEach(() => {
	vi.restoreAllMocks();
	server.resetHandlers();
	server.use(...handlers);
});

afterAll(() => server.close());

describe("anonymous", async () => {
	const linkAccountFn = vi.fn();
	const { client, sessionSetter, testUser, cookieSetter, auth } =
		await getTestInstance(
			{
				plugins: [
					anonymous({
						async onLinkAccount(data) {
							linkAccountFn(data);
						},
						schema: {
							user: {
								fields: {
									isAnonymous: "is_anon",
								},
							},
						},
					}),
				],
				socialProviders: {
					google: {
						clientId: "test",
						clientSecret: "test",
					},
				},
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
	const headers = new Headers();

	it("should sign in anonymously", async () => {
		await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.session).toBeDefined();
		expect(session.data?.user.isAnonymous).toBe(true);
	});

	it("uses a namespaced placeholder email by default", async () => {
		const result = await client.signIn.anonymous();

		expect(result.data?.user.email).toMatch(
			/^[^@]+@anonymous\.placeholder\.invalid$/,
		);
	});

	it("should reject anonymous sign-in when validateUserInfo returns error", async () => {
		const { client } = await getTestInstance(
			{
				user: {
					validateUserInfo({ source }) {
						if (source.method !== "anonymous") {
							return;
						}
						expect(source.action).toBe("create-user");
						return {
							error: "anonymous_blocked",
							errorDescription: "Anonymous users are not allowed",
						};
					},
				},
				plugins: [anonymous()],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
				disableTestUser: true,
			},
		);

		const res = await client.signIn.anonymous();
		expect(res.error?.code).toBe("anonymous_blocked");
		expect(res.error?.message).toBe("Anonymous users are not allowed");
	});

	it("link anonymous user account", async () => {
		expect(linkAccountFn).toHaveBeenCalledTimes(0);
		await client.signIn.email(testUser, {
			headers,
		});
		expect(linkAccountFn).toHaveBeenCalledWith(expect.any(Object));
		linkAccountFn.mockClear();
	});

	it("should link in social sign on", async () => {
		const headers = new Headers();
		await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});

		await client.getSession({
			fetchOptions: {
				headers,
			},
		});

		const singInRes = await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		const state = new URL(singInRes.data?.url || "").searchParams.get("state");
		await client.$fetch("/callback/google", {
			query: {
				state,
				code: "test",
			},
			headers,
		});
		expect(linkAccountFn).toHaveBeenCalledWith(expect.any(Object));
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8692
	 */
	it("should link the anonymous account on social sign-in when the callback has no session cookie (Expo)", async () => {
		linkAccountFn.mockClear();
		const anonHeaders = new Headers();
		await client.signIn.anonymous({
			fetchOptions: { onSuccess: sessionSetter(anonHeaders) },
		});
		const session = await client.getSession({
			fetchOptions: { headers: anonHeaders },
		});
		expect(session.data?.user.isAnonymous).toBe(true);

		// The before-hook reads the anonymous session from this request's cookie
		// and stashes the user id in the server-only OAuth state.
		const signInRes = await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(anonHeaders),
				headers: anonHeaders,
			},
		});
		const state = new URL(signInRes.data?.url || "").searchParams.get("state");

		// The in-app browser returns to the callback with the state cookie but
		// without the session cookie. Linking must still fire via the OAuth state.
		await client.$fetch("/callback/google", {
			query: { state, code: "test" },
			headers: stripSessionCookie(anonHeaders),
		});

		expect(linkAccountFn).toHaveBeenCalledWith(expect.any(Object));
	});

	it("should ignore a client-supplied anonymousUserId on the OAuth callback", async () => {
		linkAccountFn.mockClear();

		// A real anonymous user whose id an attacker would try to inject.
		const victimHeaders = new Headers();
		const victim = await client.signIn.anonymous({
			fetchOptions: { onSuccess: sessionSetter(victimHeaders) },
		});
		const victimId = victim.data?.user.id;
		expect(victimId).toBeTruthy();

		// The attacker is not anonymous and passes the victim id through the
		// client-controlled additionalData bag.
		const attackerHeaders = new Headers();
		const signInRes = await client.signIn.social({
			provider: "google",
			callbackURL: "/dashboard",
			additionalData: { anonymousUserId: victimId },
			fetchOptions: {
				onSuccess: cookieSetter(attackerHeaders),
				headers: attackerHeaders,
			},
		});
		const state = new URL(signInRes.data?.url || "").searchParams.get("state");
		await client.$fetch("/callback/google", {
			query: { state, code: "test" },
			headers: attackerHeaders,
		});

		// The spoofed id is never read from `serverContext`, so no link fires and
		// the victim survives.
		expect(linkAccountFn).not.toHaveBeenCalled();
		const ctx = await auth.$context;
		const stillThere = await ctx.internalAdapter.findUserById(victimId!);
		expect(stillThere?.id).toBe(victimId);
	});

	it("should call onLinkAccount when anonymous user verifies email", async () => {
		/**
		 * @see https://github.com/better-auth/better-auth/issues/9485
		 */
		const linkAccountFn = vi.fn();
		let verificationToken = "";

		const { client, sessionSetter, auth } = await getTestInstance(
			{
				plugins: [
					anonymous({
						async onLinkAccount(data) {
							linkAccountFn(data);
						},
					}),
				],
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
				emailVerification: {
					autoSignInAfterVerification: true,
					async sendVerificationEmail({ url }) {
						verificationToken = new URL(url).searchParams.get("token") || "";
					},
				},
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
				disableTestUser: true,
			},
		);

		const anonHeaders = new Headers();

		await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(anonHeaders),
			},
		});

		await auth.api.signUpEmail({
			body: {
				email: "newuser@example.com",
				password: "password123",
				name: "New User",
			},
			headers: anonHeaders,
		});

		await auth.api.verifyEmail({
			query: { token: verificationToken },
			headers: anonHeaders,
		});

		expect(linkAccountFn).toHaveBeenCalledTimes(1);
		expect(linkAccountFn).toHaveBeenCalledWith(expect.any(Object));
	});

	it("should link the anonymous account on SIWE sign-in", async () => {
		const onLinkAccount = vi.fn();
		const domain = "example.com";
		const nonce = "A1b2C3d4E5f6G7h8J";
		const { auth, client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({ onLinkAccount }),
					siwe({
						domain,
						getNonce: async () => nonce,
						verifyMessage: async () => true,
					}),
				],
			},
			{
				clientOptions: { plugins: [anonymousClient(), siweClient()] },
				disableTestUser: true,
			},
		);
		const headers = new Headers();
		const anonymousUser = await client.signIn.anonymous({
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});
		const anonymousUserId = anonymousUser.data!.user.id;

		await client.siwe.nonce();
		const { data } = await client.siwe.verify(
			{
				message:
					`${domain} wants you to sign in with your Ethereum account:\n` +
					"0x000000000000000000000000000000000000dEaD\n\n" +
					"Sign in.\n\n" +
					`URI: https://${domain}\n` +
					"Version: 1\n" +
					"Chain ID: 1\n" +
					`Nonce: ${nonce}\n` +
					"Issued At: 2024-01-01T00:00:00.000Z",
				signature: "valid_signature",
			},
			{ headers },
		);

		expect(data?.success).toBe(true);
		expect(onLinkAccount).toHaveBeenCalledOnce();
		expect(onLinkAccount.mock.calls[0]![0]).toMatchObject({
			anonymousUser: { user: { id: anonymousUserId } },
			newUser: { user: { id: data!.user.id } },
		});
		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findUserById(anonymousUserId)).toBeNull();
	});

	it("should work with generateName", async () => {
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({
						generateName() {
							return "i-am-anonymous";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});
		expect(res.data?.user.name).toBe("i-am-anonymous");
	});

	it("should work with generateRandomEmail", async () => {
		const testHeaders = new Headers();
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({
						generateRandomEmail() {
							const id = crypto.randomUUID();
							return `custom-${id}@example.com`;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(testHeaders),
			},
		});
		expect(res.data?.user.email).toMatch(/^custom-[a-f0-9-]+@example\.com$/);
	});

	it("should work with async generateRandomEmail", async () => {
		const testHeaders = new Headers();
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({
						async generateRandomEmail() {
							const id = crypto.randomUUID();
							return `async-${id}@example.com`;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(testHeaders),
			},
		});
		expect(res.data?.user.email).toMatch(/^async-[a-f0-9-]+@example\.com$/);
	});

	it("should throw error if generateRandomEmail returns invalid email", async () => {
		const testHeaders = new Headers();
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({
						generateRandomEmail() {
							return "not-an-email";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);

		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(testHeaders),
			},
		});

		expect(res.error).toBeDefined();
		expect(res.data).toBeNull();
		expect(res.error?.message).toBe(
			"Email was not generated in a valid format",
		);
	});

	it("should throw error if async generateRandomEmail returns invalid email", async () => {
		const testHeaders = new Headers();
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [
					anonymous({
						async generateRandomEmail() {
							return "still-not-an-email";
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);

		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(testHeaders),
			},
		});

		expect(res.error).toBeDefined();
		expect(res.data).toBeNull();
		expect(res.error?.message).toBe(
			"Email was not generated in a valid format",
		);
	});

	it("should not reject first-time anonymous sign-in", async () => {
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [anonymous()],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
		const freshHeaders = new Headers();

		// First-time anonymous sign-in should succeed without 400 error
		const res = await client.signIn.anonymous({
			fetchOptions: {
				onSuccess: sessionSetter(freshHeaders),
			},
		});

		expect(res.data?.user).toBeDefined();
		expect(res.error).toBeNull();

		// Verify session is actually created and contains isAnonymous
		const session = await client.getSession({
			fetchOptions: {
				headers: freshHeaders,
			},
		});
		expect(session.data?.session).toBeDefined();
		expect(session.data?.user.isAnonymous).toBe(true);
	});

	it("should reject subsequent anonymous sign-in attempts once signed in", async () => {
		const { client, sessionSetter } = await getTestInstance(
			{
				plugins: [anonymous()],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);
		const persistentHeaders = new Headers();

		// First sign-in should succeed
		await client.signIn.anonymous({
			fetchOptions: {
				headers: persistentHeaders,
				onSuccess: sessionSetter(persistentHeaders),
			},
		});

		// Verify session is established before testing rejection
		const session = await client.getSession({
			fetchOptions: {
				headers: persistentHeaders,
			},
		});
		expect(session.data?.session).toBeDefined();
		expect(session.data?.user.isAnonymous).toBe(true);

		// Second attempt should be rejected at the endpoint level
		const secondAttempt = await client.signIn.anonymous({
			fetchOptions: {
				headers: persistentHeaders,
			},
		});

		expect(secondAttempt.data).toBeNull();
		expect(secondAttempt.error).toBeDefined();
		expect(secondAttempt.error?.message).toBe(
			"Anonymous users cannot sign in again anonymously",
		);
	});

	describe("anonymous cleanup safeguards", () => {
		function createMiddlewareContext({
			newSessionUser,
			deleteUser,
		}: {
			newSessionUser: Record<string, any>;
			deleteUser: ReturnType<typeof vi.fn>;
		}) {
			return {
				path: "/sign-in/anonymous",
				context: {
					responseHeaders: new Headers({
						"set-cookie":
							"better-auth.session_token=new-token.value; Path=/; HttpOnly",
					}),
					authCookies: {
						sessionToken: {
							name: "better-auth.session_token",
							options: {},
						},
						sessionData: {
							name: "better-auth.session_data",
							options: {},
						},
						dontRememberToken: {
							name: "better-auth.dont_remember",
							options: {},
						},
					},
					newSession: {
						user: newSessionUser,
						session: {
							token: "new-token",
						},
					},
					internalAdapter: {
						deleteUser,
					},
					options: {},
					secret: "secret",
					setNewSession: vi.fn(),
					getPlugin: () => null,
				},
				headers: new Headers(),
				query: {},
				error: vi.fn(),
				json: vi.fn(),
				getSignedCookie: vi.fn(),
				setCookie: vi.fn(),
				setSignedCookie: vi.fn(),
			} as any;
		}

		it("does not delete when the new session is still anonymous", async () => {
			const plugin = anonymous();
			const handler = plugin.hooks?.after?.[0]?.handler;
			const deleteUser = vi.fn();
			const ctx = createMiddlewareContext({
				newSessionUser: {
					id: "anon-user",
					isAnonymous: true,
				},
				deleteUser,
			});

			vi.spyOn(apiModule, "getSessionFromCtx").mockResolvedValue({
				user: {
					id: "anon-user",
					isAnonymous: true,
				},
				session: {
					token: "old-token",
				},
			} as any);

			await handler?.(ctx);

			expect(deleteUser).not.toHaveBeenCalled();
		});

		it("deletes the previous anonymous user when linking a new account", async () => {
			const plugin = anonymous();
			const handler = plugin.hooks?.after?.[0]?.handler;
			const deleteUser = vi.fn();
			const ctx = createMiddlewareContext({
				newSessionUser: {
					id: "linked-user",
					isAnonymous: false,
				},
				deleteUser,
			});

			vi.spyOn(apiModule, "getSessionFromCtx").mockResolvedValue({
				user: {
					id: "anon-user",
					isAnonymous: true,
				},
				session: {
					token: "old-token",
				},
			} as any);

			await handler?.(ctx);

			expect(deleteUser).toHaveBeenCalledWith("anon-user");
		});
	});
});

/**
 * Generic OAuth providers register as social providers, so they sign in through
 * `/sign-in/social` and return on `/callback/:providerId`. The cookie-less Expo
 * callback must still link the anonymous account on that path.
 *
 * @see https://github.com/better-auth/better-auth/issues/8692
 */
describe("anonymous linking through generic oauth (Expo)", async () => {
	const linkAccountFn = vi.fn();
	const providerId = "test";
	const server = new OAuth2Server();
	await server.start();
	const port = Number(server.issuer.url?.split(":")[2]!);

	afterAll(async () => {
		await server.stop();
	});

	const { client, sessionSetter, cookieSetter, customFetchImpl } =
		await getTestInstance(
			{
				plugins: [
					anonymous({
						async onLinkAccount(data) {
							linkAccountFn(data);
						},
					}),
					genericOAuth({
						config: [
							{
								providerId,
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "test-client-id",
								clientSecret: "test-client-secret",
								pkce: true,
							},
						],
					}),
				],
			},
			{
				clientOptions: {
					plugins: [anonymousClient()],
				},
			},
		);

	beforeAll(async () => {
		await server.issuer.keys.generate("RS256");
		// Only the ID token has an audience, so align its subject with UserInfo.
		server.service.on("beforeTokenSigning", (token) => {
			if (token.payload.aud) token.payload.sub = "anon-generic-oauth";
		});
	});

	server.service.on("beforeUserinfo", (userInfoResponse) => {
		userInfoResponse.body = {
			email: "anon-generic-oauth@test.com",
			name: "Anon Generic OAuth",
			sub: "anon-generic-oauth",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	it("links the anonymous account when the callback lacks the session cookie", async () => {
		linkAccountFn.mockClear();
		const anonHeaders = new Headers();
		await client.signIn.anonymous({
			fetchOptions: { onSuccess: sessionSetter(anonHeaders) },
		});

		// Generic providers sign in through /sign-in/social; the before-hook
		// captures the anonymous user id from this request's session cookie.
		const signInRes = await client.signIn.social({
			provider: providerId,
			callbackURL: "http://localhost:3000/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(anonHeaders),
				headers: anonHeaders,
			},
		});

		// Follow the provider redirect to obtain the callback URL (code + state).
		let callbackLocation: string | null = null;
		await betterFetch(signInRes.data?.url || "", {
			method: "GET",
			redirect: "manual",
			onError(context) {
				callbackLocation = context.response.headers.get("location");
			},
		});
		if (!callbackLocation) throw new Error("No redirect location found");

		// Return to the callback without the session cookie (Expo in-app browser).
		await betterFetch(callbackLocation, {
			method: "GET",
			customFetchImpl,
			headers: stripSessionCookie(anonHeaders),
			onError() {},
		});

		expect(linkAccountFn).toHaveBeenCalledWith(expect.any(Object));
	});
});

describe("anonymous sign-in origin validation", async () => {
	const { auth } = await getTestInstance(
		{
			plugins: [anonymous()],
			advanced: {
				disableCSRFCheck: false,
				disableOriginCheck: false,
			},
		},
		{
			disableTestUser: true,
		},
	);
	const signIn = (headers?: Record<string, string>) =>
		auth.handler(
			new Request("http://localhost:3000/api/auth/sign-in/anonymous", {
				method: "POST",
				headers,
			}),
		);

	it("should reject a request from an untrusted origin", async () => {
		const response = await signIn({
			origin: "https://untrusted.example",
			"Sec-Fetch-Site": "cross-site",
			"Sec-Fetch-Mode": "no-cors",
		});

		expect(response.status).toBe(403);
		expect(response.headers.getSetCookie()).toEqual([]);
	});

	it("should reject an untrusted origin without Fetch Metadata", async () => {
		const response = await signIn({
			origin: "https://untrusted.example",
		});

		expect(response.status).toBe(403);
	});

	it("should accept a request from the app's own origin", async () => {
		const response = await signIn({
			origin: "http://localhost:3000",
			"Sec-Fetch-Site": "same-origin",
			"Sec-Fetch-Mode": "cors",
		});

		expect(response.status).toBe(200);
	});

	it("should accept a request without origin headers", async () => {
		const response = await signIn();

		expect(response.status).toBe(200);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13694
 */
describe("anonymous sign-in over a stale session cookie", async () => {
	/** Applies `Set-Cookie` headers in order, the way a browser does. */
	function applySetCookies(jar: Map<string, string>, res: Response) {
		for (const header of res.headers.getSetCookie()) {
			const [pair, ...attributes] = header.split(";");
			const index = pair!.indexOf("=");
			const name = pair!.slice(0, index).trim();
			const value = pair!.slice(index + 1).trim();
			const expired = attributes.some((attribute) =>
				/^\s*max-age\s*=\s*0\s*$/i.test(attribute),
			);
			if (expired || !value) {
				jar.delete(name);
			} else {
				jar.set(name, value);
			}
		}
		return new Headers({
			cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
		});
	}

	for (const cookieCache of [false, true]) {
		it(`keeps the new session after the old one was revoked${cookieCache ? " (cookie cache)" : ""}`, async () => {
			const { auth, testUser } = await getTestInstance({
				plugins: [anonymous()],
				session: { cookieCache: { enabled: cookieCache } },
			});
			const signIn = (headers?: Headers) =>
				auth.api.signInEmail({
					body: { email: testUser.email, password: testUser.password },
					headers,
					asResponse: true,
				});

			const browserA = new Map<string, string>();
			const browserB = new Map<string, string>();
			const staleHeaders = applySetCookies(browserA, await signIn());
			const otherHeaders = applySetCookies(browserB, await signIn());
			await auth.api.revokeOtherSessions({ headers: otherHeaders });

			const res = await signIn(staleHeaders);
			expect(res.status).toBe(200);
			const headers = applySetCookies(browserA, res);
			expect(browserA.has("better-auth.session_token")).toBe(true);
			const session = await auth.api.getSession({ headers });
			expect(session?.user.email).toBe(testUser.email);
		});
	}
});
