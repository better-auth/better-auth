import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admin } from "../../plugins/admin/admin";
import { emailOTP } from "../../plugins/email-otp";
import { getTestInstance } from "../../test-utils/test-instance";

describe("sign-up with custom fields", async () => {
	const mockFn = vi.fn();

	afterEach(() => {
		mockFn.mockReset();
	});
	const { auth, db } = await getTestInstance(
		{
			account: {
				fields: {
					providerId: "provider_id",
					accountId: "account_id",
				},
			},
			user: {
				additionalFields: {
					newField: {
						type: "string",
						required: false,
					},
					newField2: {
						type: "string",
						required: false,
					},
					isAdmin: {
						type: "boolean",
						defaultValue: true,
						input: false,
					},
					role: {
						input: false,
						type: "string",
						required: false,
					},
				},
			},
			emailVerification: {
				sendOnSignUp: true,
				sendVerificationEmail: mockFn,
			},
		},
		{
			disableTestUser: true,
		},
	);

	it("should work with custom fields on account table", async () => {
		const res = await auth.api.signUpEmail({
			body: {
				email: "email@test.com",
				password: "password",
				name: "Test Name",
				image: "https://picsum.photos/200",
			},
		});
		expect(res.token).toBeDefined();
		const user = await db.findOne<{ isAdmin: boolean }>({
			model: "user",
			where: [{ field: "id", value: res.user.id }],
		});
		const accounts = await db.findMany({
			model: "account",
			where: [{ field: "userId", value: res.user.id }],
		});
		expect(accounts).toHaveLength(1);

		expect(user).toHaveProperty("isAdmin");
		expect(user?.isAdmin).toBe(true);

		expect(mockFn).toHaveBeenCalledTimes(1);
		expect(mockFn).toHaveBeenCalledWith(
			expect.objectContaining({
				token: expect.any(String),
				url: expect.any(String),
				user: expect.any(Object),
			}),
			undefined,
		);
	});

	it("should succeed when passing empty name", async () => {
		const res = await auth.api.signUpEmail({
			body: {
				email: "noname@test.com",
				password: "password",
				name: "",
			},
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${res.token}`,
			}),
		});
		expect(session).toBeDefined();
		expect(session!.user.name).toBe("");
	});

	it("should get the ipAddress and userAgent from headers", async () => {
		const res = await auth.api.signUpEmail({
			body: {
				email: "email2@test.com",
				password: "password",
				name: "Test Name",
			},
			headers: new Headers({
				"x-forwarded-for": "127.0.0.1",
				"user-agent": "test-user-agent",
			}),
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${res.token}`,
			}),
		});
		expect(session).toBeDefined();
		expect(session!.session).toMatchObject({
			userAgent: "test-user-agent",
			ipAddress: "127.0.0.1",
		});
	});

	it("should rollback when session creation fails", async ({ skip }) => {
		const ctx = await auth.$context;
		if (!ctx.adapter.options?.adapterConfig.transaction) {
			skip();
		}
		const originalCreateSession = ctx.internalAdapter.createSession;
		ctx.internalAdapter.createSession = vi
			.fn()
			.mockRejectedValue(new Error("Session creation failed"));

		try {
			await expect(
				auth.api.signUpEmail({
					body: {
						email: "rollback@test.com",
						password: "password",
						name: "Rollback Test",
					},
				}),
			).rejects.toThrow();

			const rollbackUser = await db.findOne({
				model: "user",
				where: [{ field: "email", value: "rollback@test.com" }],
			});
			expect(rollbackUser).toBeNull();
		} finally {
			ctx.internalAdapter.createSession = originalCreateSession;
		}
	});

	it("should not allow user to set the field that is set to input: false", async () => {
		await expect(
			auth.api.signUpEmail({
				body: {
					email: "input-false@test.com",
					password: "password",
					name: "Input False Test",
					//@ts-expect-error
					role: "admin",
				},
			}),
		).rejects.toThrow("role is not allowed to be set");
	});

	it("should return additionalFields in signUpEmail response", async () => {
		const res = await auth.api.signUpEmail({
			body: {
				email: "additional-fields@test.com",
				password: "password",
				name: "Additional Fields Test",
				newField: "custom-value",
			},
		});

		// additionalFields should be returned in API response
		expect(res.user).toBeDefined();
		expect(res.user.newField).toBe("custom-value");
		// defaultValue should also be applied and returned
		expect(res.user.isAdmin).toBe(true);
	});

	it("should throw status code 400 when passing invalid body", async () => {
		await expect(
			auth.api.signUpEmail({
				body: {
					name: "Test",
					email: "body-validation@test.com",
					// @ts-expect-error
					password: undefined,
				},
			}),
		).rejects.toThrowError(
			expect.objectContaining({
				statusCode: 400,
			}),
		);
	});
});

describe("sign-up input: false field with a function defaultValue", () => {
	const approved = {
		type: "boolean",
		required: false,
		input: false,
		defaultValue: () => false,
	} as const;

	it("should store the resolved default when the client sends the key", async () => {
		const seen: unknown[] = [];
		const { auth, db } = await getTestInstance(
			{
				user: {
					additionalFields: {
						approved,
					},
				},
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								seen.push(user.approved);
							},
						},
					},
				},
			},
			{
				disableTestUser: true,
			},
		);

		await expect(
			auth.api.signUpEmail({
				body: {
					email: "function-default@test.com",
					password: "password",
					name: "Function Default",
					//@ts-expect-error
					approved: true,
				},
			}),
		).resolves.toMatchObject({
			user: {
				approved: false,
			},
		});

		expect(seen).toEqual([false]);
		const stored = await db.findOne<{ approved: boolean }>({
			model: "user",
			where: [
				{
					field: "email",
					value: "function-default@test.com",
				},
			],
		});
		expect(stored?.approved).toBe(false);
	});

	it("should answer an existing email normally when the client sends the key", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
				user: {
					additionalFields: {
						approved,
					},
				},
			},
			{
				disableTestUser: true,
			},
		);
		const body = {
			email: "function-default-existing@test.com",
			password: "password",
			name: "Function Default",
		};
		const first = await auth.api.signUpEmail({
			body,
		});

		const second = auth.api.signUpEmail({
			body: {
				...body,
				//@ts-expect-error
				approved: true,
			},
		});
		await expect(second).resolves.toMatchObject({
			user: {
				approved: false,
			},
		});
		const { user } = await second;
		expect(user.id).not.toBe(first.user.id);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11642
 */
describe("sign-up session caching", () => {
	function createStorage(store: Map<string, string>, shouldFail = () => false) {
		return {
			set(key: string, value: string) {
				if (shouldFail()) throw new Error("storage unavailable");
				store.set(key, value);
			},
			get(key: string) {
				return store.get(key) || null;
			},
			getAndDelete(key: string) {
				const value = store.get(key) || null;
				store.delete(key);
				return value;
			},
			increment(key: string) {
				const count = Number(store.get(key) ?? 0) + 1;
				store.set(key, String(count));
				return count;
			},
			delete(key: string) {
				store.delete(key);
			},
		};
	}

	const body = {
		email: "cache-rollback@test.com",
		password: "password",
		name: "Cache Rollback",
	};

	it("does not cache the session when the sign-up rolls back after creating it", async () => {
		const store = new Map<string, string>();
		const { auth, db } = await getTestInstance(
			{
				secondaryStorage: createStorage(store),
				session: { storeSessionInDatabase: true },
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		const transaction = ctx.adapter.transaction;
		vi.spyOn(ctx.adapter, "transaction").mockImplementation((cb) =>
			transaction(async (trx) => {
				await cb(trx);
				throw new Error("rolled back");
			}),
		);

		await expect(auth.api.signUpEmail({ body })).rejects.toThrow("rolled back");

		expect([...store.keys()]).toEqual([]);
		const users = await db.findMany<{ email: string }>({ model: "user" });
		expect(users.find((u) => u.email === body.email)).toBeUndefined();
	});

	it("rolls back the user when secondary storage cannot store the session", async () => {
		const store = new Map<string, string>();
		const { auth, db } = await getTestInstance(
			{ secondaryStorage: createStorage(store, () => true) },
			{ disableTestUser: true },
		);

		await expect(auth.api.signUpEmail({ body })).rejects.toThrow();

		const users = await db.findMany<{ email: string }>({ model: "user" });
		expect(users.find((u) => u.email === body.email)).toBeUndefined();
	});

	it("rolls back the user when a preserved session cannot be cached", async () => {
		const store = new Map<string, string>();
		const { auth, db } = await getTestInstance(
			{
				secondaryStorage: createStorage(store, () => true),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase: true,
				},
			},
			{ disableTestUser: true },
		);

		await expect(auth.api.signUpEmail({ body })).rejects.toThrow();

		const users = await db.findMany<{ email: string }>({ model: "user" });
		expect(users.find((u) => u.email === body.email)).toBeUndefined();
	});

	it("keeps a session revoked by its create.after hook revoked", async () => {
		const store = new Map<string, string>();
		let revoke: (token: string) => Promise<void> = async () => {};
		const { auth } = await getTestInstance(
			{
				secondaryStorage: createStorage(store),
				session: { storeSessionInDatabase: true },
				databaseHooks: {
					session: {
						create: {
							async after(session) {
								await revoke(session.token);
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		revoke = (token) => ctx.internalAdapter.deleteSession(token);

		const { token } = await auth.api.signUpEmail({ body });

		expect(token).toBeTruthy();
		expect(await ctx.internalAdapter.findSession(token!)).toBeNull();
	});

	it("lists the session when its cached copy failed to write", async () => {
		const store = new Map<string, string>();
		let failWrites = true;
		const { auth } = await getTestInstance(
			{
				secondaryStorage: createStorage(store, () => failWrites),
				session: { storeSessionInDatabase: true },
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;

		const { token, user } = await auth.api.signUpEmail({ body });
		failWrites = false;

		const sessions = await ctx.internalAdapter.listSessions(user.id);
		expect(sessions.map((session) => session.token)).toEqual([token]);
	});
});

describe("validateUserInfo sign-up", async () => {
	it("should allow email/password sign-up when validateUserInfo returns void", async () => {
		let capturedSourceType: string | undefined;
		let capturedEmail: string | undefined;
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
				},
				user: {
					validateUserInfo({ user, source }) {
						expect(source.action).toBe("create-user");
						capturedSourceType = source.method;
						capturedEmail = user.email as string;
					},
				},
			},
			{
				disableTestUser: true,
			},
		);

		const res = await auth.api.signUpEmail({
			body: {
				email: "allowed@test.com",
				password: "password",
				name: "Allowed User",
			},
		});

		expect(res.user.email).toBe("allowed@test.com");
		expect(capturedSourceType).toBe("email-password");
		expect(capturedEmail).toBe("allowed@test.com");
	});

	it("should reject email/password sign-up when validateUserInfo returns error", async () => {
		const { auth, db } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
				},
				user: {
					validateUserInfo({ user, source }) {
						expect(source.method).toBe("email-password");
						if ((user.email as string).endsWith("@blocked.com")) {
							return {
								error: "email_not_allowed",
								errorDescription: "Only company emails are allowed",
							};
						}
					},
				},
			},
			{
				disableTestUser: true,
			},
		);

		await expect(
			auth.api.signUpEmail({
				body: {
					email: "new@blocked.com",
					password: "password",
					name: "Blocked User",
				},
			}),
		).rejects.toMatchObject({
			statusCode: 403,
			body: {
				code: "email_not_allowed",
				message: "Only company emails are allowed",
			},
		});

		const users = await db.findMany({ model: "user" });
		expect(
			users.find(
				(user) => (user as { email?: string }).email === "new@blocked.com",
			),
		).toBeUndefined();
	});

	// A blocking policy must not become an account-existence oracle. When the
	// generic-duplicate response is enabled, a rejected new email has to return
	// the same opaque success as an existing email rather than a 403.
	it("hides gate rejections behind the generic-duplicate response", async () => {
		const { auth, db } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					autoSignIn: false,
				},
				user: {
					validateUserInfo({ user }) {
						if ((user.email as string).endsWith("@blocked.com")) {
							return { error: "email_not_allowed" };
						}
					},
				},
			},
			{
				disableTestUser: true,
			},
		);

		const res = await auth.api.signUpEmail({
			body: {
				email: "ghost@blocked.com",
				password: "password",
				name: "Ghost User",
			},
		});

		expect(res.token).toBeNull();
		expect(res.user.email).toBe("ghost@blocked.com");

		const users = await db.findMany({ model: "user" });
		expect(
			users.find(
				(user) => (user as { email?: string }).email === "ghost@blocked.com",
			),
		).toBeUndefined();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/7972
 */
describe("sign-up user enumeration protection", async () => {
	it("should return success for existing email when email verification is required", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "existing-email@test.com",
			password: "password123",
			name: "Existing User",
		};

		await auth.api.signUpEmail({ body });

		const duplicatedSignUp = await auth.api.signUpEmail({ body });

		expect(duplicatedSignUp.token).toBeNull();
		expect(duplicatedSignUp.user.email).toBe(body.email);
	});

	it("should call onExistingUserSignUp when requireEmailVerification is true", async () => {
		const onExistingUserSignUp = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					onExistingUserSignUp,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "callback-rev@test.com",
			password: "password123",
			name: "Callback User",
		};

		await auth.api.signUpEmail({ body });
		expect(onExistingUserSignUp).not.toHaveBeenCalled();

		await auth.api.signUpEmail({ body });
		expect(onExistingUserSignUp).toHaveBeenCalledTimes(1);
		expect(onExistingUserSignUp).toHaveBeenCalledWith(
			expect.objectContaining({
				user: expect.objectContaining({ email: body.email }),
			}),
			undefined,
		);
	});

	it("should call onExistingUserSignUp when autoSignIn is false and requireEmailVerification is true", async () => {
		const onExistingUserSignUp = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					autoSignIn: false,
					requireEmailVerification: true,
					onExistingUserSignUp,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "callback-autosignin@test.com",
			password: "password123",
			name: "Callback AutoSignIn",
		};

		await auth.api.signUpEmail({ body });
		await auth.api.signUpEmail({ body });

		expect(onExistingUserSignUp).toHaveBeenCalledTimes(1);
	});

	it("should call onExistingUserSignUp when autoSignIn is false without requireEmailVerification", async () => {
		const onExistingUserSignUp = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					autoSignIn: false,
					onExistingUserSignUp,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "callback-autosignin-no-verify@test.com",
			password: "password123",
			name: "Callback AutoSignIn No Verify",
		};

		await auth.api.signUpEmail({ body });
		const response = await auth.api.signUpEmail({ body });
		expect(response.token).toBeNull();
		expect(response.user).toBeDefined();
		expect(onExistingUserSignUp).toHaveBeenCalledTimes(1);
	});

	it("should not call onExistingUserSignUp when enumeration protection is inactive", async () => {
		const onExistingUserSignUp = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					onExistingUserSignUp,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "callback-noenum@test.com",
			password: "password123",
			name: "No Enum",
		};

		await auth.api.signUpEmail({ body });
		await expect(auth.api.signUpEmail({ body })).rejects.toThrow();

		expect(onExistingUserSignUp).not.toHaveBeenCalled();
	});

	it("should not call onExistingUserSignUp for new user sign-ups", async () => {
		const onExistingUserSignUp = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					onExistingUserSignUp,
				},
			},
			{
				disableTestUser: true,
			},
		);

		await auth.api.signUpEmail({
			body: {
				email: "brand-new-user@test.com",
				password: "password123",
				name: "Brand New",
			},
		});

		expect(onExistingUserSignUp).not.toHaveBeenCalled();
	});

	it("should return synthetic user for existing email when autoSignIn is disabled without requireEmailVerification", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					autoSignIn: false,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			email: "existing-auto-signin@test.com",
			password: "password123",
			name: "Existing User",
		};

		await auth.api.signUpEmail({ body });
		const response = await auth.api.signUpEmail({ body });
		expect(response.token).toBeNull();
		expect(response.user).toBeDefined();
		expect(response.user.email).toBe("existing-auto-signin@test.com");
	});

	it("should return token: null for new sign-up when autoSignIn is disabled", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					autoSignIn: false,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const res = await auth.api.signUpEmail({
			body: {
				email: "new-auto-signin@test.com",
				password: "password123",
				name: "New User",
			},
		});

		expect(res.token).toBeNull();
		expect(res.user.email).toBe("new-auto-signin@test.com");
	});
});

describe("sign-up CSRF protection", async () => {
	const { auth } = await getTestInstance(
		{
			trustedOrigins: ["http://localhost:3000"],
			emailAndPassword: {
				enabled: true,
			},
			advanced: {
				disableCSRFCheck: false,
			},
		},
		{
			disableTestUser: true,
		},
	);

	it("should block cross-site navigation sign-up attempts (no cookies)", async () => {
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Sec-Fetch-Site": "cross-site",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "https://evil.com",
				},
				body: JSON.stringify({
					email: "victim@example.com",
					password: "password123",
					name: "Victim",
				}),
			},
		);

		const response = await auth.handler(maliciousRequest);
		expect(response.status).toBe(403);
		const error = await response.json();
		expect(error.message).toBe(
			BASE_ERROR_CODES.CROSS_SITE_NAVIGATION_LOGIN_BLOCKED.message,
		);
	});

	it("should allow same-origin navigation sign-up attempts", async () => {
		const legitimateRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Sec-Fetch-Site": "same-origin",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "http://localhost:3000",
				},
				body: JSON.stringify({
					email: "newuser@example.com",
					password: "password123",
					name: "New User",
				}),
			},
		);

		const response = await auth.handler(legitimateRequest);
		expect(response.status).not.toBe(403);
	});

	it("should allow fetch/XHR sign-up requests (cors mode)", async () => {
		const fetchRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"Sec-Fetch-Site": "same-origin",
					"Sec-Fetch-Mode": "cors",
					"Sec-Fetch-Dest": "empty",
					origin: "http://localhost:3000",
				},
				body: JSON.stringify({
					email: "fetchuser@example.com",
					password: "password123",
					name: "Fetch User",
				}),
			},
		);

		const response = await auth.handler(fetchRequest);
		expect(response.status).not.toBe(403);
	});

	it("should use origin validation when cookies exist", async () => {
		const requestWithCookies = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: "some_cookie=value",
					"Sec-Fetch-Site": "cross-site",
					"Sec-Fetch-Mode": "navigate",
					origin: "http://localhost:3000",
				},
				body: JSON.stringify({
					email: "cookieuser@example.com",
					password: "password123",
					name: "Cookie User",
				}),
			},
		);

		const response = await auth.handler(requestWithCookies);
		// Should not be blocked by CSRF check since cookies exist - uses origin validation instead
		expect(response.status).not.toBe(403);
	});
});

describe("sign-up with form data", async () => {
	const { auth } = await getTestInstance(
		{
			trustedOrigins: ["http://localhost:3000"],
			emailAndPassword: {
				enabled: true,
			},
			advanced: {
				disableCSRFCheck: false,
			},
		},
		{
			disableTestUser: true,
		},
	);

	it("should accept form-urlencoded content type", async () => {
		const formRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					"Sec-Fetch-Site": "same-origin",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "http://localhost:3000",
				},
				body: new URLSearchParams({
					email: "formuser@example.com",
					password: "password123",
					name: "Form User",
				}),
			},
		);

		const response = await auth.handler(formRequest);
		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.token).toBeDefined();
		expect(data.user.email).toBe("formuser@example.com");
	});

	it("should block cross-site form submissions", async () => {
		const maliciousFormRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					"Sec-Fetch-Site": "cross-site",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "https://evil.com",
				},
				body: new URLSearchParams({
					email: "victim@example.com",
					password: "password123",
					name: "Victim",
				}),
			},
		);

		const response = await auth.handler(maliciousFormRequest);
		expect(response.status).toBe(403);
		const error = await response.json();
		expect(error.message).toBe(
			BASE_ERROR_CODES.CROSS_SITE_NAVIGATION_LOGIN_BLOCKED.message,
		);
	});

	it("should allow same-site form submissions from trusted origins", async () => {
		const formRequest = new Request(
			"http://localhost:3000/api/auth/sign-up/email",
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					"Sec-Fetch-Site": "same-site",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Dest": "document",
					origin: "http://localhost:3000",
				},
				body: new URLSearchParams({
					email: "samesiteuser@example.com",
					password: "password123",
					name: "Same Site User",
				}),
			},
		);

		const response = await auth.handler(formRequest);
		expect(response.status).toBe(200);
	});
});

describe("sign-up sendOnSignUp option behavior", async () => {
	it("should not send verification email when sendOnSignUp is false, even with requireEmailVerification", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailVerification: {
					sendOnSignUp: false,
					sendVerificationEmail,
				},
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
			},
			{
				disableTestUser: true,
			},
		);

		await auth.api.signUpEmail({
			body: {
				email: "no-verification@test.com",
				password: "password123",
				name: "No Verification",
			},
		});

		expect(sendVerificationEmail).not.toHaveBeenCalled();
	});

	it("should send verification email when sendOnSignUp is true", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailVerification: {
					sendOnSignUp: true,
					sendVerificationEmail,
				},
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
			},
			{
				disableTestUser: true,
			},
		);

		await auth.api.signUpEmail({
			body: {
				email: "with-verification@test.com",
				password: "password123",
				name: "With Verification",
			},
		});

		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
	});

	it("should send verification email when sendOnSignUp is not set but requireEmailVerification is true (default)", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailVerification: {
					sendVerificationEmail,
				},
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
			},
			{
				disableTestUser: true,
			},
		);

		await auth.api.signUpEmail({
			body: {
				email: "default-verification@test.com",
				password: "password123",
				name: "Default Verification",
			},
		});

		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
	});
});

describe("sign-up enumeration protection — indistinguishable response", async () => {
	const { auth } = await getTestInstance(
		{
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
			emailVerification: {
				sendVerificationEmail: vi.fn(),
			},
			user: {
				additionalFields: {
					displayName: {
						type: "string",
						required: false,
					},
					isAdmin: {
						type: "boolean",
						defaultValue: false,
						input: false,
					},
				},
			},
		},
		{
			disableTestUser: true,
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9346
	 */
	it("should have identical image key presence for real and synthetic user when image is omitted", async () => {
		const body = {
			email: "image-enum-test@test.com",
			password: "password123",
			name: "Image Enum Test",
		};

		const first = await auth.api.signUpEmail({ body });
		const second = await auth.api.signUpEmail({ body });

		expect("image" in first.user).toBe("image" in second.user);
		expect(first.user.image).toBe(second.user.image);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9346
	 */
	it("should have identical image key presence in raw JSON response when image is omitted", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					autoSignIn: false,
				},
			},
			{
				disableTestUser: true,
			},
		);

		const body = {
			name: "A",
			email: "image-raw-test@example.com",
			password: "correct horse battery staple",
		};

		const firstResponse = await auth.handler(
			new Request("http://localhost/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		const first = await firstResponse.json();

		const secondResponse = await auth.handler(
			new Request("http://localhost/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		const second = await secondResponse.json();

		expect("image" in first.user).toBe("image" in second.user);
		expect(first.user.image).toBe(second.user.image);
	});

	it("should return same keys in same order for real and synthetic user", async () => {
		const first = await auth.api.signUpEmail({
			body: {
				email: "indistinguishable@test.com",
				password: "password123",
				name: "First User",
				displayName: "FirstDisplay",
			},
		});

		const second = await auth.api.signUpEmail({
			body: {
				email: "indistinguishable@test.com",
				password: "password456",
				name: "Second Attempt",
				displayName: "SecondDisplay",
			},
		});

		// Same keys in same order
		expect(Object.keys(second)).toEqual(Object.keys(first));
		expect(Object.keys(second.user)).toEqual(Object.keys(first.user));

		// Both return token: null (requireEmailVerification)
		expect(second.token).toBeNull();

		// Synthetic user reflects request body, not real DB user
		expect(second.user.name).toBe("Second Attempt");
		expect(second.user.id).not.toBe(first.user.id);

		// Additional fields with defaults present in both
		expect(second.user.isAdmin).toBe(false);
		expect(second.user.displayName).toBe("SecondDisplay");
	});
});

describe("sign-up enumeration protection — customSyntheticUser with admin plugin", async () => {
	const { auth } = await getTestInstance(
		{
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
				customSyntheticUser: ({ coreFields, additionalFields, id }) => ({
					...coreFields,
					// Admin plugin fields (in schema order)
					role: "user",
					banned: false,
					banReason: null,
					banExpires: null,
					...additionalFields,
					id,
				}),
			},
			emailVerification: {
				sendVerificationEmail: vi.fn(),
			},
			plugins: [admin()],
		},
		{
			disableTestUser: true,
		},
	);

	it("should return indistinguishable response with admin plugin fields", async () => {
		const first = await auth.api.signUpEmail({
			body: {
				email: "admin-enum@test.com",
				password: "password123",
				name: "First",
			},
		});

		const second = await auth.api.signUpEmail({
			body: {
				email: "admin-enum@test.com",
				password: "password456",
				name: "Second",
			},
		});

		// Same keys in same order (including plugin fields)
		expect(Object.keys(second.user)).toEqual(Object.keys(first.user));

		// Plugin fields have correct values
		const firstUser = first.user as Record<string, unknown>;
		const secondUser = second.user as Record<string, unknown>;
		expect(firstUser.role).toBe("user");
		expect(secondUser.role).toBe("user");
		expect(secondUser.banned).toBe(false);
		expect(secondUser.banReason).toBeNull();
		expect(secondUser.banExpires).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12051
 */
describe("sign-up side effects run after the commit", async () => {
	const backgroundTasks: Promise<unknown>[] = [];
	const advanced = {
		backgroundTasks: {
			handler: (promise: Promise<unknown>) => {
				backgroundTasks.push(promise);
			},
		},
	};
	const drainBackgroundTasks = async () => {
		while (backgroundTasks.length) {
			await Promise.all(backgroundTasks.splice(0));
		}
	};

	it("stores and sends the email OTP after the sign-up commits", async () => {
		const sendVerificationOTP = vi.fn(async () => {});
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				emailVerification: { sendOnSignUp: true },
				advanced,
				plugins: [
					emailOTP({
						overrideDefaultEmailVerification: true,
						sendVerificationOTP,
					}),
				],
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		const email = "otp-transaction@test.com";

		await auth.api.signUpEmail({
			body: { email, password: "password123", name: "OTP Transaction" },
		});
		await drainBackgroundTasks();

		const stored = await ctx.internalAdapter.findVerificationValue(
			`email-verification-otp-${email}`,
		);
		expect(stored).not.toBeNull();
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
	});

	it("keeps onExistingUserSignUp writes made in the background", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					onExistingUserSignUp: async ({ user }) => {
						const ctx = await auth.$context;
						await ctx.internalAdapter.createVerificationValue({
							identifier: `existing-sign-up-${user.id}`,
							value: "notified",
							expiresAt: new Date(Date.now() + 60_000),
						});
					},
				},
				advanced,
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		const body = {
			email: "existing@test.com",
			password: "password123",
			name: "E",
		};
		await auth.api.signUpEmail({ body });
		await auth.api.signUpEmail({ body });
		await drainBackgroundTasks();

		const existing = await ctx.internalAdapter.findUserByEmail(body.email);
		expect(
			await ctx.internalAdapter.findVerificationValue(
				`existing-sign-up-${existing!.user.id}`,
			),
		).not.toBeNull();
	});

	it("keeps the committed sign-up when the sender throws", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				emailVerification: {
					sendOnSignUp: true,
					sendVerificationEmail: () => {
						throw new Error("mailer down");
					},
				},
			},
			{ disableTestUser: true },
		);
		const email = "sender-throws@test.com";

		await expect(
			auth.api.signUpEmail({
				body: { email, password: "password123", name: "Sender Throws" },
			}),
		).resolves.toMatchObject({ token: null });

		const ctx = await auth.$context;
		expect(await ctx.internalAdapter.findUserByEmail(email)).not.toBeNull();
	});

	it("aborts email sign-up without an orphan user or session when account.create.before returns false", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, client } = await getTestInstance(
			{
				emailAndPassword: { enabled: true },
				emailVerification: {
					sendOnSignUp: true,
					sendVerificationEmail,
				},
				databaseHooks: {
					account: {
						create: {
							async before() {
								return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const email = "vetoed-account-signup@test.com";
		const res = await client.signUp.email({
			email,
			password: "password123",
			name: "Vetoed Account",
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.FAILED_TO_CREATE_USER.code,
		});
		expect(sendVerificationEmail).not.toHaveBeenCalled();

		const ctx = await auth.$context;
		expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
		expect(await ctx.adapter.findMany({ model: "account" })).toHaveLength(0);
	});

	it("cleans up the newly created user on a transaction: false adapter when account.create.before vetoes", async () => {
		const { auth, client } = await getTestInstance(
			{
				emailAndPassword: { enabled: true },
				databaseHooks: {
					account: {
						create: {
							async before() {
								return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		ctx.adapter.transaction = (cb) => cb(ctx.adapter);
		const adapterConfig = ctx.adapter.options!.adapterConfig as {
			transaction: unknown;
		};
		adapterConfig.transaction = false;

		const email = "vetoed-non-tx-signup@test.com";
		const res = await client.signUp.email({
			email,
			password: "password123",
			name: "No Tx Veto",
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.FAILED_TO_CREATE_USER.code,
		});
		expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		expect(await ctx.adapter.findMany({ model: "account" })).toHaveLength(0);
		expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc2606.html#section-2
 * @see https://www.rfc-editor.org/rfc/rfc6761.html#section-6.4
 */
describe("sign-up reserved placeholder email guard", async () => {
	const { auth, client } = await getTestInstance(
		{
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
		},
		{ disableTestUser: true },
	);

	it.each([
		"user@placeholder.invalid",
		"123@roblox.placeholder.invalid",
		"0xabc@SIWE.PLACEHOLDER.INVALID",
		"nested@a.b.placeholder.invalid",
	])("rejects sign-up for reserved placeholder email %s", async (email) => {
		const res = await client.signUp.email({
			email,
			password: "password123",
			name: "Reserved Domain User",
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.INVALID_EMAIL.code,
		});
		const ctx = await auth.$context;
		expect(
			await ctx.internalAdapter.findUserByEmail(email.toLowerCase()),
		).toBeNull();
	});
});

describe("opaque sign-up database hook vetoes", () => {
	const postSignUp = (
		auth: { handler: (request: Request) => Promise<Response> },
		email: string,
	) =>
		auth.handler(
			new Request("http://localhost:3000/api/auth/sign-up/email", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email,
					password: "password123",
					name: "Test User",
				}),
			}),
		);

	it("returns the same 200 response for existing email and account.create.before veto without leaving a user, session, after-hook, or email", async () => {
		let vetoAccountCreate = false;
		const sendVerificationEmail = vi.fn();
		const onExistingUserSignUp = vi.fn();
		const userCreateAfter = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					onExistingUserSignUp,
				},
				emailVerification: {
					sendOnSignUp: true,
					sendVerificationEmail,
				},
				databaseHooks: {
					user: { create: { after: userCreateAfter } },
					account: {
						create: {
							async before() {
								if (vetoAccountCreate) return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const existingEmail = "existing-opaque@test.com";
		expect((await postSignUp(auth, existingEmail)).status).toBe(200);
		sendVerificationEmail.mockClear();
		userCreateAfter.mockClear();

		vetoAccountCreate = true;
		const existingRes = await postSignUp(auth, existingEmail);
		const existingBody = (await existingRes.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};

		const vetoedEmail = "vetoed-account-opaque@test.com";
		const vetoedRes = await postSignUp(auth, vetoedEmail);
		const vetoedBody = (await vetoedRes.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};

		expect(vetoedRes.status).toBe(200);
		expect(vetoedRes.status).toBe(existingRes.status);
		expect(vetoedRes.headers.getSetCookie()).toEqual([]);
		expect(vetoedBody.token).toBeNull();
		expect(Object.keys(vetoedBody.user)).toEqual(
			Object.keys(existingBody.user),
		);
		expect(vetoedBody.user.email).toBe(vetoedEmail);
		expect(sendVerificationEmail).not.toHaveBeenCalled();
		expect(userCreateAfter).not.toHaveBeenCalled();
		expect(onExistingUserSignUp).toHaveBeenCalledTimes(1);

		const ctx = await auth.$context;
		expect(await ctx.internalAdapter.findUserByEmail(vetoedEmail)).toBeNull();
		expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
	});

	it("returns the same 200 response on user.create.before veto when autoSignIn is false", async () => {
		let vetoUserCreate = false;
		const sendVerificationEmail = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, autoSignIn: false },
				emailVerification: { sendOnSignUp: true, sendVerificationEmail },
				databaseHooks: {
					user: {
						create: {
							async before() {
								if (vetoUserCreate) return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const existingEmail = "existing-auto-false@test.com";
		expect((await postSignUp(auth, existingEmail)).status).toBe(200);
		sendVerificationEmail.mockClear();

		vetoUserCreate = true;
		const existingRes = await postSignUp(auth, existingEmail);
		const existingBody = (await existingRes.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};

		const vetoedEmail = "vetoed-user-opaque@test.com";
		const res = await postSignUp(auth, vetoedEmail);
		const body = (await res.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};

		expect(res.status).toBe(200);
		expect(res.status).toBe(existingRes.status);
		expect(res.headers.getSetCookie()).toEqual(
			existingRes.headers.getSetCookie(),
		);
		expect(body.token).toBeNull();
		expect(Object.keys(body.user)).toEqual(Object.keys(existingBody.user));
		expect(body.user.email).toBe(vetoedEmail);
		expect(sendVerificationEmail).not.toHaveBeenCalled();

		const ctx = await auth.$context;
		expect(await ctx.internalAdapter.findUserByEmail(vetoedEmail)).toBeNull();
		expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
	});

	it("cleans up the provisional user on a transaction: false adapter when account.create.before vetoes in opaque mode", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				emailVerification: { sendOnSignUp: true, sendVerificationEmail },
				databaseHooks: {
					account: {
						create: {
							async before() {
								return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		ctx.adapter.transaction = (cb) => cb(ctx.adapter);
		const adapterConfig = ctx.adapter.options!.adapterConfig as {
			transaction: unknown;
		};
		adapterConfig.transaction = false;

		const email = "vetoed-non-tx-opaque@test.com";
		const res = await postSignUp(auth, email);
		const body = (await res.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};

		expect(res.status).toBe(200);
		expect(res.headers.getSetCookie()).toEqual([]);
		expect(body.token).toBeNull();
		expect(body.user.email).toBe(email);
		expect(sendVerificationEmail).not.toHaveBeenCalled();
		expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		expect(await ctx.adapter.findMany({ model: "session" })).toHaveLength(0);
	});

	it("preserves non-403 hook APIErrors and masks 403 account-create rejections after cleaning up the user", async () => {
		let accountHookError: "none" | "400" | "403" = "none";
		const { auth, client } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				databaseHooks: {
					account: {
						create: {
							async before() {
								if (accountHookError === "400") {
									throw APIError.from("BAD_REQUEST", {
										code: "CUSTOM_HOOK_ERROR",
										message: "Custom hook rejection",
									});
								}
								if (accountHookError === "403") {
									throw APIError.from("FORBIDDEN", {
										code: "ACCOUNT_GATE_BLOCKED",
										message: "Blocked",
									});
								}
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		accountHookError = "400";
		const errRes = await client.signUp.email({
			email: "hook-400@test.com",
			password: "password123",
			name: "Hook 400",
		});
		expect(errRes.data).toBeNull();
		expect(errRes.error).toMatchObject({
			status: 400,
			code: "CUSTOM_HOOK_ERROR",
		});
		expect(
			await ctx.internalAdapter.findUserByEmail("hook-400@test.com"),
		).toBeNull();

		accountHookError = "403";
		const gateRes = await postSignUp(auth, "hook-403@test.com");
		const gateBody = (await gateRes.json()) as {
			token: string | null;
			user: Record<string, unknown>;
		};
		expect(gateRes.status).toBe(200);
		expect(gateBody.token).toBeNull();
		expect(gateBody.user.email).toBe("hook-403@test.com");
		expect(
			await ctx.internalAdapter.findUserByEmail("hook-403@test.com"),
		).toBeNull();
	});

	it("cleans up the provisional user and drops after-hooks when account.create.before vetoes inside an outer runWithTransaction (including asResponse: true)", async () => {
		const { runWithTransaction } = await import("@better-auth/core/context");
		const userCreateAfter = vi.fn();
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				databaseHooks: {
					user: { create: { after: userCreateAfter } },
					account: {
						create: {
							async before() {
								return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const throwingEmail = "nested-tx-veto@test.com";
		await expect(
			runWithTransaction(ctx.adapter, () =>
				auth.api.signUpEmail({
					body: {
						email: throwingEmail,
						password: "password123",
						name: "Nested Veto",
					},
				}),
			),
		).rejects.toMatchObject({
			statusCode: 400,
			body: { code: BASE_ERROR_CODES.FAILED_TO_CREATE_USER.code },
		});

		const responseEmail = "nested-tx-response-veto@test.com";
		const res = await runWithTransaction(ctx.adapter, () =>
			auth.api.signUpEmail({
				body: {
					email: responseEmail,
					password: "password123",
					name: "Nested Response Veto",
				},
				asResponse: true,
			}),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			code: BASE_ERROR_CODES.FAILED_TO_CREATE_USER.code,
		});

		expect(userCreateAfter).not.toHaveBeenCalled();
		expect(await ctx.internalAdapter.findUserByEmail(throwingEmail)).toBeNull();
		expect(await ctx.internalAdapter.findUserByEmail(responseEmail)).toBeNull();
	});

	it("returns the generic response for pre-write vetoes and validateUserInfo rejections inside an outer runWithTransaction", async () => {
		const { runWithTransaction } = await import("@better-auth/core/context");
		const { auth } = await getTestInstance(
			{
				emailAndPassword: { enabled: true, requireEmailVerification: true },
				user: {
					validateUserInfo({ user }) {
						if (user.email === "nested-blocked@test.com") {
							return { error: "email_not_allowed" };
						}
					},
				},
				databaseHooks: {
					user: {
						create: {
							async before(user) {
								if (user.email === "nested-user-veto@test.com") {
									return false;
								}
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		for (const email of [
			"nested-blocked@test.com",
			"nested-user-veto@test.com",
		]) {
			const res = await runWithTransaction(ctx.adapter, () =>
				auth.api.signUpEmail({
					body: {
						email,
						password: "password123",
						name: "Nested Pre-Write",
					},
				}),
			);
			expect(res.token).toBeNull();
			expect(res.user.email).toBe(email);
			expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		}
	});
});

describe("sign-up generic response timing, validation, and normalization", async () => {
	it("enforces the timing floor across generic sign-up persistence and after-transaction delivery", async () => {
		const sendVerificationEmail = vi.fn(async () => {});
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
				emailVerification: {
					sendOnSignUp: true,
					sendVerificationEmail,
				},
			},
			{ disableTestUser: true },
		);

		const email = "floor-signup@example.com";
		const startNew = Date.now();
		await auth.api.signUpEmail({
			body: { email, password: "password123", name: "Floor User" },
		});
		const elapsedNew = Date.now() - startNew;

		const startDuplicate = Date.now();
		await auth.api.signUpEmail({
			body: { email, password: "password123", name: "Floor User" },
		});
		const elapsedDuplicate = Date.now() - startDuplicate;

		expect(elapsedNew).toBeGreaterThanOrEqual(450);
		expect(elapsedDuplicate).toBeGreaterThanOrEqual(450);
		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
	});

	it("rejects malformed callbackURL identically for new and existing emails", async () => {
		const sendVerificationEmail = vi.fn(async () => {});
		const { auth, testUser } = await getTestInstance({
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
			emailVerification: {
				sendOnSignUp: true,
				sendVerificationEmail,
			},
		});
		sendVerificationEmail.mockClear();
		const malformedCallback = "/welcome?\uD800";

		const existingErr = await auth.api
			.signUpEmail({
				body: {
					email: testUser.email,
					password: "password123",
					name: "Existing",
					callbackURL: malformedCallback,
				},
			})
			.catch((e) => e);
		const newErr = await auth.api
			.signUpEmail({
				body: {
					email: "new-surrogate@example.com",
					password: "password123",
					name: "New",
					callbackURL: malformedCallback,
				},
			})
			.catch((e) => e);

		expect(existingErr?.statusCode).toBe(400);
		expect(newErr?.statusCode).toBe(400);
		expect(existingErr?.body?.code).toBe("INVALID_CALLBACK_URL");
		expect(newErr?.body?.code).toBe("INVALID_CALLBACK_URL");
		expect(sendVerificationEmail).not.toHaveBeenCalled();
		const ctx = await auth.$context;
		expect(
			await ctx.internalAdapter.findUserByEmail("new-surrogate@example.com"),
		).toBeNull();
	});

	it("returns generic response when user.create.before vetoes in generic mode", async () => {
		const { auth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
				databaseHooks: {
					user: {
						create: {
							async before(user) {
								if (user.email === "vetoed-generic@example.com") {
									return false;
								}
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const created = await auth.api.signUpEmail({
			body: {
				email: "allowed-generic@example.com",
				password: "password123",
				name: "Allowed",
			},
		});
		const vetoed = await auth.api.signUpEmail({
			body: {
				email: "vetoed-generic@example.com",
				password: "password123",
				name: "Vetoed",
			},
		});

		expect(vetoed.token).toBeNull();
		expect(Object.keys(vetoed.user)).toEqual(Object.keys(created.user));
		const ctx = await auth.$context;
		expect(
			await ctx.internalAdapter.findUserByEmail("vetoed-generic@example.com"),
		).toBeNull();
	});

	it("recovers from concurrent duplicate-email unique violations in both generic and standard modes", async () => {
		const onExistingUserSignUp = vi.fn(async () => {});
		const { auth: genericAuth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
					onExistingUserSignUp,
				},
			},
			{ disableTestUser: true },
		);

		const genericCtx = await genericAuth.$context;
		const genericEmail = "race-generic@example.com";
		const firstGeneric = await genericAuth.api.signUpEmail({
			body: {
				email: genericEmail,
				password: "password123",
				name: "Race A",
			},
		});

		// Force the second sign-up past the pre-check so SQLite raises a real
		// unique-constraint violation on createUser, while letting the catch
		// block's recovery lookup find the committed user.
		const genericFindSpy = vi
			.spyOn(genericCtx.internalAdapter, "findUserByEmail")
			.mockResolvedValueOnce(null);
		const genericCreateSpy = vi.spyOn(genericCtx.internalAdapter, "createUser");
		const racedGeneric = await genericAuth.api.signUpEmail({
			body: {
				email: genericEmail,
				password: "password456",
				name: "Race B",
			},
		});
		genericFindSpy.mockRestore();

		expect(genericCreateSpy).toHaveBeenCalledTimes(1);
		expect(firstGeneric.token).toBeNull();
		expect(racedGeneric.token).toBeNull();
		expect(Object.keys(firstGeneric.user)).toEqual(
			Object.keys(racedGeneric.user),
		);
		expect(onExistingUserSignUp).toHaveBeenCalledTimes(1);

		const { auth: standardAuth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: false,
					autoSignIn: true,
				},
			},
			{ disableTestUser: true },
		);

		const standardCtx = await standardAuth.$context;
		const standardEmail = "race-standard@example.com";
		await standardAuth.api.signUpEmail({
			body: {
				email: standardEmail,
				password: "password123",
				name: "Race A",
			},
		});

		const standardFindSpy = vi
			.spyOn(standardCtx.internalAdapter, "findUserByEmail")
			.mockResolvedValueOnce(null);
		const standardCreateSpy = vi.spyOn(
			standardCtx.internalAdapter,
			"createUser",
		);
		let racedError: unknown;
		try {
			await standardAuth.api.signUpEmail({
				body: {
					email: standardEmail,
					password: "password456",
					name: "Race B",
				},
			});
		} catch (error) {
			racedError = error;
		}
		standardFindSpy.mockRestore();

		expect(standardCreateSpy).toHaveBeenCalledTimes(1);
		expect(racedError).toMatchObject({
			statusCode: 422,
			body: {
				code: BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL.code,
			},
		});
	});
});
