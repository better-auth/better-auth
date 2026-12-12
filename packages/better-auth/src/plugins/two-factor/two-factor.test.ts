import type { BetterAuthPlugin } from "@better-auth/core";
import type { SecondaryStorage } from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthMiddleware } from "../../api";
import { createAuthClient } from "../../client";
import { applySetCookies, parseSetCookieHeader } from "../../cookies";
import { symmetricDecrypt, symmetricEncrypt } from "../../crypto";
import { generateRandomString } from "../../crypto/random";
import { convertSetCookieToCookie } from "../../test-utils/headers";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { anonymous } from "../anonymous";
import { emailOTP } from "../email-otp";
import { magicLink } from "../magic-link";
import { TWO_FACTOR_ERROR_CODES, twoFactor, twoFactorClient } from ".";
import type { TOTPOptions } from "./totp";
import type { TwoFactorTable, UserWithTwoFactor } from "./types";

describe("two-factor enrollment session authority", () => {
	it("does not complete TOTP enrollment after the source session is revoked", async () => {
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			secret: DEFAULT_SECRET,
			session: { cookieCache: { enabled: true, maxAge: 60 } },
			plugins: [twoFactor()],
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
		const enrollment = await client.$fetch("/two-factor/enable", {
			method: "POST",
			body: { method: "totp", password: testUser.password },
			headers,
		});
		expect(enrollment.error).toBeNull();
		const ctx = await auth.$context;
		const twoFactorRecord = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: current.data!.user.id }],
		});
		const secret = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: twoFactorRecord!.secret,
		});
		const code = await createOTP(secret).totp();
		await ctx.internalAdapter.deleteSession(current.data!.session.token);
		const cached = await client.getSession({ fetchOptions: { headers } });
		expect(cached.data?.user.id).toBe(current.data!.user.id);

		const result = await client.$fetch("/two-factor/verify-totp", {
			method: "POST",
			body: { code },
			headers,
		});
		expect(result.error?.status).toBe(401);
		const stored = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: current.data!.user.id }],
		});
		expect(stored?.verified).toBe(false);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/9132
 */
describe("backup codes with a stale cookie-cached session", async () => {
	/**
	 * Signs in twice, enrolls TOTP from the first session, and returns the
	 * headers of the second session, whose cached user predates enrollment.
	 */
	async function enrollFromAnotherSession() {
		const instance = await getTestInstance({
			secret: DEFAULT_SECRET,
			session: { cookieCache: { enabled: true, maxAge: 60 } },
			plugins: [twoFactor()],
		});
		const { auth, client, testUser, cookieSetter } = instance;
		const staleHeaders = new Headers();
		const enrollingHeaders = new Headers();
		for (const headers of [staleHeaders, enrollingHeaders]) {
			await client.signIn.email(
				{ email: testUser.email, password: testUser.password },
				{ onSuccess: cookieSetter(headers) },
			);
		}
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers: enrollingHeaders,
		});
		const ctx = await auth.$context;
		const user = (await auth.api.getSession({ headers: enrollingHeaders }))!
			.user;
		const record = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		const secret = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: record!.secret,
		});
		const verified = await auth.api.verifyTOTP({
			body: { code: await createOTP(secret).totp() },
			headers: enrollingHeaders,
			asResponse: true,
		});
		expect(verified.status).toBe(200);
		const stored = await ctx.internalAdapter.findUserById(user.id);
		expect((stored as UserWithTwoFactor).twoFactorEnabled).toBe(true);
		const cached = await client.getSession({
			fetchOptions: { headers: staleHeaders },
		});
		expect(
			(cached.data?.user as UserWithTwoFactor).twoFactorEnabled,
		).toBeFalsy();
		return { ...instance, staleHeaders, user };
	}

	it("generates backup codes after two factor was enabled from another session", async () => {
		const { auth, testUser, staleHeaders, user } =
			await enrollFromAnotherSession();
		const ctx = await auth.$context;
		const before = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});

		const result = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers: staleHeaders,
		});

		expect(result.status).toBe(true);
		expect(result.backupCodes.length).toBeGreaterThan(0);
		const after = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		expect(after?.backupCodes).not.toBe(before?.backupCodes);
	});

	it("still rejects backup code generation when two factor is not enabled", async () => {
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			session: { cookieCache: { enabled: true, maxAge: 60 } },
			plugins: [twoFactor()],
		});
		const { headers } = await signInWithTestUser();

		await expect(
			auth.api.generateBackupCodes({
				body: { password: testUser.password },
				headers,
			}),
		).rejects.toMatchObject({
			body: { code: "TWO_FACTOR_NOT_ENABLED" },
		});
	});

	it("rejects backup code generation once the cached session is revoked", async () => {
		const { auth, testUser, staleHeaders } = await enrollFromAnotherSession();
		const ctx = await auth.$context;
		const session = await auth.api.getSession({ headers: staleHeaders });
		await ctx.internalAdapter.deleteSession(session!.session.token);

		await expect(
			auth.api.generateBackupCodes({
				body: { password: testUser.password },
				headers: staleHeaders,
			}),
		).rejects.toMatchObject({ status: "UNAUTHORIZED" });
	});
});

describe("two factor", async () => {
	let OTP = "";
	const { testUser, customFetchImpl, sessionSetter, db, auth } =
		await getTestInstance({
			secret: DEFAULT_SECRET,
			session: {
				cookieCache: {
					enabled: true,
				},
			},
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
					},
				}),
			],
		});

	const headers = new Headers();

	const client = createAuthClient({
		plugins: [twoFactorClient()],
		fetchOptions: {
			customFetchImpl,
			baseURL: "http://localhost:3000/api/auth",
		},
	});
	const session = await client.signIn.email({
		email: testUser.email,
		password: testUser.password,
		fetchOptions: {
			onSuccess: sessionSetter(headers),
		},
	});
	if (!session) {
		throw new Error("No session");
	}

	it("should return uri and backup codes and shouldn't enable twoFactor yet", async () => {
		const res = await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: {
				headers,
			},
		});
		const data = res.data;
		if (!data || data.method !== "totp") throw new Error("expected totp");
		expect(data.backupCodes.length).toEqual(10);
		expect(data.totpURI).toBeDefined();
		const dbUser = await db.findOne<UserWithTwoFactor>({
			model: "user",
			where: [
				{
					field: "id",
					value: session.data?.user.id as string,
				},
			],
		});
		const twoFactor = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [
				{
					field: "userId",
					value: session.data?.user.id as string,
				},
			],
		});
		expect(dbUser?.twoFactorEnabled).toBe(false);
		expect(twoFactor?.secret).toBeDefined();
		expect(twoFactor?.backupCodes).toBeDefined();
		expect(twoFactor?.verified).toBe(false);
	});

	it("should use custom issuer from request parameter", async () => {
		const CUSTOM_ISSUER = "Custom App Name";
		const res = await client.twoFactor.enable({
			password: testUser.password,
			issuer: CUSTOM_ISSUER,
			fetchOptions: {
				headers,
			},
		});

		const data = res.data;
		if (!data || data.method !== "totp") throw new Error("expected totp");
		const totpURI = data.totpURI;
		expect(totpURI).toMatch(
			new RegExp(`^otpauth://totp/${encodeURIComponent(CUSTOM_ISSUER)}:`),
		);
		expect(totpURI).toContain(`&issuer=Custom+App+Name&`);
	});

	it("should fallback to appName when no issuer provided", async () => {
		const res = await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: {
				headers,
			},
		});

		const data = res.data;
		if (!data || data.method !== "totp") throw new Error("expected totp");
		const totpURI = data.totpURI;
		expect(totpURI).toMatch(/^otpauth:\/\/totp\/Better%20Auth:/);
		expect(totpURI).toContain("&issuer=Better+Auth&");
	});

	it("should enable twoFactor", async () => {
		const twoFactor = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [
				{
					field: "userId",
					value: session.data?.user.id as string,
				},
			],
		});
		if (!twoFactor) {
			throw new Error("No two factor");
		}

		const decrypted = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: twoFactor.secret,
		});
		const code = await createOTP(decrypted).totp();

		const res = await client.twoFactor.verifyTotp({
			code,
			fetchOptions: {
				headers,
				onSuccess: sessionSetter(headers),
			},
		});
		expect(res.data?.token).toBeDefined();
	});

	it("should require two factor", async () => {
		const headers = new Headers();
		const res = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			rememberMe: false,
			fetchOptions: {
				onResponse(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					expect(parsed.get("better-auth.session_token")?.value).toBe("");
					expect(parsed.get("better-auth.session_data")?.value).toBe("");
					expect(parsed.get("better-auth.two_factor")?.value).toBeDefined();
					expect(parsed.get("better-auth.dont_remember")?.value).toBeDefined();
					headers.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
					headers.append(
						"cookie",
						`better-auth.dont_remember=${
							parsed.get("better-auth.dont_remember")?.value
						}`,
					);
				},
			},
		});
		expect((res.data as any)?.twoFactorRedirect).toBe(true);
		expect((res.data as any)?.twoFactorMethods).toEqual(["totp", "otp"]);
		await client.twoFactor.sendOtp({
			fetchOptions: {
				headers,
			},
		});

		const verifyRes = await client.twoFactor.verifyOtp({
			code: OTP,
			fetchOptions: {
				headers,
				onResponse(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					expect(parsed.get("better-auth.session_token")?.value).toBeDefined();
					// max age should be undefined because we are not using remember me
					expect(
						parsed.get("better-auth.session_token")?.["max-age"],
					).not.toBeDefined();
				},
			},
		});
		expect(verifyRes.data?.token).toBeDefined();
	});

	it("should fail if two factor cookie is missing", async () => {
		const headers = new Headers();
		const res = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			rememberMe: false,
			fetchOptions: {
				onResponse(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					expect(parsed.get("better-auth.session_token")?.value).toBe("");
					// 2FA Cookie is in response, but we are not setting it in headers
					expect(parsed.get("better-auth.two_factor")?.value).toBeDefined();
					expect(parsed.get("better-auth.dont_remember")?.value).toBeDefined();
					headers.append(
						"cookie",
						`better-auth.dont_remember=${
							parsed.get("better-auth.dont_remember")?.value
						}`,
					);
				},
			},
		});
		expect((res.data as any)?.twoFactorRedirect).toBe(true);
		await client.twoFactor.sendOtp({
			fetchOptions: {
				headers,
			},
		});

		const verifyRes = await client.twoFactor.verifyOtp({
			code: OTP,
			fetchOptions: {
				headers,
				onResponse(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					// Session should not be defined when two factor cookie is missing
					expect(
						parsed.get("better-auth.session_token")?.value,
					).not.toBeDefined();
				},
			},
		});
		expect(verifyRes.error?.message).toBe(
			TWO_FACTOR_ERROR_CODES.INVALID_TWO_FACTOR_COOKIE.message,
		);
	});

	it("should fail when passing invalid TOTP code with expected error code", async () => {
		const res = await client.twoFactor.verifyTotp({
			code: "invalid-code",
			fetchOptions: {
				headers,
			},
		});
		expect(res.error?.message).toBe(
			TWO_FACTOR_ERROR_CODES.INVALID_CODE.message,
		);
	});

	let backupCodes: string[] = [];
	it("should generate backup codes", async () => {
		const backupCodesRes = await client.twoFactor.generateBackupCodes({
			fetchOptions: {
				headers,
			},
			password: testUser.password,
		});
		expect(backupCodesRes.data?.backupCodes).toBeDefined();
		backupCodes = backupCodesRes.data?.backupCodes || [];
	});

	it("should allow sign in with backup code", async () => {
		const headers = new Headers();
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					const token = parsed.get("better-auth.session_token")?.value;
					expect(token).toBe("");
					headers.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
				},
			},
		});
		const backupCode = backupCodes[0]!;

		let parsedCookies = new Map();
		await client.twoFactor.verifyBackupCode({
			code: backupCode,
			fetchOptions: {
				headers,
				onSuccess(context) {
					parsedCookies = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
				},
			},
		});
		const token = parsedCookies.get("better-auth.session_token")?.value;
		expect(token?.length).toBeGreaterThan(0);
		const currentBackupCodes = await auth.api.viewBackupCodes({
			body: {
				userId: session.data?.user.id!,
			},
		});
		expect(currentBackupCodes.backupCodes).toBeDefined();
		expect(currentBackupCodes.backupCodes).not.toContain(backupCode);

		// Start a new 2FA session to test invalid backup code
		const headers2 = new Headers();
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					headers2.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
				},
			},
		});

		const res = await client.twoFactor.verifyBackupCode({
			code: "invalid-code",
			fetchOptions: {
				headers: headers2,
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					const token = parsed.get("better-auth.session_token")?.value;
					expect(token?.length).toBeGreaterThan(0);
				},
			},
		});
		expect(res.error?.message).toBe("Invalid backup code");
	});

	it("should trust device", async () => {
		const headers = new Headers();
		const res = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					headers.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
				},
			},
		});
		expect((res.data as any)?.twoFactorRedirect).toBe(true);
		await client.twoFactor.sendOtp({
			fetchOptions: {
				headers,
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					headers.append(
						"cookie",
						`better-auth.otp.counter=${
							parsed.get("better-auth.otp_counter")?.value
						}`,
					);
				},
			},
		});
		const newHeaders = new Headers();
		await client.twoFactor.verifyOtp({
			trustDevice: true,
			code: OTP,
			fetchOptions: {
				headers,
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					expect(parsed.get("better-auth.trust_device")?.value).toBeDefined();
					newHeaders.set(
						"cookie",
						`better-auth.trust_device=${
							parsed.get("better-auth.trust_device")?.value
						}`,
					);
				},
			},
		});

		const updatedHeaders = new Headers();
		const signInRes = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				headers: newHeaders,
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					expect(parsed.get("better-auth.trust_device")?.value).toBeDefined();
					updatedHeaders.set(
						"cookie",
						`better-auth.trust_device=${
							parsed.get("better-auth.trust_device")?.value
						}`,
					);
				},
			},
		});
		expect(signInRes.data?.user).toBeDefined();

		// Old trust device cookie should no longer work because the
		// server-side record was rotated on sign-in
		const signIn2Res = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect((signIn2Res.data as any)?.twoFactorRedirect).toBe(true);

		// Should work with the refreshed (rotated) headers
		const signIn3Res = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				headers: updatedHeaders,
			},
		});
		expect(signIn3Res.data?.user).toBeDefined();
	});

	it("should limit OTP verification attempts", async () => {
		const headers = new Headers();
		// Sign in to trigger 2FA
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					headers.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
				},
			},
		});
		await client.twoFactor.sendOtp({
			fetchOptions: {
				headers,
			},
		});
		for (let i = 0; i < 5; i++) {
			const res = await client.twoFactor.verifyOtp({
				code: "000000", // Invalid code
				fetchOptions: {
					headers,
				},
			});
			expect(res.error?.message).toBe("Invalid code");
		}

		// Next attempt should be blocked
		const res = await client.twoFactor.verifyOtp({
			code: OTP, // Even with correct code
			fetchOptions: {
				headers,
			},
		});
		expect(res.error?.message).toBe(
			"Too many attempts. Please request a new code.",
		);
	});

	it("should disable two factor", async () => {
		const res = await client.twoFactor.disable({
			password: testUser.password,
			fetchOptions: {
				headers,
			},
		});

		expect(res.data?.status).toBe(true);
		const dbUser = await db.findOne<UserWithTwoFactor>({
			model: "user",
			where: [
				{
					field: "id",
					value: session.data?.user.id as string,
				},
			],
		});
		expect(dbUser?.twoFactorEnabled).toBe(false);

		const signInRes = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(signInRes.data?.user).toBeDefined();
	});
});

describe("OTP-only enablement", async () => {
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP() {},
				},
			}),
		],
	});
	let { headers } = await signInWithTestUser();

	it("should enable 2FA with OTP method", async () => {
		const res = await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers,
			asResponse: true,
		});
		headers = convertSetCookieToCookie(res.headers);

		const json = (await res.json()) as { method: string };
		expect(json.method).toBe("otp");

		const session = await auth.api.getSession({ headers });
		expect(session?.user.twoFactorEnabled).toBe(true);
	});

	it("should only report OTP in twoFactorMethods at sign-in", async () => {
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const json = await signInRes.json();
		expect(json.twoFactorRedirect).toBe(true);
		expect(json.twoFactorMethods).toEqual(["otp"]);
	});

	it("should reject OTP enable when sendOTP is not configured", async () => {
		const {
			auth: noOtpAuth,
			signInWithTestUser: signIn,
			testUser: tu,
		} = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
		});
		const { headers: h } = await signIn();
		const res = await noOtpAuth.api.enableTwoFactor({
			body: { password: tu.password, method: "otp" },
			headers: h,
			asResponse: true,
		});
		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.code).toBe("OTP_NOT_CONFIGURED");
	});

	it("should reject TOTP enable when totpOptions.disable is set", async () => {
		const {
			auth: noTotpAuth,
			signInWithTestUser: signIn,
			testUser: tu,
		} = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: { sendOTP() {} },
					totpOptions: { disable: true },
				}),
			],
		});
		const { headers: h } = await signIn();
		const res = await noTotpAuth.api.enableTwoFactor({
			body: { password: tu.password, method: "totp" },
			headers: h,
			asResponse: true,
		});
		expect(res.status).toBe(400);
	});

	it("should preserve existing TOTP row when enabling OTP", async () => {
		const {
			auth: a,
			signInWithTestUser: signIn,
			testUser: tu,
			db,
		} = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: { sendOTP() {} },
				}),
			],
		});
		let { headers: h } = await signIn();

		// Set up verified TOTP first
		await a.api.enableTwoFactor({
			body: { password: tu.password, method: "totp" },
			headers: h,
		});
		const session = await a.api.getSession({ headers: h });
		const row = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: session?.user.id as string }],
		});
		const decrypted = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: row!.secret,
		});
		const code = await createOTP(decrypted).totp();
		const verifyRes = await a.api.verifyTOTP({
			body: { code },
			headers: h,
			asResponse: true,
		});
		h = convertSetCookieToCookie(verifyRes.headers);

		// Now enable OTP on top
		const otpRes = await a.api.enableTwoFactor({
			body: { password: tu.password, method: "otp" },
			headers: h,
			asResponse: true,
		});
		h = convertSetCookieToCookie(otpRes.headers);

		// TOTP row should still be intact
		const preserved = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: session?.user.id as string }],
		});
		expect(preserved?.secret).toBeDefined();
		expect(preserved?.verified).toBe(true);

		// Sign-in should offer both methods
		const signInRes = await a.api.signInEmail({
			body: { email: tu.email, password: tu.password },
			asResponse: true,
		});
		const signInJson = await signInRes.json();
		expect(signInJson.twoFactorMethods).toEqual(["totp", "otp"]);
	});
});

describe("two factor auth API", async () => {
	let OTP = "";
	const sendOTP = vi.fn();
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP({ otp }) {
						OTP = otp;
						sendOTP(otp);
					},
				},
			}),
		],
	});
	let { headers } = await signInWithTestUser();

	it("should enable two factor with OTP method", async () => {
		const res = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
				method: "otp",
			},
			headers,
			asResponse: true,
		});
		headers = convertSetCookieToCookie(res.headers);

		const json = (await res.json()) as { method: string };
		expect(json.method).toBe("otp");
		const session = await auth.api.getSession({
			headers,
		});
		expect(session?.user.twoFactorEnabled).toBe(true);
	});

	it("should request second factor", async () => {
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});

		headers = convertSetCookieToCookie(signInRes.headers);

		expect(signInRes).toBeInstanceOf(Response);
		expect(signInRes.status).toBe(200);
		const parsed = parseSetCookieHeader(
			signInRes.headers.get("Set-Cookie") || "",
		);
		const twoFactorCookie = parsed.get("better-auth.two_factor");
		expect(twoFactorCookie).toBeDefined();
		const sessionToken = parsed.get("better-auth.session_token");
		expect(sessionToken?.value).toBeFalsy();
	});

	it("should send otp", async () => {
		await auth.api.sendTwoFactorOTP({
			headers,
			body: {
				trustDevice: false,
			},
		});
		expect(OTP.length).toBe(6);
		expect(sendOTP).toHaveBeenCalledWith(OTP);
	});

	it("should verify otp", async () => {
		const res = await auth.api.verifyTwoFactorOTP({
			headers,
			body: {
				code: OTP,
			},
			asResponse: true,
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Set-Cookie")).toBeDefined();
		headers = convertSetCookieToCookie(res.headers);
	});

	it("should disable two factor", async () => {
		const res = await auth.api.disableTwoFactor({
			headers,
			body: {
				password: testUser.password,
			},
			asResponse: true,
		});
		headers = convertSetCookieToCookie(res.headers);
		expect(res.status).toBe(200);
		const session = await auth.api.getSession({
			headers,
		});
		expect(session?.user.twoFactorEnabled).toBe(false);
	});
});

describe("view backup codes", async () => {
	const sendOTP = vi.fn();
	const { auth, signInWithTestUser, testUser, customFetchImpl } =
		await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							sendOTP(otp);
						},
					},
				}),
			],
		});
	let { headers } = await signInWithTestUser();

	// Enable 2FA via OTP first to set twoFactorEnabled = true
	const otpEnableRes = await auth.api.enableTwoFactor({
		body: { password: testUser.password, method: "otp" },
		headers,
		asResponse: true,
	});
	headers = convertSetCookieToCookie(otpEnableRes.headers);

	const session = await auth.api.getSession({ headers });
	const userId = session?.user.id!;

	const client = createAuthClient({
		plugins: [twoFactorClient()],
		fetchOptions: {
			customFetchImpl,
			baseURL: "http://localhost:3000/api/auth",
		},
	});

	it("should return parsed array of backup codes, not JSON string", async () => {
		// Enable TOTP to create the twoFactor row with backup codes
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		if (enableRes.method !== "totp") throw new Error("expected totp");

		const viewResult = await auth.api.viewBackupCodes({
			body: { userId },
		});

		expect(typeof viewResult.backupCodes).not.toBe("string");
		expect(Array.isArray(viewResult.backupCodes)).toBe(true);
		expect(viewResult.backupCodes.length).toBe(10);
		viewResult.backupCodes.forEach((code) => {
			expect(typeof code).toBe("string");
			expect(code.length).toBeGreaterThan(0);
		});
		expect(viewResult.backupCodes).toEqual(enableRes.backupCodes);
		expect(viewResult.status).toBe(true);
	});

	it("should return array after generating new backup codes", async () => {
		const generateResult = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers,
		});

		expect(generateResult.backupCodes).toBeDefined();
		expect(generateResult.backupCodes.length).toBe(10);

		const viewResult = await auth.api.viewBackupCodes({
			body: { userId },
		});

		expect(viewResult.status).toBe(true);
		expect(typeof viewResult.backupCodes).not.toBe("string");
		expect(Array.isArray(viewResult.backupCodes)).toBe(true);
		expect(viewResult.backupCodes.length).toBe(10);
		viewResult.backupCodes.forEach((code) => {
			expect(typeof code).toBe("string");
			expect(code.length).toBeGreaterThan(0);
		});
		expect(viewResult.backupCodes).toEqual(generateResult.backupCodes);
	});

	it("should successfully regenerate backup codes multiple times", async () => {
		// First generation
		const firstGeneration = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers,
		});
		expect(firstGeneration.backupCodes).toBeDefined();
		expect(firstGeneration.backupCodes.length).toBe(10);
		expect(firstGeneration.status).toBe(true);

		// Second generation - this should update the existing record using id
		const secondGeneration = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers,
		});
		expect(secondGeneration.backupCodes).toBeDefined();
		expect(secondGeneration.backupCodes.length).toBe(10);
		expect(secondGeneration.status).toBe(true);

		// Verify the codes are different
		expect(secondGeneration.backupCodes).not.toEqual(
			firstGeneration.backupCodes,
		);

		// Third generation - ensure it still works
		const thirdGeneration = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers,
		});
		expect(thirdGeneration.backupCodes).toBeDefined();
		expect(thirdGeneration.backupCodes.length).toBe(10);
		expect(thirdGeneration.status).toBe(true);

		// Verify the latest codes are in the database
		const viewResult = await auth.api.viewBackupCodes({
			body: { userId },
		});
		expect(viewResult.backupCodes).toEqual(thirdGeneration.backupCodes);
	});

	it("should correctly update backup codes after verification", async () => {
		// Generate fresh backup codes for this test
		const generation = await auth.api.generateBackupCodes({
			body: { password: testUser.password },
			headers,
		});
		const backupCodes = generation.backupCodes;
		expect(backupCodes.length).toBe(10);

		// Sign in to get the two-factor cookie (similar to existing test pattern)
		const verifyHeaders = new Headers();
		await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					verifyHeaders.append(
						"cookie",
						`better-auth.two_factor=${
							parsed.get("better-auth.two_factor")?.value
						}`,
					);
				},
			},
		});

		// Use the first backup code
		const usedBackupCode = backupCodes[0]!;
		let sessionToken = "";
		await client.twoFactor.verifyBackupCode({
			code: usedBackupCode,
			fetchOptions: {
				headers: verifyHeaders,
				onSuccess(context) {
					const parsed = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					sessionToken = parsed.get("better-auth.session_token")?.value || "";
				},
			},
		});

		// Verify we got a session token
		expect(sessionToken.length).toBeGreaterThan(0);

		// Verify the used backup code was removed from the database
		const updatedCodes = await auth.api.viewBackupCodes({
			body: { userId },
		});

		expect(updatedCodes.backupCodes).toBeDefined();
		expect(updatedCodes.backupCodes.length).toBe(9); // One code was used
		expect(updatedCodes.backupCodes).not.toContain(usedBackupCode);

		// Verify remaining codes are still valid
		backupCodes.slice(1).forEach((code) => {
			expect(updatedCodes.backupCodes).toContain(code);
		});
	});

	it("should not expose viewBackupCodes to client", async () => {
		const response = await customFetchImpl(
			"http://localhost:3000/api/auth/two-factor/view-backup-codes",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ userId }),
			},
		);
		expect(response.status).toBe(404);
	});
});

describe("trust device server-side validation", async () => {
	let OTP = "";
	const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP({ otp }) {
						OTP = otp;
					},
				},
			}),
		],
	});

	let { headers } = await signInWithTestUser();

	it("should force 2FA when server-side trust record is expired", async () => {
		// Enable 2FA via OTP method (immediate activation)
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers,
			asResponse: true,
		});
		headers = convertSetCookieToCookie(enableRes.headers);

		// Sign in to trigger 2FA
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);

		// Send and verify OTP with trustDevice
		await auth.api.sendTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {},
		});

		const verifyRes = await auth.api.verifyTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {
				code: OTP,
				trustDevice: true,
			},
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);

		// Extract the trust device cookie
		const parsed = parseSetCookieHeader(
			verifyRes.headers.get("Set-Cookie") || "",
		);
		const trustDeviceCookieValue = parsed.get(
			"better-auth.trust_device",
		)?.value;
		expect(trustDeviceCookieValue).toBeDefined();

		// The cookie value is signed: "value.signature" where value is "token!trustIdentifier"
		// Extract the unsigned value (everything before the last dot)
		const lastDotIndex = trustDeviceCookieValue!.lastIndexOf(".");
		const unsignedValue = trustDeviceCookieValue!.substring(0, lastDotIndex);
		const [, trustIdentifier] = unsignedValue.split("!");
		expect(trustIdentifier).toBeDefined();

		const verificationRecord = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationRecord).toBeDefined();

		// Manually expire the record by setting expiresAt to the past
		await db.update({
			model: "verification",
			where: [{ field: "id", value: verificationRecord!.id }],
			update: {
				expiresAt: new Date(Date.now() - 1000), // 1 second ago
			},
		});

		// Now sign in with the trust device cookie - should require 2FA again
		const trustHeaders = new Headers();
		trustHeaders.set(
			"cookie",
			`better-auth.trust_device=${trustDeviceCookieValue}`,
		);

		const signIn2Res = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			headers: trustHeaders,
			asResponse: true,
		});

		const signIn2Json = (await signIn2Res.json()) as {
			twoFactorRedirect?: boolean;
		};
		expect(signIn2Json.twoFactorRedirect).toBe(true);

		// The expired trust cookie should have been cleared
		const signIn2Parsed = parseSetCookieHeader(
			signIn2Res.headers.get("Set-Cookie") || "",
		);
		const clearedTrustCookie = signIn2Parsed.get("better-auth.trust_device");
		expect(clearedTrustCookie?.value).toBe("");
	});

	it("should preserve trust device after sign-out", async () => {
		// Sign in to trigger 2FA
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);

		// Send and verify OTP with trustDevice
		await auth.api.sendTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {},
		});

		const verifyRes = await auth.api.verifyTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {
				code: OTP,
				trustDevice: true,
			},
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);
		const sessionHeaders = convertSetCookieToCookie(verifyRes.headers);

		// Extract the trust device cookie
		const parsed = parseSetCookieHeader(
			verifyRes.headers.get("Set-Cookie") || "",
		);
		const trustDeviceCookieValue = parsed.get(
			"better-auth.trust_device",
		)?.value;
		expect(trustDeviceCookieValue).toBeDefined();

		// Extract trust identifier (cookie is signed: "value.signature")
		const lastDotIndex = trustDeviceCookieValue!.lastIndexOf(".");
		const unsignedValue = trustDeviceCookieValue!.substring(0, lastDotIndex);
		const [, trustIdentifier] = unsignedValue.split("!");
		expect(trustIdentifier).toBeDefined();

		const verificationBefore = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationBefore).toBeDefined();

		// Sign out
		const signOutRes = await auth.api.signOut({
			headers: sessionHeaders,
			asResponse: true,
		});
		expect(signOutRes.status).toBe(200);

		// Verify the trust device cookie was NOT cleared (trust survives sign-out)
		const signOutParsed = parseSetCookieHeader(
			signOutRes.headers.get("Set-Cookie") || "",
		);
		const trustCookieAfterSignOut = signOutParsed.get(
			"better-auth.trust_device",
		);
		// Cookie should either not be set (unchanged) or still have its value
		expect(trustCookieAfterSignOut?.value || "preserved").not.toBe("");

		// Verify the DB record still exists
		const verificationAfter = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationAfter).toBeDefined();

		// Sign in again with the trust device cookie - should skip 2FA
		const trustHeaders = new Headers();
		trustHeaders.set(
			"cookie",
			`better-auth.trust_device=${trustDeviceCookieValue}`,
		);

		const signIn2Res = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			headers: trustHeaders,
			asResponse: true,
		});

		const signIn2Json = (await signIn2Res.json()) as {
			user?: { email: string };
		};
		// Should NOT require 2FA - trust device survived sign-out
		expect(signIn2Json.user?.email).toBe(testUser.email);
	});

	it("should revoke trust device when disabling 2FA", async () => {
		// Sign in to trigger 2FA
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);

		// Send and verify OTP with trustDevice
		await auth.api.sendTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {},
		});

		const verifyRes = await auth.api.verifyTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {
				code: OTP,
				trustDevice: true,
			},
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);
		const sessionHeaders = convertSetCookieToCookie(verifyRes.headers);

		// Extract the trust device cookie
		const parsed = parseSetCookieHeader(
			verifyRes.headers.get("Set-Cookie") || "",
		);
		const trustDeviceCookieValue = parsed.get(
			"better-auth.trust_device",
		)?.value;
		expect(trustDeviceCookieValue).toBeDefined();

		// Extract trust identifier (cookie is signed: "value.signature")
		const lastDotIndex = trustDeviceCookieValue!.lastIndexOf(".");
		const unsignedValue = trustDeviceCookieValue!.substring(0, lastDotIndex);
		const [, trustIdentifier] = unsignedValue.split("!");
		expect(trustIdentifier).toBeDefined();

		const verificationBefore = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationBefore).toBeDefined();

		// Disable 2FA
		const disableRes = await auth.api.disableTwoFactor({
			headers: sessionHeaders,
			body: {
				password: testUser.password,
			},
			asResponse: true,
		});
		expect(disableRes.status).toBe(200);

		// Verify the trust device cookie was cleared
		const disableParsed = parseSetCookieHeader(
			disableRes.headers.get("Set-Cookie") || "",
		);
		const clearedCookie = disableParsed.get("better-auth.trust_device");
		expect(clearedCookie?.value).toBe("");

		// Verify the DB record was deleted
		const verificationAfter = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationAfter).toBeNull();
	});
});

describe("trusted device rotation", () => {
	it("lets one concurrent sign-in skip the second factor per trusted-device cookie", async () => {
		let OTP = "";
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					delete: {
						// Yield between the read and the delete, as a networked driver does.
						before: () => new Promise((resolve) => setTimeout(resolve, 5)),
					},
				},
			},
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers,
		});
		const challenge = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			asResponse: true,
		});
		const challengeHeaders = convertSetCookieToCookie(challenge.headers);
		await auth.api.sendTwoFactorOTP({ headers: challengeHeaders, body: {} });
		const verified = await auth.api.verifyTwoFactorOTP({
			headers: challengeHeaders,
			body: { code: OTP, trustDevice: true },
			asResponse: true,
		});
		const trustCookie = parseSetCookieHeader(
			verified.headers.get("set-cookie") ?? "",
		).get("better-auth.trust_device")?.value;
		expect(trustCookie).toBeTruthy();

		const signIn = () =>
			auth.handler(
				new Request("http://localhost:3000/api/auth/sign-in/email", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: "http://localhost:3000",
						cookie: `better-auth.trust_device=${trustCookie}`,
					},
					body: JSON.stringify({
						email: testUser.email,
						password: testUser.password,
					}),
				}),
			);
		const responses = await Promise.all(Array.from({ length: 8 }, signIn));

		expect(responses.map((response) => response.status)).toEqual(
			Array(8).fill(200),
		);
		const bodies: { twoFactorRedirect?: boolean }[] = await Promise.all(
			responses.map((response) => response.json()),
		);
		const challenged = bodies.filter((body) => body.twoFactorRedirect);
		expect(challenged).toHaveLength(7);
		const skipped = responses.filter(
			(response) =>
				parseSetCookieHeader(response.headers.get("set-cookie") ?? "").get(
					"better-auth.session_token",
				)?.value,
		);
		expect(skipped).toHaveLength(1);
		const ctx = await auth.$context;
		const verifications = await ctx.adapter.findMany<{ identifier: string }>({
			model: "verification",
		});
		const trustRecords = verifications.filter(({ identifier }) =>
			identifier.startsWith("trust-device-"),
		);
		expect(trustRecords).toHaveLength(1);
	});
});

describe("trustDeviceMaxAge", async () => {
	const customMaxAge = 7 * 24 * 60 * 60; // 7 days instead of default 30

	let OTP = "";
	const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP({ otp }) {
						OTP = otp;
					},
				},
				trustDeviceMaxAge: customMaxAge,
			}),
		],
	});

	let { headers } = await signInWithTestUser();

	it("should use custom trustDeviceMaxAge for the trust device cookie", async () => {
		// Enable 2FA via OTP method (immediate activation)
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers,
			asResponse: true,
		});
		headers = convertSetCookieToCookie(enableRes.headers);

		// Sign in to trigger 2FA
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);

		// Send and verify OTP with trustDevice
		await auth.api.sendTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {},
		});

		const verifyRes = await auth.api.verifyTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {
				code: OTP,
				trustDevice: true,
			},
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);

		// Verify the trust device cookie has the custom max-age
		const parsed = parseSetCookieHeader(
			verifyRes.headers.get("Set-Cookie") || "",
		);
		const trustDeviceCookie = parsed.get("better-auth.trust_device");
		expect(trustDeviceCookie).toBeDefined();
		expect(Number(trustDeviceCookie?.["max-age"])).toBe(customMaxAge);

		// Also verify the DB record has the correct expiration
		const trustDeviceCookieValue = trustDeviceCookie?.value;
		// Extract trust identifier (cookie is signed: "value.signature")
		const lastDotIndex = trustDeviceCookieValue!.lastIndexOf(".");
		const unsignedValue = trustDeviceCookieValue!.substring(0, lastDotIndex);
		const [, trustIdentifier] = unsignedValue.split("!");
		expect(trustIdentifier).toBeDefined();

		const verificationRecord = await db.findOne<{
			id: string;
			identifier: string;
			value: string;
			expiresAt: Date;
		}>({
			model: "verification",
			where: [{ field: "identifier", value: trustIdentifier! }],
		});
		expect(verificationRecord).toBeDefined();

		// Expiration should be approximately customMaxAge seconds from now
		const expiresAt = new Date(verificationRecord!.expiresAt).getTime();
		const expectedExpiry = Date.now() + customMaxAge * 1000;
		// Allow 5 second tolerance for test execution time
		expect(Math.abs(expiresAt - expectedExpiry)).toBeLessThan(5000);
	});

	it("should use default 30 days when trustDeviceMaxAge is not specified", async () => {
		let defaultOTP = "";
		const { auth: authDefault, signInWithTestUser: signInDefault } =
			await getTestInstance({
				secret: DEFAULT_SECRET,
				plugins: [
					twoFactor({
						otpOptions: {
							sendOTP({ otp }) {
								defaultOTP = otp;
							},
						},
					}),
				],
			});

		const { headers: defaultHeaders } = await signInDefault();

		// Enable 2FA
		await authDefault.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers: defaultHeaders,
			asResponse: true,
		});

		// Sign in to trigger 2FA
		const signInRes = await authDefault.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);

		// Send and verify OTP with trustDevice
		await authDefault.api.sendTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {},
		});

		const verifyRes = await authDefault.api.verifyTwoFactorOTP({
			headers: twoFactorHeaders,
			body: {
				code: defaultOTP,
				trustDevice: true,
			},
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);

		// Verify the trust device cookie has the default max-age (30 days)
		const parsed = parseSetCookieHeader(
			verifyRes.headers.get("Set-Cookie") || "",
		);
		const trustDeviceCookie = parsed.get("better-auth.trust_device");
		expect(trustDeviceCookie).toBeDefined();
		// Default is 30 days = 30 * 24 * 60 * 60 = 2592000 seconds
		expect(Number(trustDeviceCookie?.["max-age"])).toBe(30 * 24 * 60 * 60);
	});
});

describe("twoFactorCookieMaxAge", async () => {
	const customMaxAge = 15 * 60; // 15 minutes
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				twoFactorCookieMaxAge: customMaxAge,
				otpOptions: { sendOTP() {} },
			}),
		],
	});

	let { headers } = await signInWithTestUser();

	it("should use custom twoFactorCookieMaxAge for the two-factor cookie", async () => {
		// Enable 2FA via OTP method (immediate activation)
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers,
			asResponse: true,
		});
		expect(enableRes.status).toBe(200);
		headers = convertSetCookieToCookie(enableRes.headers);

		// Sign in to trigger 2FA
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});

		const parsed = parseSetCookieHeader(
			signInRes.headers.get("Set-Cookie") || "",
		);
		const twoFactorCookie = parsed.get("better-auth.two_factor");
		expect(twoFactorCookie).toBeDefined();
		expect(Number(twoFactorCookie?.["max-age"])).toBe(customMaxAge);
	});

	it("should use default 10 minutes when twoFactorCookieMaxAge is not specified", async () => {
		const { auth: authDefault, signInWithTestUser: signInDefault } =
			await getTestInstance({
				secret: DEFAULT_SECRET,
				plugins: [
					twoFactor({
						otpOptions: { sendOTP() {} },
					}),
				],
			});

		const { headers: defaultHeaders } = await signInDefault();

		// Enable 2FA via OTP method (immediate activation)
		const enableRes = await authDefault.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers: defaultHeaders,
			asResponse: true,
		});
		expect(enableRes.status).toBe(200);

		// Sign in to trigger 2FA
		const signInRes = await authDefault.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});

		const parsed = parseSetCookieHeader(
			signInRes.headers.get("Set-Cookie") || "",
		);
		const twoFactorCookie = parsed.get("better-auth.two_factor");
		expect(twoFactorCookie).toBeDefined();
		// Default is 10 minutes = 600 seconds
		expect(Number(twoFactorCookie?.["max-age"])).toBe(600);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8424
 */
describe("twoFactorTable option", async () => {
	const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				twoFactorTable: "custom_two_factor",
				otpOptions: { sendOTP() {} },
			}),
		],
	});

	const { headers } = await signInWithTestUser();

	it("should use custom table name for two factor data", async () => {
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});

		const twoFactorRecord = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [
				{
					field: "userId",
					value: (await auth.api.getSession({ headers }))?.user.id as string,
				},
			],
		});
		expect(twoFactorRecord).toBeDefined();
		expect(twoFactorRecord?.secret).toBeDefined();
	});
});

describe("OTP storage modes", async () => {
	describe("hashed OTP storage", async () => {
		let OTP = "";
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
						storeOTP: "hashed",
					},
				}),
			],
		});

		let { headers } = await signInWithTestUser();

		it("should verify OTP when stored as hashed", async () => {
			// Enable 2FA via OTP method (immediate activation)
			const enableRes = await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers,
				asResponse: true,
			});
			headers = convertSetCookieToCookie(enableRes.headers);

			// Sign in to trigger 2FA
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
				asResponse: true,
			});
			headers = convertSetCookieToCookie(signInRes.headers);

			// Send OTP
			await auth.api.sendTwoFactorOTP({
				headers,
				body: {},
			});
			expect(OTP.length).toBe(6);

			// Verify OTP should succeed with the correct code
			const verifyRes = await auth.api.verifyTwoFactorOTP({
				headers,
				body: {
					code: OTP,
				},
				asResponse: true,
			});
			expect(verifyRes.status).toBe(200);
		});

		it("should reject invalid OTP when stored as hashed", async () => {
			// Sign in to trigger 2FA again
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
				asResponse: true,
			});
			const newHeaders = convertSetCookieToCookie(signInRes.headers);

			// Send OTP
			await auth.api.sendTwoFactorOTP({
				headers: newHeaders,
				body: {},
			});

			// Verify with wrong OTP should fail
			const verifyRes = await auth.api.verifyTwoFactorOTP({
				headers: newHeaders,
				body: {
					code: "000000",
				},
				asResponse: true,
			});
			expect(verifyRes.status).toBe(401);
			const json = (await verifyRes.json()) as { message: string };
			expect(json.message).toBe(TWO_FACTOR_ERROR_CODES.INVALID_CODE.message);
		});
	});

	describe("encrypted OTP storage", async () => {
		let OTP = "";
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
						storeOTP: "encrypted",
					},
				}),
			],
		});

		let { headers } = await signInWithTestUser();

		it("should verify OTP when stored as encrypted", async () => {
			// Enable 2FA via OTP method (immediate activation)
			const enableRes = await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers,
				asResponse: true,
			});
			headers = convertSetCookieToCookie(enableRes.headers);

			// Sign in to trigger 2FA
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
				asResponse: true,
			});
			headers = convertSetCookieToCookie(signInRes.headers);

			// Send OTP
			await auth.api.sendTwoFactorOTP({
				headers,
				body: {},
			});
			expect(OTP.length).toBe(6);

			// Verify OTP should succeed
			const verifyRes = await auth.api.verifyTwoFactorOTP({
				headers,
				body: {
					code: OTP,
				},
				asResponse: true,
			});
			expect(verifyRes.status).toBe(200);
		});

		it("rejects a code stored before switching to encrypted storage as invalid", async () => {
			const signInRes = await auth.api.signInEmail({
				body: { email: testUser.email, password: testUser.password },
				asResponse: true,
			});
			const twoFactorHeaders = convertSetCookieToCookie(signInRes.headers);
			await auth.api.sendTwoFactorOTP({ headers: twoFactorHeaders, body: {} });

			const ctx = await auth.$context;
			const rows = await ctx.adapter.findMany<{ identifier: string }>({
				model: "verification",
			});
			const identifier = rows.find((row) =>
				row.identifier.startsWith("2fa-otp-"),
			)!.identifier;
			await ctx.internalAdapter.updateVerificationByIdentifier(identifier, {
				value: `${OTP}:0`,
			});

			const res = await auth.api.verifyTwoFactorOTP({
				headers: twoFactorHeaders,
				body: { code: OTP },
				asResponse: true,
			});
			expect(res.status).toBe(401);
			expect((await res.json()).code).toBe("INVALID_CODE");
		});
	});

	describe("custom hash function OTP storage", async () => {
		let OTP = "";
		const customHashFn = async (token: string) => {
			// Simple custom hash for testing (just reverse + prefix)
			return `custom_${token.split("").reverse().join("")}`;
		};

		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
						storeOTP: { hash: customHashFn },
					},
				}),
			],
		});

		let { headers } = await signInWithTestUser();

		it("should verify OTP with custom hash function", async () => {
			// Enable 2FA via OTP method (immediate activation)
			const enableRes = await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers,
				asResponse: true,
			});
			headers = convertSetCookieToCookie(enableRes.headers);

			// Sign in to trigger 2FA
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
				asResponse: true,
			});
			headers = convertSetCookieToCookie(signInRes.headers);

			// Send OTP
			await auth.api.sendTwoFactorOTP({
				headers,
				body: {},
			});
			expect(OTP.length).toBe(6);

			// Verify OTP should succeed
			const verifyRes = await auth.api.verifyTwoFactorOTP({
				headers,
				body: {
					code: OTP,
				},
				asResponse: true,
			});
			expect(verifyRes.status).toBe(200);
		});
	});

	describe("custom encrypt/decrypt OTP storage", async () => {
		let OTP = "";
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
						storeOTP: {
							async encrypt(token) {
								return `enc:${btoa(token)}`;
							},
							async decrypt(stored) {
								if (!stored.startsWith("enc:")) {
									throw new Error("Invalid ciphertext format");
								}
								return atob(stored.slice(4));
							},
						},
					},
				}),
			],
		});

		const { headers: initialHeaders } = await signInWithTestUser();

		it("should verify OTP and reject wrong code when encrypted value contains a colon", async () => {
			await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers: initialHeaders,
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
				asResponse: true,
			});
			const challengeHeaders = convertSetCookieToCookie(signInRes.headers);

			await auth.api.sendTwoFactorOTP({
				headers: challengeHeaders,
				body: {},
			});
			expect(OTP).toHaveLength(6);

			const wrongCode = OTP === "000000" ? "111111" : "000000";
			const wrongRes = await auth.api.verifyTwoFactorOTP({
				headers: challengeHeaders,
				body: { code: wrongCode },
				asResponse: true,
			});
			expect(wrongRes.status).toBe(401);
			const wrongJson = (await wrongRes.json()) as {
				code?: string;
				message: string;
			};
			expect(wrongJson.code).toBe("INVALID_CODE");
			expect(wrongJson.message).toBe(
				TWO_FACTOR_ERROR_CODES.INVALID_CODE.message,
			);

			const verifyRes = await auth.api.verifyTwoFactorOTP({
				headers: challengeHeaders,
				body: { code: OTP },
				asResponse: true,
			});
			expect(verifyRes.status).toBe(200);
			const verified = (await verifyRes.json()) as {
				token: string;
				user: { email: string; twoFactorEnabled: boolean };
			};
			expect(verified.token).toBeTruthy();
			expect(verified.user.email).toBe(testUser.email);
			expect(verified.user.twoFactorEnabled).toBe(true);

			const sessionHeaders = convertSetCookieToCookie(verifyRes.headers);
			const session = await auth.api.getSession({ headers: sessionHeaders });
			expect(session?.session.token).toBe(verified.token);
			expect(session?.user.email).toBe(testUser.email);
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11105
 */
describe("OTP resent while a wrong guess is checked", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function createSecondaryStorage(): SecondaryStorage {
		const values = new Map<string, string>();
		return {
			get: (key) => values.get(key) ?? null,
			getAndDelete: (key) => {
				const value = values.get(key) ?? null;
				values.delete(key);
				return value;
			},
			increment: (key) => {
				const value = Number(values.get(key) ?? 0) + 1;
				values.set(key, String(value));
				return value;
			},
			set: (key, value) => {
				values.set(key, value);
			},
			delete: (key) => {
				values.delete(key);
			},
		};
	}

	it.for(["database", "secondary", "mirrored"] as const)(
		"accepts the resent code in %s storage",
		async (storage) => {
			const codes: string[] = [];
			let heldGuess: string | undefined;
			let releaseCheck: () => void = () => {};
			const checkReleased = new Promise<void>((resolve) => {
				releaseCheck = resolve;
			});
			let signalCheck: () => void = () => {};
			const checkStarted = new Promise<void>((resolve) => {
				signalCheck = resolve;
			});
			const { auth, signInWithTestUser, testUser } = await getTestInstance({
				secret: DEFAULT_SECRET,
				...(storage === "database"
					? {}
					: {
							secondaryStorage: createSecondaryStorage(),
							...(storage === "mirrored"
								? { verification: { storeInDatabase: true } }
								: {}),
						}),
				plugins: [
					twoFactor({
						otpOptions: {
							sendOTP({ otp }) {
								codes.push(otp);
							},
							storeOTP: {
								async hash(token) {
									// The wrong guess is compared after it consumed the code.
									if (token === heldGuess) {
										heldGuess = undefined;
										signalCheck();
										await checkReleased;
									}
									return `custom_${token}`;
								},
							},
						},
					}),
				],
			});
			const { headers: sessionHeaders } = await signInWithTestUser();
			await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers: sessionHeaders,
			});
			const signInRes = await auth.api.signInEmail({
				body: { email: testUser.email, password: testUser.password },
				asResponse: true,
			});
			const headers = convertSetCookieToCookie(signInRes.headers);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			await auth.api.sendTwoFactorOTP({ headers, body: {} });

			const wrong = codes[0] === "000000" ? "111111" : "000000";
			heldGuess = wrong;
			vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
			const guess = auth.api.verifyTwoFactorOTP({
				headers,
				body: { code: wrong },
				asResponse: true,
			});
			await checkStarted;
			vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
			await auth.api.sendTwoFactorOTP({ headers, body: {} });
			vi.setSystemTime(new Date("2026-01-01T00:00:03.000Z"));
			releaseCheck();

			expect((await guess).status).toBe(401);
			expect(codes).toHaveLength(2);
			// Two random sends can produce the same digits, which makes the
			// first code also the current one.
			if (codes[0] !== codes[1]) {
				const stale = await auth.api.verifyTwoFactorOTP({
					headers,
					body: { code: codes[0]! },
					asResponse: true,
				});
				expect(stale.status).toBe(401);
			}
			const latest = await auth.api.verifyTwoFactorOTP({
				headers,
				body: { code: codes[1]! },
				asResponse: true,
			});
			expect(latest.status).toBe(200);
		},
	);
});

/**
 * The TOTP secret is encrypted at rest with XChaCha20-Poly1305, which is not a
 * FIPS-approved algorithm. `storeSecret` lets a deployment hold the secret in a
 * validated cryptographic module instead, mirroring the existing `storeOTP` and
 * `storeBackupCodes` hooks.
 *
 * @see https://csrc.nist.gov/pubs/sp/800/131/a/r2/final
 */
describe("TOTP secret storage", async () => {
	/**
	 * AES-256-GCM through WebCrypto, which delegates to the platform's
	 * cryptographic module. Stands in for a FIPS-constrained deployment; a real
	 * one would derive the key with HKDF rather than a bare digest.
	 */
	const aesGcm = (encryptionKey: string) => {
		const prefix = "aesgcm$";
		const getKey = async () =>
			await crypto.subtle.importKey(
				"raw",
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(encryptionKey),
				),
				{ name: "AES-GCM" },
				false,
				["encrypt", "decrypt"],
			);
		return {
			prefix,
			encrypt: async (data: string) => {
				const iv = crypto.getRandomValues(new Uint8Array(12));
				const ciphertext = new Uint8Array(
					await crypto.subtle.encrypt(
						{ name: "AES-GCM", iv },
						await getKey(),
						new TextEncoder().encode(data),
					),
				);
				const payload = new Uint8Array(iv.length + ciphertext.length);
				payload.set(iv);
				payload.set(ciphertext, iv.length);
				return `${prefix}${btoa(String.fromCharCode(...payload))}`;
			},
			decrypt: async (data: string) => {
				const payload = Uint8Array.from(
					atob(data.slice(prefix.length)),
					(char) => char.charCodeAt(0),
				);
				return new TextDecoder().decode(
					await crypto.subtle.decrypt(
						{ name: "AES-GCM", iv: payload.slice(0, 12) },
						await getKey(),
						payload.slice(12),
					),
				);
			},
		};
	};

	describe("custom encrypt/decrypt", async () => {
		const storeSecret = aesGcm("totp-secret-encryption-key");
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor({ totpOptions: { storeSecret } })],
		});
		let { headers, user } = await signInWithTestUser();

		const getRow = async () => {
			const row = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
			});
			if (!row) throw new Error("No two factor row");
			return row;
		};

		it("should store the secret using the custom implementation", async () => {
			await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "totp" },
				headers,
			});
			const row = await getRow();

			expect(row.secret.startsWith(storeSecret.prefix)).toBe(true);
			// The built-in cipher must not have produced the stored value.
			await expect(
				symmetricDecrypt({ key: DEFAULT_SECRET, data: row.secret }),
			).rejects.toThrow();
			expect(await storeSecret.decrypt(row.secret)).toHaveLength(32);
		});

		it("should return a TOTP URI built from the custom-encrypted secret", async () => {
			const row = await getRow();
			const { totpURI } = await auth.api.getTOTPURI({
				body: { password: testUser.password },
				headers,
			});
			expect(totpURI).toContain(
				`secret=${base32.encode(await storeSecret.decrypt(row.secret), {
					padding: false,
				})}`,
			);
		});

		it("should verify a TOTP code against the custom-encrypted secret", async () => {
			const row = await getRow();
			const code = await createOTP(
				await storeSecret.decrypt(row.secret),
			).totp();
			const res = await auth.api.verifyTOTP({
				body: { code },
				headers,
				asResponse: true,
			});
			expect(res.status).toBe(200);
			// Enrollment rotates the session, so refresh the cookies.
			headers = convertSetCookieToCookie(res.headers);
		});

		it("should reject a code that does not match the stored secret", async () => {
			const row = await getRow();
			const otp = createOTP(await storeSecret.decrypt(row.secret));
			const step = Math.floor(Date.now() / 30_000);
			// Verification accepts the previous, current, and next step.
			const accepted = await Promise.all(
				[step - 1, step, step + 1].map((s) => otp.hotp(s)),
			);
			const wrong = ["000000", "111111", "222222", "333333"].find(
				(code) => !accepted.includes(code),
			)!;
			const res = await auth.api.verifyTOTP({
				body: { code: wrong },
				headers,
				asResponse: true,
			});
			expect(res.status).not.toBe(200);
		});
	});

	/**
	 * `allowPasswordless` makes the password optional in the body schema, so a
	 * missing password reaches the handler; a credential account still requires
	 * one there.
	 */
	describe("password check before decrypt", async () => {
		const custom = aesGcm("totp-secret-encryption-key");
		const decrypt = vi.fn(custom.decrypt);
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					allowPasswordless: true,
					totpOptions: { storeSecret: { encrypt: custom.encrypt, decrypt } },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "totp" },
			headers,
		});

		it("should not decrypt the secret when the password is missing", async () => {
			decrypt.mockClear();
			await expect(
				auth.api.getTOTPURI({ body: {}, headers }),
			).rejects.toMatchObject({
				body: { code: BASE_ERROR_CODES.INVALID_PASSWORD.code },
			});
			expect(decrypt).not.toHaveBeenCalled();
		});

		it("should not decrypt the secret when the password is wrong", async () => {
			decrypt.mockClear();
			await expect(
				auth.api.getTOTPURI({
					body: { password: "not-the-real-password" },
					headers,
				}),
			).rejects.toMatchObject({
				body: { code: BASE_ERROR_CODES.INVALID_PASSWORD.code },
			});
			expect(decrypt).not.toHaveBeenCalled();
		});

		it("should decrypt the secret once the password is verified", async () => {
			decrypt.mockClear();
			const { totpURI } = await auth.api.getTOTPURI({
				body: { password: testUser.password },
				headers,
			});
			expect(totpURI).toBeDefined();
			expect(decrypt).toHaveBeenCalledOnce();
		});
	});

	/**
	 * Guards the migration recipe documented in
	 * docs/content/docs/plugins/2fa.mdx: secrets written before `storeSecret`
	 * was set must stay readable through the built-in fallback, including
	 * versioned values written under `secrets` and imported Base32 secrets.
	 */
	describe("documented legacy migration recipe", async () => {
		const custom = aesGcm("totp-secret-encryption-key");
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secrets: [{ version: 1, value: DEFAULT_SECRET }],
			plugins: [
				twoFactor({
					totpOptions: {
						storeSecret: {
							encrypt: custom.encrypt,
							decrypt: async (value): Promise<string> =>
								value.startsWith(custom.prefix)
									? custom.decrypt(value)
									: symmetricDecrypt({
											key: (await auth.$context).secretConfig,
											data: value,
										}),
						},
					},
				}),
			],
		});
		let { headers, user } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "totp" },
			headers,
		});
		const storeLegacySecret = async (plaintext: string) => {
			const stored = await symmetricEncrypt({
				key: (await auth.$context).secretConfig,
				data: plaintext,
			});
			expect(stored.startsWith("$ba$1$")).toBe(true);
			await db.update({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
				update: { secret: stored },
			});
		};

		it("should verify a secret written by the built-in cipher", async () => {
			const legacySecret = generateRandomString(32);
			await storeLegacySecret(legacySecret);

			const code = await createOTP(legacySecret).totp();
			const res = await auth.api.verifyTOTP({
				body: { code },
				headers,
				asResponse: true,
			});
			expect(res.status).toBe(200);
			// Enrollment replaces the session, so use the new cookies.
			headers = convertSetCookieToCookie(res.headers);
		});

		it("should decode an imported Base32 secret after custom decryption", async () => {
			const importedSecret = "JBSWY3DPEHPK3PXP";
			await db.update({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
				update: { secret: await custom.encrypt(`base32:${importedSecret}`) },
			});

			const { totpURI } = await auth.api.getTOTPURI({
				body: { password: testUser.password },
				headers,
			});
			expect(new URL(totpURI).searchParams.get("secret")).toBe(importedSecret);
		});
	});

	describe("invalid configuration", () => {
		it.for([
			{ name: "missing decrypt", value: { encrypt: async (s: string) => s } },
			{ name: "missing encrypt", value: { decrypt: async (s: string) => s } },
			{ name: "an unknown mode", value: "encrypt" },
			{ name: "null", value: null },
		])("should reject $name at startup", ({ value }) => {
			const storeSecret = value as unknown as TOTPOptions["storeSecret"];
			expect(() => twoFactor({ totpOptions: { storeSecret } })).toThrow(
				/must be "encrypted" or an object with both `encrypt` and `decrypt`/,
			);
		});
	});

	describe("default storage", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor({ totpOptions: { storeSecret: "encrypted" } })],
		});
		const { headers, user } = await signInWithTestUser();

		it("should use the built-in cipher for the `encrypted` sentinel", async () => {
			await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "totp" },
				headers,
			});
			const row = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
			});
			if (!row) throw new Error("No two factor row");

			const decrypted = await symmetricDecrypt({
				key: DEFAULT_SECRET,
				data: row.secret,
			});
			expect(decrypted).toHaveLength(32);

			const code = await createOTP(decrypted).totp();
			const res = await auth.api.verifyTOTP({
				body: { code },
				headers,
				asResponse: true,
			});
			expect(res.status).toBe(200);
		});
	});
});

/**
 * A code sent and used while a wrong code is compared against an older one
 * must stay the only valid one.
 *
 * @see https://github.com/better-auth/better-auth/issues/11105
 */
describe("OTP guessed while a newer code was used", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function createSecondaryStorage(): SecondaryStorage {
		const values = new Map<string, string>();
		return {
			get: (key) => values.get(key) ?? null,
			getAndDelete: (key) => {
				const value = values.get(key) ?? null;
				values.delete(key);
				return value;
			},
			increment: (key) => {
				const value = Number(values.get(key) ?? 0) + 1;
				values.set(key, String(value));
				return value;
			},
			set: (key, value) => {
				values.set(key, value);
			},
			delete: (key) => {
				values.delete(key);
			},
		};
	}

	it.for([
		"database",
		"database with custom ids",
		"database with hashed identifiers",
		"secondary",
		"secondary with hashed identifiers",
		"mirrored",
	] as const)(
		"does not revive the older code in %s storage",
		async (storage) => {
			const codes: string[] = [];
			let heldGuess: string | undefined;
			let releaseCheck: () => void = () => {};
			const checkReleased = new Promise<void>((resolve) => {
				releaseCheck = resolve;
			});
			let signalCheck: () => void = () => {};
			const checkStarted = new Promise<void>((resolve) => {
				signalCheck = resolve;
			});
			const { auth, signInWithTestUser, testUser } = await getTestInstance({
				secret: DEFAULT_SECRET,
				...(storage === "database with custom ids"
					? {
							advanced: {
								database: { generateId: () => crypto.randomUUID() },
							},
						}
					: {}),
				...(storage.startsWith("secondary") || storage === "mirrored"
					? { secondaryStorage: createSecondaryStorage() }
					: {}),
				verification: {
					...(storage.endsWith("hashed identifiers")
						? { storeIdentifier: "hashed" as const }
						: {}),
					...(storage === "mirrored" ? { storeInDatabase: true } : {}),
				},
				plugins: [
					twoFactor({
						otpOptions: {
							sendOTP({ otp }) {
								codes.push(otp);
							},
							storeOTP: {
								async hash(token) {
									// Hold the wrong guess while it is compared.
									if (token === heldGuess) {
										heldGuess = undefined;
										signalCheck();
										await checkReleased;
									}
									return `custom_${token}`;
								},
							},
						},
					}),
				],
			});
			const { headers: signInHeaders } = await signInWithTestUser();
			const enableRes = await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers: signInHeaders,
				asResponse: true,
			});
			const headers = convertSetCookieToCookie(enableRes.headers);
			const current = await auth.api.getSession({ headers });
			const identifier = `2fa-otp-${current!.user.id}!${current!.session.id}`;
			await auth.api.sendTwoFactorOTP({ headers, body: {} });

			const wrong = codes[0] === "000000" ? "111111" : "000000";
			heldGuess = wrong;
			const guess = auth.api.verifyTwoFactorOTP({
				headers,
				body: { code: wrong },
				asResponse: true,
			});
			await checkStarted;
			// Two-factor sends keep earlier rows, so the newer one needs a later
			// creation time to be the latest.
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(Date.now() + 1_000));
			await auth.api.sendTwoFactorOTP({ headers, body: {} });
			const newer = await auth.api.verifyTwoFactorOTP({
				headers,
				body: { code: codes[1]! },
				asResponse: true,
			});
			releaseCheck();
			vi.useRealTimers();

			expect(newer.status).toBe(200);
			expect((await guess).status).toBe(401);
			const { internalAdapter } = await auth.$context;
			expect(
				await internalAdapter.findVerificationValue(identifier),
			).toBeNull();
			const stale = await auth.api.verifyTwoFactorOTP({
				headers,
				body: { code: codes[0]! },
				asResponse: true,
			});
			expect(stale.status).toBe(400);
		},
	);
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11105
 */
describe("OTP attempts counted in place", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const storages = [
		"database",
		"database with custom ids",
		"database with hashed identifiers",
		"secondary",
		"secondary with hashed identifiers",
		"mirrored",
	] as const;

	async function setup(storage: (typeof storages)[number]) {
		const values = new Map<string, string>();
		const secondaryStorage: SecondaryStorage = {
			get: (key) => values.get(key) ?? null,
			getAndDelete: (key) => {
				const value = values.get(key) ?? null;
				values.delete(key);
				return value;
			},
			increment: (key) => {
				const value = Number(values.get(key) ?? 0) + 1;
				values.set(key, String(value));
				return value;
			},
			set: (key, value) => {
				values.set(key, value);
			},
			delete: (key) => {
				values.delete(key);
			},
		};
		const codes: string[] = [];
		let compared = 0;
		let hold: Promise<void> | undefined;
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			...(storage === "database with custom ids"
				? {
						advanced: {
							database: { generateId: () => crypto.randomUUID() },
						},
					}
				: {}),
			...(storage.startsWith("secondary") || storage === "mirrored"
				? { secondaryStorage }
				: {}),
			verification: {
				...(storage.endsWith("hashed identifiers")
					? { storeIdentifier: "hashed" as const }
					: {}),
				...(storage === "mirrored" ? { storeInDatabase: true } : {}),
			},
			plugins: [
				twoFactor({
					otpOptions: {
						allowedAttempts: 3,
						sendOTP({ otp }) {
							codes.push(otp);
						},
					},
				}),
			],
		});
		const { headers: signInHeaders } = await signInWithTestUser();
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password, method: "otp" },
			headers: signInHeaders,
			asResponse: true,
		});
		const headers = convertSetCookieToCookie(enableRes.headers);
		const { internalAdapter } = await auth.$context;
		const verifyValue = internalAdapter.verifyVerificationValue;
		// Slow every comparison so concurrent requests overlap.
		vi.spyOn(internalAdapter, "verifyVerificationValue").mockImplementation(
			(id, options) =>
				verifyValue(id, {
					...options,
					async matches(storedCode) {
						compared++;
						await (hold ?? new Promise((resolve) => setTimeout(resolve, 5)));
						return options.matches(storedCode);
					},
				}),
		);
		const verify = (code: string) =>
			auth.api.verifyTwoFactorOTP({
				headers,
				body: { code },
				asResponse: true,
			});
		return {
			auth,
			headers,
			codes,
			verify,
			compared: () => compared,
			holdComparisons(gate: Promise<void>) {
				hold = gate;
			},
		};
	}

	it.for(storages)(
		"accepts the same code once when it is submitted twice at once in %s storage",
		async (storage) => {
			const { auth, headers, codes, verify } = await setup(storage);
			await auth.api.sendTwoFactorOTP({ headers, body: {} });

			const results = await Promise.all([verify(codes[0]!), verify(codes[0]!)]);

			expect(results.map((res) => res.status).sort()).toEqual([200, 400]);
		},
	);

	it.for(storages)(
		"compares no more than the allowed attempts of a burst of codes in %s storage",
		async (storage) => {
			const { auth, headers, codes, verify, compared } = await setup(storage);
			await auth.api.sendTwoFactorOTP({ headers, body: {} });
			const wrong = (index: number) =>
				String((Number(codes[0]) + index + 1) % 1_000_000).padStart(6, "0");

			const results = await Promise.all(
				Array.from({ length: 10 }, (_, index) => verify(wrong(index))),
			);

			expect(compared()).toBe(3);
			for (const res of results) {
				expect([400, 401]).toContain(res.status);
			}
			expect((await verify(codes[0]!)).status).toBe(400);
		},
	);

	it("keeps the code sent while a wrong guess waits to be compared", async () => {
		const { auth, headers, codes, verify, compared, holdComparisons } =
			await setup("database");
		await auth.api.sendTwoFactorOTP({ headers, body: {} });
		let release: () => void = () => {};
		holdComparisons(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		const wrong = codes[0] === "000000" ? "111111" : "000000";
		const guess = verify(wrong);
		await vi.waitFor(() => expect(compared()).toBe(1));

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date(Date.now() + 1_000));
		await auth.api.sendTwoFactorOTP({ headers, body: {} });
		vi.setSystemTime(new Date(Date.now() + 1_000));
		await auth.api.sendTwoFactorOTP({ headers, body: {} });
		vi.useRealTimers();
		holdComparisons(Promise.resolve());
		release();

		expect((await guess).status).toBe(401);
		// Only the newest code is accepted.
		expect((await verify(codes[1]!)).status).toBe(401);
		expect((await verify(codes[2]!)).status).toBe(200);
	});
});

describe("pre-migration twoFactor rows (verified absent)", async () => {
	it("should complete enrollment when verified is null", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP() {},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const userId = (await auth.api.getSession({ headers }))?.user.id as string;

		// Simulate a pre-migration row: create via enableTwoFactor, then
		// strip the verified field to mimic a row that predates the column.
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		const record = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		await db.update({
			model: "twoFactor",
			update: { verified: null as unknown as boolean },
			where: [{ field: "id", value: record!.id }],
		});

		// Verify TOTP should complete enrollment (flip twoFactorEnabled + set verified)
		const decrypted = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: record!.secret,
		});
		const code = await createOTP(decrypted).totp();
		const verifyRes = await auth.api.verifyTOTP({
			body: { code },
			headers,
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);

		const user = await db.findOne<UserWithTwoFactor>({
			model: "user",
			where: [{ field: "id", value: userId }],
		});
		expect(user?.twoFactorEnabled).toBe(true);

		const updated = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		expect(updated?.verified).toBe(true);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/9944
 */
describe("imported Base32 TOTP secrets", async () => {
	const canonical = "JBSWY3DPEHPK3PXP";
	const forms = [
		{ form: "uppercase", imported: canonical },
		{ form: "lowercase", imported: canonical.toLowerCase() },
	];

	async function enrollImported(imported: string) {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
		});
		const { headers, user } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		await db.update({
			model: "twoFactor",
			update: {
				secret: await symmetricEncrypt({
					key: DEFAULT_SECRET,
					data: `base32:${imported}`,
				}),
			},
			where: [{ field: "userId", value: user.id }],
		});
		return { auth, headers, testUser };
	}

	it.for(forms)(
		"returns the normalized secret in the TOTP URI ($form)",
		async ({ imported }) => {
			const { auth, headers, testUser } = await enrollImported(imported);
			const { totpURI } = await auth.api.getTOTPURI({
				body: { password: testUser.password },
				headers,
			});
			expect(new URL(totpURI).searchParams.get("secret")).toBe(canonical);
		},
	);

	it.for(forms)(
		"verifies codes from an imported secret ($form)",
		async ({ imported }) => {
			const { auth, headers } = await enrollImported(imported);
			const code = await createOTP(base32.decode(canonical)).totp();
			await expect(
				auth.api.verifyTOTP({
					body: { code },
					headers,
				}),
			).resolves.toMatchObject({ token: expect.any(String) });
		},
	);

	it("completes sign-in with an imported secret", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
		});
		const { user } = await signInWithTestUser();

		// Insert the row the way the migration guides do, without `verified`
		await db.create({
			model: "twoFactor",
			data: {
				userId: user.id,
				secret: await symmetricEncrypt({
					key: DEFAULT_SECRET,
					data: `base32:${canonical}`,
				}),
				backupCodes: await symmetricEncrypt({
					key: DEFAULT_SECRET,
					data: "[]",
				}),
			},
		});
		await db.update({
			model: "user",
			update: { twoFactorEnabled: true },
			where: [{ field: "id", value: user.id }],
		});

		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const json = await signInRes.json();
		expect(json.twoFactorMethods).toEqual(["totp"]);

		const code = await createOTP(base32.decode(canonical)).totp();
		await expect(
			auth.api.verifyTOTP({
				body: { code },
				headers: convertSetCookieToCookie(signInRes.headers),
			}),
		).resolves.toMatchObject({
			token: expect.any(String),
			user: { id: user.id },
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8627
 */
describe("TOTP enrollment verification", async () => {
	it("should create twoFactor row with verified=false on enableTwoFactor", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP() {},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();

		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
			asResponse: true,
		});
		expect(enableRes.status).toBe(200);

		const userId = (await auth.api.getSession({ headers }))?.user.id as string;
		const twoFactorRecord = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});

		expect(twoFactorRecord).toBeDefined();
		expect(twoFactorRecord?.verified).toBe(false);
	});

	it("should mark TOTP as verified after verifyTOTP during enrollment", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP() {},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();

		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});

		const userId = (await auth.api.getSession({ headers }))?.user.id as string;
		const twoFactorRecord = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		expect(twoFactorRecord?.verified).toBe(false);

		const decrypted = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: twoFactorRecord!.secret,
		});
		const code = await createOTP(decrypted).totp();
		const verifyRes = await auth.api.verifyTOTP({
			body: { code },
			headers,
			asResponse: true,
		});
		expect(verifyRes.status).toBe(200);

		const updatedRecord = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		expect(updatedRecord?.verified).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10923
	 */
	it.for([
		{ state: "verified", verified: true },
		{ state: "legacy", verified: null as unknown as boolean },
	])(
		"rejects re-enrollment while a $state TOTP is active",
		async ({ verified }) => {
			const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
				secret: DEFAULT_SECRET,
				plugins: [twoFactor()],
			});
			const signedIn = await signInWithTestUser();
			let headers = signedIn.headers;
			const userId = signedIn.user.id;

			await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
			});
			const enrollment = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: userId }],
			});
			if (!enrollment) {
				throw new Error("expected TOTP enrollment");
			}
			const decryptedSecret = await symmetricDecrypt({
				key: DEFAULT_SECRET,
				data: enrollment.secret,
			});
			const code = await createOTP(decryptedSecret).totp();
			const verification = await auth.api.verifyTOTP({
				body: { code },
				headers,
				asResponse: true,
			});
			headers = convertSetCookieToCookie(verification.headers);
			expect(verification.status).toBe(200);

			await db.update({
				model: "twoFactor",
				update: { verified },
				where: [{ field: "id", value: enrollment.id }],
			});
			const activeFactor = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: userId }],
			});
			if (!activeFactor) {
				throw new Error("expected active TOTP factor");
			}
			const response = await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
				asResponse: true,
			});
			expect(response.status).toBe(400);
			const body = (await response.json()) as { code: string };
			expect(body.code).toBe(TWO_FACTOR_ERROR_CODES.TOTP_ALREADY_ENABLED.code);

			const unchangedFactor = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: userId }],
			});
			expect(unchangedFactor).toMatchObject({
				id: activeFactor.id,
				secret: activeFactor.secret,
				backupCodes: activeFactor.backupCodes,
				verified,
			});
		},
	);

	it("allows restarting an unverified TOTP enrollment", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
		});
		const { headers, user } = await signInWithTestUser();

		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		const firstEnrollment = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		if (!firstEnrollment) {
			throw new Error("expected initial TOTP enrollment");
		}

		const response = await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
			asResponse: true,
		});
		expect(response.status).toBe(200);
		const restartedEnrollment = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		if (!restartedEnrollment) {
			throw new Error("expected restarted TOTP enrollment");
		}

		expect(restartedEnrollment.secret).not.toBe(firstEnrollment.secret);
		expect(restartedEnrollment.backupCodes).not.toBe(
			firstEnrollment.backupCodes,
		);
		expect(restartedEnrollment.verified).toBe(false);
	});

	it("should reject unverified TOTP during sign-in and allow OTP fallback", async () => {
		let OTP = "";
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP({ otp }) {
							OTP = otp;
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();

		// Enable 2FA via OTP (sets twoFactorEnabled=true, no twoFactor row)
		await auth.api.sendTwoFactorOTP({ headers, body: {} });
		const otpEnrollRes = await auth.api.verifyTwoFactorOTP({
			headers,
			body: { code: OTP },
			asResponse: true,
		});
		expect(otpEnrollRes.status).toBe(200);
		const enrollHeaders = convertSetCookieToCookie(otpEnrollRes.headers);

		// Add TOTP without verifying — row created with verified=false
		const enableRes = await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers: enrollHeaders,
		});
		if (enableRes.method !== "totp") throw new Error("expected totp");
		const backupCodes = enableRes.backupCodes;
		const userId = (await auth.api.getSession({ headers: enrollHeaders }))?.user
			.id as string;
		const record = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		expect(record?.verified).toBe(false);

		// Sign in — 2FA redirect because twoFactorEnabled=true
		const signInRes = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
			},
			asResponse: true,
		});
		const signInHeaders = convertSetCookieToCookie(signInRes.headers);

		// TOTP should be rejected (unverified enrollment)
		const verifyRes = await auth.api.verifyTOTP({
			body: { code: "000000" },
			headers: signInHeaders,
			asResponse: true,
		});
		expect(verifyRes.status).toBe(400);

		// Backup codes should work even with unverified TOTP
		const backupRes = await auth.api.verifyBackupCode({
			body: { code: backupCodes[0]! },
			headers: signInHeaders,
			asResponse: true,
		});
		expect(backupRes.status).toBe(200);
	});
});

describe("two factor passwordless", async () => {
	const { auth, db } = await getTestInstance(
		{
			secret: DEFAULT_SECRET,
			plugins: [anonymous(), twoFactor({ allowPasswordless: true })],
		},
		{ disableTestUser: true },
	);

	const applySetCookie = (headers: Headers, responseHeaders: Headers) => {
		const setCookieHeader = responseHeaders.get("set-cookie");
		if (!setCookieHeader) return headers;
		applySetCookies(headers, [setCookieHeader]);
		return headers;
	};

	const signInRes = await auth.api.signInAnonymous({ asResponse: true });
	let headers = applySetCookie(new Headers(), signInRes.headers);
	const session = await auth.api.getSession({ headers });
	const userId = session?.user.id as string;

	it("allows enabling without password for users without credentials", async () => {
		const res = await auth.api.enableTwoFactor({
			body: {},
			headers,
			asResponse: true,
		});
		headers = applySetCookie(headers, res.headers);

		const json = (await res.json()) as {
			backupCodes: string[];
			totpURI: string;
		};
		expect(json.backupCodes.length).toBe(10);
		expect(json.totpURI).toBeDefined();

		const twoFactor = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [
				{
					field: "userId",
					value: userId,
				},
			],
		});
		if (!twoFactor) {
			throw new Error("No two factor");
		}
		const decrypted = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: twoFactor.secret,
		});
		const code = await createOTP(decrypted).totp();
		const verifyRes = await auth.api.verifyTOTP({
			body: {
				code,
			},
			headers,
			asResponse: true,
		});
		headers = applySetCookie(headers, verifyRes.headers);
	});

	it("allows getting totp uri without password", async () => {
		const res = await auth.api.getTOTPURI({
			headers,
			body: {},
		});
		expect(res.totpURI).toBeDefined();
	});

	it("allows generating backup codes without password", async () => {
		const res = await auth.api.generateBackupCodes({
			body: {},
			headers,
		});
		expect(res.backupCodes.length).toBe(10);
	});

	it("allows disabling without password", async () => {
		const res = await auth.api.disableTwoFactor({
			body: {},
			headers,
			asResponse: true,
		});
		expect(res.status).toBe(200);
	});
});

describe("two factor password still required for credential accounts", async () => {
	const { auth, signInWithTestUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [twoFactor({ allowPasswordless: true })],
	});

	const { headers } = await signInWithTestUser();

	it("rejects enabling without password for credential users", async () => {
		const res = await auth.api.enableTwoFactor({
			body: {},
			headers,
			asResponse: true,
		});
		expect(res.status).toBe(400);
	});
});

describe("two-factor session rotation", () => {
	it.for([
		{
			name: "enabling OTP",
			path: "/two-factor/enable",
			body: { method: "otp" },
		},
		{
			name: "enabling TOTP with verification skipped",
			path: "/two-factor/enable",
			body: {},
		},
		{
			name: "disabling",
			path: "/two-factor/disable",
			body: {},
		},
	])(
		"$name keeps the session creation time for an account without a password",
		async ({ path, body }) => {
			const { auth, client, db, cookieSetter } = await getTestInstance(
				{
					secret: DEFAULT_SECRET,
					plugins: [
						anonymous(),
						twoFactor({
							allowPasswordless: true,
							skipVerificationOnEnable: true,
							otpOptions: {
								async sendOTP() {},
							},
						}),
					],
				},
				{ disableTestUser: true },
			);
			const headers = new Headers();
			await client.$fetch("/sign-in/anonymous", {
				method: "POST",
				onSuccess: cookieSetter(headers),
			});
			const source = await auth.api.getSession({ headers });
			const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
			await db.update({
				model: "session",
				where: [{ field: "id", value: source!.session.id }],
				update: { createdAt },
			});

			const res = await client.$fetch(path, {
				method: "POST",
				body,
				headers,
				onSuccess: cookieSetter(headers),
			});
			expect(res.error).toBeNull();

			const rotated = await auth.api.getSession({ headers });
			expect(rotated?.session.token).not.toBe(source!.session.token);
			expect(rotated?.session.createdAt).toEqual(createdAt);
			const listed = await client.listSessions({ fetchOptions: { headers } });
			expect(listed.error).toMatchObject({
				status: 403,
				code: "SESSION_NOT_FRESH",
			});
		},
	);

	it("keeps the session creation time when TOTP enrollment completes", async () => {
		const { auth, client, db, cookieSetter } = await getTestInstance(
			{
				secret: DEFAULT_SECRET,
				plugins: [anonymous(), twoFactor({ allowPasswordless: true })],
			},
			{ disableTestUser: true },
		);
		const headers = new Headers();
		await client.$fetch("/sign-in/anonymous", {
			method: "POST",
			onSuccess: cookieSetter(headers),
		});
		const source = await auth.api.getSession({ headers });
		const enrollment = await client.$fetch("/two-factor/enable", {
			method: "POST",
			body: {},
			headers,
		});
		expect(enrollment.error).toBeNull();
		const twoFactorRecord = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: source!.user.id }],
		});
		const secret = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: twoFactorRecord!.secret,
		});
		const code = await createOTP(secret).totp();
		const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await db.update({
			model: "session",
			where: [{ field: "id", value: source!.session.id }],
			update: { createdAt },
		});

		const res = await client.$fetch("/two-factor/verify-totp", {
			method: "POST",
			body: { code },
			headers,
			onSuccess: cookieSetter(headers),
		});
		expect(res.error).toBeNull();

		const rotated = await auth.api.getSession({ headers });
		expect(rotated?.user.twoFactorEnabled).toBe(true);
		expect(rotated?.session.token).not.toBe(source!.session.token);
		expect(rotated?.session.createdAt).toEqual(createdAt);
		const listed = await client.listSessions({ fetchOptions: { headers } });
		expect(listed.error).toMatchObject({
			status: 403,
			code: "SESSION_NOT_FRESH",
		});
	});

	it("keeps the session creation time when OTP enrollment completes", async () => {
		const sent: string[] = [];
		const { auth, client, db, cookieSetter } = await getTestInstance(
			{
				secret: DEFAULT_SECRET,
				plugins: [
					anonymous(),
					twoFactor({
						otpOptions: {
							sendOTP({ otp }) {
								sent.push(otp);
							},
						},
					}),
				],
			},
			{ disableTestUser: true },
		);
		const headers = new Headers();
		await client.$fetch("/sign-in/anonymous", {
			method: "POST",
			onSuccess: cookieSetter(headers),
		});
		const source = await auth.api.getSession({ headers });
		const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await db.update({
			model: "session",
			where: [{ field: "id", value: source!.session.id }],
			update: { createdAt },
		});
		const sendRes = await client.$fetch("/two-factor/send-otp", {
			method: "POST",
			body: {},
			headers,
		});
		expect(sendRes.error).toBeNull();

		const res = await client.$fetch("/two-factor/verify-otp", {
			method: "POST",
			body: { code: sent[0] },
			headers,
			onSuccess: cookieSetter(headers),
		});
		expect(res.error).toBeNull();

		const rotated = await auth.api.getSession({ headers });
		expect(rotated?.user.twoFactorEnabled).toBe(true);
		expect(rotated?.session.token).not.toBe(source!.session.token);
		expect(rotated?.session.createdAt).toEqual(createdAt);
		const listed = await client.listSessions({ fetchOptions: { headers } });
		expect(listed.error).toMatchObject({
			status: 403,
			code: "SESSION_NOT_FRESH",
		});
	});

	it("keeps the session creation time when disabling with the password", async () => {
		const { auth, client, db, cookieSetter, testUser, signInWithTestUser } =
			await getTestInstance({
				secret: DEFAULT_SECRET,
				plugins: [twoFactor({ allowPasswordless: true })],
			});
		const { headers } = await signInWithTestUser();
		const source = await auth.api.getSession({ headers });
		const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await db.update({
			model: "session",
			where: [{ field: "id", value: source!.session.id }],
			update: { createdAt },
		});

		const res = await client.$fetch("/two-factor/disable", {
			method: "POST",
			body: { password: testUser.password },
			headers,
			onSuccess: cookieSetter(headers),
		});
		expect(res.error).toBeNull();

		const rotated = await auth.api.getSession({ headers });
		expect(rotated?.session.token).not.toBe(source!.session.token);
		expect(rotated?.session.createdAt).toEqual(createdAt);
		const listed = await client.listSessions({ fetchOptions: { headers } });
		expect(listed.error).toMatchObject({
			status: 403,
			code: "SESSION_NOT_FRESH",
		});
	});

	it("gives the replacement session fresh default field values", async () => {
		const { auth, client, cookieSetter } = await getTestInstance(
			{
				secret: DEFAULT_SECRET,
				session: {
					additionalFields: {
						deviceKey: {
							type: "string",
							unique: true,
							defaultValue: () => crypto.randomUUID(),
						},
					},
				},
				plugins: [anonymous(), twoFactor({ allowPasswordless: true })],
			},
			{ disableTestUser: true },
		);
		const headers = new Headers();
		await client.$fetch("/sign-in/anonymous", {
			method: "POST",
			onSuccess: cookieSetter(headers),
		});
		const source = await auth.api.getSession({ headers });

		const res = await client.$fetch("/two-factor/disable", {
			method: "POST",
			body: {},
			headers,
			onSuccess: cookieSetter(headers),
		});
		expect(res.error).toBeNull();

		const rotated = await auth.api.getSession({ headers });
		expect(rotated?.session.token).not.toBe(source!.session.token);
		expect(rotated?.session.deviceKey).toEqual(expect.any(String));
		expect(rotated?.session.deviceKey).not.toBe(source!.session.deviceKey);
	});

	it("preserves non-defaulted additional fields while regenerating defaulted fields on rotation", async () => {
		const { auth, client, cookieSetter } = await getTestInstance(
			{
				secret: DEFAULT_SECRET,
				session: {
					additionalFields: {
						deviceKey: {
							type: "string",
							unique: true,
							defaultValue: () => crypto.randomUUID(),
						},
						tenantId: {
							type: "string",
							required: false,
						},
					},
				},
				plugins: [anonymous(), twoFactor({ allowPasswordless: true })],
			},
			{ disableTestUser: true },
		);
		const headers = new Headers();
		await client.$fetch("/sign-in/anonymous", {
			method: "POST",
			onSuccess: cookieSetter(headers),
		});
		const source = await auth.api.getSession({ headers });
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateSession(source!.session.token, {
			tenantId: "tenant-alpha",
		});

		const res = await client.$fetch("/two-factor/disable", {
			method: "POST",
			body: {},
			headers,
			onSuccess: cookieSetter(headers),
		});
		expect(res.error).toBeNull();

		const rotated = await auth.api.getSession({ headers });
		expect(rotated?.session.token).not.toBe(source!.session.token);
		expect(rotated?.session.deviceKey).not.toBe(source!.session.deviceKey);
		expect(rotated?.session.tenantId).toBe("tenant-alpha");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8900
 */
describe("checkPassword must not leak credential presence via error codes", async () => {
	const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP() {},
				},
			}),
		],
	});
	const { headers, user } = await signInWithTestUser();

	const enableRes = await auth.api.enableTwoFactor({
		body: { password: testUser.password },
		headers,
	});
	if (enableRes.method !== "totp") throw new Error("expected totp");
	expect(enableRes.totpURI).toBeDefined();

	it("uses INVALID_PASSWORD for wrong password and when credential row is missing", async () => {
		try {
			await auth.api.getTOTPURI({
				headers,
				body: { password: "not-the-real-password" },
			});
			expect.fail("expected rejection");
		} catch (e) {
			expect(e).toBeInstanceOf(APIError);
			if (e instanceof APIError) {
				expect(e.body?.code).toBe(BASE_ERROR_CODES.INVALID_PASSWORD.code);
			}
		}

		const accounts = await db.findMany<{
			id: string;
			providerId: string;
		}>({
			model: "account",
			where: [{ field: "userId", value: user.id }],
		});
		const credential = accounts.find((a) => a.providerId === "credential");
		expect(credential).toBeDefined();
		await db.delete({
			model: "account",
			where: [{ field: "id", value: credential!.id }],
		});

		try {
			await auth.api.getTOTPURI({
				headers,
				body: { password: testUser.password },
			});
			expect.fail("expected rejection");
		} catch (e) {
			expect(e).toBeInstanceOf(APIError);
			if (e instanceof APIError) {
				expect(e.body?.code).toBe(BASE_ERROR_CODES.INVALID_PASSWORD.code);
				expect(e.body?.code).not.toBe(
					BASE_ERROR_CODES.CREDENTIAL_ACCOUNT_NOT_FOUND.code,
				);
			}
		}
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/4101
 */
describe("twoFactorMethods in sign-in response", () => {
	describe("totp enabled in config, otp disabled", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
		});
		const { user } = await signInWithTestUser();

		it("should not redirect when user has not verified totp", async () => {
			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect(signInRes.user).toBeDefined();
			expect((signInRes as any).twoFactorRedirect).toBeUndefined();
		});

		it("should return twoFactorMethods: ['totp'] when user has verified totp", async () => {
			const { headers } = await auth.api
				.signInEmail({
					body: {
						email: testUser.email,
						password: testUser.password,
					},
					asResponse: true,
				})
				.then((res) => ({
					headers: convertSetCookieToCookie(res.headers),
				}));

			await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
				asResponse: true,
			});

			const twoFactorRow = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
			});
			const decrypted = await symmetricDecrypt({
				key: DEFAULT_SECRET,
				data: twoFactorRow!.secret,
			});
			const code = await createOTP(decrypted).totp();
			await auth.api.verifyTOTP({
				body: { code },
				headers,
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect((signInRes as any).twoFactorRedirect).toBe(true);
			expect((signInRes as any).twoFactorMethods).toEqual(["totp"]);
		});
	});

	describe("totp enabled in config, otp enabled", async () => {
		const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: {
						sendOTP() {},
					},
				}),
			],
		});
		const { user } = await signInWithTestUser();

		it("should return twoFactorMethods: ['otp'] when user has 2fa enabled but no totp row", async () => {
			await db.update({
				model: "user",
				where: [{ field: "id", value: user.id }],
				update: { twoFactorEnabled: true },
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect((signInRes as any).twoFactorRedirect).toBe(true);
			expect((signInRes as any).twoFactorMethods).toEqual(["otp"]);
		});

		it("should exclude unverified totp from twoFactorMethods", async () => {
			// Create an unverified TOTP row (abandoned enrollment)
			await db.update({
				model: "user",
				where: [{ field: "id", value: user.id }],
				update: { twoFactorEnabled: false },
			});
			const { headers } = await auth.api
				.signInEmail({
					body: {
						email: testUser.email,
						password: testUser.password,
					},
					asResponse: true,
				})
				.then((res) => ({
					headers: convertSetCookieToCookie(res.headers),
				}));
			await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
				asResponse: true,
			});
			// enableTwoFactor creates verified=false; force twoFactorEnabled
			// back to true to simulate OTP-enrolled user adding TOTP
			await db.update({
				model: "user",
				where: [{ field: "id", value: user.id }],
				update: { twoFactorEnabled: true },
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect((signInRes as any).twoFactorRedirect).toBe(true);
			expect((signInRes as any).twoFactorMethods).toEqual(["otp"]);
		});

		it("should return twoFactorMethods: ['totp', 'otp'] when user has verified totp", async () => {
			// reset twoFactorEnabled so we can sign in normally
			await db.update({
				model: "user",
				where: [{ field: "id", value: user.id }],
				update: { twoFactorEnabled: false },
			});

			const { headers } = await auth.api
				.signInEmail({
					body: {
						email: testUser.email,
						password: testUser.password,
					},
					asResponse: true,
				})
				.then((res) => ({
					headers: convertSetCookieToCookie(res.headers),
				}));

			await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
				asResponse: true,
			});

			const twoFactorRow = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
			});
			const decrypted = await symmetricDecrypt({
				key: DEFAULT_SECRET,
				data: twoFactorRow!.secret,
			});
			const code = await createOTP(decrypted).totp();
			await auth.api.verifyTOTP({
				body: { code },
				headers,
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect((signInRes as any).twoFactorRedirect).toBe(true);
			expect((signInRes as any).twoFactorMethods).toEqual(["totp", "otp"]);
		});
	});

	describe("totp disabled in config, otp enabled", async () => {
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					totpOptions: { disable: true },
					otpOptions: {
						sendOTP() {},
					},
				}),
			],
		});
		await signInWithTestUser();

		it("should return twoFactorMethods: ['otp'] when totp is disabled in config", async () => {
			const { headers } = await auth.api
				.signInEmail({
					body: {
						email: testUser.email,
						password: testUser.password,
					},
					asResponse: true,
				})
				.then((res) => ({
					headers: convertSetCookieToCookie(res.headers),
				}));

			await auth.api.enableTwoFactor({
				body: { password: testUser.password, method: "otp" },
				headers,
				asResponse: true,
			});

			const signInRes = await auth.api.signInEmail({
				body: {
					email: testUser.email,
					password: testUser.password,
				},
			});
			expect((signInRes as any).twoFactorRedirect).toBe(true);
			expect((signInRes as any).twoFactorMethods).toEqual(["otp"]);
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/9205
 *
 * 2FA enforcement is intentionally scoped to credential sign-in paths
 * only. These tests lock that scope in so a future refactor does not
 * accidentally broaden enforcement to non-credential sign-in flows
 * without a dedicated release.
 */
describe("2FA enforcement scope", async () => {
	let magicLinkURL = "";
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [
			twoFactor({
				otpOptions: {
					sendOTP() {},
				},
				skipVerificationOnEnable: true,
			}),
			magicLink({
				sendMagicLink({ url }) {
					magicLinkURL = url;
				},
			}),
		],
	});

	it("should not challenge 2FA on magic-link sign-in", async () => {
		const { headers } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
			asResponse: true,
		});

		await auth.api.signInMagicLink({
			body: { email: testUser.email },
			headers: new Headers(),
		});

		const url = new URL(magicLinkURL);
		const token = url.searchParams.get("token")!;

		const verifyRes = await auth.api.magicLinkVerify({
			query: { token },
			headers: new Headers(),
			asResponse: true,
		});

		const json = await verifyRes.json();
		expect(json.twoFactorRedirect).toBeUndefined();
	});

	it("should not challenge 2FA on authenticated non-sign-in endpoints", async () => {
		const {
			auth: instance,
			signInWithTestUser: signIn,
			testUser: user,
		} = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [
				twoFactor({
					otpOptions: { sendOTP() {} },
					skipVerificationOnEnable: true,
				}),
			],
		});
		let { headers } = await signIn();
		const enableRes = await instance.api.enableTwoFactor({
			body: { password: user.password },
			headers,
			asResponse: true,
		});
		headers = convertSetCookieToCookie(enableRes.headers);

		const session = await instance.api.getSession({ headers });
		expect(session?.user.twoFactorEnabled).toBe(true);

		const updateRes = await instance.api.updateUser({
			body: { name: "updated-name" },
			headers,
			asResponse: true,
		});

		expect(updateRes.ok).toBe(true);
		const json = await updateRes.json();
		expect(json.twoFactorRedirect).toBeUndefined();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/7231
 */
describe("backup codes storage configurations", () => {
	const customEncrypt = async (data: string) =>
		Buffer.from(data).toString("base64") + ":custom";
	const customDecrypt = async (data: string) => {
		const [encoded] = data.split(":custom");
		return Buffer.from(encoded!, "base64").toString("utf-8");
	};

	const modes = [
		{
			name: "plain",
			config: "plain" as const,
			decodeStored: (raw: string) => JSON.parse(raw) as string[],
			verifyFormat: (_raw: string) => {},
		},
		{
			name: "encrypted",
			config: "encrypted" as const,
			decodeStored: async (raw: string) =>
				JSON.parse(
					await symmetricDecrypt({ key: DEFAULT_SECRET, data: raw }),
				) as string[],
			verifyFormat: (raw: string) => {
				expect(() => JSON.parse(raw)).toThrow();
			},
		},
		{
			name: "custom",
			config: { encrypt: customEncrypt, decrypt: customDecrypt },
			decodeStored: async (raw: string) =>
				JSON.parse(await customDecrypt(raw)) as string[],
			verifyFormat: (raw: string) => {
				expect(raw).toContain(":custom");
			},
		},
	];

	for (const mode of modes) {
		it(`should preserve ${mode.name} storage format after backup code verification`, async () => {
			const { client, testUser, sessionSetter, db } = await getTestInstance(
				{
					secret: DEFAULT_SECRET,
					plugins: [
						twoFactor({
							backupCodeOptions: { storeBackupCodes: mode.config },
							skipVerificationOnEnable: true,
						}),
					],
				},
				{ clientOptions: { plugins: [twoFactorClient()] } },
			);

			const headers = new Headers();
			const session = await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				fetchOptions: { onSuccess: sessionSetter(headers) },
			});

			const enableRes = await client.twoFactor.enable({
				password: testUser.password,
				fetchOptions: { headers },
			});

			const enableData = enableRes.data;
			if (!enableData || enableData.method !== "totp") {
				throw new Error("expected totp");
			}
			const initialCodes = enableData.backupCodes;
			expect(initialCodes).toHaveLength(10);

			// Verify initial storage format
			const twoFactorBefore = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: session.data?.user.id as string }],
			});
			mode.verifyFormat(twoFactorBefore!.backupCodes);
			const storedCodes = await mode.decodeStored(twoFactorBefore!.backupCodes);
			expect(storedCodes).toEqual(initialCodes);

			// Use a backup code
			const signInHeaders = new Headers();
			await client.signIn.email({
				email: testUser.email,
				password: testUser.password,
				fetchOptions: {
					onSuccess(context) {
						const parsed = parseSetCookieHeader(
							context.response.headers.get("Set-Cookie") || "",
						);
						signInHeaders.append(
							"cookie",
							`better-auth.two_factor=${parsed.get("better-auth.two_factor")?.value}`,
						);
					},
				},
			});

			const usedCode = initialCodes[0]!;
			await client.twoFactor.verifyBackupCode({
				code: usedCode,
				fetchOptions: { headers: signInHeaders },
			});

			// Verify storage format is preserved and used code is removed
			const twoFactorAfter = await db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: session.data?.user.id as string }],
			});
			mode.verifyFormat(twoFactorAfter!.backupCodes);
			const remainingCodes = await mode.decodeStored(
				twoFactorAfter!.backupCodes,
			);
			expect(remainingCodes).toHaveLength(9);
			expect(remainingCodes).not.toContain(usedCode);
			expect(remainingCodes).toEqual(
				initialCodes.filter((code) => code !== usedCode),
			);
		});
	}
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11323
 */
describe("two-factor password length", async () => {
	const hash = vi.fn(async (password: string) => `hashed:${password}`);
	const verify = vi.fn(
		async ({ hash, password }: { hash: string; password: string }) =>
			hash === `hashed:${password}`,
	);
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		emailAndPassword: {
			enabled: true,
			password: { hash, verify },
		},
		plugins: [twoFactor()],
	});
	const { headers } = await signInWithTestUser();

	it("enable should ignore an overlong optional password for a passwordless user", async () => {
		const { auth: passwordlessAuth } = await getTestInstance(
			{
				secret: DEFAULT_SECRET,
				plugins: [anonymous(), twoFactor({ allowPasswordless: true })],
			},
			{ disableTestUser: true },
		);
		const signInRes = await passwordlessAuth.api.signInAnonymous({
			asResponse: true,
		});

		const res = await passwordlessAuth.api.enableTwoFactor({
			body: { password: "x".repeat(129) },
			headers: convertSetCookieToCookie(signInRes.headers),
			asResponse: true,
		});

		expect(res.status).toBe(200);
	});

	it("enable should reject a password longer than maxPasswordLength before hashing", async () => {
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.enableTwoFactor({
				body: { password: "x".repeat(129) },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});

	it("get-totp-uri should reject a password longer than maxPasswordLength before hashing", async () => {
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.getTOTPURI({
				body: { password: "x".repeat(129) },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12210
 */
describe("trusted device on a custom-gated sign-in path", async () => {
	let emailCode = "";
	let factorCode = "";
	const stepOnEmailOTP = {
		id: "step-on-email-otp",
		hooks: {
			after: [
				{
					matcher: (ctx) => ctx.path === "/sign-in/email-otp",
					handler: createAuthMiddleware(async (ctx) => {
						if (!ctx.context.newSession?.user.twoFactorEnabled) return;
						const step = ctx.context
							.getPlugin("two-factor")!
							.hooks.after.find((hook) =>
								hook.matcher({ ...ctx, path: "/sign-in/email" }),
							)!.handler;
						// `returnHeaders` changes the runtime shape, which the hook type does not model
						const { headers, response } = (await step({
							...ctx,
							returnHeaders: true,
						})) as unknown as {
							headers: Headers;
							response?: { twoFactorRedirect?: boolean };
						};
						headers.forEach((value, key) => {
							if (key.toLowerCase() === "set-cookie") {
								ctx.responseHeaders?.append(key, value);
							} else {
								ctx.responseHeaders?.set(key, value);
							}
						});
						if (response?.twoFactorRedirect) return ctx.json(response);
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
	const { auth } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp }) {
						emailCode = otp;
					},
				}),
				twoFactor({
					allowPasswordless: true,
					otpOptions: {
						async sendOTP({ otp }) {
							factorCode = otp;
						},
					},
				}),
				stepOnEmailOTP,
			],
		},
		{ disableTestUser: true },
	);

	it("skips the second factor and renews trust on a trusted device", async () => {
		const headers = new Headers({ origin: "http://localhost:3000" });
		const email = "trusted-custom-path@example.com";
		async function post(path: string, body: Record<string, unknown>) {
			const response = await auth.handler(
				new Request(`http://localhost:3000/api/auth${path}`, {
					method: "POST",
					headers: new Headers({
						...Object.fromEntries(headers),
						"content-type": "application/json",
					}),
					body: JSON.stringify(body),
				}),
			);
			const data: unknown = await response.json();
			expect(response.status).toBe(200);
			applySetCookies(headers, response.headers.getSetCookie());
			return { data, headers: response.headers };
		}
		async function signIn() {
			await post("/email-otp/send-verification-otp", {
				email,
				type: "sign-in",
			});
			return post("/sign-in/email-otp", { email, otp: emailCode });
		}

		await signIn();
		await post("/two-factor/enable", { method: "otp" });
		const first = await signIn();
		expect(first.data).toMatchObject({ twoFactorRedirect: true });
		await post("/two-factor/send-otp", {});
		await post("/two-factor/verify-otp", {
			code: factorCode,
			trustDevice: true,
		});

		const next = await signIn();
		expect(next.data).not.toMatchObject({ twoFactorRedirect: true });
		expect(next.data).toMatchObject({
			token: expect.any(String),
			user: { email },
		});
		expect(
			parseSetCookieHeader(next.headers.get("set-cookie") ?? "").get(
				"better-auth.trust_device",
			),
		).toMatchObject({ value: expect.any(String) });
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc6238#appendix-B
 */
describe("totpOptions.algorithm", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([
		{
			algorithm: "SHA-1",
			uriAlgorithm: null,
			seed: "12345678901234567890",
			code: "69279037",
		},
		{
			algorithm: "SHA-256",
			uriAlgorithm: "SHA256",
			seed: "12345678901234567890123456789012",
			code: "90698825",
		},
		{
			algorithm: "SHA-512",
			uriAlgorithm: "SHA512",
			seed: "1234567890123456789012345678901234567890123456789012345678901234",
			code: "38618901",
		},
	] as const)(
		"generates, exposes, and verifies the RFC 6238 vector for $algorithm",
		async ({ algorithm, uriAlgorithm, seed, code }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(2_000_000_000 * 1000);
			const { auth, db, signInWithTestUser, testUser } = await getTestInstance({
				secret: DEFAULT_SECRET,
				plugins: [twoFactor({ totpOptions: { algorithm, digits: 8 } })],
			});
			const { headers, user } = await signInWithTestUser();
			const enabled = await auth.api.enableTwoFactor({
				body: { password: testUser.password },
				headers,
			});
			if (enabled.method !== "totp") {
				throw new Error("Expected TOTP enable response");
			}
			expect(new URL(enabled.totpURI).searchParams.get("algorithm")).toBe(
				uriAlgorithm,
			);

			await db.update({
				model: "twoFactor",
				update: {
					secret: await symmetricEncrypt({ key: DEFAULT_SECRET, data: seed }),
				},
				where: [{ field: "userId", value: user.id }],
			});
			const { totpURI } = await auth.api.getTOTPURI({
				body: { password: testUser.password },
				headers,
			});
			expect(new URL(totpURI).searchParams.get("algorithm")).toBe(uriAlgorithm);

			const generated = await auth.api.generateTOTP({
				body: { secret: seed },
			});
			expect(generated.code).toBe(code);

			if (algorithm !== "SHA-1") {
				const sha1Code = await createOTP(seed, { digits: 8 }).totp();
				await expect(
					auth.api.verifyTOTP({ body: { code: sha1Code }, headers }),
				).rejects.toThrow();
			}

			const verified = await auth.api.verifyTOTP({ body: { code }, headers });
			expect(verified.token).toBeDefined();
		},
	);
});

/**
 * @see https://datatracker.ietf.org/doc/html/draft-linuxgemini-otpauth-uri-03
 */
describe("TOTP enrollment with an authenticator that ignores the algorithm", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function enrollWithSeed(
		options: Parameters<typeof twoFactor>[0] = {
			totpOptions: { algorithm: "SHA-256" },
		},
	) {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(2_000_000_000 * 1000);
		const seed = "12345678901234567890123456789012";
		const instance = await getTestInstance({
			secret: DEFAULT_SECRET,
			plugins: [twoFactor(options)],
		});
		const signIn = await instance.signInWithTestUser();
		const { user } = signIn;
		const enabled = await instance.auth.api.enableTwoFactor({
			body: { password: instance.testUser.password },
			headers: signIn.headers,
			asResponse: true,
		});
		// Enabling may replace the session, so use the cookies it set.
		const headers = new Headers(signIn.headers);
		applySetCookies(headers, enabled.headers.getSetCookie());
		await instance.db.update({
			model: "twoFactor",
			update: {
				secret: await symmetricEncrypt({ key: DEFAULT_SECRET, data: seed }),
			},
			where: [{ field: "userId", value: user.id }],
		});
		const readRow = () =>
			instance.db.findOne<TwoFactorTable>({
				model: "twoFactor",
				where: [{ field: "userId", value: user.id }],
			});
		return { ...instance, headers, seed, readRow };
	}

	it("reports a SHA-1 code at enrollment and keeps the step for the right code", async () => {
		const { auth, headers, seed, readRow } = await enrollWithSeed();
		const sha1Code = await createOTP(seed).totp();
		const sha256Code = await createOTP(seed, { hash: "SHA-256" }).totp();
		expect(sha1Code).not.toBe(sha256Code);

		const mismatch = await auth.api
			.verifyTOTP({ body: { code: sha1Code }, headers })
			.catch((error: unknown) => error);
		expect(mismatch).toBeInstanceOf(APIError);
		expect(mismatch).toMatchObject({
			statusCode: 401,
			body: { code: "TOTP_ALGORITHM_MISMATCH" },
		});
		expect((await readRow())?.verified).toBe(false);

		const verified = await auth.api.verifyTOTP({
			body: { code: sha256Code },
			headers,
		});
		expect(verified.token).toBeDefined();
		expect((await readRow())?.verified).toBe(true);
	});

	it("reports a wrong code as invalid", async () => {
		const { auth, headers, seed } = await enrollWithSeed();
		const sha1Code = await createOTP(seed).totp();
		const sha256Code = await createOTP(seed, { hash: "SHA-256" }).totp();
		const wrongCode = ["000000", "111111", "222222"].find(
			(code) => code !== sha1Code && code !== sha256Code,
		)!;

		await expect(
			auth.api.verifyTOTP({ body: { code: wrongCode }, headers }),
		).rejects.toMatchObject({ body: { code: "INVALID_CODE" } });
	});

	it("does not check SHA-1 when SHA-1 is configured", async () => {
		const { auth, headers, seed } = await enrollWithSeed({
			totpOptions: { algorithm: "SHA-1" },
		});
		const sha256Code = await createOTP(seed, { hash: "SHA-256" }).totp();
		expect(sha256Code).not.toBe(await createOTP(seed).totp());

		await expect(
			auth.api.verifyTOTP({ body: { code: sha256Code }, headers }),
		).rejects.toMatchObject({ body: { code: "INVALID_CODE" } });
	});

	it("does not check SHA-1 once TOTP is enrolled", async () => {
		const { auth, headers, seed, readRow } = await enrollWithSeed({
			totpOptions: { algorithm: "SHA-256" },
			skipVerificationOnEnable: true,
		});
		expect((await readRow())?.verified).toBe(true);
		const sha1Code = await createOTP(seed).totp();
		expect(sha1Code).not.toBe(
			await createOTP(seed, { hash: "SHA-256" }).totp(),
		);

		await expect(
			auth.api.verifyTOTP({ body: { code: sha1Code }, headers }),
		).rejects.toMatchObject({ body: { code: "INVALID_CODE" } });
	});
});
