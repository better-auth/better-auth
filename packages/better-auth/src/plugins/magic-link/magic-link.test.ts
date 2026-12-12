import type { DBTransactionAdapter } from "@better-auth/core/db/adapter";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { hex } from "@better-auth/utils/hex";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthClient } from "../../client";
import { getTestInstance } from "../../test-utils/test-instance";
import { admin } from "../admin";
import { magicLink } from ".";
import { magicLinkClient } from "./client";
import { defaultKeyHasher } from "./utils";

type VerificationEmail = {
	email: string;
	token: string;
	url: string;
	metadata?: Record<string, any>;
};

describe("magic link", async () => {
	let verificationEmail: VerificationEmail = {
		email: "",
		token: "",
		url: "",
	};
	const { customFetchImpl, testUser, sessionSetter } = await getTestInstance({
		plugins: [
			magicLink({
				async sendMagicLink(data) {
					verificationEmail = data;
				},
			}),
		],
	});

	const client = createAuthClient({
		plugins: [magicLinkClient()],
		fetchOptions: {
			customFetchImpl,
		},
		baseURL: "http://localhost:3000",
		basePath: "/api/auth",
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should send magic link", async () => {
		await client.signIn.magicLink({
			email: testUser.email,
		});
		expect(verificationEmail).toMatchObject({
			email: testUser.email,
			url: expect.stringContaining(
				"http://localhost:3000/api/auth/magic-link/verify",
			),
		});
		expect(verificationEmail.metadata).toBeUndefined();
	});

	it("should forward metadata to sendMagicLink", async () => {
		await client.signIn.magicLink({
			email: testUser.email,
			metadata: {
				inviteId: "123",
			},
		});

		expect(verificationEmail).toMatchObject({
			email: testUser.email,
			metadata: {
				inviteId: "123",
			},
		});
	});
	it("should verify magic link", async () => {
		const headers = new Headers();
		const response = await client.magicLink.verify({
			query: {
				token: new URL(verificationEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});
		expect(response.data?.token).toBeDefined();
		const betterAuthCookie = headers.get("set-cookie");
		expect(betterAuthCookie).toBeDefined();
	});

	it("should reject new-user magic link verify when validateUserInfo returns error", async () => {
		let blockedEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};
		const { customFetchImpl } = await getTestInstance(
			{
				user: {
					validateUserInfo({ source }) {
						expect(source.method).toBe("magic-link");
						return {
							error: "magic_link_blocked",
							errorDescription: "Magic link sign-up is not allowed",
						};
					},
				},
				plugins: [
					magicLink({
						async sendMagicLink(data) {
							blockedEmail = data;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [magicLinkClient()],
				},
				disableTestUser: true,
			},
		);
		const blockedClient = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: {
				customFetchImpl,
			},
			baseURL: "http://localhost:3000",
			basePath: "/api/auth",
		});

		await blockedClient.signIn.magicLink({
			email: "new-magic-link@example.com",
		});
		await blockedClient.magicLink.verify(
			{
				query: {
					token: new URL(blockedEmail.url).searchParams.get("token") || "",
				},
			},
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("error=magic_link_blocked");
					expect(location).toContain(
						"error_description=Magic+link+sign-up+is+not+allowed",
					);
				},
			},
		);
	});

	it("shouldn't verify magic link with the same token", async () => {
		await client.magicLink.verify(
			{
				query: {
					token: new URL(verificationEmail.url).searchParams.get("token") || "",
				},
			},
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("?error=INVALID_TOKEN");
				},
			},
		);
	});

	it("shouldn't verify magic link with an expired token", async () => {
		await client.signIn.magicLink({
			email: testUser.email,
		});
		const token = verificationEmail.token;
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(1000 * 60 * 5 + 1);
		await client.magicLink.verify(
			{
				query: {
					token,
					callbackURL: "/callback",
				},
			},
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					const location = context.response.headers.get("location");
					expect(location).toContain("?error=INVALID_TOKEN");
				},
			},
		);
	});

	it("should redirect to errorCallbackURL in case of error", async () => {
		const errorCallbackURL = new URL("http://localhost:3000/error-page");
		errorCallbackURL.searchParams.set("foo", "bar");
		errorCallbackURL.searchParams.set("baz", "qux");

		await client.magicLink.verify(
			{
				query: {
					token: "invalid-token",
					errorCallbackURL: errorCallbackURL.toString(),
				},
			},
			{
				onError(context) {
					expect(context.response.status).toBe(302);

					const location = context.response.headers.get("location");
					expect(location).toBeDefined();

					const url = new URL(location!);
					expect(url.origin).toBe(errorCallbackURL.origin);
					expect(url.pathname).toBe(errorCallbackURL.pathname);
					expect(url.searchParams.get("foo")).toBe("bar");
					expect(url.searchParams.get("baz")).toBe("qux");
					expect(url.searchParams.get("error")).toBe("INVALID_TOKEN");
				},
			},
		);
	});

	it("should sign up with magic link", async () => {
		const email = "new-email@email.com";
		await client.signIn.magicLink({
			email,
			name: "test",
		});
		expect(verificationEmail).toMatchObject({
			email,
			url: expect.stringContaining(
				"http://localhost:3000/api/auth/magic-link/verify",
			),
		});
		const headers = new Headers();
		await client.magicLink.verify({
			query: {
				token: new URL(verificationEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.user).toMatchObject({
			name: "test",
			email: "new-email@email.com",
			emailVerified: true,
		});
	});

	it("should verify email and return emailVerified true in session for existing unverified user", async () => {
		// Create an unverified user with a separate test instance
		const email = "unverified-user@email.com";
		let magicLinkEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};

		const {
			auth,
			customFetchImpl: testFetchImpl,
			sessionSetter: testSessionSetter,
		} = await getTestInstance({
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						magicLinkEmail = data;
					},
				}),
			],
		});

		const testClient = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: {
				customFetchImpl: testFetchImpl,
			},
			baseURL: "http://localhost:3000",
			basePath: "/api/auth",
		});

		const internalAdapter = (await auth.$context).internalAdapter;

		// Create user with emailVerified: false
		const newUser = await auth.api.signUpEmail({
			body: {
				email,
				name: "Unverified User",
				password: "password123",
			},
		});

		expect(newUser.user?.emailVerified).toBe(false);

		// Send magic link
		await testClient.signIn.magicLink({
			email,
		});

		// Verify magic link
		const headers = new Headers();
		const response = await testClient.magicLink.verify({
			query: {
				token: new URL(magicLinkEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: {
				onSuccess: testSessionSetter(headers),
			},
		});

		// Check that the response contains emailVerified: true
		expect(response.data?.user.emailVerified).toBe(true);

		// Also verify session has emailVerified: true
		const session = await testClient.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.user.emailVerified).toBe(true);

		// Verify DB was actually updated
		const updatedUser = await internalAdapter.findUserByEmail(email);
		expect(updatedUser?.user.emailVerified).toBe(true);
	});

	it("should clear an unverified account's password when verify adopts it", async () => {
		// An account created with a password but never email-verified must not keep
		// that password once magic-link verification proves control of the mailbox.
		const email = "unverified-pw-user@email.com";
		const existingPassword = "existing-password-123";
		let magicLinkEmail: VerificationEmail = { email: "", token: "", url: "" };

		const {
			auth,
			customFetchImpl: testFetchImpl,
			sessionSetter: testSessionSetter,
		} = await getTestInstance({
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						magicLinkEmail = data;
					},
				}),
			],
		});

		const testClient = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: { customFetchImpl: testFetchImpl },
			baseURL: "http://localhost:3000",
			basePath: "/api/auth",
		});

		const internalAdapter = (await auth.$context).internalAdapter;

		const created = await auth.api.signUpEmail({
			body: { email, name: "Test User", password: existingPassword },
		});
		const userId = created.user!.id;
		expect(created.user?.emailVerified).toBe(false);
		await internalAdapter.createAccount({
			userId,
			providerId: "google",
			accountId: "attacker-google",
		});

		// Precondition: the password is blocked behind the verification gate.
		await expect(
			auth.api.signInEmail({ body: { email, password: existingPassword } }),
		).rejects.toThrow();

		await testClient.signIn.magicLink({ email });
		const headers = new Headers();
		const response = await testClient.magicLink.verify({
			query: {
				token: new URL(magicLinkEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: { onSuccess: testSessionSetter(headers) },
		});

		// The owner is signed in and the account is verified.
		expect(response.data?.user.emailVerified).toBe(true);
		const session = await testClient.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.emailVerified).toBe(true);

		// Pre-proof account links are gone, so the password no longer works and
		// an OAuth link cannot survive the email-owner proof.
		const accounts = await internalAdapter.findAccounts(userId);
		expect(accounts).toHaveLength(0);
		await expect(
			auth.api.signInEmail({ body: { email, password: existingPassword } }),
		).rejects.toThrow();
	});

	it("should use custom generateToken function", async () => {
		const customGenerateToken = vi.fn(() => "custom_token");

		const { customFetchImpl } = await getTestInstance({
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						verificationEmail = data;
					},
					generateToken: customGenerateToken,
				}),
			],
		});

		const customClient = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: {
				customFetchImpl,
			},
			baseURL: "http://localhost:3000/api/auth",
		});

		await customClient.signIn.magicLink({
			email: testUser.email,
		});

		expect(customGenerateToken).toHaveBeenCalled();
		expect(verificationEmail.token).toBe("custom_token");
	});

	it("should return additional fields", async () => {
		const { customFetchImpl, sessionSetter, auth } = await getTestInstance({
			user: {
				additionalFields: {
					foo: {
						type: "string",
						required: false,
					},
				},
			},
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						verificationEmail = data;
					},
				}),
			],
		});

		const client = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: {
				customFetchImpl,
			},
			baseURL: "http://localhost:3000/api/auth",
		});

		const email = "test-email@test.com";
		await client.signIn.magicLink({
			email,
		});

		const headers = new Headers();
		const response = await client.magicLink.verify({
			query: {
				token: new URL(verificationEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});

		expect(response.data?.user).toBeDefined();
		// @ts-expect-error
		expect(response.data?.user.foo).toBeNull();

		await auth.api.updateUser({
			body: {
				foo: "bar",
			},
			headers,
		});

		await client.signIn.magicLink({
			email,
		});
		{
			const response = await client.magicLink.verify({
				query: {
					token: new URL(verificationEmail.url).searchParams.get("token")!,
				},
				fetchOptions: {
					onSuccess: sessionSetter(headers),
				},
			});

			// @ts-expect-error
			expect(response.data?.user.foo).toBe("bar");
		}
	});
});

describe("magic link verify", async () => {
	const verificationEmail: VerificationEmail[] = [
		{
			email: "",
			token: "",
			url: "",
		},
	];
	const { customFetchImpl, testUser, sessionSetter } = await getTestInstance({
		plugins: [
			magicLink({
				async sendMagicLink(data) {
					verificationEmail.push(data);
				},
			}),
		],
	});

	const client = createAuthClient({
		plugins: [magicLinkClient()],
		fetchOptions: {
			customFetchImpl,
		},
		baseURL: "http://localhost:3000/api/auth",
	});

	it("should verify last magic link", async () => {
		await client.signIn.magicLink({
			email: testUser.email,
		});
		await client.signIn.magicLink({
			email: testUser.email,
		});
		await client.signIn.magicLink({
			email: testUser.email,
		});
		const headers = new Headers();
		const lastEmail = verificationEmail.pop() as VerificationEmail;
		const response = await client.magicLink.verify({
			query: {
				token: new URL(lastEmail.url).searchParams.get("token") || "",
			},
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});
		expect(response.data?.token).toBeDefined();
		const betterAuthCookie = headers.get("set-cookie");
		expect(betterAuthCookie).toBeDefined();
	});
});

describe("magic link verify origin validation", async () => {
	it("should reject untrusted callbackURL on verify", async () => {
		let verificationEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};

		const { customFetchImpl, testUser } = await getTestInstance({
			trustedOrigins: ["http://localhost:3000"],
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						verificationEmail = data;
					},
				}),
			],
			advanced: {
				disableOriginCheck: false,
			},
		});

		const client = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: {
				customFetchImpl,
			},
			baseURL: "http://localhost:3000",
			basePath: "/api/auth",
		});

		await client.signIn.magicLink({
			email: testUser.email,
		});

		const token =
			new URL(verificationEmail.url).searchParams.get("token") || "";
		const res = await client.magicLink.verify({
			query: {
				token,
				callbackURL: "http://malicious.com",
			},
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.message).toBe("Invalid callbackURL");
	});
});

/**
 * A `session.create.before` hook that rejects with an `APIError` (e.g. the
 * admin plugin banning the user) must be forwarded to `errorCallbackURL` the
 * same way a `user.create.before` rejection already is on this endpoint,
 * instead of escaping verify as a raw error response from the auth server.
 *
 * @see https://github.com/better-auth/better-auth/issues/7406
 */
describe("magic link verify session creation errors", async () => {
	it("redirects to errorCallbackURL when session creation is rejected", async () => {
		let verificationEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};
		const { auth, testUser, db } = await getTestInstance({
			trustedOrigins: ["http://localhost:5173"],
			plugins: [
				admin(),
				magicLink({
					async sendMagicLink(data) {
						verificationEmail = data;
					},
				}),
			],
		});

		const user = await db.findOne<{ id: string }>({
			model: "user",
			where: [{ field: "email", value: testUser.email }],
		});
		await db.update({
			model: "user",
			where: [{ field: "id", value: user!.id }],
			update: { banned: true },
		});

		await auth.api.signInMagicLink({
			body: {
				email: testUser.email,
				callbackURL: "http://localhost:5173/",
				errorCallbackURL: "http://localhost:5173/sign-in",
			},
			headers: new Headers(),
		});

		const res = await auth.handler(new Request(verificationEmail.url));
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toContain(
			"http://localhost:5173/sign-in",
		);
		expect(res.headers.get("location")).toContain("error=BANNED_USER");
	});
});

describe("magic link storeToken", async () => {
	it("should store token in hashed", async () => {
		let verificationEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			plugins: [
				magicLink({
					storeToken: "hashed",
					sendMagicLink(data, request) {
						verificationEmail = data;
					},
				}),
			],
		});

		const internalAdapter = (await auth.$context).internalAdapter;
		const { headers } = await signInWithTestUser();
		await auth.api.signInMagicLink({
			body: {
				email: testUser.email,
			},
			headers,
		});
		const hashedToken = await defaultKeyHasher(verificationEmail.token);
		const storedToken = await internalAdapter.findVerificationValue(
			`magic-link:${hashedToken}`,
		);
		expect(storedToken).not.toBeNull();
		const response2 = await auth.api.signInMagicLink({
			body: {
				email: testUser.email,
			},
			headers,
		});
		expect(response2.status).toBe(true);
	});

	it("should store token with custom hasher", async () => {
		let verificationEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			plugins: [
				magicLink({
					storeToken: {
						type: "custom-hasher",
						async hash(token) {
							return token + "hashed";
						},
					},
					sendMagicLink(data, request) {
						verificationEmail = data;
					},
				}),
			],
		});

		const internalAdapter = (await auth.$context).internalAdapter;
		const { headers } = await signInWithTestUser();
		await auth.api.signInMagicLink({
			body: {
				email: testUser.email,
			},
			headers,
		});
		const hashedToken = `${verificationEmail.token}hashed`;
		const storedToken = await internalAdapter.findVerificationValue(
			`magic-link:${hashedToken}`,
		);
		expect(storedToken).not.toBeNull();
		const response2 = await auth.api.signInMagicLink({
			body: {
				email: testUser.email,
			},
			headers,
		});
		expect(response2.status).toBe(true);
	});
});

/**
 * Magic-link tokens are consumed atomically on the first verification call that
 * finds the token: the row is deleted before any subsequent success checks
 * (signup gates, session creation, etc.), so even a verify that ends in
 * `INVALID_TOKEN`, `new_user_signup_disabled`, or `failed_to_create_session`
 * still burns the token. `allowedAttempts` is retained on the options type for
 * backward compatibility but does not multiply redemptions; a token mints at
 * most one session regardless of the value.
 *
 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-hc7v-rggr-4hvx
 */
describe("magic link single-use semantics", async () => {
	async function setup(allowedAttempts?: number) {
		let verificationEmail: VerificationEmail = {
			email: "",
			token: "",
			url: "",
		};
		const { customFetchImpl, testUser, sessionSetter } = await getTestInstance({
			plugins: [
				magicLink({
					...(allowedAttempts !== undefined ? { allowedAttempts } : {}),
					async sendMagicLink(data) {
						verificationEmail = data;
					},
				}),
			],
		});
		const client = createAuthClient({
			plugins: [magicLinkClient()],
			fetchOptions: { customFetchImpl },
			baseURL: "http://localhost:3000",
			basePath: "/api/auth",
		});
		return {
			client,
			testUser,
			sessionSetter,
			getToken: () =>
				new URL(verificationEmail.url).searchParams.get("token") || "",
			triggerSignIn: () => client.signIn.magicLink({ email: testUser.email }),
		};
	}

	it("rejects the second verification with the default allowedAttempts (1)", async () => {
		const { client, sessionSetter, getToken, triggerSignIn } = await setup();
		await triggerSignIn();
		const token = getToken();

		const headers = new Headers();
		const response = await client.magicLink.verify({
			query: { token },
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});
		expect(response.data?.token).toBeDefined();
		expect(headers.get("set-cookie")).toBeDefined();

		await client.magicLink.verify(
			{ query: { token } },
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					expect(context.response.headers.get("location")).toContain(
						"?error=INVALID_TOKEN",
					);
				},
				onSuccess() {
					throw new Error("Should not succeed");
				},
			},
		);
	});

	it("rejects the second verification even when allowedAttempts is set to 3", async () => {
		const { client, sessionSetter, getToken, triggerSignIn } = await setup(3);
		await triggerSignIn();
		const token = getToken();

		const headers = new Headers();
		const response = await client.magicLink.verify({
			query: { token },
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});
		expect(response.data?.token).toBeDefined();

		await client.magicLink.verify(
			{ query: { token } },
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					expect(context.response.headers.get("location")).toContain(
						"?error=INVALID_TOKEN",
					);
				},
				onSuccess() {
					throw new Error("Should not succeed");
				},
			},
		);
	});

	it("rejects the second verification even when allowedAttempts is Infinity", async () => {
		const { client, sessionSetter, getToken, triggerSignIn } =
			await setup(Infinity);
		await triggerSignIn();
		const token = getToken();

		const headers = new Headers();
		await client.magicLink.verify({
			query: { token },
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});

		await client.magicLink.verify(
			{ query: { token } },
			{
				onError(context) {
					expect(context.response.status).toBe(302);
					expect(context.response.headers.get("location")).toContain(
						"?error=INVALID_TOKEN",
					);
				},
				onSuccess() {
					throw new Error("Should not succeed");
				},
			},
		);
	});

	/**
	 * Two HTTP requests that race the same verification token must produce
	 * exactly one session. Reproduces the original race described in the
	 * advisory, where both requests passed the find-check-update sequence
	 * before either consumed the row.
	 *
	 * The interleaving relies on the in-memory adapter yielding control at
	 * each `await` boundary; reverting `signInMagicLink` to its pre-patch
	 * find/update/delete sequence makes this test fail with two session
	 * tokens (verified empirically), so a synthetic scheduling barrier is
	 * unnecessary.
	 */
	it("mints at most one session under concurrent verification of the same token", async () => {
		const { client, getToken, triggerSignIn } = await setup();
		await triggerSignIn();
		const token = getToken();

		const responses = await Promise.all([
			client.magicLink.verify({ query: { token } }),
			client.magicLink.verify({ query: { token } }),
		]);

		const sessionTokens = responses
			.map((r) => r.data?.token)
			.filter((t): t is string => typeof t === "string" && t.length > 0);
		expect(sessionTokens).toHaveLength(1);
	});
});

/**
 * The built-in `/sign-in/email` and `/sign-up/email` routes force-validate the
 * request `Origin` even on cookieless requests (via `formCsrfMiddleware`). The
 * magic-link send endpoint must match that behavior so a cookieless cross-origin
 * POST cannot trigger an outbound magic-link email to an arbitrary address.
 *
 * @see https://github.com/better-auth/better-auth/issues/10304
 */
describe("magic link send origin/CSRF protection", async () => {
	const sendMagicLink = vi.fn(async () => {});
	const { auth, testUser } = await getTestInstance({
		trustedOrigins: ["http://localhost:3000"],
		advanced: {
			disableCSRFCheck: false,
			disableOriginCheck: false,
		},
		plugins: [
			magicLink({
				sendMagicLink,
			}),
		],
	});

	it("should block cross-site navigation to the send endpoint (no cookies)", async () => {
		sendMagicLink.mockClear();
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/magic-link",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Sec-Fetch-Site": "cross-site",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "https://evil.com",
				},
				body: JSON.stringify({ email: "attacker@evil.com" }),
			},
		);

		const response = await auth.handler(maliciousRequest);
		expect(response.status).toBe(403);
		expect(sendMagicLink).not.toHaveBeenCalled();
	});

	it("should reject a cookieless cross-origin POST to the send endpoint", async () => {
		sendMagicLink.mockClear();
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/magic-link",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://evil.com",
				},
				body: JSON.stringify({ email: "attacker@evil.com" }),
			},
		);

		const response = await auth.handler(maliciousRequest);
		expect(response.status).toBe(403);
		expect(sendMagicLink).not.toHaveBeenCalled();
	});

	it("should still allow a cookieless request with no Origin (server-to-server)", async () => {
		sendMagicLink.mockClear();
		const legitimateRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/magic-link",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ email: testUser.email }),
			},
		);

		const response = await auth.handler(legitimateRequest);
		expect(response.status).toBe(200);
		expect(sendMagicLink).toHaveBeenCalledTimes(1);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10916
 */
describe("magic link callback URL encoding", async () => {
	let sent: VerificationEmail = { email: "", token: "", url: "" };
	const { auth, testUser } = await getTestInstance({
		plugins: [
			magicLink({
				async sendMagicLink(data) {
					sent = data;
				},
			}),
		],
	});
	const signIn = async (body: Record<string, string>) => {
		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-in/magic-link", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		expect(response.status).toBe(200);
	};
	const verifyAndGetLocation = async (url: string) => {
		const res = await auth.handler(new Request(url));
		expect(res.status).toBe(302);
		return new URL(res.headers.get("location")!);
	};

	it("should preserve the callback URL when signing in an existing user", async () => {
		const callbackURL =
			"http://localhost:3000/cb?sig=a%2Bb&returnTo=https%3A%2F%2Fexample.com%2Fresume%3Fstate%3Dabc%26step%3D2";
		await signIn({
			email: testUser.email,
			callbackURL,
		});
		const location = await verifyAndGetLocation(sent.url);
		expect(location.href).toBe(callbackURL);
	});

	it("should preserve the welcome URL when signing up a new user", async () => {
		const newUserCallbackURL =
			"http://localhost:3000/welcome?sig=a%2Bb&returnTo=https%3A%2F%2Fexample.com%2Fresume%3Fstate%3Dabc%26step%3D2";
		await signIn({
			email: "new-user-10916@email.com",
			callbackURL: "http://localhost:3000/cb",
			newUserCallbackURL,
		});
		const location = await verifyAndGetLocation(sent.url);
		expect(location.href).toBe(newUserCallbackURL);
	});

	it("should preserve error callback query values when verification fails", async () => {
		await signIn({
			email: testUser.email,
			callbackURL: "http://localhost:3000/cb",
			errorCallbackURL:
				"http://localhost:3000/error?sig=a%2Bb&returnTo=https%3A%2F%2Fexample.com%2Fresume%3Fstate%3Dabc%26step%3D2",
		});
		const url = new URL(sent.url);
		url.searchParams.set("token", "invalid-token");
		const location = await verifyAndGetLocation(url.toString());
		expect(location.origin).toBe("http://localhost:3000");
		expect(location.pathname).toBe("/error");
		expect(Object.fromEntries(location.searchParams)).toEqual({
			sig: "a+b",
			returnTo: "https://example.com/resume?state=abc&step=2",
			error: "INVALID_TOKEN",
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12071
 */
describe("magic link with ObjectId primary keys", () => {
	const objectId = () => hex.encode(crypto.getRandomValues(new Uint8Array(12)));
	// Stands in for Prisma on MongoDB with `@default(auto()) @db.ObjectId`:
	// the database assigns missing ids and rejects any id that is not 24 hex.
	const rejectNonObjectIds = <T extends DBTransactionAdapter>(
		adapter: T,
	): T => ({
		...adapter,
		create: (args) => {
			const id = args.data.id ?? objectId();
			if (!/^[0-9a-f]{24}$/.test(String(id))) {
				throw new Error(`Malformed ObjectID: ${id}`);
			}
			return adapter.create({
				...args,
				data: { ...args.data, id },
				forceAllowId: true,
			});
		},
	});

	it.each([
		["database-generated ids", false],
		["a custom ObjectId generator", () => objectId()],
	] as const)("signs in an unverified user with %s", async (_, generateId) => {
		let token = "";
		const { auth } = await getTestInstance({
			database: (options) => {
				const adapter = memoryAdapter({
					user: [],
					session: [],
					account: [],
					verification: [],
				})(options);
				return {
					...rejectNonObjectIds(adapter),
					options: { ...adapter.options!, usesObjectIdKey: () => true },
					transaction: (callback) =>
						adapter.transaction((trx) => callback(rejectNonObjectIds(trx))),
				};
			},
			advanced: { database: { generateId } },
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						token = data.token;
					},
				}),
			],
		});
		const email = "objectid-unverified@test.com";
		await auth.api.signUpEmail({
			body: { email, name: "Unverified", password: "password123" },
		});
		await auth.api.signInMagicLink({ body: { email }, headers: new Headers() });

		const result = await auth.api.magicLinkVerify({
			query: { token },
			headers: new Headers(),
		});

		expect(result.user.emailVerified).toBe(true);
	});
});

describe("magic link verify URL with basePath", () => {
	it('builds and verifies the magic link URL when basePath is "/"', async () => {
		let sent: VerificationEmail = { email: "", token: "", url: "" };
		const { auth, testUser } = await getTestInstance({
			baseURL: "https://example.com",
			basePath: "/",
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						sent = data;
					},
				}),
			],
		});

		const signInResponse = await auth.handler(
			new Request("https://example.com/sign-in/magic-link", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: testUser.email,
					callbackURL: "/dashboard",
				}),
			}),
		);
		expect(signInResponse.status).toBe(200);

		const verifyURL = new URL(sent.url);
		expect(verifyURL.origin).toBe("https://example.com");
		expect(verifyURL.pathname).toBe("/magic-link/verify");
		expect(verifyURL.searchParams.get("token")).toBe(sent.token);

		const verifyResponse = await auth.handler(new Request(sent.url));
		expect(verifyResponse.status).toBe(302);
		expect(verifyResponse.headers.get("location")).toBe(
			"https://example.com/dashboard",
		);
		expect(verifyResponse.headers.get("set-cookie")).toBeTruthy();
	});

	it("normalizes trailing slashes in custom basePath", async () => {
		let sent: VerificationEmail = { email: "", token: "", url: "" };
		const { auth, testUser } = await getTestInstance({
			baseURL: "https://example.com",
			basePath: "/auth/",
			plugins: [
				magicLink({
					async sendMagicLink(data) {
						sent = data;
					},
				}),
			],
		});

		const signInResponse = await auth.handler(
			new Request("https://example.com/auth/sign-in/magic-link", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: testUser.email,
				}),
			}),
		);
		expect(signInResponse.status).toBe(200);

		const verifyURL = new URL(sent.url);
		expect(verifyURL.origin).toBe("https://example.com");
		expect(verifyURL.pathname).toBe("/auth/magic-link/verify");
		expect(verifyURL.searchParams.get("token")).toBe(sent.token);
	});
});
