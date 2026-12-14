import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import type { OAuth2Tokens, OAuth2UserInfo } from "@better-auth/core/oauth2";
import { SignJWT } from "jose";
import { assert, describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { getTestInstance } from "../../test-utils/test-instance";

/**
 * More test can be found in `session.test.ts`
 */
describe("sign-in", async () => {
	const { auth, testUser, cookieSetter } = await getTestInstance();

	it("should return a response with a set-cookie header", async () => {
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const setCookie = signInRes.headers.get("set-cookie");
		const parsed = parseSetCookieHeader(setCookie || "");
		expect(parsed.get("better-auth.session_token")).toBeDefined();
	});

	it("should read the ip address and user agent from the headers", async () => {
		const headerObj = {
			"X-Forwarded-For": "127.0.0.1",
			"User-Agent": "Test",
		};
		const headers = new Headers(headerObj);
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
			headers,
		});
		cookieSetter(headers)({
			response: signInRes,
		});
		const session = await auth.api.getSession({
			headers,
		});
		expect(session?.session.ipAddress).toBe(headerObj["X-Forwarded-For"]);
		expect(session?.session.userAgent).toBe(headerObj["User-Agent"]);
	});

	it("verification email will be sent if sendOnSignIn is enabled", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, testUser } = await getTestInstance({
			emailVerification: {
				sendOnSignIn: true,
				sendVerificationEmail,
			},
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
		});

		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);

		await expect(
			auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			}),
		).rejects.toThrowError(
			APIError.from("FORBIDDEN", BASE_ERROR_CODES.EMAIL_NOT_VERIFIED),
		);

		expect(sendVerificationEmail).toHaveBeenCalledTimes(2);
	});

	it("verification email will not be sent if sendOnSignIn is disabled", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, testUser } = await getTestInstance({
			emailVerification: {
				sendOnSignIn: false,
				sendVerificationEmail,
			},
			emailAndPassword: {
				enabled: true,
				requireEmailVerification: true,
			},
		});

		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);

		await expect(
			auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			}),
		).rejects.toThrowError(
			APIError.from("FORBIDDEN", BASE_ERROR_CODES.EMAIL_NOT_VERIFIED),
		);

		expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
	});

	it("logs expected auth validation failures below error level", async () => {
		const log = vi.fn();
		const { auth, testUser } = await getTestInstance({
			emailAndPassword: {
				enabled: true,
				async sendResetPassword() {},
			},
			logger: {
				level: "info",
				log,
			},
		});
		const expectWarnWithoutError = (message: string) => {
			expect(
				log.mock.calls.some(
					([level, loggedMessage]) =>
						level === "warn" &&
						typeof loggedMessage === "string" &&
						loggedMessage.includes(message),
				),
			).toBe(true);
			expect(log.mock.calls.some(([level]) => level === "error")).toBe(false);
		};

		log.mockClear();

		await expect(
			auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: "wrong-password",
				},
			}),
		).rejects.toThrowError(
			APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD),
		);

		expectWarnWithoutError("Invalid password");

		log.mockClear();
		await expect(
			auth.api.signInEmail({
				body: {
					email: "missing-sign-in@test.com",
					password: "password",
				},
			}),
		).rejects.toThrowError(
			APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD),
		);

		expectWarnWithoutError("User not found");

		log.mockClear();
		await expect(
			auth.api.signUpEmail({
				body: {
					email: "short-password@test.com",
					password: "short",
					name: "Short Password",
				},
			}),
		).rejects.toThrowError(
			APIError.from("BAD_REQUEST", BASE_ERROR_CODES.PASSWORD_TOO_SHORT),
		);
		expectWarnWithoutError("Password is too short");

		log.mockClear();
		const resetRes = await auth.api.requestPasswordReset({
			body: {
				email: "reset-missing@test.com",
			},
		});
		expect(resetRes.status).toBe(true);
		expectWarnWithoutError("Reset Password: User not found");
	});
});

describe("url checks", async () => {
	it("should reject untrusted origins", async () => {
		const { client } = await getTestInstance({
			advanced: {
				disableOriginCheck: false,
			},
		});
		const res = await client.signIn.social({
			provider: "google",
			callbackURL: "http://malicious.com",
		});
		expect(res.error?.status).toBe(403);
		expect(res.error?.message).toBe("Invalid callbackURL");

		const errorCallbackRes = await client.signIn.social({
			provider: "google",
			errorCallbackURL: "http://malicious.com",
		});
		expect(errorCallbackRes.error?.status).toBe(403);
		expect(errorCallbackRes.error?.message).toBe("Invalid errorCallbackURL");

		const newUserCallbackRes = await client.signIn.social({
			provider: "google",
			newUserCallbackURL: "http://malicious.com",
		});
		expect(newUserCallbackRes.error?.status).toBe(403);
		expect(newUserCallbackRes.error?.message).toBe(
			"Invalid newUserCallbackURL",
		);
	});
});

describe("sign-in CSRF protection", async () => {
	const { auth, testUser } = await getTestInstance({
		trustedOrigins: ["http://localhost:3000"],
		emailAndPassword: {
			enabled: true,
		},
		advanced: {
			disableCSRFCheck: false,
		},
	});

	it("should block cross-site navigation login attempts (no cookies)", async () => {
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: "attacker@evil.com",
					password: "password123",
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

	it("should allow same-origin navigation login attempts", async () => {
		const legitimateRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: testUser.email,
					password: testUser.password,
				}),
			},
		);

		const response = await auth.handler(legitimateRequest);
		expect(response.status).not.toBe(403);
	});

	it("should allow fetch/XHR requests (cors mode)", async () => {
		const fetchRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: testUser.email,
					password: testUser.password,
				}),
			},
		);

		const response = await auth.handler(fetchRequest);
		expect(response.status).not.toBe(403);
	});

	it("should use origin validation when cookies exist", async () => {
		const requestWithCookies = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: testUser.email,
					password: testUser.password,
				}),
			},
		);

		const response = await auth.handler(requestWithCookies);
		// Should not be blocked by CSRF check since cookies exist - uses origin validation instead
		expect(response.status).not.toBe(403);
	});
});

describe("sign-in with additionalFields", async () => {
	const { auth } = await getTestInstance(
		{
			user: {
				additionalFields: {
					newField: {
						type: "string",
						required: false,
					},
					isAdmin: {
						type: "boolean",
						defaultValue: true,
						input: false,
					},
				},
			},
		},
		{
			disableTestUser: true,
		},
	);

	it("should return additionalFields in signInEmail response", async () => {
		await auth.api.signUpEmail({
			body: {
				email: "signin-additional@test.com",
				password: "password",
				name: "SignIn Test",
				newField: "signin-value",
			},
		});

		const res = await auth.api.signInEmail({
			body: {
				email: "signin-additional@test.com",
				password: "password",
			},
		});

		// additionalFields should be returned in API response
		expect(res.user).toBeDefined();
		expect(res.user.newField).toBe("signin-value");
		expect(res.user.isAdmin).toBe(true);
	});
});

describe("sign-in with form data", async () => {
	const { auth, testUser } = await getTestInstance({
		trustedOrigins: ["http://localhost:3000"],
		emailAndPassword: {
			enabled: true,
		},
		advanced: {
			disableCSRFCheck: false,
			disableOriginCheck: false,
		},
	});
	const createFormRequest = (
		url: string,
		headers: Record<string, string>,
		credentials: { email: string; password: string } = testUser,
	) =>
		new Request(url, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				cookie: "better-auth.session_token=expired",
				"Sec-Fetch-Mode": "navigate",
				"Sec-Fetch-Dest": "document",
				...headers,
			},
			body: new URLSearchParams({
				email: credentials.email,
				password: credentials.password,
			}),
		});

	it("should accept form-urlencoded content type", async () => {
		const formRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: testUser.email,
					password: testUser.password,
				}),
			},
		);

		const response = await auth.handler(formRequest);
		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.token).toBeDefined();
		expect(data.user.email).toBe(testUser.email);
	});

	it("accepts a null Origin when Fetch Metadata confirms a trusted target", async () => {
		const response = await auth.handler(
			createFormRequest("http://localhost:3000/api/auth/sign-in/email", {
				origin: "null",
				"Sec-Fetch-Site": "same-origin",
			}),
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.token).toBeTypeOf("string");
		expect(data.user.email).toBe(testUser.email);
	});

	it("accepts a null Origin through a trusted reverse proxy", async () => {
		const { auth: proxyAuth, testUser: proxyTestUser } = await getTestInstance({
			trustedOrigins: ["https://app.example.com"],
			emailAndPassword: { enabled: true },
			advanced: {
				disableCSRFCheck: false,
				disableOriginCheck: false,
				trustedProxyHeaders: true,
			},
		});
		const response = await proxyAuth.handler(
			createFormRequest(
				"http://internal:3000/api/auth/sign-in/email",
				{
					origin: "null",
					"Sec-Fetch-Site": "same-origin",
					"x-forwarded-host": "app.example.com",
					"x-forwarded-proto": "https",
				},
				proxyTestUser,
			),
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.token).toBeTypeOf("string");
		expect(data.user.email).toBe(proxyTestUser.email);
	});

	it("ignores forwarded origins when proxy headers are not trusted", async () => {
		const response = await auth.handler(
			createFormRequest("https://untrusted.example/api/auth/sign-in/email", {
				origin: "null",
				"Sec-Fetch-Site": "same-origin",
				"x-forwarded-host": "localhost:3000",
				"x-forwarded-proto": "http",
			}),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: BASE_ERROR_CODES.INVALID_ORIGIN.code,
			message: BASE_ERROR_CODES.INVALID_ORIGIN.message,
		});
	});

	it("rejects a null Origin when the same-origin target is not trusted", async () => {
		const response = await auth.handler(
			createFormRequest("https://untrusted.example/api/auth/sign-in/email", {
				origin: "null",
				"Sec-Fetch-Site": "same-origin",
			}),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: BASE_ERROR_CODES.INVALID_ORIGIN.code,
			message: BASE_ERROR_CODES.INVALID_ORIGIN.message,
		});
	});

	it.each(["cross-site", "same-site"])(
		"rejects a null Origin for a %s form submission",
		async (site) => {
			const response = await auth.handler(
				createFormRequest("http://localhost:3000/api/auth/sign-in/email", {
					origin: "null",
					"Sec-Fetch-Site": site,
				}),
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.code,
				message: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.message,
			});
		},
	);

	it("rejects a null Origin without Fetch Metadata", async () => {
		const response = await auth.handler(
			createFormRequest("http://localhost:3000/api/auth/sign-in/email", {
				origin: "null",
			}),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.code,
			message: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.message,
		});
	});

	it("rejects a missing Origin even when Fetch Metadata says same-origin", async () => {
		const response = await auth.handler(
			createFormRequest("http://localhost:3000/api/auth/sign-in/email", {
				"Sec-Fetch-Site": "same-origin",
			}),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.code,
			message: BASE_ERROR_CODES.MISSING_OR_NULL_ORIGIN.message,
		});
	});

	it("should block cross-site form submissions", async () => {
		const maliciousFormRequest = new Request(
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: "attacker@evil.com",
					password: "password123",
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
			"http://localhost:3000/api/auth/sign-in/email",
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
					email: testUser.email,
					password: testUser.password,
				}),
			},
		);

		const response = await auth.handler(formRequest);
		expect(response.status).toBe(200);
	});
});

describe("email case insensitivity", async () => {
	/**
	 * Tests that sign-in works regardless of email case, preventing
	 * "User not found" errors when users sign up with mixed case
	 * but sign in with different casing.
	 */
	it("should sign in with different email casing than sign-up", async () => {
		const { auth } = await getTestInstance();
		const mixedCaseEmail = "Test.User@Example.COM";
		const password = "securePassword123";

		await auth.api.signUpEmail({
			body: {
				email: mixedCaseEmail,
				password,
				name: "Test User",
			},
		});

		const signInLowercase = await auth.api.signInEmail({
			body: {
				email: mixedCaseEmail.toLowerCase(),
				password,
			},
		});
		expect(signInLowercase.user).toBeDefined();
		expect(signInLowercase.user.email).toBe(mixedCaseEmail.toLowerCase());

		const signInUppercase = await auth.api.signInEmail({
			body: {
				email: mixedCaseEmail.toUpperCase(),
				password,
			},
		});
		expect(signInUppercase.user).toBeDefined();
		expect(signInUppercase.user.email).toBe(mixedCaseEmail.toLowerCase());

		const signInOriginal = await auth.api.signInEmail({
			body: {
				email: mixedCaseEmail,
				password,
			},
		});
		expect(signInOriginal.user).toBeDefined();
		expect(signInOriginal.user.email).toBe(mixedCaseEmail.toLowerCase());
	});

	it("should store email as lowercase regardless of input casing", async () => {
		const { auth } = await getTestInstance();
		const mixedCaseEmail = "Another.User@DOMAIN.com";
		const password = "password123";

		const signUpResult = await auth.api.signUpEmail({
			body: {
				email: mixedCaseEmail,
				password,
				name: "Another User",
			},
		});

		expect(signUpResult.user.email).toBe(mixedCaseEmail.toLowerCase());
	});

	it("should not allow duplicate sign-ups with different email casing", async () => {
		const { auth } = await getTestInstance();
		const email = "duplicate.test@example.com";
		const password = "password123";

		await auth.api.signUpEmail({
			body: {
				email: email.toLowerCase(),
				password,
				name: "First User",
			},
		});

		await expect(
			auth.api.signUpEmail({
				body: {
					email: email.toUpperCase(),
					password,
					name: "Second User",
				},
			}),
		).rejects.toThrow();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11323
 */
describe("sign-in password length", async () => {
	const hash = vi.fn(async (password: string) => `hashed:${password}`);
	const verify = vi.fn(
		async ({ hash, password }: { hash: string; password: string }) =>
			hash === `hashed:${password}`,
	);
	const { auth, testUser } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
			password: { hash, verify },
		},
	});

	it("should reject a password longer than maxPasswordLength before hashing", async () => {
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: "x".repeat(129),
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});

	it("should reject the same length for an unknown email", async () => {
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.signInEmail({
				body: {
					email: "unknown-long-password@test.com",
					password: "x".repeat(129),
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});
});

it.each([
	["profile-subject", false],
	["token-subject", true],
	[undefined, true],
])(
	"binds the ID token to a provider profile with subject %s",
	async (sub, valid) => {
		const token = await new SignJWT({ sub: "token-subject" })
			.setProtectedHeader({ alg: "HS256" })
			.sign(new Uint8Array(32));
		const getUserInfo = vi.fn();
		const { auth } = await getTestInstance({
			socialProviders: {
				microsoft: {
					clientId: "test",
					clientSecret: "test",
					verifyIdToken: async (value) => value === token,
					getUserInfo,
				},
			},
		});

		getUserInfo.mockResolvedValue({
			user: {
				name: "Profile",
				email: "profile@example.com",
				emailVerified: true,
			},
			data: { oid: "profile-oid", sub },
		});
		const result = auth.api.signInSocial({
			body: {
				provider: "microsoft",
				idToken: { token, accessToken: "profile-access" },
			},
		});
		if (valid) {
			const signedIn = await result;
			assert("user" in signedIn);
			expect(signedIn.user.email).toBe("profile@example.com");
			const context = await auth.$context;
			expect(
				await context.internalAdapter.findAccounts(signedIn.user.id),
			).toEqual([
				expect.objectContaining({
					providerId: "microsoft",
					accountId: "profile-oid",
				}),
			]);
		} else {
			await expect(result).rejects.toMatchObject({
				body: { code: BASE_ERROR_CODES.INVALID_TOKEN.code },
			});
		}
		expect(getUserInfo).toHaveBeenCalledWith(
			expect.objectContaining({ accessToken: "profile-access" }),
		);
	},
);

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#IDToken
 */
it("drops unproven access and refresh tokens on ID-token-only sign-in, logs a warning, and sanitizes getAccountFields tokens", async () => {
	const token = await new SignJWT({
		sub: "12345",
		email: "kakao-id-only@example.com",
		nickname: "Kakao User",
	})
		.setProtectedHeader({ alg: "HS256" })
		.sign(new Uint8Array(32));
	const logSpy = vi.fn();
	const getAccountFields = vi.fn(
		async (_tokens: OAuth2Tokens, _userInfo: OAuth2UserInfo) => ({}),
	);
	const { auth } = await getTestInstance({
		logger: {
			level: "warn",
			log: logSpy,
		},
		socialProviders: {
			kakao: {
				clientId: "test",
				clientSecret: "test",
				verifyIdToken: async (value) => value === token,
				getAccountFields,
			},
		},
	});

	const signedIn = await auth.api.signInSocial({
		body: {
			provider: "kakao",
			idToken: {
				token,
				accessToken: "unproven-client-access-token",
				refreshToken: "unproven-client-refresh-token",
			},
		},
	});
	assert("user" in signedIn);
	const context = await auth.$context;
	expect(await context.internalAdapter.findAccounts(signedIn.user.id)).toEqual([
		expect.objectContaining({
			providerId: "kakao",
			accountId: "12345",
			accessToken: null,
			refreshToken: null,
			idToken: token,
		}),
	]);
	expect(getAccountFields).toHaveBeenCalledWith(
		{ idToken: token, accessToken: undefined },
		expect.objectContaining({ email: "kakao-id-only@example.com" }),
	);
	expect(getAccountFields.mock.calls[0]?.[0]).not.toHaveProperty(
		"refreshToken",
	);
	expect(logSpy).toHaveBeenCalledWith(
		"warn",
		expect.stringContaining("Ignoring client-submitted refreshToken"),
		{ provider: "kakao" },
	);
});
