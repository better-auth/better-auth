import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { runWithRequestState } from "@better-auth/core/context";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthClient } from "../../client";
import { getCookieCache } from "../../cookies";
import { parseSetCookieHeader } from "../../cookies/cookie-utils";
import { getTestInstance } from "../../test-utils/test-instance";
import type { User } from "../../types";
import { bearer } from "../bearer";
import { emailOTP } from ".";
import { emailOTPClient } from "./client";
import { splitAtLastColon, toOTPIdentifier } from "./utils";

describe("email-otp", async () => {
	const otpFn = vi.fn();
	const generateOTPFn = vi.fn(() => "123456");
	const afterEmailVerification = vi.fn();
	let otp = "";
	const { client, testUser, auth } = await getTestInstance(
		{
			plugins: [
				bearer(),
				emailOTP({
					generateOTP: generateOTPFn,
					async sendVerificationOTP({ email, otp: _otp, type }) {
						otp = _otp;
						otpFn(email, _otp, type);
					},
					sendVerificationOnSignUp: true,
				}),
			],
			emailVerification: {
				autoSignInAfterVerification: true,
				afterEmailVerification,
			},
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should verify email with otp", async () => {
		const res = await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		expect(res.data?.success).toBe(true);
		expect(otp.length).toBe(6);
		expect(otpFn).toHaveBeenCalledWith(
			testUser.email,
			otp,
			"email-verification",
		);
		const verifiedUser = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp,
		});
		expect(verifiedUser.data?.status).toBe(true);
	});

	it("should sign-in with otp", async () => {
		const res = await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "sign-in",
		});
		expect(res.data?.success).toBe(true);
		expect(otp.length).toBe(6);
		expect(otpFn).toHaveBeenCalledWith(testUser.email, otp, "sign-in");
		const verifiedUser = await client.signIn.emailOtp(
			{
				email: testUser.email,
				otp,
			},
			{
				onSuccess: (ctx) => {
					const header = ctx.response.headers.get("set-cookie");
					expect(header).toContain("better-auth.session_token");
				},
			},
		);
		expect(verifiedUser.data?.token).toBeDefined();
	});

	it("should clear an unverified account's password when sign-in adopts it", async () => {
		// An account created with a password but never email-verified must not keep
		// that password once a sign-in OTP proves control of the mailbox.
		const email = "otp-unverified-pw-user@email.com";
		const existingPassword = "existing-password-123";
		let signInOtp = "";

		const { client: scopedClient, auth: scopedAuth } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
					requireEmailVerification: true,
				},
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: _otp }) {
							signInOtp = _otp;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);

		const internalAdapter = (await scopedAuth.$context).internalAdapter;

		const created = await scopedAuth.api.signUpEmail({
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
			scopedAuth.api.signInEmail({
				body: { email, password: existingPassword },
			}),
		).rejects.toThrow();

		await scopedClient.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const signedIn = await scopedClient.signIn.emailOtp({
			email,
			otp: signInOtp,
		});
		expect(signedIn.data?.token).toBeDefined();
		const verifiedRow = await internalAdapter.findUserByEmail(email);
		expect(verifiedRow?.user.emailVerified).toBe(true);

		// Pre-proof account links are gone, so the password no longer works and
		// an OAuth link cannot survive the email-owner proof.
		const accounts = await internalAdapter.findAccounts(userId);
		expect(accounts).toHaveLength(0);
		await expect(
			scopedAuth.api.signInEmail({
				body: { email, password: existingPassword },
			}),
		).rejects.toThrow();
	});

	it("should sign-up with otp", async () => {
		const testUser2 = {
			email: "test-email@domain.com",
		};
		await client.emailOtp.sendVerificationOtp({
			email: testUser2.email,
			type: "sign-in",
		});
		const newUser = await client.signIn.emailOtp(
			{
				email: testUser2.email,
				otp,
			},
			{
				onSuccess: (ctx) => {
					const header = ctx.response.headers.get("set-cookie");
					expect(header).toContain("better-auth.session_token");
				},
			},
		);
		expect(newUser.data?.token).toBeDefined();
	});

	it("should reject sign-up with otp when validateUserInfo returns error", async () => {
		let blockedOtp = "";
		const { client } = await getTestInstance(
			{
				user: {
					validateUserInfo({ user, source }) {
						expect(source.method).toBe("email-otp");
						if ((user.email as string).endsWith("@blocked.com")) {
							return {
								error: "email_otp_blocked",
								errorDescription: "OTP sign-up is not allowed",
							};
						}
					},
				},
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: _otp }) {
							blockedOtp = _otp;
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		await client.emailOtp.sendVerificationOtp({
			email: "new@blocked.com",
			type: "sign-in",
		});
		const res = await client.signIn.emailOtp({
			email: "new@blocked.com",
			otp: blockedOtp,
		});

		expect(res.error?.code).toBe("email_otp_blocked");
		expect(res.error?.message).toBe("OTP sign-up is not allowed");
	});

	it("should sign-up with otp and set name and image", async () => {
		const testUser3 = {
			email: "test-email-with-name@domain.com",
		};
		await client.emailOtp.sendVerificationOtp({
			email: testUser3.email,
			type: "sign-in",
		});
		const newUser = await client.signIn.emailOtp({
			email: testUser3.email,
			otp,
			name: "Test User",
			image: "https://example.com/avatar.png",
		});
		expect(newUser.data?.token).toBeDefined();
		expect(newUser.data?.user.name).toBe("Test User");
		expect(newUser.data?.user.image).toBe("https://example.com/avatar.png");
	});

	it("should sign-up with uppercase email", async () => {
		const testUser2 = {
			email: "TEST-EMAIL@DOMAIN.COM",
		};
		await client.emailOtp.sendVerificationOtp({
			email: testUser2.email,
			type: "sign-in",
		});

		const verifiedUser = await client.signIn.emailOtp({
			email: testUser2.email,
			otp,
		});
		expect(verifiedUser.data?.token).toBeDefined();
	});

	it("should sign-up with varying case email", async () => {
		const testUser2 = {
			email: "test-email@domain.com",
		};
		await client.emailOtp.sendVerificationOtp({
			email: testUser2.email,
			type: "sign-in",
		});

		const verifiedUser = await client.signIn.emailOtp({
			email: testUser2.email.toUpperCase(),
			otp,
		});
		expect(verifiedUser.data?.token).toBeDefined();
	});

	it("should send verification otp on sign-up", async () => {
		const testUser2 = {
			email: "test8@email.com",
			password: "password",
			name: "test",
		};
		generateOTPFn.mockClear();
		await client.signUp.email(testUser2);
		expect(generateOTPFn).toHaveBeenCalledWith(
			{
				email: testUser2.email,
				type: "email-verification",
			},
			expect.anything(),
		);
		expect(otpFn).toHaveBeenCalledWith(
			testUser2.email,
			otp,
			"email-verification",
		);
	});

	it("should reset password using new emailOtp.requestPasswordReset endpoint", async () => {
		await client.emailOtp.requestPasswordReset({
			email: testUser.email,
		});
		await client.emailOtp.resetPassword({
			email: testUser.email,
			otp,
			password: "changed-password",
		});

		const { data } = await client.signIn.email({
			email: testUser.email,
			password: "changed-password",
		});
		expect(data?.user).toBeDefined();
	});

	it.for([
		{
			invalidPassword: "short",
			validationError: "PASSWORD_TOO_SHORT",
		},
		{
			invalidPassword: "a".repeat(129),
			validationError: "PASSWORD_TOO_LONG",
		},
	])("should preserve OTP after $validationError", async (testCase) => {
		await client.emailOtp.requestPasswordReset({
			email: testUser.email,
		});
		const passwordResetOtp = otp;

		const invalidReset = await client.emailOtp.resetPassword({
			email: testUser.email,
			otp: passwordResetOtp,
			password: testCase.invalidPassword,
		});
		expect(invalidReset.error?.code).toBe(testCase.validationError);

		const validReset = await client.emailOtp.resetPassword({
			email: testUser.email,
			otp: passwordResetOtp,
			password: "valid-password",
		});
		expect(validReset.data?.success).toBe(true);
	});

	it("should reset password using deprecated forgetPassword endpoint (backward compatibility)", async () => {
		await client.forgetPassword.emailOtp({
			email: testUser.email,
		});
		await client.emailOtp.resetPassword({
			email: testUser.email,
			otp,
			password: "changed-password-2",
		});

		const { data } = await client.signIn.email({
			email: testUser.email,
			password: "changed-password-2",
		});
		expect(data?.user).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11597
	 */
	it("keeps the old password and sessions when session revocation fails", async () => {
		const { auth, client, testUser, signInWithTestUser } =
			await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								otp = _otp;
							},
						}),
					],
					emailAndPassword: {
						enabled: true,
						revokeSessionsOnPasswordReset: true,
					},
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);
		const { headers } = await signInWithTestUser();
		const ctx = await auth.$context;
		vi.spyOn(ctx.internalAdapter, "deleteUserSessions").mockRejectedValue(
			new Error("session store unavailable"),
		);

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "forget-password",
		});
		const reset = await client.emailOtp.resetPassword({
			email: testUser.email,
			otp,
			password: "new-password",
		});

		expect(reset.error?.status).toBe(500);
		const withNewPassword = await client.signIn.email({
			email: testUser.email,
			password: "new-password",
		});
		expect(withNewPassword.error?.status).toBe(401);
		expect(await auth.api.getSession({ headers })).not.toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11974
	 */
	describe("when a step after the password write fails", () => {
		async function setup(onPasswordReset?: () => Promise<void>) {
			const instance = await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								otp = _otp;
							},
						}),
					],
					emailAndPassword: { enabled: true, onPasswordReset },
				},
				{ clientOptions: { plugins: [emailOTPClient()] } },
			);
			const ctx = await instance.auth.$context;
			const findUser = () =>
				ctx.internalAdapter.findUserByEmail(instance.testUser.email);
			expect((await findUser())?.user.emailVerified).toBe(false);
			await instance.client.emailOtp.sendVerificationOtp({
				email: instance.testUser.email,
				type: "forget-password",
			});
			const resetWith = (password: string) =>
				instance.client.emailOtp.resetPassword({
					email: instance.testUser.email,
					otp,
					password,
				});
			const signInWith = (password: string) =>
				instance.client.signIn.email({
					email: instance.testUser.email,
					password,
				});
			const oldPassword = instance.testUser.password;
			return { ctx, findUser, resetWith, signInWith, oldPassword };
		}

		it("still marks the email verified when onPasswordReset throws", async () => {
			const onPasswordReset = vi.fn(async () => {
				throw new Error("hook failed");
			});
			const { findUser, resetWith, signInWith } = await setup(onPasswordReset);

			expect((await resetWith("new-password")).error?.status).toBe(500);
			expect(onPasswordReset).toHaveBeenCalledWith(
				{ user: expect.objectContaining({ emailVerified: true }) },
				expect.anything(),
			);
			expect((await findUser())?.user.emailVerified).toBe(true);
			expect((await signInWith("new-password")).data).not.toBeNull();
		});

		it("keeps the old password and the OTP when marking the email verified fails", async () => {
			const { ctx, findUser, resetWith, signInWith, oldPassword } =
				await setup();
			vi.spyOn(ctx.internalAdapter, "updateUser").mockRejectedValueOnce(
				new Error("database unavailable"),
			);

			expect((await resetWith("new-password")).error?.status).toBe(500);
			expect((await signInWith("new-password")).error?.status).toBe(401);
			expect((await signInWith(oldPassword)).data).not.toBeNull();
			expect((await resetWith("new-password")).data?.success).toBe(true);
			expect((await findUser())?.user.emailVerified).toBe(true);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10632
	 */
	it("leaves the OTP usable when the new password is rejected", async () => {
		const { auth, client, testUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: _otp }) {
							otp = _otp;
						},
					}),
				],
			},
			{ clientOptions: { plugins: [emailOTPClient()] } },
		);
		const ctx = await auth.$context;
		vi.spyOn(ctx.password, "hash").mockRejectedValueOnce(
			new Error("password rejected"),
		);
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "forget-password",
		});
		const resetWith = (password: string) =>
			client.emailOtp.resetPassword({ email: testUser.email, otp, password });

		expect((await resetWith("pwned-password")).error).not.toBeNull();
		expect((await resetWith("safe-password")).data?.success).toBe(true);
		const signIn = await client.signIn.email({
			email: testUser.email,
			password: "safe-password",
		});
		expect(signIn.data).not.toBeNull();
	});

	it("should call onPasswordReset callback when resetting password", async () => {
		const onPasswordResetMock = vi.fn();
		const { client, testUser } = await getTestInstance(
			{
				plugins: [
					bearer(),
					emailOTP({
						async sendVerificationOTP({ email, otp: _otp, type }) {
							otp = _otp;
							otpFn(email, _otp, type);
						},
						sendVerificationOnSignUp: true,
					}),
				],
				emailAndPassword: {
					enabled: true,
					onPasswordReset: onPasswordResetMock,
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "forget-password",
		});

		await client.emailOtp.resetPassword({
			email: testUser.email,
			otp,
			password: "new-password",
		});

		expect(onPasswordResetMock).toHaveBeenCalledWith(
			{ user: expect.objectContaining({ email: testUser.email }) },
			expect.any(Object),
		);
	});

	it("should reset password and create credential account", async () => {
		const testUser2 = {
			email: "test-email@domain.com",
		};
		await client.emailOtp.sendVerificationOtp({
			email: testUser2.email,
			type: "sign-in",
		});
		await client.signIn.emailOtp(
			{
				email: testUser2.email,
				otp,
			},
			{
				onSuccess: (ctx) => {
					const header = ctx.response.headers.get("set-cookie");
					expect(header).toContain("better-auth.session_token");
				},
			},
		);
		await client.emailOtp.sendVerificationOtp({
			email: testUser2.email,
			type: "forget-password",
		});
		await client.emailOtp.resetPassword({
			email: testUser2.email,
			otp,
			password: "password",
		});
		const res = await client.signIn.email({
			email: testUser2.email,
			password: "password",
		});
		expect(res.data?.token).toBeDefined();
		const userId = res.data!.user.id;
		await expect(
			(await auth.$context).internalAdapter.findCredentialAccount(userId),
		).resolves.toMatchObject({
			userId,
			providerId: "credential",
			accountId: userId,
		});
	});

	it("should fail on invalid email", async () => {
		const res = await client.emailOtp.sendVerificationOtp({
			email: "invalid-email",
			type: "email-verification",
		});
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("INVALID_EMAIL");
	});

	it("should reject change-email type", async () => {
		const res = await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "change-email",
		});
		expect(res.error?.status).toBe(400);
		expect(res.error?.message).toBe("Invalid OTP type");
	});

	it("should fail on expired otp", async () => {
		const email = "expired-otp@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "expired-otp" },
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(1000 * 60 * 6);
		const res = await client.emailOtp.verifyEmail({
			email,
			otp,
		});
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("OTP_EXPIRED");
	});

	it("should not fail on time elapsed", async () => {
		const email = "elapsed-otp@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "elapsed-otp" },
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(1000 * 60 * 4);
		const res = await client.emailOtp.verifyEmail({
			email,
			otp,
		});
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${res.data?.token}`,
				},
			},
		});
		expect(res.data?.status).toBe(true);
		expect(session.data?.user.emailVerified).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11398
	 */
	it("should not sign in a verified account with a leftover verification code", async () => {
		const email = "leftover-otp@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "leftover-otp" },
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		const leftoverOtp = otp;

		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const signedIn = await client.signIn.emailOtp({ email, otp });
		expect(signedIn.data?.user.emailVerified).toBe(true);

		const { internalAdapter } = await auth.$context;
		const userId = signedIn.data!.user.id;
		const sessions = await internalAdapter.listSessions(userId);
		afterEmailVerification.mockClear();

		const res = await client.emailOtp.verifyEmail({ email, otp: leftoverOtp });

		expect(res.data).toMatchObject({ status: true, token: null });
		expect(await internalAdapter.listSessions(userId)).toHaveLength(
			sessions.length,
		);
		expect(afterEmailVerification).not.toHaveBeenCalled();
	});

	it("should create verification otp on server", async () => {
		otp = await auth.api.createVerificationOTP({
			body: {
				type: "sign-in",
				email: "test@email.com",
			},
		});
		otp = await auth.api.createVerificationOTP({
			body: {
				type: "sign-in",
				email: "test@email.com",
			},
		});
		expect(otp.length).toBe(6);
	});

	it("should get verification otp on server", async () => {
		await auth.api.getVerificationOTP({
			query: {
				email: "test@email.com",
				type: "sign-in",
			},
		});
	});

	it("should work with custom options", async () => {
		const { client, testUser } = await getTestInstance(
			{
				plugins: [
					bearer(),
					emailOTP({
						async sendVerificationOTP({ email, otp: _otp, type }) {
							otp = _otp;
							otpFn(email, _otp, type);
						},
						sendVerificationOnSignUp: true,
						expiresIn: 10,
						otpLength: 8,
					}),
				],
				emailVerification: {
					autoSignInAfterVerification: true,
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		await client.emailOtp.sendVerificationOtp({
			type: "email-verification",
			email: testUser.email,
		});
		expect(otp.length).toBe(8);
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(11 * 1000);
		const verifyRes = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp,
		});
		expect(verifyRes.error?.code).toBe("OTP_EXPIRED");
	});
});

/**
 * Password reset must require the stored address even when the database
 * compares email addresses without accents.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc6532#section-3.1
 */
describe("email-otp password reset on an accent-insensitive database", () => {
	const email = "user@example.com";
	const lookalikeEmail = "user@exámple.com";

	async function setup() {
		const fold = (value: string) =>
			value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
		const db: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
		};
		const sent: { email: string; otp: string }[] = [];

		const { auth, client } = await getTestInstance(
			{
				database: (options) => {
					const base = memoryAdapter(db)(options);
					// A miss on an exact `email` match is retried accent- and
					// case-insensitively, as the database's collation would.
					const findOne: typeof base.findOne = async <T>(
						query: Parameters<typeof base.findOne>[0],
					): Promise<T | null> => {
						const found = await base.findOne<T>(query);
						if (found || query.model !== "user") return found;
						const emailWhere = query.where?.find(
							(where) =>
								where.field === "email" && (where.operator ?? "eq") === "eq",
						);
						if (typeof emailWhere?.value !== "string") return found;
						const requested = fold(emailWhere.value);
						const row = (db.user ?? []).find(
							(user) =>
								typeof user.email === "string" &&
								fold(user.email) === requested,
						);
						return (row ?? null) as T | null;
					};
					return { ...base, findOne };
				},
				emailAndPassword: { enabled: true },
				plugins: [
					emailOTP({
						async sendVerificationOTP({ email, otp }) {
							sent.push({ email, otp });
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		const { internalAdapter } = await auth.$context;
		const registration = await client.signUp.email({
			email,
			password: "original-password",
			name: "User",
		});

		return {
			auth,
			client,
			internalAdapter,
			sent,
			userId: registration.data!.user.id,
		};
	}

	it("does not reset another account's password through a look-alike address", async () => {
		const { auth, client, internalAdapter, sent, userId } = await setup();

		// Confirm that the adapter applies the simulated collation.
		const collated = await (await auth.$context).adapter.findOne<User>({
			model: "user",
			where: [{ field: "email", value: lookalikeEmail }],
		});
		expect(collated?.id).toBe(userId);

		sent.length = 0;
		const request = await client.emailOtp.requestPasswordReset({
			email: lookalikeEmail,
		});
		expect(request.data).toBeNull();
		expect(sent).toEqual([]);

		await client.emailOtp.sendVerificationOtp({
			email,
			type: "forget-password",
		});
		const otp = sent.at(-1)!.otp;
		expect(sent.at(-1)!.email).toBe(email);
		const reset = await client.emailOtp.resetPassword({
			email: lookalikeEmail,
			otp,
			password: "replacement-password",
		});
		expect(reset.data).toBeNull();

		const withRejectedPassword = await client.signIn.email({
			email,
			password: "replacement-password",
		});
		expect(withRejectedPassword.error?.status).toBe(401);
		const withOwnPassword = await client.signIn.email({
			email,
			password: "original-password",
		});
		expect(withOwnPassword.data?.user.id).toBe(userId);
		await expect(
			internalAdapter.findUserByEmail(lookalikeEmail),
		).resolves.toBeNull();
	});

	it("still resets the password for the address itself, regardless of case", async () => {
		const { client, sent } = await setup();
		await client.emailOtp.sendVerificationOtp({
			email: "User@Example.com",
			type: "forget-password",
		});
		expect(sent.at(-1)!.email).toBe(email);
		const reset = await client.emailOtp.resetPassword({
			email: "User@Example.com",
			otp: sent.at(-1)!.otp,
			password: "rotated-password",
		});
		expect(reset.data?.success).toBe(true);
		const signedIn = await client.signIn.email({
			email,
			password: "rotated-password",
		});
		expect(signedIn.data?.user.email).toBe(email);
	});

	it("resolves the stored address written in another normalization form", async () => {
		const { auth, internalAdapter } = await setup();
		const stored = "accent@exámple.com".normalize("NFC");
		const { adapter } = await auth.$context;
		const user = await adapter.create<User>({
			model: "user",
			data: {
				email: stored,
				name: "Accent",
				emailVerified: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		await expect(
			internalAdapter.findUserByEmail(stored.normalize("NFD")),
		).resolves.toMatchObject({ user: { id: user.id } });
	});
});

describe("change email", async () => {
	const otpFn = vi.fn();
	let otp = "";
	const { client, testUser, runWithUser } = await getTestInstance(
		{
			plugins: [
				bearer(),
				emailOTP({
					async sendVerificationOTP({ email, otp: _otp, type }) {
						otp = _otp;
						otpFn(email, _otp, type);
					},
					sendVerificationOnSignUp: true,
					changeEmail: { enabled: true },
				}),
			],
			emailVerification: {
				autoSignInAfterVerification: true,
			},
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("request", () => {
		it("should send otp for change email request", async () => {
			const newEmail = "new-email@test.com";
			otpFn.mockClear();
			await runWithUser(testUser.email, testUser.password, async () => {
				const res = await client.emailOtp.requestEmailChange({
					newEmail,
				});
				expect(res.data?.success).toBe(true);
				expect(res.error).toBeFalsy();
			});
			expect(otpFn).toHaveBeenCalledWith(
				newEmail,
				expect.any(String),
				"change-email",
			);
		});

		it("should not send otp for change email request if session does not exist", async () => {
			const res = await client.emailOtp.requestEmailChange({
				newEmail: "new-email@test.com",
			});
			expect(res.error?.status).toBe(401);
			expect(res.error?.code).toBe("UNAUTHORIZED");
		});

		it("should not send otp for change email request if session is invalid", async () => {
			const res = await client.emailOtp.requestEmailChange({
				newEmail: "new-email@test.com",
				fetchOptions: {
					headers: new Headers({
						Authorization: "Bearer invalid-session-token",
					}),
				},
			});
			expect(res.error?.status).toBe(401);
			expect(res.error?.code).toBe("UNAUTHORIZED");
		});

		it("should not send otp for change email request when change email with OTP is disabled", async () => {
			const {
				client: disabledClient,
				testUser: disabledTestUser,
				runWithUser: disabledRunWithUser,
			} = await getTestInstance(
				{
					plugins: [
						bearer(),
						emailOTP({
							async sendVerificationOTP() {},
							sendVerificationOnSignUp: true,
							changeEmail: { enabled: false },
						}),
					],
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

			let res: Awaited<
				ReturnType<typeof disabledClient.emailOtp.requestEmailChange>
			>;
			await disabledRunWithUser(
				disabledTestUser.email,
				disabledTestUser.password,
				async () => {
					res = await disabledClient.emailOtp.requestEmailChange({
						newEmail: "new@test.com",
					});
				},
			);
			expect(res!.error?.status).toBe(400);
			expect(res!.error?.message).toBe("Change email with OTP is disabled");
		});

		it("should not send otp for change email request if email is same as old email", async () => {
			let res: Awaited<ReturnType<typeof client.emailOtp.requestEmailChange>>;
			await runWithUser(testUser.email, testUser.password, async () => {
				res = await client.emailOtp.requestEmailChange({
					newEmail: testUser.email,
				});
			});
			expect(res!.error?.status).toBe(400);
			expect(res!.error?.message).toContain("Email is the same");
		});

		it("should not send otp for change email request if email is already used by another account", async () => {
			const otherUser = {
				email: "other-user@test.com",
				password: "password123",
				name: "Other User",
			};
			await client.signUp.email(otherUser);

			otpFn.mockClear();
			await runWithUser(testUser.email, testUser.password, async () => {
				const res = await client.emailOtp.requestEmailChange({
					newEmail: otherUser.email,
				});
				expect(res.data?.success).toBe(true);
			});
			expect(otpFn).not.toHaveBeenCalledWith(
				otherUser.email,
				expect.any(String),
				"change-email",
			);
		});

		describe("when verifyCurrentEmail is enabled", async () => {
			const verifyCurrentOtpFn = vi.fn();
			let currentEmailOtp = "";
			const {
				client: vcClient,
				testUser: vcTestUser,
				runWithUser: vcRunWithUser,
			} = await getTestInstance(
				{
					plugins: [
						bearer(),
						emailOTP({
							async sendVerificationOTP({ email, otp: _otp, type }) {
								currentEmailOtp = _otp;
								verifyCurrentOtpFn(email, _otp, type);
							},
							sendVerificationOnSignUp: true,
							changeEmail: { enabled: true, verifyCurrentEmail: true },
						}),
					],
					emailVerification: {
						autoSignInAfterVerification: true,
					},
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

			it("should require otp when requesting email change", async () => {
				let res: Awaited<
					ReturnType<typeof vcClient.emailOtp.requestEmailChange>
				>;
				await vcRunWithUser(vcTestUser.email, vcTestUser.password, async () => {
					res = await vcClient.emailOtp.requestEmailChange({
						newEmail: "new@test.com",
					});
				});
				expect(res!.error?.status).toBe(400);
				expect(res!.error?.message).toBe(
					"OTP is required to verify current email",
				);
			});

			it("should reject invalid current email otp when requesting email change", async () => {
				let res: Awaited<
					ReturnType<typeof vcClient.emailOtp.requestEmailChange>
				>;
				await vcRunWithUser(vcTestUser.email, vcTestUser.password, async () => {
					res = await vcClient.emailOtp.requestEmailChange({
						newEmail: "new@test.com",
						otp: "000000",
					});
				});
				expect(res!.error?.status).toBe(400);
				expect(res!.error?.code).toBe("INVALID_OTP");
			});

			it("should reject when no email-verification OTP was requested for current email", async () => {
				let res: Awaited<
					ReturnType<typeof vcClient.emailOtp.requestEmailChange>
				>;
				await vcRunWithUser(vcTestUser.email, vcTestUser.password, async () => {
					res = await vcClient.emailOtp.requestEmailChange({
						newEmail: "new@test.com",
						otp: "123456",
					});
				});
				expect(res!.error?.status).toBe(400);
				expect(res!.error?.code).toBe("INVALID_OTP");
			});

			it("should reject expired current email OTP when requesting email change", async () => {
				const {
					client: expClient,
					testUser: expTestUser,
					runWithUser: expRunWithUser,
				} = await getTestInstance(
					{
						plugins: [
							bearer(),
							emailOTP({
								async sendVerificationOTP({ otp: _otp, type }) {
									if (type === "email-verification") {
										currentEmailOtp = _otp;
									}
								},
								sendVerificationOnSignUp: true,
								changeEmail: { enabled: true, verifyCurrentEmail: true },
								expiresIn: 60,
							}),
						],
						emailVerification: {
							autoSignInAfterVerification: true,
						},
					},
					{
						clientOptions: {
							plugins: [emailOTPClient()],
						},
					},
				);

				await expRunWithUser(
					expTestUser.email,
					expTestUser.password,
					async () => {
						await expClient.emailOtp.sendVerificationOtp({
							email: expTestUser.email,
							type: "email-verification",
						});
					},
				);
				vi.useFakeTimers();
				await vi.advanceTimersByTimeAsync(61 * 1000);

				let res: Awaited<
					ReturnType<typeof expClient.emailOtp.requestEmailChange>
				>;
				await expRunWithUser(
					expTestUser.email,
					expTestUser.password,
					async () => {
						res = await expClient.emailOtp.requestEmailChange({
							newEmail: "new@test.com",
							otp: currentEmailOtp,
						});
					},
				);
				expect(res!.error?.status).toBe(400);
				expect(res!.error?.code).toBe("OTP_EXPIRED");
			});

			it("should send change-email OTP when valid current email OTP is provided", async () => {
				const newEmail = "verified-change@test.com";
				verifyCurrentOtpFn.mockClear();
				await vcRunWithUser(vcTestUser.email, vcTestUser.password, async () => {
					await vcClient.emailOtp.sendVerificationOtp({
						email: vcTestUser.email,
						type: "email-verification",
					});
				});

				expect(currentEmailOtp).toBeTruthy();
				await vcRunWithUser(vcTestUser.email, vcTestUser.password, async () => {
					const res = await vcClient.emailOtp.requestEmailChange({
						newEmail,
						otp: currentEmailOtp,
					});
					expect(res.data?.success).toBe(true);
					expect(res.error).toBeFalsy();
				});
				expect(verifyCurrentOtpFn).toHaveBeenCalledWith(
					newEmail,
					expect.any(String),
					"change-email",
				);
			});
		});
	});

	describe("change", () => {
		it("should change email with otp", async () => {
			const userToChange = {
				email: "user-to-change@test.com",
				password: "password123",
				name: "User To Change",
			};
			await client.signUp.email(userToChange);

			const newEmail = "changed-email@test.com";
			await runWithUser(userToChange.email, userToChange.password, async () => {
				const requestRes = await client.emailOtp.requestEmailChange({
					newEmail,
				});
				expect(requestRes.data?.success).toBe(true);
			});
			expect(otpFn).toHaveBeenCalledWith(
				newEmail,
				expect.any(String),
				"change-email",
			);

			let sessionEmail: string | undefined;
			await runWithUser(userToChange.email, userToChange.password, async () => {
				const changeRes = await client.emailOtp.changeEmail({
					newEmail,
					otp,
				});
				expect(changeRes.data?.success).toBe(true);
				expect(changeRes.error).toBeFalsy();
				const session = await client.getSession();
				sessionEmail = session.data?.user.email;
			});
			expect(sessionEmail).toBe(newEmail);
		});

		it("should not change email if session does not exist", async () => {
			const res = await client.emailOtp.changeEmail({
				newEmail: "other@test.com",
				otp: "123456",
			});
			expect(res.error?.status).toBe(401);
			expect(res.error?.code).toBe("UNAUTHORIZED");
		});

		it("should not change email if session is invalid", async () => {
			const res = await client.emailOtp.changeEmail({
				newEmail: "other@test.com",
				otp: "123456",
				fetchOptions: {
					headers: new Headers({
						Authorization: "Bearer invalid-session-token",
					}),
				},
			});
			expect(res.error?.status).toBe(401);
			expect(res.error?.code).toBe("UNAUTHORIZED");
		});

		it("should not change email if session contains different email from otp request email", async () => {
			const newEmail = "target-email@test.com";
			await runWithUser(testUser.email, testUser.password, async () => {
				const requestRes = await client.emailOtp.requestEmailChange({
					newEmail,
				});
				expect(requestRes.data?.success).toBe(true);
			});

			const otherUser = {
				email: "other-account@test.com",
				password: "password123",
				name: "Other Account",
			};
			await client.signUp.email(otherUser);

			let changeRes: Awaited<ReturnType<typeof client.emailOtp.changeEmail>>;
			await runWithUser(otherUser.email, otherUser.password, async () => {
				changeRes = await client.emailOtp.changeEmail({
					newEmail,
					otp,
				});
			});
			expect(changeRes!.error?.status).toBe(400);
			expect(changeRes!.error?.code).toBe("INVALID_OTP");
		});

		it("should not change email if new email is different from otp request email", async () => {
			const requestedNewEmail = "requested@test.com";
			const wrongNewEmail = "wrong@test.com";
			await runWithUser(testUser.email, testUser.password, async () => {
				const requestRes = await client.emailOtp.requestEmailChange({
					newEmail: requestedNewEmail,
				});
				expect(requestRes.data?.success).toBe(true);
			});

			let changeRes: Awaited<ReturnType<typeof client.emailOtp.changeEmail>>;
			await runWithUser(testUser.email, testUser.password, async () => {
				changeRes = await client.emailOtp.changeEmail({
					newEmail: wrongNewEmail,
					otp,
				});
			});
			expect(changeRes!.error?.status).toBe(400);
			expect(changeRes!.error?.code).toBe("INVALID_OTP");
		});

		it("should not change email if otp is invalid", async () => {
			const newEmail = "another-new@test.com";
			await runWithUser(testUser.email, testUser.password, async () => {
				const requestRes = await client.emailOtp.requestEmailChange({
					newEmail,
				});
				expect(requestRes.data?.success).toBe(true);
			});

			let changeRes: Awaited<ReturnType<typeof client.emailOtp.changeEmail>>;
			await runWithUser(testUser.email, testUser.password, async () => {
				changeRes = await client.emailOtp.changeEmail({
					newEmail,
					otp: "000000",
				});
			});
			expect(changeRes!.error?.status).toBe(400);
			expect(changeRes!.error?.code).toBe("INVALID_OTP");
		});

		it("should not change email if otp is expired", async () => {
			const newEmail = "expired-otp@test.com";
			const {
				client: expClient,
				testUser: expTestUser,
				runWithUser: expRunWithUser,
			} = await getTestInstance(
				{
					plugins: [
						bearer(),
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								otp = _otp;
							},
							sendVerificationOnSignUp: true,
							expiresIn: 60,
							changeEmail: { enabled: true },
						}),
					],
					emailVerification: {
						autoSignInAfterVerification: true,
					},
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

			await expRunWithUser(
				expTestUser.email,
				expTestUser.password,
				async () => {
					const requestRes = await expClient.emailOtp.requestEmailChange({
						newEmail,
					});
					expect(requestRes.data?.success).toBe(true);
				},
			);
			vi.useFakeTimers();
			await vi.advanceTimersByTimeAsync(61 * 1000);

			let changeRes: Awaited<ReturnType<typeof expClient.emailOtp.changeEmail>>;
			await expRunWithUser(
				expTestUser.email,
				expTestUser.password,
				async () => {
					changeRes = await expClient.emailOtp.changeEmail({
						newEmail,
						otp,
					});
				},
			);
			expect(changeRes!.error?.status).toBe(400);
			expect(changeRes!.error?.code).toBe("OTP_EXPIRED");
		});

		it("should call beforeEmailVerification callback when email is updated", async () => {
			const beforeEmailVerification = vi.fn();
			let callbackOtp = "";
			const {
				client: cbClient,
				testUser: cbTestUser,
				runWithUser: cbRunWithUser,
			} = await getTestInstance(
				{
					plugins: [
						bearer(),
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								callbackOtp = _otp;
							},
							sendVerificationOnSignUp: true,
							changeEmail: { enabled: true },
						}),
					],
					emailVerification: {
						autoSignInAfterVerification: true,
						beforeEmailVerification,
					},
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

			const newEmail = "before-cb@test.com";
			await cbRunWithUser(cbTestUser.email, cbTestUser.password, async () => {
				await cbClient.emailOtp.requestEmailChange({ newEmail });
			});
			await cbRunWithUser(cbTestUser.email, cbTestUser.password, async () => {
				await cbClient.emailOtp.changeEmail({
					newEmail,
					otp: callbackOtp,
				});
			});
			expect(beforeEmailVerification).toHaveBeenCalledTimes(1);
			expect(beforeEmailVerification).toHaveBeenCalledWith(
				expect.objectContaining({
					email: cbTestUser.email,
				}),
				expect.any(Object),
			);
		});

		it("should call afterEmailVerification callback when email is updated", async () => {
			const afterEmailVerification = vi.fn();
			let callbackOtp = "";
			const {
				client: cbClient,
				testUser: cbTestUser,
				runWithUser: cbRunWithUser,
			} = await getTestInstance(
				{
					plugins: [
						bearer(),
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								callbackOtp = _otp;
							},
							sendVerificationOnSignUp: true,
							changeEmail: { enabled: true },
						}),
					],
					emailVerification: {
						autoSignInAfterVerification: true,
						afterEmailVerification,
					},
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

			const newEmail = "after-cb@test.com";
			await cbRunWithUser(cbTestUser.email, cbTestUser.password, async () => {
				await cbClient.emailOtp.requestEmailChange({ newEmail });
			});
			await cbRunWithUser(cbTestUser.email, cbTestUser.password, async () => {
				await cbClient.emailOtp.changeEmail({
					newEmail,
					otp: callbackOtp,
				});
			});
			expect(afterEmailVerification).toHaveBeenCalledTimes(1);
			expect(afterEmailVerification).toHaveBeenCalledWith(
				expect.objectContaining({
					email: newEmail,
					emailVerified: true,
				}),
				expect.any(Object),
			);
		});
	});
});

describe("change email code binding", () => {
	// The two (current, new) pairs join to the same string with a "-" separator
	const first = {
		email: "a@binding.test",
		newEmail: "y.org-target@example.com",
	};
	const second = {
		email: "a@binding.test-y.org",
		newEmail: "target@example.com",
	};
	const password = "binding-password-123";

	async function setup() {
		const otps = new Map<string, string>();
		const { auth, signInWithUser } = await getTestInstance({
			plugins: [
				emailOTP({
					generateOTP: ({ email }) =>
						email === first.newEmail ? "123456" : "654321",
					async sendVerificationOTP({ email, otp }) {
						otps.set(email, otp);
					},
					changeEmail: { enabled: true },
				}),
			],
		});
		for (const { email } of [first, second]) {
			await auth.api.signUpEmail({
				body: {
					email,
					password,
					name: email,
				},
			});
		}
		const { headers: firstHeaders } = await signInWithUser(
			first.email,
			password,
		);
		const { headers: secondHeaders } = await signInWithUser(
			second.email,
			password,
		);
		return { auth, otps, firstHeaders, secondHeaders };
	}

	it("should not accept a code issued to another account", async () => {
		const { auth, otps, firstHeaders, secondHeaders } = await setup();
		await auth.api.requestEmailChangeEmailOTP({
			headers: firstHeaders,
			body: {
				newEmail: first.newEmail,
			},
		});
		const otp = otps.get(first.newEmail);
		expect.assert.isDefined(otp);
		const res = auth.api.changeEmailEmailOTP({
			headers: secondHeaders,
			body: {
				newEmail: second.newEmail,
				otp,
			},
		});

		await expect(res).rejects.toMatchObject({
			body: {
				code: "INVALID_OTP",
			},
		});
		const session = await auth.api.getSession({ headers: secondHeaders });
		expect(session?.user.email).toBe(second.email);
	});

	it("should not accept another account's code when both accounts requested one", async () => {
		const { auth, otps, firstHeaders, secondHeaders } = await setup();
		await auth.api.requestEmailChangeEmailOTP({
			headers: secondHeaders,
			body: {
				newEmail: second.newEmail,
			},
		});
		await auth.api.requestEmailChangeEmailOTP({
			headers: firstHeaders,
			body: {
				newEmail: first.newEmail,
			},
		});
		const firstOTP = otps.get(first.newEmail);
		const secondOTP = otps.get(second.newEmail);
		expect.assert.isDefined(firstOTP);
		expect.assert.isDefined(secondOTP);
		expect(firstOTP).not.toBe(secondOTP);
		const res = auth.api.changeEmailEmailOTP({
			headers: secondHeaders,
			body: {
				newEmail: second.newEmail,
				otp: firstOTP,
			},
		});

		await expect(res).rejects.toMatchObject({
			body: {
				code: "INVALID_OTP",
			},
		});
		const session = await auth.api.getSession({ headers: secondHeaders });
		expect(session?.user.email).toBe(second.email);
	});

	it("should not accept a code for a different new address", async () => {
		const { auth, otps, firstHeaders } = await setup();
		await auth.api.requestEmailChangeEmailOTP({
			headers: firstHeaders,
			body: {
				newEmail: "requested@binding.test",
			},
		});
		const otp = otps.get("requested@binding.test");
		expect.assert.isDefined(otp);
		const res = auth.api.changeEmailEmailOTP({
			headers: firstHeaders,
			body: {
				newEmail: "other@binding.test",
				otp,
			},
		});

		await expect(res).rejects.toMatchObject({
			body: {
				code: "INVALID_OTP",
			},
		});
		const session = await auth.api.getSession({ headers: firstHeaders });
		expect(session?.user.email).toBe(first.email);
	});

	it("should change email with a code issued to the same account", async () => {
		const { auth, otps, secondHeaders } = await setup();
		await auth.api.requestEmailChangeEmailOTP({
			headers: secondHeaders,
			body: {
				newEmail: second.newEmail,
			},
		});
		const otp = otps.get(second.newEmail);
		expect.assert.isDefined(otp);
		const res = await auth.api.changeEmailEmailOTP({
			headers: secondHeaders,
			body: {
				newEmail: second.newEmail,
				otp,
			},
		});

		expect(res.success).toBe(true);
		const session = await auth.api.getSession({ headers: secondHeaders });
		expect(session?.user.email).toBe(second.newEmail);
		expect(session?.user.emailVerified).toBe(true);
	});
});

describe("email-otp-verify", async () => {
	const otpFn = vi.fn();
	const otp = [""];
	const { client, testUser } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ email, otp: _otp, type }) {
						otp.push(_otp);
						otpFn(email, _otp, type);
					},
					sendVerificationOnSignUp: true,
					disableSignUp: true,
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	it("should prevent user enumeration when disableSignUp is enabled", async () => {
		// Should return success for non-existent user to prevent enumeration
		const response = await client.emailOtp.sendVerificationOtp({
			email: "non-existent@domain.com",
			type: "email-verification",
		});

		expect(response.data?.success).toBe(true);
		expect(response.error).toBeFalsy();

		// Existing user should also succeed
		const successRes = await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		expect(successRes.data?.success).toBe(true);
		expect(successRes.error).toBeFalsy();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10603
	 */
	it("should return INVALID_OTP regardless of email registration", async () => {
		const { client: scopedClient, testUser: existingUser } =
			await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP() {},
							disableSignUp: true,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

		const registeredResponse = await scopedClient.emailOtp.checkVerificationOtp(
			{
				email: existingUser.email,
				type: "email-verification",
				otp: "000000",
			},
		);
		const unregisteredResponse =
			await scopedClient.emailOtp.checkVerificationOtp({
				email: "non-existent@domain.com",
				type: "email-verification",
				otp: "000000",
			});
		const invalidOTPError = {
			status: 400,
			code: "INVALID_OTP",
			message: "Invalid OTP",
		};

		expect(registeredResponse.error).toMatchObject(invalidOTPError);
		expect(unregisteredResponse.error).toMatchObject(invalidOTPError);
	});

	it("should not send OTP email for non-existent users when disableSignUp is enabled", async () => {
		const sendOtpSpy = vi.fn();
		const { client: testClient, testUser: existingUser } =
			await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP({ email, otp: _otp, type }) {
								sendOtpSpy(email, _otp, type);
							},
							disableSignUp: true,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

		sendOtpSpy.mockClear();

		// Try to send OTP to non-existent user
		const nonExistentResponse = await testClient.emailOtp.sendVerificationOtp({
			email: "non-existent-user@example.com",
			type: "sign-in",
		});

		// Should return success but not actually call sendVerificationOTP
		expect(nonExistentResponse.data?.success).toBe(true);
		expect(sendOtpSpy).not.toHaveBeenCalled();

		// Now try with an existing user - should actually send OTP
		const existingResponse = await testClient.emailOtp.sendVerificationOtp({
			email: existingUser.email,
			type: "sign-in",
		});

		// Should return success AND call sendVerificationOTP
		expect(existingResponse.data?.success).toBe(true);
		expect(sendOtpSpy).toHaveBeenCalledTimes(1);
		expect(sendOtpSpy).toHaveBeenCalledWith(
			existingUser.email,
			expect.any(String),
			"sign-in",
		);
	});

	it("should verify email with last otp", async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
	});

	it("should block after exceeding allowed attempts", async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});

		for (let i = 0; i < 3; i++) {
			const res = await client.emailOtp.verifyEmail({
				email: testUser.email,
				otp: "wrong-otp",
			});
			expect(res.error?.status).toBe(400);
			expect(res.error?.message).toBe("Invalid OTP");
		}

		//Try one more time - should be blocked
		const res = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp: "000000",
		});
		expect(res.error?.status).toBe(403);
		expect(res.error?.message).toBe("Too many attempts");
	});

	it("should block reset password after exceeding allowed attempts", async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "forget-password",
		});

		for (let i = 0; i < 3; i++) {
			const res = await client.emailOtp.resetPassword({
				email: testUser.email,
				otp: "wrong-otp",
				password: "new-password",
			});
			expect(res.error?.status).toBe(400);
			expect(res.error?.message).toBe("Invalid OTP");
		}

		// Try one more time - should be blocked
		const res = await client.emailOtp.resetPassword({
			email: testUser.email,
			otp: "000000",
			password: "new-password",
		});
		expect(res.error?.status).toBe(403);
		expect(res.error?.message).toBe("Too many attempts");
	});
});

describe("custom rate limiting storage", async () => {
	const { client } = await getTestInstance({
		rateLimit: {
			enabled: true,
		},
		plugins: [
			emailOTP({
				async sendVerificationOTP(data, request) {},
			}),
		],
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([
		{
			path: "/email-otp/send-verification-otp",
			body: {
				email: "test@email.com",
				type: "sign-in",
			},
		},
		{
			path: "/sign-in/email-otp",
			body: {
				email: "test@email.com",
				otp: "12312",
			},
		},
		{
			path: "/email-otp/verify-email",
			body: {
				email: "test@email.com",
				otp: "12312",
			},
		},
	])("should rate limit send verification endpoint", async ({ path, body }) => {
		for (let i = 0; i < 10; i++) {
			const response = await client.$fetch(path, {
				method: "POST",
				body,
			});
			if (i >= 3) {
				expect(response.error?.status).toBe(429);
			}
		}
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(60 * 1000);
		const response = await client.$fetch(path, {
			method: "POST",
			body,
		});
		expect(response.error?.status).not.toBe(429);
	});
});

describe("custom generate otpFn", async () => {
	const { client, testUser } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP(data, request) {},
					generateOTP(data, request) {
						return "123456";
					},
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	it("should generate otp", async () => {
		const res = await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		expect(res.data?.success).toBe(true);
	});

	it("should verify email with otp", async () => {
		const res = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp: "123456",
		});
		expect(res.data?.status).toBe(true);
	});
});

describe("custom storeOTP", async () => {
	type SendVerificationOtpData = {
		email: string;
		otp: string;
		type: "sign-in" | "email-verification" | "forget-password" | "change-email";
	};

	// Testing hashed OTPs.
	describe("hashed", async () => {
		let sendVerificationOtpFn = async (data: SendVerificationOtpData) => {};

		function getTheSentOTP() {
			let gotOtp: string | null = null;
			let sub = (otp: string) => {};
			sendVerificationOtpFn = async (data) => {
				gotOtp = data.otp;
				sub(data.otp);
			};
			return {
				get: () =>
					new Promise<string>((resolve) => {
						if (gotOtp) {
							resolve(gotOtp);
						} else {
							sub = (otp) => {
								gotOtp = otp;
								resolve(otp);
							};
						}
					}),
			};
		}

		const { client, auth } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						sendVerificationOTP: async (d) => {
							await sendVerificationOtpFn(d);
						},
						storeOTP: "hashed",
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		const authCtx = await auth.$context;
		const userEmail1 = `${crypto.randomUUID()}@email.com`;

		let validOTP = "";

		it("should create a hashed otp", async () => {
			const { get } = getTheSentOTP();
			await client.emailOtp.sendVerificationOtp({
				email: userEmail1,
				type: "sign-in",
			});
			const verificationValue =
				await authCtx.internalAdapter.findVerificationValue(
					`sign-in-otp-${userEmail1}`,
				);

			const storedOtp = verificationValue?.value || "";
			const otp = await get();
			validOTP = otp;
			expect(storedOtp.length !== 0).toBe(true);
			expect(splitAtLastColon(storedOtp)[0]).not.toBe(otp);
			expect(storedOtp.endsWith(":0")).toBe(true);
		});

		it("should not be allowed to get otp if storeOTP is hashed", async () => {
			await expect(
				auth.api.getVerificationOTP({
					query: {
						email: userEmail1,
						type: "sign-in",
					},
				}),
			).rejects.toMatchObject({
				statusCode: 400,
				status: "BAD_REQUEST",
				body: {
					message: "OTP is hashed, cannot return the plain text OTP",
				},
			});
		});

		it("should be able to sign in with normal otp", async () => {
			const res = await client.signIn.emailOtp({
				email: userEmail1,
				otp: validOTP,
			});
			expect(res.data?.user.email).toBe(userEmail1);
			expect(res.data?.token).toBeDefined();
		});
	});

	// Testing encrypted OTPs.
	describe("encrypted", async () => {
		let sendVerificationOtpFn = async (data: SendVerificationOtpData) => {};

		function getTheSentOTP() {
			let gotOtp: string | null = null;
			let sub = (otp: string) => {};
			sendVerificationOtpFn = async (data) => {
				gotOtp = data.otp;
				sub(data.otp);
			};
			return {
				get: () =>
					new Promise<string>((resolve) => {
						if (gotOtp) {
							resolve(gotOtp);
						} else {
							sub = (otp) => {
								gotOtp = otp;
								resolve(otp);
							};
						}
					}),
			};
		}

		const { client, auth } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						sendVerificationOTP: async (d) => {
							await sendVerificationOtpFn(d);
						},
						storeOTP: "encrypted",
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		const authCtx = await auth.$context;
		const userEmail1 = `${crypto.randomUUID()}@email.com`;

		let validOTP = "";

		it("should create an encrypted otp", async () => {
			const { get } = getTheSentOTP();
			await client.emailOtp.sendVerificationOtp({
				email: userEmail1,
				type: "sign-in",
			});
			const verificationValue =
				await authCtx.internalAdapter.findVerificationValue(
					`sign-in-otp-${userEmail1}`,
				);

			const storedOtp = verificationValue?.value || "";
			const otp = await get();
			expect(storedOtp.length !== 0).toBe(true);
			expect(splitAtLastColon(storedOtp)[0]).not.toBe(otp);
			expect(storedOtp.endsWith(":0")).toBe(true);
			validOTP = otp;
		});

		it("should be allowed to get otp if storeOTP is encrypted", async () => {
			const res = await auth.api.getVerificationOTP({
				query: {
					email: userEmail1,
					type: "sign-in",
				},
			});
			expect(res.otp).toEqual(validOTP);
			expect(res.otp?.length).toBe(6);
		});

		it("should be able to sign in with encrypted otp", async () => {
			const res = await client.signIn.emailOtp({
				email: userEmail1,
				otp: validOTP,
			});
			expect(res.data?.user.email).toBe(userEmail1);
			expect(res.data?.token).toBeDefined();
		});
	});

	describe("custom encryptor", async () => {
		let sendVerificationOtpFn = async (data: SendVerificationOtpData) => {};

		function getTheSentOTP() {
			let gotOtp: string | null = null;
			let sub = (otp: string) => {};
			sendVerificationOtpFn = async (data) => {
				gotOtp = data.otp;
				sub(data.otp);
			};
			return {
				get: () =>
					new Promise<string>((resolve) => {
						if (gotOtp) {
							resolve(gotOtp);
						} else {
							sub = (otp) => {
								gotOtp = otp;
								resolve(otp);
							};
						}
					}),
			};
		}

		const { client, auth } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						sendVerificationOTP: async (d) => {
							await sendVerificationOtpFn(d);
						},
						storeOTP: {
							encrypt: async (otp) => {
								return otp + "encrypted";
							},
							decrypt: async (otp) => {
								return otp.replace("encrypted", "");
							},
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		const authCtx = await auth.$context;

		let validOTP = "";
		const userEmail1 = `${crypto.randomUUID()}@email.com`;

		it("should create a custom encryptor otp", async () => {
			const { get } = getTheSentOTP();
			await client.emailOtp.sendVerificationOtp({
				email: userEmail1,
				type: "sign-in",
			});
			const verificationValue =
				await authCtx.internalAdapter.findVerificationValue(
					`sign-in-otp-${userEmail1}`,
				);
			const storedOtp = verificationValue?.value || "";
			const otp = await get();
			expect(storedOtp.length !== 0).toBe(true);
			expect(splitAtLastColon(storedOtp)[0]).not.toBe(otp);
			expect(storedOtp.endsWith(":0")).toBe(true);
			validOTP = otp;
		});

		it("should be allowed to get otp if storeOTP is custom encryptor", async () => {
			const res = await auth.api.getVerificationOTP({
				query: {
					email: userEmail1,
					type: "sign-in",
				},
			});
			expect(res.otp).toEqual(validOTP);
			expect(res.otp?.length).toBe(6);
		});

		it("should be able to sign in with custom encryptor otp", async () => {
			const res = await client.signIn.emailOtp({
				email: userEmail1,
				otp: validOTP,
			});
			expect(res.data?.user.email).toBe(userEmail1);
			expect(res.data?.token).toBeDefined();
		});
	});

	describe("custom hasher", async () => {
		let sendVerificationOtpFn = async (data: SendVerificationOtpData) => {};

		function getTheSentOTP() {
			let gotOtp: string | null = null;
			let sub = (otp: string) => {};
			sendVerificationOtpFn = async (data) => {
				gotOtp = data.otp;
				sub(data.otp);
			};
			return {
				get: () =>
					new Promise<string>((resolve) => {
						if (gotOtp) {
							resolve(gotOtp);
						} else {
							sub = (otp) => {
								gotOtp = otp;
								resolve(otp);
							};
						}
					}),
			};
		}

		const { client, auth } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						sendVerificationOTP: async (d) => {
							await sendVerificationOtpFn(d);
						},
						storeOTP: {
							hash: async (otp) => {
								return otp + "hashed";
							},
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
		const authCtx = await auth.$context;

		let validOTP = "";
		const userEmail1 = `${crypto.randomUUID()}@email.com`;

		it("should create a custom hasher otp", async () => {
			const { get } = getTheSentOTP();
			await client.emailOtp.sendVerificationOtp({
				email: userEmail1,
				type: "sign-in",
			});
			const verificationValue =
				await authCtx.internalAdapter.findVerificationValue(
					`sign-in-otp-${userEmail1}`,
				);
			const storedOtp = verificationValue?.value || "";
			const otp = await get();
			expect(storedOtp.length !== 0).toBe(true);
			expect(splitAtLastColon(storedOtp)[0]).not.toBe(otp);
			expect(storedOtp.endsWith(":0")).toBe(true);
			validOTP = otp;
		});

		it("should be allowed to get otp if storeOTP is custom hasher", async () => {
			await expect(
				auth.api.getVerificationOTP({
					query: {
						email: userEmail1,
						type: "sign-in",
					},
				}),
			).rejects.toMatchObject({
				statusCode: 400,
				status: "BAD_REQUEST",
				body: {
					message: "OTP is hashed, cannot return the plain text OTP",
				},
			});
		});

		it("should be able to sign in with custom hasher otp", async () => {
			const res = await client.signIn.emailOtp({
				email: userEmail1,
				otp: validOTP,
			});
			expect(res.data?.user.email).toBe(userEmail1);
			expect(res.data?.token).toBeDefined();
		});
	});
});

describe("override default email verification", async () => {
	let otp = "";
	const { cookieSetter, customFetchImpl } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
		},
		emailVerification: {
			sendOnSignUp: true,
		},
		plugins: [
			emailOTP({
				async sendVerificationOTP(data, request) {
					otp = data.otp;
				},
				overrideDefaultEmailVerification: true,
			}),
		],
	});

	const client = createAuthClient({
		plugins: [emailOTPClient()],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	const headers = new Headers();
	it("should send verification email on sign up", async () => {
		await client.signUp.email(
			{
				email: "test-otp-override@email.com",
				password: "password",
				name: "Test User",
			},
			{
				onSuccess: cookieSetter(headers),
			},
		);
		expect(otp.length).toBe(6);
	});

	it("should verify email with otp", async () => {
		const res = await client.emailOtp.verifyEmail({
			email: "test-otp-override@email.com",
			otp,
		});
		expect(res.data?.status).toBe(true);
		expect(res.data?.user.emailVerified).toBe(true);
	});

	it("should by default not override default email verification", async () => {
		const sendVerificationOTP = vi.fn();
		const { client } = await getTestInstance({
			emailAndPassword: {
				enabled: true,
			},
			emailVerification: {
				sendOnSignUp: true,
				async sendVerificationEmail(data, request) {
					sendVerificationOTP(data, request);
				},
			},
			plugins: [
				emailOTP({
					async sendVerificationOTP(data, request) {
						//
					},
				}),
			],
		});
		await client.signUp.email(
			{
				email: "test-otp-override@email.com",
				password: "password",
				name: "Test User",
			},
			{
				onSuccess: cookieSetter(headers),
			},
		);
		expect(sendVerificationOTP).toHaveBeenCalled();
	});

	it("should send email only once when override is enabled", async () => {
		let callCountForTestEmail = 0;
		const sendVerificationOTPFn = vi.fn(async (data, request) => {
			if (data.email === "test-no-duplicate@email.com") {
				callCountForTestEmail++;
			}
		});

		const { client } = await getTestInstance({
			emailAndPassword: {
				enabled: true,
			},
			emailVerification: {
				sendOnSignUp: true,
			},
			plugins: [
				emailOTP({
					sendVerificationOTP: sendVerificationOTPFn,
					overrideDefaultEmailVerification: true,
					sendVerificationOnSignUp: true, // This should be ignored when override is true
				}),
			],
		});

		sendVerificationOTPFn.mockClear();

		await client.signUp.email({
			email: "test-no-duplicate@email.com",
			password: "password",
			name: "Test User",
		});

		expect(callCountForTestEmail).toBe(1);
		expect(sendVerificationOTPFn).toHaveBeenCalledTimes(1);
		expect(sendVerificationOTPFn).toHaveBeenCalledWith(
			expect.objectContaining({
				email: "test-no-duplicate@email.com",
				type: "email-verification",
			}),
			expect.any(Object),
		);
	});

	it("should call afterEmailVerification hook when override is enabled", async () => {
		const afterEmailVerification = vi.fn();
		let otp = "";

		const { client } = await getTestInstance(
			{
				emailAndPassword: {
					enabled: true,
				},
				emailVerification: {
					sendOnSignUp: true,
					afterEmailVerification,
				},
				plugins: [
					emailOTP({
						async sendVerificationOTP(data, request) {
							otp = data.otp;
						},
						overrideDefaultEmailVerification: true,
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);

		await client.signUp.email({
			email: "test-hook@email.com",
			password: "password",
			name: "Test User",
		});

		const res = await client.emailOtp.verifyEmail({
			email: "test-hook@email.com",
			otp,
		});

		expect(res.data?.status).toBe(true);
		expect(afterEmailVerification).toHaveBeenCalledTimes(1);
		expect(afterEmailVerification).toHaveBeenCalledWith(
			expect.objectContaining({
				email: "test-hook@email.com",
				emailVerified: true,
			}),
			expect.any(Object),
		);
	});
});

describe("sign-up with additional fields via email-otp", async () => {
	let otp = "";
	const { client, auth, sessionSetter } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp: _otp }) {
						otp = _otp;
					},
				}),
			],
			user: {
				additionalFields: {
					lang: {
						type: "string",
						required: false,
						input: true,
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
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	it("should sign-up with additional fields", async () => {
		const email = "additional-fields@domain.com";
		const headers = new Headers();
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "sign-in",
		});
		const res = await client.signIn.emailOtp(
			{
				email,
				otp,
				name: "AF User",
				lang: "ko",
			},
			{
				onSuccess: sessionSetter(headers),
			},
		);
		expect(res.data?.token).toBeDefined();
		expect(res.data?.user.name).toBe("AF User");
		const session = await auth.api.getSession({ headers });
		if (!session) {
			throw new Error("session not found");
		}
		expect(session.user.name).toBe("AF User");
		expect(session.user.lang).toBe("ko");
		expect(session.user.isAdmin).toBe(false);
	});

	it("should ignore input: false fields and use default value", async () => {
		const email = "ignore-input-false@domain.com";
		const headers = new Headers();
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "sign-in",
		});
		const res = await client.signIn.emailOtp(
			{
				email,
				otp,
				isAdmin: true,
			},
			{
				onSuccess: sessionSetter(headers),
			},
		);
		expect(res.data?.token).toBeDefined();
		const session = await auth.api.getSession({ headers });
		if (!session) {
			throw new Error("session not found");
		}
		expect(session.user.isAdmin).toBe(false);
	});
});

describe("race condition protection", async () => {
	let otp = "";
	const { client, auth } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp: _otp }) {
						otp = _otp;
					},
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);
	const authCtx = await auth.$context;

	it("should delete OTP after successful sign-in", async () => {
		const email = "race-test@domain.com";
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });

		const res1 = await client.signIn.emailOtp({ email, otp });
		expect(res1.data?.token).toBeDefined();

		const verificationValue =
			await authCtx.internalAdapter.findVerificationValue(
				`sign-in-otp-${email}`,
			);
		expect(verificationValue).toBeNull();

		const res2 = await client.signIn.emailOtp({ email, otp });
		expect(res2.error?.code).toBe("INVALID_OTP");
	});

	it("should delete OTP after successful email verification", async () => {
		const email = "race-verify@domain.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "race-verify" },
		});

		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});

		const res1 = await client.emailOtp.verifyEmail({ email, otp });
		expect(res1.data?.status).toBe(true);

		const verificationValue =
			await authCtx.internalAdapter.findVerificationValue(
				`email-verification-otp-${email}`,
			);
		expect(verificationValue).toBeNull();

		const res2 = await client.emailOtp.verifyEmail({ email, otp });
		expect(res2.error?.code).toBe("INVALID_OTP");
	});

	it("should delete OTP after successful password reset", async () => {
		const email = "race-reset@domain.com";
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const signInOtp = otp;
		await client.signIn.emailOtp({ email, otp: signInOtp });

		await client.emailOtp.requestPasswordReset({ email });

		const res1 = await client.emailOtp.resetPassword({
			email,
			otp,
			password: "newpass1",
		});
		expect(res1.data?.success).toBe(true);

		const verificationValue =
			await authCtx.internalAdapter.findVerificationValue(
				`forget-password-otp-${email}`,
			);
		expect(verificationValue).toBeNull();

		const res2 = await client.emailOtp.resetPassword({
			email,
			otp,
			password: "newpass2",
		});
		expect(res2.error?.code).toBe("INVALID_OTP");
	});

	it("should allow exactly one success when the same OTP is verified concurrently", async () => {
		const email = "race-concurrent-signin@domain.com";
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });

		const results = await Promise.all([
			client.signIn.emailOtp({ email, otp }),
			client.signIn.emailOtp({ email, otp }),
		]);

		const successes = results.filter((r) => r.data?.token);
		const failures = results.filter((r) => r.error);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect(failures[0]!.error?.code).toBe("INVALID_OTP");

		const verificationValue =
			await authCtx.internalAdapter.findVerificationValue(
				`sign-in-otp-${email}`,
			);
		expect(verificationValue).toBeNull();
	});

	it("should allow exactly one success when the same email-verification OTP is verified concurrently", async () => {
		const email = "race-concurrent-verify@domain.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "race-concurrent" },
		});

		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});

		const results = await Promise.all([
			client.emailOtp.verifyEmail({ email, otp }),
			client.emailOtp.verifyEmail({ email, otp }),
		]);

		const successes = results.filter((r) => r.data?.status === true);
		const failures = results.filter((r) => r.error);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect(failures[0]!.error?.code).toBe("INVALID_OTP");
	});

	it("should increment attempts on a wrong code without burning a valid OTP, and reject replay of a consumed code", async () => {
		const email = "race-wrong-code@domain.com";
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const validOtp = otp;

		const wrong = await client.signIn.emailOtp({
			email,
			otp: "000000" === validOtp ? "111111" : "000000",
		});
		expect(wrong.error?.code).toBe("INVALID_OTP");

		const afterWrong = await authCtx.internalAdapter.findVerificationValue(
			`sign-in-otp-${email}`,
		);
		expect(afterWrong).not.toBeNull();
		const [, attempts] = splitAtLastColon(afterWrong!.value);
		expect(parseInt(attempts)).toBe(1);

		const success = await client.signIn.emailOtp({ email, otp: validOtp });
		expect(success.data?.token).toBeDefined();

		const replay = await client.signIn.emailOtp({ email, otp: validOtp });
		expect(replay.error?.code).toBe("INVALID_OTP");
	});

	it("should lock out after the attempt budget is exhausted and not recreate the OTP", async () => {
		const email = "race-lockout@domain.com";
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const validOtp = otp;
		const wrongOtp = "000000" === validOtp ? "111111" : "000000";

		// The default budget is 3 wrong tries; the next one is locked out.
		await client.signIn.emailOtp({ email, otp: wrongOtp });
		await client.signIn.emailOtp({ email, otp: wrongOtp });
		await client.signIn.emailOtp({ email, otp: wrongOtp });
		const lockedOut = await client.signIn.emailOtp({ email, otp: wrongOtp });
		expect(lockedOut.error?.code).toBe("TOO_MANY_ATTEMPTS");

		const verificationValue =
			await authCtx.internalAdapter.findVerificationValue(
				`sign-in-otp-${email}`,
			);
		expect(verificationValue).toBeNull();

		const afterLockout = await client.signIn.emailOtp({
			email,
			otp: validOtp,
		});
		expect(afterLockout.error?.code).toBe("INVALID_OTP");
	});
});

describe("email-otp-resendStrategy", async () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const otps: string[] = [];
	const { client, testUser } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp }) {
						otps.push(otp);
					},
					resendStrategy: "reuse",
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	it("should reuse existing OTP when resendStrategy is reuse", async () => {
		otps.length = 0;
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		const firstOtp = otps[0];
		expect(firstOtp).toBeDefined();

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		const secondOtp = otps[1];
		expect(secondOtp).toBeDefined();
		expect(secondOtp).toBe(firstOtp);
	});

	it("should generate new OTP after previous one expires", async () => {
		otps.length = 0;
		vi.useFakeTimers();

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "sign-in",
		});
		const firstOtp = otps[0];
		expect(firstOtp).toBeDefined();

		// Advance past expiry (default 5 minutes)
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "sign-in",
		});
		const secondOtp = otps[1];
		expect(secondOtp).toBeDefined();
		expect(secondOtp).not.toBe(firstOtp);
	});

	it("should generate new OTP when resendStrategy is reuse but storeOTP is hashed", async () => {
		const hashedOtps: string[] = [];
		const { client: hashedClient, testUser: hashedUser } =
			await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP({ otp }) {
								hashedOtps.push(otp);
							},
							resendStrategy: "reuse",
							storeOTP: "hashed",
						}),
					],
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

		await hashedClient.emailOtp.sendVerificationOtp({
			email: hashedUser.email,
			type: "email-verification",
		});
		const firstOtp = hashedOtps[0];
		expect(firstOtp).toBeDefined();

		// Second request - should get NEW OTP since hashed OTP cannot be retrieved
		await hashedClient.emailOtp.sendVerificationOtp({
			email: hashedUser.email,
			type: "email-verification",
		});
		const secondOtp = hashedOtps[1];
		expect(secondOtp).toBeDefined();
		expect(secondOtp).not.toBe(firstOtp);
	});

	it("should generate new OTP when resendStrategy is reuse but storeOTP is custom hash", async () => {
		const customHashOtps: string[] = [];
		const { client: hashClient, testUser: hashUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp }) {
							customHashOtps.push(otp);
						},
						resendStrategy: "reuse",
						storeOTP: {
							hash: async (otp) => `hashed-${otp}`,
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);

		await hashClient.emailOtp.sendVerificationOtp({
			email: hashUser.email,
			type: "email-verification",
		});
		const firstOtp = customHashOtps[0];
		expect(firstOtp).toBeDefined();

		await hashClient.emailOtp.sendVerificationOtp({
			email: hashUser.email,
			type: "email-verification",
		});
		const secondOtp = customHashOtps[1];
		expect(secondOtp).toBeDefined();
		expect(secondOtp).not.toBe(firstOtp);
	});

	it("should not send OTP for non-existent user on email-verification type", async () => {
		otps.length = 0;
		const { client: noSignUpClient } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp }) {
							otps.push(otp);
						},
						resendStrategy: "reuse",
						disableSignUp: true,
					}),
				],
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);

		const res = await noSignUpClient.emailOtp.sendVerificationOtp({
			email: "nonexistent@test.com",
			type: "email-verification",
		});
		expect(res.data?.success).toBe(true);
		// OTP should not be sent since user doesn't exist
		expect(otps.length).toBe(0);
	});

	it("should generate fresh OTP when attempts are exhausted", async () => {
		otps.length = 0;
		const { client: attemptClient, testUser: attemptUser } =
			await getTestInstance(
				{
					plugins: [
						emailOTP({
							async sendVerificationOTP({ otp }) {
								otps.push(otp);
							},
							resendStrategy: "reuse",
							allowedAttempts: 2,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);

		// Send first OTP
		await attemptClient.emailOtp.sendVerificationOtp({
			email: attemptUser.email,
			type: "email-verification",
		});
		const firstOtp = otps[0];
		expect(firstOtp).toBeDefined();

		// Exhaust attempts by verifying with wrong OTP
		await attemptClient.emailOtp.verifyEmail({
			email: attemptUser.email,
			otp: "wrong1",
		});
		await attemptClient.emailOtp.verifyEmail({
			email: attemptUser.email,
			otp: "wrong2",
		});

		// Request new OTP — should generate fresh one since attempts exhausted
		await attemptClient.emailOtp.sendVerificationOtp({
			email: attemptUser.email,
			type: "email-verification",
		});
		const secondOtp = otps[1];
		expect(secondOtp).toBeDefined();
		expect(secondOtp).not.toBe(firstOtp);
	});
});

describe("email-otp verify-email cookie cache isolation", async () => {
	const secret = "better-auth-secret-1234567890-cookie-cache";
	let otp = "";
	const { client, auth } = await getTestInstance(
		{
			secret,
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp: _otp }) {
						otp = _otp;
					},
				}),
			],
			session: {
				cookieCache: {
					enabled: true,
				},
			},
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);

	/**
	 * Verifying an OTP for one email must not stamp `emailVerified: true` onto the
	 * cookie cache of a *different* user that happens to be the current session.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/9962
	 */
	it("should not mark the current session's user as verified when a different user's email is verified", async () => {
		// User B is signed into their own (unverified) account.
		const currentUserEmail = "user-b@test.com";
		const currentUserPassword = "user-b-password";
		await auth.api.signUpEmail({
			body: {
				email: currentUserEmail,
				password: currentUserPassword,
				name: "user-b",
			},
		});

		const currentUserHeaders = new Headers();
		await client.signIn.email(
			{ email: currentUserEmail, password: currentUserPassword },
			{
				onSuccess(ctx) {
					const cookies = parseSetCookieHeader(
						ctx.response.headers.get("set-cookie") || "",
					);
					const token = cookies.get("better-auth.session_token")?.value;
					const data = cookies.get("better-auth.session_data")?.value;
					currentUserHeaders.set(
						"cookie",
						`better-auth.session_token=${token}; better-auth.session_data=${data}`,
					);
				},
			},
		);

		// A separate account whose email the OTP is issued for.
		const otherEmail = "other@test.com";
		await auth.api.signUpEmail({
			body: {
				email: otherEmail,
				password: "other-password",
				name: "other",
			},
		});
		await client.emailOtp.sendVerificationOtp({
			email: otherEmail,
			type: "email-verification",
		});

		// Verify the OTP for the *other* email while still authenticated as
		// user B. Capture whatever cookie cache verify-email writes.
		let refreshedSessionData: string | undefined;
		const verified = await client.emailOtp.verifyEmail(
			{ email: otherEmail, otp },
			{
				headers: currentUserHeaders,
				onSuccess(ctx) {
					const cookies = parseSetCookieHeader(
						ctx.response.headers.get("set-cookie") || "",
					);
					refreshedSessionData = cookies.get("better-auth.session_data")?.value;
				},
			},
		);
		expect(verified.data?.status).toBe(true);

		// Merge any refreshed cache back into user B's cookies, exactly as a
		// browser would, then read what get-session would trust.
		if (refreshedSessionData) {
			const token = currentUserHeaders
				.get("cookie")
				?.match(/better-auth\.session_token=([^;]+)/)?.[1];
			currentUserHeaders.set(
				"cookie",
				`better-auth.session_token=${token}; better-auth.session_data=${refreshedSessionData}`,
			);
		}

		const cache = await getCookieCache(currentUserHeaders, { secret });
		expect(cache?.user.email).toBe(currentUserEmail);
		expect(cache?.user.emailVerified).toBe(false);

		// And the live session must agree: user B is still unverified.
		const session = await client.getSession({
			fetchOptions: { headers: currentUserHeaders },
		});
		expect(session.data?.user.email).toBe(currentUserEmail);
		expect(session.data?.user.emailVerified).toBe(false);
	});
});

/**
 * The built-in `/sign-in/email` and `/sign-up/email` routes force-validate the
 * request `Origin` even on cookieless requests (via `formCsrfMiddleware`). The
 * email-otp send endpoint must match that behavior so a cookieless cross-origin
 * POST cannot trigger an outbound verification OTP email to an arbitrary address.
 *
 * @see https://github.com/better-auth/better-auth/issues/10304
 */
describe("email-otp send origin/CSRF protection", async () => {
	const sendVerificationOTP = vi.fn(async () => {});
	const { auth, testUser } = await getTestInstance({
		trustedOrigins: ["http://localhost:3000"],
		advanced: {
			disableCSRFCheck: false,
			disableOriginCheck: false,
		},
		plugins: [
			emailOTP({
				sendVerificationOTP,
			}),
		],
	});

	it("should block cross-site navigation to the send endpoint (no cookies)", async () => {
		sendVerificationOTP.mockClear();
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/email-otp/send-verification-otp",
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
					type: "sign-in",
				}),
			},
		);

		const response = await auth.handler(maliciousRequest);
		expect(response.status).toBe(403);
		expect(sendVerificationOTP).not.toHaveBeenCalled();
	});

	it("should reject a cookieless cross-origin POST to the send endpoint", async () => {
		sendVerificationOTP.mockClear();
		const maliciousRequest = new Request(
			"http://localhost:3000/api/auth/email-otp/send-verification-otp",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://evil.com",
				},
				body: JSON.stringify({
					email: "attacker@evil.com",
					type: "sign-in",
				}),
			},
		);

		const response = await auth.handler(maliciousRequest);
		expect(response.status).toBe(403);
		expect(sendVerificationOTP).not.toHaveBeenCalled();
	});

	it("should still allow a cookieless request with no Origin (server-to-server)", async () => {
		sendVerificationOTP.mockClear();
		const legitimateRequest = new Request(
			"http://localhost:3000/api/auth/email-otp/send-verification-otp",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: testUser.email,
					type: "email-verification",
				}),
			},
		);

		const response = await auth.handler(legitimateRequest);
		expect(response.status).toBe(200);
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
	});
});

function uniqueVerificationIdentifier() {
	return {
		id: "unique-verification-identifier",
		schema: {
			verification: {
				fields: {
					identifier: {
						type: "string",
						required: true,
						index: true,
						unique: true,
					},
				},
			},
		},
	} satisfies BetterAuthPlugin;
}

describe("email-otp verification rows", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10437
	 */
	it("keeps one row per identifier when a code is resent after a wrong guess", async () => {
		const codes = ["111111", "222222"];
		const { client, auth, testUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						generateOTP: () => codes.shift(),
						storeOTP: "hashed",
						async sendVerificationOTP() {},
					}),
				],
			},
			{ clientOptions: { plugins: [emailOTPClient()] } },
		);
		const email = testUser.email;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		const wrong = await client.signIn.emailOtp({ email, otp: "000000" });
		expect(wrong.error?.code).toBe("INVALID_OTP");
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });

		const rows = await (await auth.$context).adapter.findMany({
			model: "verification",
			where: [{ field: "identifier", value: `sign-in-otp-${email}` }],
		});
		expect(rows).toHaveLength(1);
		const superseded = await client.signIn.emailOtp({ email, otp: "111111" });
		expect(superseded.error?.code).toBe("INVALID_OTP");
		const latest = await client.signIn.emailOtp({ email, otp: "222222" });
		expect(latest.data?.token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10437
	 */
	it("accepts the newest code sent while a wrong guess is checked", async () => {
		const codes = ["111111", "222222"];
		let holdCheck = false;
		let releaseCheck: () => void = () => {};
		const checkReleased = new Promise<void>((resolve) => {
			releaseCheck = resolve;
		});
		let signalCheck: () => void = () => {};
		const checkStarted = new Promise<void>((resolve) => {
			signalCheck = resolve;
		});
		const { client, testUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						generateOTP: () => codes.shift(),
						async sendVerificationOTP() {},
						storeOTP: {
							async hash(otp) {
								if (holdCheck && otp === "000000") {
									holdCheck = false;
									signalCheck();
									await checkReleased;
								}
								return `stored-${otp}`;
							},
						},
					}),
				],
			},
			{ clientOptions: { plugins: [emailOTPClient()] } },
		);
		const email = testUser.email;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });

		holdCheck = true;
		vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
		const guess = client.signIn.emailOtp({ email, otp: "000000" });
		await checkStarted;
		vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
		await client.emailOtp.sendVerificationOtp({ email, type: "sign-in" });
		vi.setSystemTime(new Date("2026-01-01T00:00:03.000Z"));
		releaseCheck();

		expect((await guess).error?.code).toBe("INVALID_OTP");
		const latest = await client.signIn.emailOtp({ email, otp: "222222" });
		expect(latest.data?.token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11105
	 */
	it("accepts the newest code when overlapping resends share a millisecond", async () => {
		let issued = 0;
		let firstDelivered: () => void = () => {};
		const firstDelivery = new Promise<void>((resolve) => {
			firstDelivered = resolve;
		});
		let finishFirstDelivery: () => void = () => {};
		const firstDeliveryPending = new Promise<void>((resolve) => {
			finishFirstDelivery = resolve;
		});
		const delivered: string[] = [];
		const { auth, testUser } = await getTestInstance({
			plugins: [
				emailOTP({
					generateOTP: () => String(++issued).padStart(6, "0"),
					async sendVerificationOTP({ otp }) {
						delivered.push(otp);
						if (delivered.length === 1) {
							firstDelivered();
							await firstDeliveryPending;
						}
					},
				}),
			],
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const body = { email: testUser.email, type: "sign-in" as const };

		const first = auth.api.sendVerificationOTP({ body });
		await firstDelivery;
		await auth.api.sendVerificationOTP({ body });
		finishFirstDelivery();
		await first;

		expect(delivered).toEqual(["000001", "000002"]);
		const check = (otp: string) =>
			auth.api.checkVerificationOTP({
				body: { ...body, otp },
				asResponse: true,
			});
		expect((await check("000002")).status).toBe(200);
		expect((await check("000001")).status).toBe(400);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10437
	 */
	it("accepts the newest code sent while a checked code is written back", async () => {
		const codes = ["111111", "222222"];
		let sendDuringRestore = false;
		const body = { email: "", type: "sign-in" as const };
		const { auth, client, testUser } = await getTestInstance(
			{
				databaseHooks: {
					verification: {
						create: {
							// Runs after the check found no replacement.
							async before(verification) {
								if (
									!sendDuringRestore ||
									verification.value !== "stored-111111:0"
								) {
									return;
								}
								sendDuringRestore = false;
								vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
								await auth.api.sendVerificationOTP({ body });
							},
						},
					},
				},
				plugins: [
					emailOTP({
						generateOTP: () => codes.shift(),
						async sendVerificationOTP() {},
						storeOTP: {
							async hash(otp) {
								return `stored-${otp}`;
							},
						},
					}),
				],
			},
			{ clientOptions: { plugins: [emailOTPClient()] } },
		);
		body.email = testUser.email;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await auth.api.sendVerificationOTP({ body });

		sendDuringRestore = true;
		vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
		const check = await client.emailOtp.checkVerificationOtp({
			...body,
			otp: "111111",
		});

		expect(codes).toHaveLength(0);
		expect(check.error?.code).toBe("INVALID_OTP");
		const superseded = await client.signIn.emailOtp({
			email: body.email,
			otp: "111111",
		});
		expect(superseded.error?.code).toBe("INVALID_OTP");
		const latest = await client.signIn.emailOtp({
			email: body.email,
			otp: "222222",
		});
		expect(latest.data?.token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11105
	 */
	it("keeps a code sent while an expired code is checked", async () => {
		const codes = ["111111", "222222"];
		let sendDuringCheck = false;
		const body = { email: "", type: "sign-in" as const };
		const { auth, client, testUser } = await getTestInstance(
			{
				databaseHooks: {
					verification: {
						delete: {
							// Runs when the check's lookup drops the expired code.
							async after() {
								if (!sendDuringCheck) return;
								sendDuringCheck = false;
								await auth.api.sendVerificationOTP({ body });
							},
						},
					},
				},
				plugins: [
					emailOTP({
						generateOTP: () => codes.shift(),
						async sendVerificationOTP() {},
					}),
				],
			},
			{ clientOptions: { plugins: [emailOTPClient()] } },
		);
		body.email = testUser.email;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		await auth.api.sendVerificationOTP({ body });

		vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));
		sendDuringCheck = true;
		const stale = await client.signIn.emailOtp({
			email: body.email,
			otp: "111111",
		});

		expect(codes).toHaveLength(0);
		expect(stale.error?.code).toBe("OTP_EXPIRED");
		const latest = await client.signIn.emailOtp({
			email: body.email,
			otp: "222222",
		});
		expect(latest.data?.token).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11181
	 */
	it("leaves one valid code when concurrent hashed sends collide", async () => {
		let arrivals = 0;
		let openBarrier: () => void = () => {};
		const barrier = new Promise<void>((resolve) => {
			openBarrier = resolve;
		});
		const delivered: string[] = [];
		const codes = ["111111", "222222"];
		const { auth, testUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					create: {
						async before() {
							arrivals++;
							if (arrivals === 2) openBarrier();
							if (arrivals <= 2) await barrier;
						},
					},
				},
			},
			plugins: [
				emailOTP({
					storeOTP: "hashed",
					generateOTP: () => codes.shift(),
					async sendVerificationOTP({ otp }) {
						delivered.push(otp);
					},
				}),
			],
		});
		const body = { email: testUser.email, type: "sign-in" as const };

		await Promise.all([
			auth.api.sendVerificationOTP({ body }),
			auth.api.sendVerificationOTP({ body }),
		]);

		expect(delivered).toHaveLength(2);
		const statuses: number[] = [];
		for (const otp of delivered) {
			const res = await auth.api.checkVerificationOTP({
				body: { ...body, otp },
				asResponse: true,
			});
			statuses.push(res.status);
		}
		expect(statuses.sort()).toEqual([200, 400]);
	});

	it("does not read a failed verification create hook as a collision", async () => {
		let failCreate = true;
		const delivered: string[] = [];
		const { auth, testUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					create: {
						async after() {
							if (!failCreate) return;
							failCreate = false;
							throw new Error("create hook failed");
						},
					},
				},
			},
			plugins: [
				emailOTP({
					storeOTP: "encrypted",
					async sendVerificationOTP({ otp }) {
						delivered.push(otp);
					},
				}),
			],
		});

		await expect(
			auth.api.sendVerificationOTP({
				body: { email: testUser.email, type: "sign-in" },
			}),
		).rejects.toThrow("create hook failed");
		expect(delivered).toHaveLength(0);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11181
	 */
	it.for(["default", "unique identifier"] as const)(
		"keeps every delivered code valid when concurrent first sends collide (%s schema)",
		async (schema) => {
			let arrivals = 0;
			let openBarrier: () => void = () => {};
			const barrier = new Promise<void>((resolve) => {
				openBarrier = resolve;
			});
			const delivered: string[] = [];
			const { auth, testUser } = await getTestInstance({
				databaseHooks: {
					verification: {
						create: {
							// Hold the first two inserts until both requests reach them.
							async before() {
								arrivals++;
								if (arrivals === 2) openBarrier();
								if (arrivals <= 2) await barrier;
							},
						},
					},
				},
				plugins: [
					...(schema === "unique identifier"
						? [uniqueVerificationIdentifier()]
						: []),
					emailOTP({
						storeOTP: "encrypted",
						async sendVerificationOTP({ otp }) {
							delivered.push(otp);
						},
					}),
				],
			});
			const body = { email: testUser.email, type: "sign-in" as const };

			await Promise.all([
				auth.api.sendVerificationOTP({ body }),
				auth.api.sendVerificationOTP({ body }),
			]);

			expect(delivered).toHaveLength(2);
			for (const otp of delivered) {
				const res = await auth.api.checkVerificationOTP({
					body: { ...body, otp },
					asResponse: true,
				});
				expect(res.status).toBe(200);
			}
		},
	);
});

describe("email OTP issuance vetoed by a verification hook", () => {
	async function setup() {
		const veto = { active: false };
		const sendVerificationOTP = vi.fn();
		const { auth, testUser, signInWithTestUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					create: {
						async before() {
							return veto.active ? false : undefined;
						},
					},
				},
			},
			plugins: [
				emailOTP({ sendVerificationOTP, changeEmail: { enabled: true } }),
			],
		});
		return { auth, testUser, signInWithTestUser, veto, sendVerificationOTP };
	}

	it("refuses to send a sign-in code that was not stored", async () => {
		const { auth, testUser, veto, sendVerificationOTP } = await setup();
		veto.active = true;

		const res = await auth.api.sendVerificationOTP({
			body: { email: testUser.email, type: "sign-in" },
			asResponse: true,
		});

		expect(res.status).toBe(500);
		expect((await res.json()).code).toBe("FAILED_TO_CREATE_VERIFICATION");
		expect(sendVerificationOTP).not.toHaveBeenCalled();
	});

	it.for(["email-verification", "forget-password"] as const)(
		"does not send a %s code that was not stored, and does not reveal the account",
		async (type) => {
			const { auth, testUser, veto, sendVerificationOTP } = await setup();
			veto.active = true;
			const send = (email: string) =>
				auth.api.sendVerificationOTP({
					body: { email, type },
					asResponse: true,
				});

			const known = await send(testUser.email);
			const unknown = await send("missing@test.com");

			expect(known.status).toBe(200);
			expect(unknown.status).toBe(200);
			expect(await known.json()).toEqual(await unknown.json());
			expect(sendVerificationOTP).not.toHaveBeenCalled();
		},
	);

	it.for(["requestPasswordResetEmailOTP", "forgetPasswordEmailOTP"] as const)(
		"does not send a %s code that was not stored, and does not reveal the account",
		async (endpoint) => {
			const { auth, testUser, veto, sendVerificationOTP } = await setup();
			veto.active = true;
			const request = (email: string) =>
				auth.api[endpoint]({ body: { email }, asResponse: true });

			const known = await request(testUser.email);
			const unknown = await request("missing@test.com");

			expect(known.status).toBe(200);
			expect(unknown.status).toBe(200);
			expect(await known.json()).toEqual(await unknown.json());
			expect(sendVerificationOTP).not.toHaveBeenCalled();
		},
	);

	it("refuses to send a replacement code that was not stored after a colliding send", async () => {
		const delivered: string[] = [];
		const codes = ["111111", "222222"];
		let sendDuringCreate: (() => Promise<unknown>) | undefined;
		const { auth, testUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					create: {
						// Store a concurrent send's code between this send's delete and create.
						async before() {
							const send = sendDuringCreate;
							sendDuringCreate = undefined;
							await send?.();
						},
					},
					update: {
						async before() {
							return false;
						},
					},
				},
			},
			plugins: [
				emailOTP({
					storeOTP: "hashed",
					generateOTP: () => codes.shift(),
					async sendVerificationOTP({ otp }) {
						delivered.push(otp);
					},
				}),
			],
		});
		const body = { email: testUser.email, type: "sign-in" as const };
		sendDuringCreate = () => auth.api.sendVerificationOTP({ body });

		const res = await auth.api.sendVerificationOTP({ body, asResponse: true });

		expect(res.status).toBe(500);
		expect((await res.json()).code).toBe("FAILED_TO_CREATE_VERIFICATION");
		expect(delivered).toEqual(["222222"]);
		const stored = await auth.api.checkVerificationOTP({
			body: { ...body, otp: "222222" },
			asResponse: true,
		});
		expect(stored.status).toBe(200);
	});

	it("sends a new code when the code being reused is consumed before its expiry is extended", async () => {
		const delivered: string[] = [];
		let consumeOnUpdate = false;
		const { auth, testUser } = await getTestInstance({
			databaseHooks: {
				verification: {
					update: {
						// Consume the code between the reuse read and its expiry update.
						async before() {
							if (!consumeOnUpdate) return;
							consumeOnUpdate = false;
							const ctx = await auth.$context;
							await ctx.internalAdapter.deleteVerificationByIdentifier(
								`sign-in-otp-${testUser.email}`,
							);
						},
					},
				},
			},
			plugins: [
				emailOTP({
					resendStrategy: "reuse",
					async sendVerificationOTP({ otp }) {
						delivered.push(otp);
					},
				}),
			],
		});
		const body = { email: testUser.email, type: "sign-in" as const };
		await auth.api.sendVerificationOTP({ body });
		consumeOnUpdate = true;

		await auth.api.sendVerificationOTP({ body });

		expect(delivered).toHaveLength(2);
		expect(delivered[1]).not.toBe(delivered[0]);
		const res = await auth.api.checkVerificationOTP({
			body: { ...body, otp: delivered[1]! },
			asResponse: true,
		});
		expect(res.status).toBe(200);
	});

	it("completes sign-up without sending a sign-up code that was not stored", async () => {
		const veto = { active: false };
		const sendVerificationOTP = vi.fn();
		const { auth } = await getTestInstance({
			databaseHooks: {
				verification: {
					create: {
						async before() {
							return veto.active ? false : undefined;
						},
					},
				},
			},
			plugins: [
				emailOTP({ sendVerificationOTP, sendVerificationOnSignUp: true }),
			],
		});
		sendVerificationOTP.mockClear();
		veto.active = true;

		const res = await auth.api.signUpEmail({
			body: { email: "new@test.com", password: "password123", name: "new" },
			asResponse: true,
		});

		expect(res.status).toBe(200);
		expect((await res.json()).user.email).toBe("new@test.com");
		expect(sendVerificationOTP).not.toHaveBeenCalled();
	});

	it("does not send a change-email code that was not stored, and does not reveal the address", async () => {
		const { auth, signInWithTestUser, veto, sendVerificationOTP } =
			await setup();
		const { headers } = await signInWithTestUser();
		await auth.api.signUpEmail({
			body: { email: "taken@test.com", password: "password123", name: "t" },
		});
		veto.active = true;
		const request = (newEmail: string) =>
			auth.api.requestEmailChangeEmailOTP({
				body: { newEmail },
				headers,
				asResponse: true,
			});

		const free = await request("free@test.com");
		const taken = await request("taken@test.com");

		expect(free.status).toBe(200);
		expect(taken.status).toBe(200);
		expect(await free.json()).toEqual(await taken.json());
		expect(sendVerificationOTP).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11395
 */
describe("email-otp send-verification-otp for an already verified address", async () => {
	let otp = "";
	const sendVerificationOTP = vi.fn(async ({ otp: _otp }: { otp: string }) => {
		otp = _otp;
	});
	const { auth, client, testUser, signInWithTestUser, signInWithUser } =
		await getTestInstance(
			{
				plugins: [
					emailOTP({
						sendVerificationOTP,
						changeEmail: { enabled: true, verifyCurrentEmail: true },
					}),
				],
				emailVerification: {
					autoSignInAfterVerification: true,
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
			},
		);
	const ctx = await auth.$context;
	const identifier = toOTPIdentifier("email-verification", testUser.email);
	afterEach(() =>
		ctx.internalAdapter.deleteVerificationByIdentifier(identifier),
	);

	const sendWithoutSession = (email: string, cookie?: string) =>
		auth.handler(
			new Request(
				"http://localhost:3000/api/auth/email-otp/send-verification-otp",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						...(cookie ? { cookie, origin: "http://localhost:3000" } : {}),
					},
					body: JSON.stringify({ email, type: "email-verification" }),
				},
			),
		);

	beforeAll(async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		const verified = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp,
		});
		expect(verified.data?.user.emailVerified).toBe(true);
		sendVerificationOTP.mockClear();
	});

	it("should still send to an unverified address for a caller with no session", async () => {
		const email = "still-unverified@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "unverified" },
		});
		sendVerificationOTP.mockClear();

		const res = await sendWithoutSession(email);

		expect(res.status).toBe(200);
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
	});

	it("should answer a caller with no session like an unknown address", async () => {
		sendVerificationOTP.mockClear();

		const verifiedRes = await sendWithoutSession(testUser.email);
		const unknownRes = await sendWithoutSession("nobody@test.com");

		expect(verifiedRes.status).toBe(200);
		expect(unknownRes.status).toBe(200);
		expect(await verifiedRes.json()).toEqual(await unknownRes.json());
		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(identifier),
		).toBeTruthy();
	});

	it("should return the same headers for verified, unverified and unknown addresses", async () => {
		const email = "headers-unverified@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "headers" },
		});
		const bogusCookie = "better-auth.session_data=bogus";

		const [verified, unverified, unknown] = await Promise.all([
			sendWithoutSession(testUser.email, bogusCookie),
			sendWithoutSession(email, bogusCookie),
			sendWithoutSession("nobody-headers@test.com", bogusCookie),
		]);

		expect(verified.headers.get("set-cookie")).toBe(
			unknown.headers.get("set-cookie"),
		);
		expect(unverified.headers.get("set-cookie")).toBe(
			unknown.headers.get("set-cookie"),
		);
	});

	it("should not send when the session belongs to a different user", async () => {
		await auth.api.signUpEmail({
			body: {
				email: "someone-else@test.com",
				password: "password",
				name: "other",
			},
		});
		const { headers } = await signInWithUser(
			"someone-else@test.com",
			"password",
		);
		sendVerificationOTP.mockClear();

		const res = await client.emailOtp.sendVerificationOtp(
			{ email: testUser.email, type: "email-verification" },
			{ headers },
		);

		expect(res.data?.success).toBe(true);
		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(identifier),
		).toBeTruthy();
	});

	it("should still send to the owner and accept the code as the change-email step-up", async () => {
		const { headers } = await signInWithTestUser();
		sendVerificationOTP.mockClear();

		const res = await client.emailOtp.sendVerificationOtp(
			{ email: testUser.email, type: "email-verification" },
			{ headers },
		);
		expect(res.data?.success).toBe(true);
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);

		const change = await client.emailOtp.requestEmailChange(
			{ newEmail: "step-up-new@test.com", otp },
			{ headers },
		);
		expect(change.data?.success).toBe(true);
	});

	it("should still send for a server-side call with no request or headers", async () => {
		sendVerificationOTP.mockClear();

		const res = await auth.api.sendVerificationOTP({
			body: { email: testUser.email, type: "email-verification" },
		});

		expect(res.success).toBe(true);
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
		await ctx.internalAdapter.deleteVerificationByIdentifier(identifier);
	});

	it("should not send for a call that carries headers but no session", async () => {
		sendVerificationOTP.mockClear();

		const res = await auth.api.sendVerificationOTP({
			body: { email: testUser.email, type: "email-verification" },
			headers: new Headers({ "user-agent": "test" }),
		});

		expect(res.success).toBe(true);
		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(identifier),
		).toBeTruthy();
	});

	async function fourthWrongCode(
		submit: () => Promise<{ error: { code?: string } | null }>,
	) {
		for (let i = 0; i < 3; i++) {
			expect((await submit()).error?.code).toBe("INVALID_OTP");
		}
		return (await submit()).error?.code;
	}

	it("should lock out check-verification-otp for a verified address like an unverified one", async () => {
		const email = "lockout-check@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "lockout-check" },
		});
		const results = [];
		for (const address of [testUser.email, email]) {
			await sendWithoutSession(address);
			results.push(
				await fourthWrongCode(() =>
					client.emailOtp.checkVerificationOtp({
						email: address,
						type: "email-verification",
						otp: "wrong-otp",
					}),
				),
			);
		}
		expect(results).toEqual(["TOO_MANY_ATTEMPTS", "TOO_MANY_ATTEMPTS"]);
	});

	it("should lock out verify-email for a verified address like an unverified one", async () => {
		const email = "lockout-verify@test.com";
		await auth.api.signUpEmail({
			body: { email, password: "password", name: "lockout-verify" },
		});
		const results = [];
		for (const address of [testUser.email, email]) {
			await sendWithoutSession(address);
			results.push(
				await fourthWrongCode(() =>
					client.emailOtp.verifyEmail({ email: address, otp: "wrong-otp" }),
				),
			);
		}
		expect(results).toEqual(["TOO_MANY_ATTEMPTS", "TOO_MANY_ATTEMPTS"]);
	});

	it("should treat a differently cased verified address the same", async () => {
		const upper = testUser.email.toUpperCase();
		sendVerificationOTP.mockClear();

		const res = await sendWithoutSession(upper);

		expect(res.status).toBe(200);
		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(identifier),
		).toBeTruthy();

		const { headers } = await signInWithTestUser();
		const owned = await client.emailOtp.sendVerificationOtp(
			{ email: upper, type: "email-verification" },
			{ headers },
		);

		expect(owned.data?.success).toBe(true);
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
		expect(sendVerificationOTP).toHaveBeenCalledWith(
			expect.objectContaining({
				email: testUser.email,
				type: "email-verification",
			}),
			expect.anything(),
		);
		expect(
			await ctx.internalAdapter.findVerificationValue(identifier),
		).toBeTruthy();
		await ctx.internalAdapter.deleteVerificationByIdentifier(identifier);
	});

	it("should leave sign-in and forget-password codes for a verified address unchanged", async () => {
		sendVerificationOTP.mockClear();

		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "sign-in",
		});
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "forget-password",
		});

		expect(sendVerificationOTP).toHaveBeenCalledTimes(2);
	});

	it("should not send on sign-up when a database hook already verified the email", async () => {
		const hookedSend = vi.fn(async () => {});
		const { client: hookedClient } = await getTestInstance(
			{
				emailVerification: { sendOnSignUp: true },
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: { ...user, emailVerified: true },
							}),
						},
					},
				},
				plugins: [
					emailOTP({
						sendVerificationOTP: hookedSend,
						overrideDefaultEmailVerification: true,
					}),
				],
			},
			{ disableTestUser: true, clientOptions: { plugins: [emailOTPClient()] } },
		);

		const res = await hookedClient.signUp.email({
			email: "hook-verified@test.com",
			password: "password",
			name: "hook-verified",
		});

		expect(res.data?.user.emailVerified).toBe(true);
		expect(hookedSend).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11395
 */
describe("email-otp sendVerificationOnSignUp for an existing email", async () => {
	let otp = "";
	const sendVerificationOTP = vi.fn(async ({ otp: _otp }: { otp: string }) => {
		otp = _otp;
	});
	const { auth, client, testUser } = await getTestInstance(
		{
			emailAndPassword: { enabled: true, requireEmailVerification: true },
			plugins: [
				emailOTP({
					sendVerificationOTP,
					sendVerificationOnSignUp: true,
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);
	const ctx = await auth.$context;

	beforeAll(async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		const verified = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp,
		});
		expect(verified.data?.user.emailVerified).toBe(true);
	});

	it("should send the sign-up code to a newly created user", async () => {
		sendVerificationOTP.mockClear();

		const res = await client.signUp.email({
			email: "fresh-signup@test.com",
			password: "password",
			name: "fresh",
		});

		expect(res.data?.user.email).toBe("fresh-signup@test.com");
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
	});

	it("should still send when sign-up is attempted with an existing unverified email", async () => {
		const email = "unverified-again@test.com";
		await client.signUp.email({ email, password: "password", name: "first" });
		sendVerificationOTP.mockClear();

		const res = await client.signUp.email({
			email,
			password: "other-password",
			name: "second",
		});

		expect(res.error).toBeNull();
		expect(sendVerificationOTP).toHaveBeenCalledTimes(1);
		expect(
			await ctx.internalAdapter.findVerificationValue(
				toOTPIdentifier("email-verification", email),
			),
		).toBeTruthy();
	});

	it("should not send a code when sign-up is attempted with a verified user's email", async () => {
		sendVerificationOTP.mockClear();

		const res = await client.signUp.email({
			email: testUser.email,
			password: "another-password",
			name: "impostor",
		});

		expect(res.error).toBeNull();
		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(
				toOTPIdentifier("email-verification", testUser.email),
			),
		).toBeTruthy();
	});

	it("should lock out verify-email after sign-up with a verified email like a new one", async () => {
		const results = [];
		for (const email of [testUser.email, "lockout-signup@test.com"]) {
			await client.signUp.email({ email, password: "password", name: "x" });
			let code: string | undefined;
			for (let i = 0; i < 4; i++) {
				code = (await client.emailOtp.verifyEmail({ email, otp: "wrong-otp" }))
					.error?.code;
			}
			results.push(code);
		}
		expect(results).toEqual(["TOO_MANY_ATTEMPTS", "TOO_MANY_ATTEMPTS"]);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11395
 */
describe("email-otp overrideDefaultEmailVerification for a verified address", async () => {
	let otp = "";
	const sendVerificationOTP = vi.fn(async ({ otp: _otp }: { otp: string }) => {
		otp = _otp;
	});
	const { auth, client, testUser } = await getTestInstance(
		{
			emailAndPassword: { enabled: true },
			plugins: [
				emailOTP({
					sendVerificationOTP,
					overrideDefaultEmailVerification: true,
				}),
			],
		},
		{
			clientOptions: {
				plugins: [emailOTPClient()],
			},
		},
	);
	const ctx = await auth.$context;

	beforeAll(async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		const verified = await client.emailOtp.verifyEmail({
			email: testUser.email,
			otp,
		});
		expect(verified.data?.user.emailVerified).toBe(true);
	});

	it("should not send through the override for a verified address without a session", async () => {
		const found = await ctx.internalAdapter.findUserByEmail(testUser.email);
		sendVerificationOTP.mockClear();

		const { emailVerification } = ctx.options as BetterAuthOptions;
		await runWithRequestState(new WeakMap(), () =>
			emailVerification!.sendVerificationEmail!(
				{
					user: found!.user,
					url: "http://localhost:3000/verify",
					token: "token",
				},
				new Request("http://localhost:3000/api/auth/change-email"),
			),
		);

		expect(sendVerificationOTP).not.toHaveBeenCalled();
		expect(
			await ctx.internalAdapter.findVerificationValue(
				toOTPIdentifier("email-verification", testUser.email),
			),
		).toBeTruthy();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11395
 */
describe("email-otp reuse of a code kept for a verified address", async () => {
	const otps: string[] = [];
	const { auth, client, testUser, signInWithTestUser } = await getTestInstance(
		{
			plugins: [
				emailOTP({
					async sendVerificationOTP({ otp }) {
						otps.push(otp);
					},
					resendStrategy: "reuse",
				}),
			],
		},
		{ clientOptions: { plugins: [emailOTPClient()] } },
	);

	it("should mail the kept code only to its owner, and it verifies", async () => {
		await client.emailOtp.sendVerificationOtp({
			email: testUser.email,
			type: "email-verification",
		});
		await client.emailOtp.verifyEmail({ email: testUser.email, otp: otps[0]! });
		otps.length = 0;

		await auth.api.sendVerificationOTP({
			body: { email: testUser.email, type: "email-verification" },
			headers: new Headers({ "user-agent": "test" }),
		});
		expect(otps).toEqual([]);

		const { headers } = await signInWithTestUser();
		await client.emailOtp.sendVerificationOtp(
			{ email: testUser.email, type: "email-verification" },
			{ headers },
		);
		expect(otps).toHaveLength(1);
		const check = await client.emailOtp.checkVerificationOtp({
			email: testUser.email,
			type: "email-verification",
			otp: otps[0]!,
		});
		expect(check.data?.success).toBe(true);
	});
});
