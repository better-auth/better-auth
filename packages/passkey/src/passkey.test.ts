import { APIError } from "@better-auth/core/error";
import type { Verification } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthClient } from "better-auth/client";
import { getTestInstance } from "better-auth/test";
import {
	afterEach,
	assert,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import type { Passkey } from ".";
import { passkey } from ".";
import { passkeyClient } from "./client";

const serverMocks = vi.hoisted(() => ({
	verifyRegistrationResponse: vi.fn(),
	verifyAuthenticationResponse: vi.fn(),
}));

vi.mock("@simplewebauthn/server", async () => {
	const actual = await vi.importActual<typeof import("@simplewebauthn/server")>(
		"@simplewebauthn/server",
	);
	return {
		...actual,
		verifyRegistrationResponse: serverMocks.verifyRegistrationResponse,
		verifyAuthenticationResponse: serverMocks.verifyAuthenticationResponse,
	};
});

const mockRegistrationResponse = {
	id: "credential-id",
	response: {
		transports: ["internal"],
	},
};

const mockRegistrationVerification = {
	verified: true,
	registrationInfo: {
		aaguid: "test-aaguid",
		credentialDeviceType: "singleDevice",
		credentialBackedUp: false,
		credential: {
			id: "credential-id",
			publicKey: new Uint8Array([1, 2, 3]),
			counter: 0,
		},
	},
};

describe("passkey registration session authority", () => {
	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
	});

	it("rejects a revoked cached session before issuing registration options", async () => {
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			session: { cookieCache: { enabled: true, maxAge: 60 } },
			plugins: [passkey()],
		});
		const headers = new Headers();
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ onSuccess: cookieSetter(headers) },
		);
		const current = await client.getSession({
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(headers.get("cookie")).toContain("session_data");
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteSession(current.data!.session.token);

		const options = await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
		});
		expect(options.error?.status).toBe(401);
	});

	it("rejects a session-backed optional registration after source revocation", async () => {
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			session: { cookieCache: { enabled: true, maxAge: 60 } },
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "unused-resolver",
							name: "unused@example.com",
						}),
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ onSuccess: cookieSetter(headers) },
		);
		const current = await client.getSession({
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteSession(current.data!.session.token);

		await expect(
			auth.api.verifyPasskeyRegistration({
				headers,
				body: { response: mockRegistrationResponse },
			}),
		).rejects.toMatchObject({ status: "UNAUTHORIZED" });
		expect(serverMocks.verifyRegistrationResponse).not.toHaveBeenCalled();
	});

	it("stores a digest of the session token in the challenge and accepts the same live session", async () => {
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "unused-resolver",
							name: "unused@example.com",
						}),
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ onSuccess: cookieSetter(headers) },
		);
		const current = await client.getSession({
			fetchOptions: { headers },
		});
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		const ctx = await auth.$context;
		const rows = await ctx.adapter.findMany<{ value: string }>({
			model: "verification",
		});
		const challenge = rows.find((row) =>
			row.value.includes('"registrationSource"'),
		);
		expect(challenge).toBeDefined();
		expect(challenge!.value).not.toContain(current.data!.session.token);
		expect(challenge!.value).toContain('"tokenHash"');

		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const registered = await auth.api.verifyPasskeyRegistration({
			headers,
			body: { response: mockRegistrationResponse },
		});
		expect(registered).toBeTruthy();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-fvxx-76fc-893x
	 */
	it("rejects verify-registration from a revoked cached session when a session is required", async () => {
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			session: { cookieCache: { enabled: true, maxAge: 300 } },
			plugins: [passkey()],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ onSuccess: cookieSetter(headers) },
		);
		const current = await client.getSession({
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(headers.get("cookie")).toContain("session_data");
		const options = await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		expect(options.error).toBeNull();

		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteSession(current.data!.session.token);

		const res = await client.$fetch("/passkey/verify-registration", {
			method: "POST",
			headers,
			body: { response: mockRegistrationResponse },
		});
		expect(res.error?.status).toBe(401);
		expect(serverMocks.verifyRegistrationResponse).not.toHaveBeenCalled();
		const stored = await ctx.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "userId", value: current.data!.user.id }],
		});
		expect(stored).toHaveLength(0);
	});
});

describe("passkey registration session freshness", () => {
	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
	});

	async function setup({
		requireSession,
		freshAge,
	}: {
		requireSession: boolean;
		freshAge?: number;
	}) {
		const resolved = { id: "", name: "resolved@example.com" };
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			session: { freshAge },
			plugins: [
				passkey({
					registration: { requireSession, resolveUser: async () => resolved },
				}),
			],
		});
		const ctx = await auth.$context;
		const headers = new Headers({ origin: "http://localhost:3000" });
		await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		const current = await client.getSession({ fetchOptions: { headers } });
		const { session, user } = current.data!;
		resolved.id = user.id;
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);

		return {
			headers,
			cookieSetter,
			ageSession: async () => {
				const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
				await ctx.adapter.update({
					model: "session",
					where: [{ field: "token", value: session.token }],
					update: { createdAt },
				});
				const stored = await ctx.internalAdapter.findSession(session.token);
				expect(stored?.session.createdAt.getTime()).toBe(createdAt.getTime());
			},
			start: (requestHeaders = headers) =>
				client.$fetch<{ challenge: string }>(
					"/passkey/generate-register-options",
					{
						method: "GET",
						headers: requestHeaders,
						onResponse: cookieSetter(requestHeaders),
					},
				),
			verify: (requestHeaders = headers) =>
				client.$fetch<Passkey>("/passkey/verify-registration", {
					method: "POST",
					headers: requestHeaders,
					body: { response: mockRegistrationResponse },
				}),
			storedPasskeys: () =>
				ctx.adapter.findMany<Passkey>({
					model: "passkey",
					where: [{ field: "userId", value: user.id }],
				}),
			storedChallenges: async () =>
				(
					await ctx.adapter.findMany<Verification>({ model: "verification" })
				).filter((row) => row.value.includes('"type":"registration"')),
		};
	}

	it.each([true, false])(
		"rejects registration options for a stale session (requireSession: %s)",
		async (requireSession) => {
			const t = await setup({ requireSession });
			await t.ageSession();

			const options = await t.start();
			expect(options.error).toMatchObject({
				status: 403,
				code: "SESSION_NOT_FRESH",
			});
			expect(await t.storedChallenges()).toHaveLength(0);
		},
	);

	it.each([true, false])(
		"rejects verification when the session became stale after the options were issued (requireSession: %s)",
		async (requireSession) => {
			const t = await setup({ requireSession });
			expect((await t.start()).error).toBeNull();
			await t.ageSession();

			const verified = await t.verify();
			expect(verified.error).toMatchObject({
				status: 403,
				code: "SESSION_NOT_FRESH",
			});
			expect(serverMocks.verifyRegistrationResponse).not.toHaveBeenCalled();
			expect(await t.storedPasskeys()).toHaveLength(0);
		},
	);

	it("registers a passkey for a fresh session when a session is optional", async () => {
		const t = await setup({ requireSession: false });
		expect((await t.start()).error).toBeNull();
		expect((await t.verify()).error).toBeNull();
		expect(await t.storedPasskeys()).toHaveLength(1);
	});

	it("skips the freshness check when freshAge is 0", async () => {
		const t = await setup({ requireSession: false, freshAge: 0 });
		await t.ageSession();
		expect((await t.start()).error).toBeNull();
		expect((await t.verify()).error).toBeNull();
		expect(await t.storedPasskeys()).toHaveLength(1);
	});

	it("registers a passkey without a session through resolveUser", async () => {
		const t = await setup({ requireSession: false });
		const signedOut = new Headers({ origin: "http://localhost:3000" });
		expect((await t.start(signedOut)).error).toBeNull();
		expect((await t.verify(signedOut)).error).toBeNull();
		expect(await t.storedPasskeys()).toHaveLength(1);
	});

	it("does not require a fresh session to verify a registration that resolveUser started", async () => {
		const t = await setup({ requireSession: false });
		const signedOut = new Headers({ origin: "http://localhost:3000" });
		expect((await t.start(signedOut)).error).toBeNull();
		await t.ageSession();

		const signedIn = new Headers({
			origin: "http://localhost:3000",
			cookie: `${t.headers.get("cookie")}; ${signedOut.get("cookie")}`,
		});
		expect((await t.verify(signedIn)).error).toBeNull();
		expect(await t.storedPasskeys()).toHaveLength(1);
	});
});

describe("passkey", async () => {
	const {
		auth,
		client,
		signInWithTestUser,
		sessionSetter,
		cookieSetter,
		customFetchImpl,
	} = await getTestInstance({
		plugins: [passkey()],
	});

	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
		serverMocks.verifyAuthenticationResponse.mockReset();
	});

	it("should reject registration without a response", async () => {
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		headers.set("content-type", "application/json");

		const response = await customFetchImpl(
			"http://localhost:3000/api/auth/passkey/verify-registration",
			{
				method: "POST",
				headers,
				body: JSON.stringify({}),
			},
		);

		expect(response.status).toBe(400);
		expect(serverMocks.verifyRegistrationResponse).not.toHaveBeenCalled();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11729
	 */
	it("should answer 400 when the registration response fails verification", async () => {
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		headers.set("content-type", "application/json");
		// @simplewebauthn/server throws on a challenge/origin/RP ID mismatch
		// instead of returning `verified: false`.
		serverMocks.verifyRegistrationResponse.mockRejectedValue(
			new Error(
				'Unexpected registration response challenge "wrong", expected "secret-challenge"',
			),
		);

		const response = await customFetchImpl(
			"http://localhost:3000/api/auth/passkey/verify-registration",
			{
				method: "POST",
				headers,
				body: JSON.stringify({ response: mockRegistrationResponse }),
			},
		);

		expect(response.status).toBe(400);
		const body = await response.text();
		expect(body).toContain("FAILED_TO_VERIFY_REGISTRATION");
		expect(body).not.toContain("secret-challenge");
	});

	it("should still answer 500 when registration fails after verification", async () => {
		const {
			auth: failingAuth,
			client: failingClient,
			cookieSetter: failingCookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "after-verification-user",
							name: "after-verification@example.com",
						}),
						afterVerification: async () => {
							throw new Error("database unavailable");
						},
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		await failingClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: failingCookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);

		await expect(
			failingAuth.api.verifyPasskeyRegistration({
				headers,
				body: { response: mockRegistrationResponse },
			}),
		).rejects.toMatchObject({
			status: "INTERNAL_SERVER_ERROR",
			body: { code: "FAILED_TO_VERIFY_REGISTRATION" },
		});
	});

	it("should generate register options", async () => {
		const { headers } = await signInWithTestUser();
		const options = await auth.api.generatePasskeyRegistrationOptions({
			headers: headers,
		});

		expect(options).toBeDefined();
		expect(options).toHaveProperty("challenge");
		expect(options).toHaveProperty("rp");
		expect(options).toHaveProperty("user");
		expect(options).toHaveProperty("pubKeyCredParams");

		const client = createAuthClient({
			plugins: [passkeyClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				headers: headers,
				customFetchImpl,
			},
		});

		await client.$fetch("/passkey/generate-register-options", {
			headers: headers,
			method: "GET",
			onResponse(context: { response: Response }) {
				const setCookie = context.response.headers.get("Set-Cookie");
				expect(setCookie).toBeDefined();
				expect(setCookie).toContain("better-auth-passkey");
			},
		});
	});

	it("should generate register options without session when resolveUser is provided", async () => {
		const { auth: preAuth } = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "pre-auth-user",
							name: "pre-auth@example.com",
						}),
					},
				}),
			],
		});

		const options = await preAuth.api.generatePasskeyRegistrationOptions({});

		expect(options).toBeDefined();
		expect(options).toHaveProperty("challenge");
		expect(options).toHaveProperty("rp");
		expect(options).toHaveProperty("user");
		expect(options).toHaveProperty("pubKeyCredParams");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9866
	 */
	it("should create a session after pre-auth passkey registration", async () => {
		let userId = "";
		const {
			auth: preAuth,
			client: preAuthClient,
			cookieSetter,
		} = await getTestInstance({
			database: memoryAdapter({
				user: [],
				session: [],
				account: [],
				verification: [],
				passkey: [],
			}),
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "pending-passkey-registration",
							name: "passkey-first@example.com",
						}),
						afterVerification: async ({ ctx }) => {
							const user = await ctx.context.internalAdapter.createUser(
								{
									name: "Passkey First",
									email: "passkey-first@example.com",
								},
								{ method: "test" },
							);
							userId = user.id;
							return { userId };
						},
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		const setCookie = cookieSetter(headers);

		await preAuthClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: setCookie,
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);

		const result = await preAuth.api.verifyPasskeyRegistration({
			headers,
			body: {
				response: mockRegistrationResponse,
				createSession: true,
			},
			returnHeaders: true,
		});

		expect(result.response).toMatchObject({
			credentialID: mockRegistrationVerification.registrationInfo.credential.id,
			session: { userId },
			user: { id: userId },
		});
		expect(result.headers.get("set-cookie")).toContain(
			"better-auth.session_token=",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9866
	 */
	it("should roll back passkey persistence when session creation fails", async () => {
		let userId = "";
		const {
			auth: preAuth,
			client: preAuthClient,
			cookieSetter,
		} = await getTestInstance({
			database: memoryAdapter({
				user: [],
				session: [],
				account: [],
				verification: [],
				passkey: [],
			}),
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "pending-failed-registration",
							name: "failed-session@example.com",
						}),
						afterVerification: async ({ ctx }) => {
							const user = await ctx.context.internalAdapter.createUser(
								{
									name: "Failed Session",
									email: "failed-session@example.com",
								},
								{ method: "test" },
							);
							userId = user.id;
							return { userId };
						},
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		const setCookie = cookieSetter(headers);

		await preAuthClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: setCookie,
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const context = await preAuth.$context;
		const createSession = vi
			.spyOn(context.internalAdapter, "createSession")
			.mockResolvedValueOnce(null as never);

		try {
			await expect(
				preAuth.api.verifyPasskeyRegistration({
					headers,
					body: {
						response: mockRegistrationResponse,
						createSession: true,
					},
				}),
			).rejects.toMatchObject({
				status: "INTERNAL_SERVER_ERROR",
				body: { code: "UNABLE_TO_CREATE_SESSION" },
			});
		} finally {
			createSession.mockRestore();
		}

		const passkeys = await context.adapter.findMany<Passkey>({
			model: "passkey",
			where: [
				{
					field: "credentialID",
					value: mockRegistrationVerification.registrationInfo.credential.id,
				},
			],
		});
		expect(passkeys).toHaveLength(0);
		expect(await context.internalAdapter.findUserById(userId)).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9012
	 */
	it("should keep an APIError from another copy of better-call during registration", async () => {
		const {
			auth: preAuth,
			client: preAuthClient,
			cookieSetter,
		} = await getTestInstance({
			database: memoryAdapter({
				user: [],
				session: [],
				account: [],
				verification: [],
				passkey: [],
			}),
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "pending-foreign-error-registration",
							name: "foreign-error@example.com",
						}),
						afterVerification: async ({ ctx }) => {
							const user = await ctx.context.internalAdapter.createUser(
								{
									name: "Foreign Error",
									email: "foreign-error@example.com",
								},
								{ method: "test" },
							);
							return { userId: user.id };
						},
					},
				}),
			],
		});
		const headers = new Headers({ origin: "http://localhost:3000" });
		await preAuthClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: cookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		// Stands in for an APIError from a second better-call install, such as
		// one a session hook throws, which fails `instanceof` against this copy.
		const foreignAPIError = Object.assign(new Error("session blocked"), {
			name: "APIError",
			status: "FORBIDDEN",
			statusCode: 403,
			headers: new Headers(),
			body: { code: "SESSION_BLOCKED", message: "session blocked" },
		});
		const context = await preAuth.$context;
		const createSession = vi
			.spyOn(context.internalAdapter, "createSession")
			.mockRejectedValueOnce(foreignAPIError);

		try {
			await expect(
				preAuth.api.verifyPasskeyRegistration({
					headers,
					body: {
						response: mockRegistrationResponse,
						createSession: true,
					},
				}),
			).rejects.toMatchObject({
				statusCode: 403,
				body: { code: "SESSION_BLOCKED" },
			});
		} finally {
			createSession.mockRestore();
		}
	});

	it("should require resolveUser when session is not available", async () => {
		const { auth: preAuth } = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
					},
				}),
			],
		});

		await expect(
			preAuth.api.generatePasskeyRegistrationOptions({}),
		).rejects.toThrowError(APIError);
	});

	it("should call afterVerification and allow userId override", async () => {
		let linkedUserId = "";
		const afterVerification = vi.fn(async () => ({
			userId: linkedUserId,
		}));
		const {
			auth: preAuth,
			client,
			cookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "pre-auth-user-id",
							name: "pre-auth@example.com",
							displayName: "Pre-auth user",
						}),
						afterVerification,
					},
				}),
			],
		});
		const signUp = await preAuth.api.signUpEmail({
			body: {
				email: "linked-user@example.com",
				password: "test123456",
				name: "Linked User",
			},
		});
		linkedUserId = signUp.user.id;
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			query: {
				context: "link-token",
			},
			onResponse: setCookie,
		});

		const passkeyRecord = await preAuth.api.verifyPasskeyRegistration({
			headers,
			body: {
				response: mockRegistrationResponse,
			},
		});

		expect(serverMocks.verifyRegistrationResponse).toHaveBeenCalled();
		expect(afterVerification).toHaveBeenCalledWith(
			expect.objectContaining({
				context: "link-token",
			}),
		);
		expect(passkeyRecord).not.toBeNull();
		expect(passkeyRecord!.userId).toBe(linkedUserId);
	});

	it("should reject invalid userId returned from afterVerification", async () => {
		let resolvedUserId = "";
		const afterVerification = vi.fn(async () => ({
			userId: 123 as unknown as string,
		}));
		const {
			auth: preAuth,
			client,
			cookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: resolvedUserId,
							name: "pre-auth@example.com",
						}),
						afterVerification,
					},
				}),
			],
		});
		const signUp = await preAuth.api.signUpEmail({
			body: {
				email: "invalid-user-id@example.com",
				password: "test123456",
				name: "Invalid User Id Test",
			},
		});
		resolvedUserId = signUp.user.id;
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			query: {
				context: "link-token",
			},
			onResponse: setCookie,
		});

		await expect(
			preAuth.api.verifyPasskeyRegistration({
				headers,
				body: {
					response: mockRegistrationResponse,
				},
			}),
		).rejects.toThrowError(APIError);
		expect(afterVerification).toHaveBeenCalled();
	});

	it("should reject afterVerification override that mismatches session user", async () => {
		const afterVerification = vi.fn(async () => ({
			userId: "different-user-id",
		}));
		const {
			auth: sessionAuth,
			client,
			cookieSetter,
			signInWithTestUser,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						afterVerification,
					},
				}),
			],
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: setCookie,
		});

		await expect(
			sessionAuth.api.verifyPasskeyRegistration({
				headers,
				body: {
					response: mockRegistrationResponse,
				},
			}),
		).rejects.toThrowError(APIError);
		expect(afterVerification).toHaveBeenCalled();
	});

	it("should generate authenticate options", async () => {
		const { headers } = await signInWithTestUser();
		const options = await auth.api.generatePasskeyAuthenticationOptions({
			headers: headers,
		});
		expect(options).toBeDefined();
		expect(options).toHaveProperty("challenge");
		expect(options).toHaveProperty("rpId");
		expect(options).toHaveProperty("allowCredentials");
		expect(options).toHaveProperty("userVerification");
	});

	it("should generate authenticate options without session (discoverable credentials)", async () => {
		// Test without any session/auth headers - simulating a new sign-in with discoverable credentials
		const options = await auth.api.generatePasskeyAuthenticationOptions({});
		expect(options).toBeDefined();
		expect(options).toHaveProperty("challenge");
		expect(options).toHaveProperty("rpId");
		expect(options).toHaveProperty("userVerification");
	});

	it("should list user passkeys", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "mockName",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "mockCredentialID",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		const passkeys = await auth.api.listPasskeys({
			headers: headers,
		});

		expect(Array.isArray(passkeys)).toBe(true);
		expect(passkeys[0]).toHaveProperty("id");
		expect(passkeys[0]).toHaveProperty("userId");
		expect(passkeys[0]).toHaveProperty("publicKey");
		expect(passkeys[0]).toHaveProperty("credentialID");
		expect(passkeys[0]).toHaveProperty("aaguid");
	});

	it("should update a passkey", async () => {
		const { headers } = await signInWithTestUser();
		const passkeys = await auth.api.listPasskeys({
			headers: headers,
		});
		const passkey = passkeys[0]!;
		const updateResult = await auth.api.updatePasskey({
			headers: headers,
			body: {
				id: passkey.id,
				name: "newName",
			},
		});

		expect(updateResult.passkey.name).toBe("newName");
	});

	it("rejects a whitespace-only passkey name on update", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		const passkey = await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "original",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "update-reject-cred",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});
		await expect(
			auth.api.updatePasskey({
				headers,
				body: { id: passkey.id, name: "   " },
			}),
		).rejects.toMatchObject({ status: 400 });
	});

	it("should not delete a passkey that doesn't exist", async () => {
		const { headers } = await signInWithTestUser();
		await expect(
			auth.api.deletePasskey({
				headers: headers,
				body: {
					id: "mockPasskeyId",
				},
			}),
		).rejects.toThrowError(APIError);
	});

	it("should delete a passkey", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		const passkey = await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "mockName",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "mockCredentialID",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		const deleteResult = await auth.api.deletePasskey({
			headers: headers,
			body: {
				id: passkey.id,
			},
		});
		expect(deleteResult.status).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-4vcf-q4xf-f48m
	 */
	it("should not allow deleting another user's passkey", async () => {
		const { user: userA } = await signInWithTestUser();
		const context = await auth.$context;

		const passkey = await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: userA.id,
				publicKey: "mockPublicKey",
				name: "userA-passkey",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "cross-user-delete-test",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		await client.signUp.email(
			{
				email: "attacker-delete@test.com",
				password: "password123",
				name: "Attacker",
			},
			{ throw: true },
		);
		const headersB = new Headers();
		await client.signIn.email(
			{ email: "attacker-delete@test.com", password: "password123" },
			{ throw: true, onSuccess: sessionSetter(headersB) },
		);

		await expect(
			auth.api.deletePasskey({
				headers: headersB,
				body: { id: passkey.id },
			}),
		).rejects.toThrowError(APIError);

		const stillExists = await context.adapter.findOne({
			model: "passkey",
			where: [{ field: "id", value: passkey.id }],
		});
		expect(stillExists).not.toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-4vcf-q4xf-f48m
	 */
	it("should not allow updating another user's passkey", async () => {
		const { user: userA } = await signInWithTestUser();
		const context = await auth.$context;

		const passkey = await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: userA.id,
				publicKey: "mockPublicKey",
				name: "original-name",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "cross-user-update-test",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		await client.signUp.email(
			{
				email: "attacker-update@test.com",
				password: "password123",
				name: "Attacker",
			},
			{ throw: true },
		);
		const headersB = new Headers();
		await client.signIn.email(
			{ email: "attacker-update@test.com", password: "password123" },
			{ throw: true, onSuccess: sessionSetter(headersB) },
		);

		await expect(
			auth.api.updatePasskey({
				headers: headersB,
				body: { id: passkey.id, name: "hacked" },
			}),
		).rejects.toThrowError(APIError);

		const unchanged = await context.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "id", value: passkey.id }],
		});
		expect(unchanged?.name).toBe("original-name");
	});

	it("should verify passkey authentication and return user", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "mockName",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "mockCredentialID",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		const client = createAuthClient({
			plugins: [passkeyClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				headers: headers,
				customFetchImpl,
			},
		});

		let passkeyCookie = "";
		await client.passkey.generateAuthenticateOptions({
			fetchOptions: {
				onResponse(context) {
					const setCookie = context.response.headers.get("Set-Cookie");
					if (setCookie) {
						passkeyCookie = setCookie.split(";")[0] ?? "";
					}
				},
			},
		});

		serverMocks.verifyAuthenticationResponse.mockResolvedValueOnce({
			verified: true,
			authenticationInfo: { newCounter: 1 },
		});

		const existingCookie = headers.get("cookie") ?? "";
		headers.set(
			"cookie",
			existingCookie ? `${existingCookie}; ${passkeyCookie}` : passkeyCookie,
		);
		headers.set("origin", "http://localhost:3000");

		const response = await auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: {
					id: "mockCredentialID",
					rawId: "mockRawId",
					response: {
						clientDataJSON: "mockClientDataJSON",
						authenticatorData: "mockAuthenticatorData",
						signature: "mockSignature",
						userHandle: "mockUserHandle",
					},
					type: "public-key",
					clientExtensionResults: {},
				},
			},
		});

		expect(response.session).toBeDefined();
		expect(response.user).toBeDefined();
		expect(response.user.id).toBe(user.id);
		expect(response.user.email).toBe(user.email);
	});

	it("should propagate inner APIError status when registration verification fails", async () => {
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: setCookie,
		});

		serverMocks.verifyRegistrationResponse.mockResolvedValueOnce({
			verified: false,
			registrationInfo: undefined,
		});

		let captured: APIError | undefined;
		try {
			await auth.api.verifyPasskeyRegistration({
				headers,
				body: { response: mockRegistrationResponse },
			});
		} catch (e) {
			captured = e as APIError;
		}

		expect(captured).toBeInstanceOf(APIError);
		expect(captured?.status).toBe("BAD_REQUEST");
		expect((captured?.body as { code?: string } | undefined)?.code).toBe(
			"FAILED_TO_VERIFY_REGISTRATION",
		);
	});

	it("should propagate inner APIError status when authentication verification fails", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "mockName",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "mockCredentialID",
				createdAt: new Date(),
				backedUp: false,
				transports: "mockTransports",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		let passkeyCookie = "";
		await client.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
			onResponse(ctx) {
				const setCookie = ctx.response.headers.get("Set-Cookie");
				if (setCookie) {
					passkeyCookie = setCookie.split(";")[0] ?? "";
				}
			},
		});

		const existingCookie = headers.get("cookie") ?? "";
		headers.set(
			"cookie",
			existingCookie ? `${existingCookie}; ${passkeyCookie}` : passkeyCookie,
		);
		headers.set("origin", "http://localhost:3000");

		serverMocks.verifyAuthenticationResponse.mockResolvedValueOnce({
			verified: false,
			authenticationInfo: { newCounter: 0 },
		});

		let captured: APIError | undefined;
		try {
			await auth.api.verifyPasskeyAuthentication({
				headers,
				body: {
					response: {
						id: "mockCredentialID",
						rawId: "mockRawId",
						response: {
							clientDataJSON: "mockClientDataJSON",
							authenticatorData: "mockAuthenticatorData",
							signature: "mockSignature",
							userHandle: "mockUserHandle",
						},
						type: "public-key",
						clientExtensionResults: {},
					},
				},
			});
		} catch (e) {
			captured = e as APIError;
		}

		expect(captured).toBeInstanceOf(APIError);
		expect(captured?.status).toBe("UNAUTHORIZED");
		expect((captured?.body as { code?: string } | undefined)?.code).toBe(
			"AUTHENTICATION_FAILED",
		);
	});

	it("should register at most one passkey under concurrent verification of the same challenge", async () => {
		let raceUserId = "";
		const {
			auth: raceAuth,
			client: raceClient,
			cookieSetter: raceCookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: raceUserId,
							name: "race@example.com",
						}),
					},
				}),
			],
		});

		const signedUp = await raceAuth.api.signUpEmail({
			body: {
				email: "race@example.com",
				password: "password1234",
				name: "Race User",
			},
		});
		raceUserId = signedUp.user.id;

		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = raceCookieSetter(headers);

		await raceClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: setCookie,
		});

		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		serverMocks.verifyRegistrationResponse.mockImplementation(async () => {
			await gate;
			return {
				verified: true,
				registrationInfo: {
					aaguid: "race-aaguid",
					credentialDeviceType: "singleDevice",
					credentialBackedUp: false,
					credential: {
						id: "race-reg-credential-id",
						publicKey: new Uint8Array([1, 2, 3]),
						counter: 0,
					},
				},
			};
		});

		const body = {
			response: {
				id: "race-reg-credential-id",
				response: { transports: ["internal"] },
			},
		};

		const settle = (
			p: ReturnType<typeof raceAuth.api.verifyPasskeyRegistration>,
		) =>
			p
				.then((v) => ({ ok: true as const, v }))
				.catch((e) => ({ ok: false as const, e }));
		const reqA = settle(
			raceAuth.api.verifyPasskeyRegistration({
				headers: new Headers(headers),
				body,
			}),
		);
		const reqB = settle(
			raceAuth.api.verifyPasskeyRegistration({
				headers: new Headers(headers),
				body,
			}),
		);

		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setImmediate(r));
		}
		release();
		await Promise.all([reqA, reqB]);

		const raceContext = await raceAuth.$context;
		const rows = await raceContext.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: "race-reg-credential-id" }],
		});
		expect(rows.length).toBe(1);
	});

	it("should mint at most one session under concurrent verification of the same challenge", async () => {
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;

		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "race-passkey",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "race-credential-id",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		let passkeyCookie = "";
		await client.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
			onResponse(ctx) {
				const setCookie = ctx.response.headers.get("Set-Cookie");
				if (setCookie) {
					passkeyCookie = setCookie.split(";")[0] ?? "";
				}
			},
		});

		const existingCookie = headers.get("cookie") ?? "";
		headers.set(
			"cookie",
			existingCookie ? `${existingCookie}; ${passkeyCookie}` : passkeyCookie,
		);
		headers.set("origin", "http://localhost:3000");

		serverMocks.verifyAuthenticationResponse.mockResolvedValue({
			verified: true,
			authenticationInfo: { newCounter: 1 },
		});

		const body = {
			response: {
				id: "race-credential-id",
				rawId: "race-credential-id",
				response: {
					clientDataJSON: "mockClientDataJSON",
					authenticatorData: "mockAuthenticatorData",
					signature: "mockSignature",
					userHandle: "mockUserHandle",
				},
				type: "public-key" as const,
				clientExtensionResults: {},
			},
		};

		const settle = (
			p: ReturnType<typeof auth.api.verifyPasskeyAuthentication>,
		) =>
			p
				.then((v) => ({ ok: true as const, v }))
				.catch((e) => ({ ok: false as const, e }));
		const results = await Promise.all([
			settle(
				auth.api.verifyPasskeyAuthentication({
					headers: new Headers(headers),
					body,
				}),
			),
			settle(
				auth.api.verifyPasskeyAuthentication({
					headers: new Headers(headers),
					body,
				}),
			),
		]);
		const fulfilled = results.filter((r) => r.ok);
		expect(fulfilled.length).toBe(1);
	});

	it("should reject when the WebAuthn challenge is not consumable", async () => {
		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);
		await client.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
			onResponse: setCookie,
		});

		const context = await auth.$context;
		const consumeSpy = vi
			.spyOn(context.internalAdapter, "consumeVerificationValue")
			.mockResolvedValueOnce(null);

		try {
			await expect(
				auth.api.verifyPasskeyAuthentication({
					headers,
					body: {
						response: {
							id: "",
							rawId: "",
							response: {
								clientDataJSON: "",
								authenticatorData: "",
								signature: "",
							},
							clientExtensionResults: {},
							type: "public-key" as const,
						},
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: { code: "CHALLENGE_NOT_FOUND" },
			});
			expect(consumeSpy).toHaveBeenCalledOnce();
		} finally {
			consumeSpy.mockRestore();
		}
	});
});

describe("passkey ceremony and identity gating", async () => {
	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
		serverMocks.verifyAuthenticationResponse.mockReset();
	});

	// A challenge minted for one ceremony must never be accepted by the other
	// verifier: the stored challenge carries a ceremony-type marker, and a
	// registration ceremony cannot consume an authentication challenge.
	it("rejects a registration that reuses an authentication challenge in pre-auth mode", async () => {
		const {
			auth: preAuth,
			client: preAuthClient,
			cookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "resolved-user-id",
							name: "resolved@example.com",
						}),
					},
				}),
			],
		});

		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		// Unauthenticated caller obtains an authentication challenge.
		await preAuthClient.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			onResponse: setCookie,
		});

		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);

		await expect(
			preAuth.api.verifyPasskeyRegistration({
				headers,
				body: { response: mockRegistrationResponse },
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "CHALLENGE_NOT_FOUND" },
		});

		// The registration verifier must reject before touching the WebAuthn
		// library or persisting a passkey row.
		expect(serverMocks.verifyRegistrationResponse).not.toHaveBeenCalled();

		const context = await preAuth.$context;
		const rows = await context.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: mockRegistrationResponse.id }],
		});
		expect(rows.length).toBe(0);
	});

	it("rejects an authentication that reuses a registration challenge", async () => {
		const {
			auth: sessionAuth,
			client: sessionClient,
			cookieSetter,
			signInWithTestUser,
		} = await getTestInstance({
			plugins: [passkey()],
		});

		const { headers, user } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		const context = await sessionAuth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "cross-ceremony-passkey",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "cross-ceremony-credential-id",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		// Obtain a registration challenge, then try to spend it on authentication.
		await sessionClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: setCookie,
		});

		serverMocks.verifyAuthenticationResponse.mockResolvedValue({
			verified: true,
			authenticationInfo: { newCounter: 1 },
		});

		await expect(
			sessionAuth.api.verifyPasskeyAuthentication({
				headers,
				body: {
					response: {
						id: "cross-ceremony-credential-id",
						rawId: "cross-ceremony-credential-id",
						response: {
							clientDataJSON: "mockClientDataJSON",
							authenticatorData: "mockAuthenticatorData",
							signature: "mockSignature",
							userHandle: "mockUserHandle",
						},
						type: "public-key" as const,
						clientExtensionResults: {},
					},
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "CHALLENGE_NOT_FOUND" },
		});

		expect(serverMocks.verifyAuthenticationResponse).not.toHaveBeenCalled();
	});

	// Even a well-formed registration challenge must not persist a passkey when
	// the resolved target user id is empty; an empty userId would dangle without
	// an owning account.
	it("rejects registration when the resolved target user id is empty", async () => {
		const {
			auth: preAuth,
			client: preAuthClient,
			cookieSetter,
		} = await getTestInstance({
			plugins: [
				passkey({
					registration: {
						requireSession: false,
						resolveUser: async () => ({
							id: "seed-user-id",
							name: "seed@example.com",
						}),
					},
				}),
			],
		});

		const headers = new Headers();
		headers.set("origin", "http://localhost:3000");
		const setCookie = cookieSetter(headers);

		// Generate a real registration challenge, then overwrite the stored target
		// user id with an empty string to exercise the final persistence guard.
		await preAuthClient.$fetch("/passkey/generate-register-options", {
			method: "GET",
			onResponse: setCookie,
		});

		const context = await preAuth.$context;
		const verifications = await context.adapter.findMany<Verification>({
			model: "verification",
		});
		const challenge = verifications[verifications.length - 1];
		assert(challenge);
		const parsed = JSON.parse(challenge.value);
		await context.adapter.update({
			model: "verification",
			where: [{ field: "id", value: challenge.id }],
			update: {
				value: JSON.stringify({
					...parsed,
					userData: { ...parsed.userData, id: "" },
				}),
			},
		});

		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);

		await expect(
			preAuth.api.verifyPasskeyRegistration({
				headers,
				body: { response: mockRegistrationResponse },
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "RESOLVED_USER_INVALID" },
		});

		const rows = await context.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: mockRegistrationResponse.id }],
		});
		expect(rows.length).toBe(0);
	});
});

const buildRegistrationVerification = (
	aaguid: string,
	credentialID: string,
) => ({
	verified: true,
	registrationInfo: {
		aaguid,
		credentialDeviceType: "singleDevice",
		credentialBackedUp: false,
		credential: {
			id: credentialID,
			publicKey: new Uint8Array([1, 2, 3]),
			counter: 0,
		},
	},
});

// A known AAGUID, used to prove the server still does not derive a label from it.
const googleAaguid = "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4";

describe("passkey registration naming (default options)", async () => {
	const { auth, client, cookieSetter, signInWithTestUser } =
		await getTestInstance({ plugins: [passkey()] });

	const register = async (opts: {
		aaguid: string;
		credentialID: string;
		name?: string;
	}) => {
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			buildRegistrationVerification(opts.aaguid, opts.credentialID),
		);
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		return auth.api.verifyPasskeyRegistration({
			headers,
			body: {
				response: mockRegistrationResponse,
				...(opts.name === undefined ? {} : { name: opts.name }),
			},
		});
	};

	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
	});

	it("stores the trimmed client-provided name", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-explicit",
			name: "  My Work Key  ",
		});
		expect(record.name).toBe("My Work Key");
	});

	it("stores no label for a whitespace-only name", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-whitespace",
			name: "   ",
		});
		expect(record.name ?? null).toBeNull();
	});

	it("does not infer a label from the AAGUID, but persists the raw AAGUID", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-no-name",
		});
		expect(record.name ?? null).toBeNull();
		expect(record.aaguid).toBe(googleAaguid);
	});
});

describe("passkey registration naming (afterVerification fallback)", async () => {
	const afterVerification = vi.fn(async () => ({ name: "My Provider" }));
	const { auth, client, cookieSetter, signInWithTestUser } =
		await getTestInstance({
			plugins: [passkey({ registration: { afterVerification } })],
		});

	const register = async (opts: {
		aaguid: string;
		credentialID: string;
		name?: string;
	}) => {
		const { headers } = await signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			buildRegistrationVerification(opts.aaguid, opts.credentialID),
		);
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		return auth.api.verifyPasskeyRegistration({
			headers,
			body: {
				response: mockRegistrationResponse,
				...(opts.name === undefined ? {} : { name: opts.name }),
			},
		});
	};

	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
	});

	it("uses the returned name when the client provides none", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-fallback",
		});
		expect(record.name).toBe("My Provider");
	});

	it("falls back to the returned name when the client sends only whitespace", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-whitespace-fallback",
			name: "   ",
		});
		expect(record.name).toBe("My Provider");
	});

	it("keeps the client-provided name over the returned one, but still runs the hook", async () => {
		const record = await register({
			aaguid: googleAaguid,
			credentialID: "cred-precedence",
			name: "Explicit Name",
		});
		expect(record.name).toBe("Explicit Name");
		expect(afterVerification).toHaveBeenCalled();
	});
});

describe("passkey expirationTime per-request", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should compute expirationTime per-request, not at init time", async () => {
		const initTime = Date.now();
		vi.setSystemTime(initTime);

		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [passkey()],
		});

		// Advance time by 6 minutes
		vi.advanceTimersByTime(6 * 60 * 1000);

		const { headers } = await signInWithTestUser();
		await auth.api.generatePasskeyRegistrationOptions({
			headers,
		});

		const context = await auth.$context;
		const verifications = await context.adapter.findMany<Verification>({
			model: "verification",
		});

		const passkeyVerification = verifications[verifications.length - 1];
		assert(passkeyVerification);

		const currentTime = Date.now();
		const expiresAt = new Date(passkeyVerification.expiresAt).getTime();

		expect(expiresAt).toBeGreaterThan(currentTime);
	});

	it("should compute expirationTime per-request for authentication options", async () => {
		const initTime = Date.now();
		vi.setSystemTime(initTime);

		const { auth } = await getTestInstance({
			plugins: [passkey()],
		});

		// Advance time by 6 minutes
		vi.advanceTimersByTime(6 * 60 * 1000);

		await auth.api.generatePasskeyAuthenticationOptions({});

		const context = await auth.$context;
		const verifications = await context.adapter.findMany<Verification>({
			model: "verification",
		});

		const passkeyVerification = verifications[verifications.length - 1];
		assert(passkeyVerification);

		const currentTime = Date.now();
		const expiresAt = new Date(passkeyVerification.expiresAt).getTime();

		expect(expiresAt).toBeGreaterThan(currentTime);
	});
});

/**
 * `authenticatorSelection.userVerification` is documented as controlling
 * biometric/PIN verification during authentication, with `required` meaning
 * the user MUST verify. The configured policy has to be both requested from
 * the client in each ceremony and enforced against the UV flag in the signed
 * authenticator data, otherwise a possession-only assertion is accepted.
 *
 * @see https://www.w3.org/TR/webauthn-2/#sctn-verifying-assertion
 */
describe("passkey user verification policy", () => {
	afterEach(() => {
		serverMocks.verifyRegistrationResponse.mockReset();
		serverMocks.verifyAuthenticationResponse.mockReset();
	});

	async function setup(
		userVerification?: "required" | "preferred" | "discouraged",
	) {
		const instance = await getTestInstance({
			plugins: [
				passkey({
					...(userVerification
						? { authenticatorSelection: { userVerification } }
						: {}),
				}),
			],
		});
		const { headers, user } = await instance.signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		return { ...instance, headers, user };
	}

	async function runRegistration(instance: Awaited<ReturnType<typeof setup>>) {
		const { auth, client, cookieSetter, headers } = instance;
		await client.$fetch("/passkey/generate-register-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		serverMocks.verifyRegistrationResponse.mockResolvedValue(
			mockRegistrationVerification,
		);
		await auth.api.verifyPasskeyRegistration({
			headers,
			body: { response: mockRegistrationResponse },
		});
	}

	async function runAuthentication(
		instance: Awaited<ReturnType<typeof setup>>,
	) {
		const { auth, client, cookieSetter, headers, user } = instance;
		const context = await auth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "uv-policy-passkey",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "uv-policy-credential-id",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});
		await client.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		serverMocks.verifyAuthenticationResponse.mockResolvedValue({
			verified: true,
			authenticationInfo: { newCounter: 1 },
		});
		await auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: {
					id: "uv-policy-credential-id",
					rawId: "uv-policy-credential-id",
					response: {
						clientDataJSON: "mockClientDataJSON",
						authenticatorData: "mockAuthenticatorData",
						signature: "mockSignature",
						userHandle: "mockUserHandle",
					},
					type: "public-key" as const,
					clientExtensionResults: {},
				},
			},
		});
	}

	it("requests the configured user verification in authentication options", async () => {
		const { auth } = await setup("required");
		const options = await auth.api.generatePasskeyAuthenticationOptions({});
		expect(options.userVerification).toBe("required");
	});

	it("enforces user verification during registration when required", async () => {
		const instance = await setup("required");
		await runRegistration(instance);
		expect(serverMocks.verifyRegistrationResponse).toHaveBeenCalledWith(
			expect.objectContaining({ requireUserVerification: true }),
		);
	});

	it("enforces user verification during authentication when required", async () => {
		const instance = await setup("required");
		await runAuthentication(instance);
		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledWith(
			expect.objectContaining({ requireUserVerification: true }),
		);
	});

	it("keeps user verification optional by default", async () => {
		const instance = await setup();
		const options =
			await instance.auth.api.generatePasskeyAuthenticationOptions({});
		expect(options.userVerification).toBe("preferred");

		await runRegistration(instance);
		expect(serverMocks.verifyRegistrationResponse).toHaveBeenCalledWith(
			expect.objectContaining({ requireUserVerification: false }),
		);

		await runAuthentication(instance);
		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledWith(
			expect.objectContaining({ requireUserVerification: false }),
		);
	});

	it("does not enforce user verification when discouraged", async () => {
		const instance = await setup("discouraged");
		const options =
			await instance.auth.api.generatePasskeyAuthenticationOptions({});
		expect(options.userVerification).toBe("discouraged");

		await runAuthentication(instance);
		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledWith(
			expect.objectContaining({ requireUserVerification: false }),
		);
	});
});

describe("passkey stored transports", () => {
	afterEach(() => {
		serverMocks.verifyAuthenticationResponse.mockReset();
	});

	async function setupWithStoredPasskey() {
		const instance = await getTestInstance({
			plugins: [passkey()],
		});
		const { headers, user } = await instance.signInWithTestUser();
		headers.set("origin", "http://localhost:3000");
		const context = await instance.auth.$context;
		await context.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: user.id,
				publicKey: "mockPublicKey",
				name: "transports-passkey",
				counter: 0,
				deviceType: "multiDevice",
				credentialID: "transports-credential-id",
				createdAt: new Date(),
				backedUp: true,
				transports: "internal,hybrid",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});
		return { ...instance, headers };
	}

	it("excludes stored passkeys with their transports when registering another", async () => {
		const { auth, headers } = await setupWithStoredPasskey();
		const options = await auth.api.generatePasskeyRegistrationOptions({
			headers,
		});

		expect(options.excludeCredentials).toEqual([
			{
				id: "transports-credential-id",
				type: "public-key",
				transports: ["internal", "hybrid"],
			},
		]);
		const algorithms = options.pubKeyCredParams.map((param) => param.alg);
		expect(algorithms).toEqual(expect.arrayContaining([-7, -257]));
	});

	it("offers stored passkeys with their transports when signing in", async () => {
		const { auth, headers } = await setupWithStoredPasskey();
		const options = await auth.api.generatePasskeyAuthenticationOptions({
			headers,
		});

		expect(options.allowCredentials).toEqual([
			{
				id: "transports-credential-id",
				type: "public-key",
				transports: ["internal", "hybrid"],
			},
		]);
	});

	it("verifies the assertion against the stored transports", async () => {
		const { auth, client, cookieSetter, headers } =
			await setupWithStoredPasskey();
		await client.$fetch("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
			onResponse: cookieSetter(headers),
		});
		serverMocks.verifyAuthenticationResponse.mockResolvedValue({
			verified: true,
			authenticationInfo: { newCounter: 1 },
		});

		await auth.api.verifyPasskeyAuthentication({
			headers,
			body: {
				response: {
					id: "transports-credential-id",
					rawId: "transports-credential-id",
					response: {
						clientDataJSON: "mockClientDataJSON",
						authenticatorData: "mockAuthenticatorData",
						signature: "mockSignature",
						userHandle: "mockUserHandle",
					},
					type: "public-key" as const,
					clientExtensionResults: {},
				},
			},
		});

		expect(serverMocks.verifyAuthenticationResponse).toHaveBeenCalledWith(
			expect.objectContaining({
				credential: expect.objectContaining({
					id: "transports-credential-id",
					transports: ["internal", "hybrid"],
				}),
			}),
		);
	});
});
