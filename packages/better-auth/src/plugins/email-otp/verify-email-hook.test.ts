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
});
