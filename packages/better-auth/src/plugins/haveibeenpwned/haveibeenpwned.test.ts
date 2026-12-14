import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { admin } from "../admin/admin";
import { adminClient } from "../admin/client";
import { emailOTP } from "../email-otp";
import { emailOTPClient } from "../email-otp/client";
import { phoneNumber } from "../phone-number";
import { phoneNumberClient } from "../phone-number/client";
import { haveIBeenPwned, isPasswordCompromised } from "./index";

const RANGE_URL = "https://api.pwnedpasswords.com/range/";
const RANGE_URL_PATTERN =
	/^https:\/\/api\.pwnedpasswords\.com\/range\/([0-9A-F]{5})$/;

const compromisedPassword = "123456789";
const compromisedSuffix = "C1D808E04732ADF679965CCC34CA7AE3441";
const safePassword = "Str0ng!P@ssw0rd";

/**
 * Range API bodies keyed by SHA-1 prefix. Each comment gives the password and
 * its SHA-1 hash split into the prefix and the suffix, computed independently
 * of the plugin's hash utility.
 */
const rangeBodies: Record<string, string> = {
	// "123456789": F7C3B C1D808E04732ADF679965CCC34CA7AE3441
	F7C3B: [
		"0018A45C4D1DEF81644B54AB7F969B88D65:3",
		`${compromisedSuffix}:42`,
		"FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:0",
	].join("\n"),
	// "Str0ng!P@ssw0rd": F7518 948470D17A75966EEC68E84A3A23428A1BB
	F7518: [
		"0018A45C4D1DEF81644B54AB7F969B88D65:3",
		`${compromisedSuffix}:42`,
		"948470D17A75966EEC68E84A3A23428A1BA:7",
	].join("\n"),
	// "": DA39A 3EE5E6B4B0D3255BFEF95601890AFD80709
	DA39A: [
		"0018A45C4D1DEF81644B54AB7F969B88D65:3",
		"3EE5E6B4B0D3255BFEF95601890AFD80709:42",
	].join("\n"),
};

/** Per-test responses that replace `rangeBodies` for one prefix. */
const rangeOverrides = new Map<string, () => Response>();
const unexpectedFetches: string[] = [];

// The plugin turns a failed fetch into a 500, so a rejected request can still
// satisfy an error assertion. Record it here so that afterEach reports it.
const fetchSpy = vi
	.spyOn(globalThis, "fetch")
	.mockImplementation(async (input, init) => {
		const request = input instanceof Request ? input : undefined;
		const url = request?.url ?? String(input);
		const method = init?.method ?? request?.method ?? "GET";
		const headers = new Headers(init?.headers ?? request?.headers);
		const prefix = RANGE_URL_PATTERN.exec(url)?.[1] ?? "";
		const override = rangeOverrides.get(prefix);
		const body = rangeBodies[prefix];

		let problem: string | undefined;
		if (!prefix) problem = "not a range API URL";
		else if (method !== "GET") problem = "expected GET";
		else if (headers.get("Add-Padding") !== "true") {
			problem = "expected Add-Padding: true";
		} else if (!override && body === undefined) {
			problem = "no range response for this prefix";
		}
		if (problem) {
			const message = `Unexpected fetch ${method} ${url}: ${problem}`;
			unexpectedFetches.push(message);
			throw new Error(message);
		}
		return override ? override() : new Response(body);
	});

function requestedURLs() {
	return fetchSpy.mock.calls.map(([input]) =>
		input instanceof Request ? input.url : String(input),
	);
}

beforeEach(() => {
	fetchSpy.mockClear();
	rangeOverrides.clear();
});

function expectNoUnexpectedFetches() {
	expect(unexpectedFetches.splice(0)).toEqual([]);
}

afterEach(expectNoUnexpectedFetches);

afterAll(() => {
	fetchSpy.mockRestore();
	expectNoUnexpectedFetches();
});

describe("have-i-been-pwned", async () => {
	const { client, auth } = await getTestInstance(
		{
			plugins: [haveIBeenPwned()],
		},
		{
			disableTestUser: true,
		},
	);
	const ctx = await auth.$context;

	it("should prevent account creation with compromised password", async () => {
		const email = "compromised-sign-up@example.com";

		const result = await client.signUp.email({
			email,
			password: compromisedPassword,
			name: "Test User",
		});
		const user = await ctx.internalAdapter.findUserByEmail(email);
		expect(user).toBeNull();
		expect(result.error).not.toBeNull();
		expect(result.error?.status).toBe(400);
		expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
	});

	it("should allow account creation with strong, uncompromised password", async () => {
		const result = await client.signUp.email({
			email: "safe-sign-up@example.com",
			password: safePassword,
			name: "Test User",
		});

		expect(result.error).toBeNull();
		expect(result.data?.user).toBeDefined();
		expect(requestedURLs()).toEqual([`${RANGE_URL}F7518`]);
	});

	it("should prevent password update to compromised password", async () => {
		const res = await client.signUp.email({
			email: "change-password@example.com",
			password: safePassword,
			name: "Test User",
		});
		expect(res.error).toBeNull();

		const result = await client.changePassword(
			{
				currentPassword: safePassword,
				newPassword: compromisedPassword,
			},
			{
				headers: {
					authorization: `Bearer ${res.data?.token}`,
				},
			},
		);
		expect(result.error?.status).toBe(400);
		expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12872
	 */
	it("should hash a password outside a request without checking it", async () => {
		const hash = await ctx.password.hash(compromisedPassword);

		await expect(
			ctx.password.verify({ hash, password: compromisedPassword }),
		).resolves.toBe(true);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	describe("when enabled is false", () => {
		it("should allow account creation with compromised password", async () => {
			const { client } = await getTestInstance(
				{
					plugins: [haveIBeenPwned({ enabled: false })],
				},
				{
					disableTestUser: true,
				},
			);

			const result = await client.signUp.email({
				email: "disabled-sign-up@example.com",
				password: compromisedPassword,
				name: "Test User",
			});

			expect(result.error).toBeNull();
			expect(result.data?.user).toBeDefined();
			expect(fetchSpy).not.toHaveBeenCalled();
		});
	});

	describe("reset password with email OTP", () => {
		it("should reject a compromised password on /email-otp/reset-password", async () => {
			let otp = "";
			const { client } = await getTestInstance(
				{
					plugins: [
						haveIBeenPwned(),
						emailOTP({
							async sendVerificationOTP({ otp: _otp }) {
								otp = _otp;
							},
						}),
					],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [emailOTPClient()],
					},
				},
			);
			const email = "email-otp@example.com";
			const signUp = await client.signUp.email({
				email,
				password: safePassword,
				name: "Test User",
			});
			expect(signUp.error).toBeNull();
			const request = await client.emailOtp.requestPasswordReset({ email });
			expect(request.error).toBeNull();

			const result = await client.emailOtp.resetPassword({
				email,
				otp,
				password: compromisedPassword,
			});

			expect(result.error?.status).toBe(400);
			expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
		});
	});

	describe("reset password with phone number OTP", () => {
		it("should reject a compromised password on /phone-number/reset-password", async () => {
			let resetOtp = "";
			let signUpOtp = "";
			const { client } = await getTestInstance(
				{
					plugins: [
						haveIBeenPwned(),
						phoneNumber({
							async sendOTP({ code }) {
								signUpOtp = code;
							},
							sendPasswordResetOTP({ code }) {
								resetOtp = code;
							},
							signUpOnVerification: {
								getTempEmail(phone) {
									return `temp-${phone}@example.com`;
								},
							},
						}),
					],
				},
				{
					disableTestUser: true,
					clientOptions: {
						plugins: [phoneNumberClient()],
					},
				},
			);
			const phone = "+15550000001";
			const sent = await client.phoneNumber.sendOtp({ phoneNumber: phone });
			expect(sent.error).toBeNull();
			const verified = await client.phoneNumber.verify({
				phoneNumber: phone,
				code: signUpOtp,
			});
			expect(verified.error).toBeNull();
			const request = await client.phoneNumber.requestPasswordReset({
				phoneNumber: phone,
			});
			expect(request.error).toBeNull();

			const result = await client.phoneNumber.resetPassword({
				phoneNumber: phone,
				otp: resetOtp,
				newPassword: compromisedPassword,
			});

			expect(result.error?.status).toBe(400);
			expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
		});
	});

	describe("admin password endpoints", async () => {
		const { client, signInWithUser } = await getTestInstance(
			{
				plugins: [haveIBeenPwned(), admin()],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: {
									...user,
									...(user.name === "Admin" ? { role: "admin" } : {}),
								},
							}),
						},
					},
				},
			},
			{
				disableTestUser: true,
				clientOptions: {
					plugins: [adminClient()],
				},
			},
		);
		const adminEmail = "admin@example.com";
		let adminHeaders = new Headers();

		beforeAll(async () => {
			const signUp = await client.signUp.email({
				email: adminEmail,
				password: safePassword,
				name: "Admin",
			});
			expectNoUnexpectedFetches();
			expect(signUp.error).toBeNull();
			const { headers } = await signInWithUser(adminEmail, safePassword);
			adminHeaders = headers;
		});

		it("should reject a compromised password on /admin/create-user", async () => {
			const result = await client.admin.createUser(
				{
					name: "Created User",
					email: "admin-create@example.com",
					password: compromisedPassword,
				},
				{ headers: adminHeaders },
			);

			expect(result.error?.status).toBe(400);
			expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
		});

		it("should reject a compromised password on /admin/set-user-password", async () => {
			const createRes = await client.admin.createUser(
				{
					name: "Target User",
					email: "admin-set@example.com",
					password: safePassword,
				},
				{ headers: adminHeaders },
			);
			expect(createRes.error).toBeNull();
			const userId = createRes.data?.user.id || "";

			const result = await client.admin.setUserPassword(
				{
					userId,
					newPassword: compromisedPassword,
				},
				{ headers: adminHeaders },
			);

			expect(result.error?.status).toBe(400);
			expect(result.error?.code).toBe("PASSWORD_COMPROMISED");
		});
	});
});

/**
 * @see https://haveibeenpwned.com/API/v3#PwnedPasswords
 */
describe("isPasswordCompromised", () => {
	it("should report a compromised password", async () => {
		await expect(isPasswordCompromised(compromisedPassword)).resolves.toBe(
			true,
		);
		expect(requestedURLs()).toEqual([`${RANGE_URL}F7C3B`]);
	});

	it("should report a safe password", async () => {
		await expect(isPasswordCompromised(safePassword)).resolves.toBe(false);
		expect(requestedURLs()).toEqual([`${RANGE_URL}F7518`]);
	});

	it("should ignore padded entries with a zero count", async () => {
		rangeOverrides.set("F7C3B", () => new Response(`${compromisedSuffix}:0\n`));

		await expect(isPasswordCompromised(compromisedPassword)).resolves.toBe(
			false,
		);
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it("should match lowercase hash suffixes in CRLF responses", async () => {
		rangeOverrides.set(
			"F7C3B",
			() => new Response(`${compromisedSuffix.toLowerCase()}:1\r\n`),
		);

		await expect(isPasswordCompromised(compromisedPassword)).resolves.toBe(
			true,
		);
	});

	it("should check an empty password", async () => {
		await expect(isPasswordCompromised("")).resolves.toBe(true);
		expect(requestedURLs()).toEqual([`${RANGE_URL}DA39A`]);
	});

	it("should throw an API error when the service cannot complete the check", async () => {
		rangeOverrides.set("F7C3B", () => new Response(null, { status: 503 }));

		await expect(
			isPasswordCompromised(compromisedPassword),
		).rejects.toMatchObject({
			status: "INTERNAL_SERVER_ERROR",
			body: {
				message: "Failed to check password. Status: 503",
			},
		});
	});

	it("should hide unexpected service errors", async () => {
		rangeOverrides.set("F7C3B", () => {
			throw new Error("network unavailable");
		});

		await expect(
			isPasswordCompromised(compromisedPassword),
		).rejects.toMatchObject({
			status: "INTERNAL_SERVER_ERROR",
			body: {
				message: "Failed to check password. Please try again later.",
			},
		});
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it.each(["", "   ", "invalid"])(
		"should reject an invalid compromise count %#",
		async (compromiseCount) => {
			rangeOverrides.set(
				"F7C3B",
				() => new Response(`${compromisedSuffix}:${compromiseCount}\n`),
			);

			await expect(
				isPasswordCompromised(compromisedPassword),
			).rejects.toMatchObject({
				status: "INTERNAL_SERVER_ERROR",
				body: {
					message: "Failed to check password. Please try again later.",
				},
			});
			expect(fetchSpy).toHaveBeenCalledOnce();
		},
	);
});
