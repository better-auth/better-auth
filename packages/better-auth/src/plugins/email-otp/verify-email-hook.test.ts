import { APIError } from "@better-auth/core/error";
import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { emailOTP } from ".";
import { emailOTPClient } from "./client";

describe("email OTP verification hooks", () => {
	it("keeps the OTP when beforeEmailVerification rejects verification", async () => {
		let otp = "";
		let rejectVerification = true;
		const { auth, client } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
					}),
				],
				emailVerification: {
					async beforeEmailVerification() {
						if (rejectVerification) {
							throw APIError.from("BAD_REQUEST", {
								message: "Verification blocked",
								code: "VERIFICATION_BLOCKED",
							});
						}
					},
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		const email = "hook-otp@test.com";
		await auth.api.signUpEmail({
			body: {
				email,
				password: "password123",
				name: "Hook OTP",
			},
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		expect(otp).toHaveLength(6);

		const blocked = await client.emailOtp.verifyEmail({ email, otp });
		expect(blocked.error?.status).toBe(400);

		rejectVerification = false;
		const verified = await client.emailOtp.verifyEmail({ email, otp });
		expect(verified.error).toBeNull();
		expect(verified.data?.status).toBe(true);
		expect(verified.data?.user.emailVerified).toBe(true);
	});

	it("keeps a change-email OTP when beforeEmailVerification rejects the change", async () => {
		let otp = "";
		let rejectChange = true;
		const { auth, client, signInWithUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
						changeEmail: { enabled: true },
					}),
				],
				emailVerification: {
					async beforeEmailVerification() {
						if (rejectChange) {
							throw APIError.from("BAD_REQUEST", {
								message: "Change blocked",
								code: "CHANGE_BLOCKED",
							});
						}
					},
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		await auth.api.signUpEmail({
			body: {
				email: "change-hook@test.com",
				password: "password123",
				name: "Change Hook",
			},
		});
		const { headers } = await signInWithUser(
			"change-hook@test.com",
			"password123",
		);
		await client.emailOtp.requestEmailChange(
			{ newEmail: "change-hook-new@test.com" },
			{ headers },
		);
		const blocked = await client.emailOtp.changeEmail(
			{ newEmail: "change-hook-new@test.com", otp },
			{ headers },
		);
		expect(blocked.error?.status).toBe(400);

		rejectChange = false;
		const changed = await client.emailOtp.changeEmail(
			{ newEmail: "change-hook-new@test.com", otp },
			{ headers },
		);
		expect(changed.error).toBeNull();
		expect(changed.data?.success).toBe(true);
	});

	it("keeps a change-email OTP when the new address is already in use", async () => {
		let otp = "";
		const { auth, client, signInWithUser } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
						changeEmail: { enabled: true },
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

		await auth.api.signUpEmail({
			body: {
				email: "taken-owner@test.com",
				password: "password123",
				name: "Taken Owner",
			},
		});
		await auth.api.signUpEmail({
			body: {
				email: "taken-target@test.com",
				password: "password123",
				name: "Taken Target",
			},
		});
		const { headers } = await signInWithUser(
			"taken-owner@test.com",
			"password123",
		);
		await client.emailOtp.requestEmailChange(
			{ newEmail: "taken-free@test.com" },
			{ headers },
		);
		const issued = otp;
		await auth.api.signUpEmail({
			body: {
				email: "taken-free@test.com",
				password: "password123",
				name: "Taken Free",
			},
		});
		const blocked = await client.emailOtp.changeEmail(
			{ newEmail: "taken-free@test.com", otp: issued },
			{ headers },
		);
		expect(blocked.error?.status).toBe(400);

		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserByEmail(
			"taken-owner@test.com",
		);
		expect(stored?.user.email).toBe("taken-owner@test.com");

		// The address is still taken, but the same code must still be usable
		// once that conflict is gone. Deleting the other account is enough.
		const taken = await context.internalAdapter.findUserByEmail(
			"taken-free@test.com",
		);
		await context.internalAdapter.deleteUser(taken!.user.id);
		const changed = await client.emailOtp.changeEmail(
			{ newEmail: "taken-free@test.com", otp: issued },
			{ headers },
		);
		expect(changed.error).toBeNull();
		expect(changed.data?.success).toBe(true);
	});

	it("does not restore a spent OTP after the user write commits", async () => {
		let otp = "";
		const { auth, client } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
					}),
				],
				databaseHooks: {
					user: {
						update: {
							after: async () => {
								throw new Error("after update failed");
							},
						},
					},
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		const email = "after-hook@test.com";
		await auth.api.signUpEmail({
			body: {
				email,
				password: "password123",
				name: "After Hook",
			},
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		const failed = await client.emailOtp.verifyEmail({ email, otp });
		expect(failed.error).not.toBeNull();

		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserByEmail(email);
		expect(stored?.user.emailVerified).toBe(true);

		const retry = await client.emailOtp.verifyEmail({ email, otp });
		expect(retry.error?.code).toBe("INVALID_OTP");
	});

	it("does not replace a newer OTP when restoring a failed verification", async () => {
		let otp = "";
		let rejectVerification = true;
		const issuedOtps = ["111111", "222222"];
		const { auth, client } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						generateOTP: () => issuedOtps.shift() ?? "333333",
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
					}),
				],
				emailVerification: {
					async beforeEmailVerification() {
						if (rejectVerification) {
							await client.emailOtp.sendVerificationOtp({
								email: "newer-otp@test.com",
								type: "email-verification",
							});
							throw APIError.from("BAD_REQUEST", {
								message: "Verification blocked",
								code: "VERIFICATION_BLOCKED",
							});
						}
					},
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		const email = "newer-otp@test.com";
		await auth.api.signUpEmail({
			body: {
				email,
				password: "password123",
				name: "Newer OTP",
			},
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		const firstOtp = otp;
		const blocked = await client.emailOtp.verifyEmail({
			email,
			otp: firstOtp,
		});
		expect(blocked.error?.status).toBe(400);
		expect(otp).not.toBe(firstOtp);

		rejectVerification = false;
		const stale = await client.emailOtp.verifyEmail({
			email,
			otp: firstOtp,
		});
		expect(stale.error?.code).toBe("INVALID_OTP");
		const verified = await client.emailOtp.verifyEmail({ email, otp });
		expect(verified.error).toBeNull();
		expect(verified.data?.user.emailVerified).toBe(true);
	});

	it("keeps the OTP when a user hook leaves the email unverified", async () => {
		let otp = "";
		const { auth, client } = await getTestInstance(
			{
				plugins: [
					emailOTP({
						async sendVerificationOTP({ otp: issued }) {
							otp = issued;
						},
					}),
				],
				databaseHooks: {
					user: {
						update: {
							before: async (user) => ({
								data: {
									...user,
									emailVerified: false,
								},
							}),
						},
					},
				},
			},
			{
				clientOptions: {
					plugins: [emailOTPClient()],
				},
				disableTestUser: true,
			},
		);

		const email = "hook-unverified@test.com";
		await auth.api.signUpEmail({
			body: {
				email,
				password: "password123",
				name: "Hook Unverified",
			},
		});
		await client.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		const blocked = await client.emailOtp.verifyEmail({ email, otp });
		expect(blocked.error).not.toBeNull();

		const stored = await (await auth.$context).internalAdapter.findUserByEmail(
			email,
		);
		expect(stored?.user.emailVerified).toBe(false);

		const retry = await client.emailOtp.verifyEmail({ email, otp });
		expect(retry.error?.code).not.toBe("INVALID_OTP");
	});
});
