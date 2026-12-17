import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { emailOTP } from "better-auth/plugins/email-otp";
import {
	TWO_FACTOR_ERROR_CODES,
	twoFactor,
} from "better-auth/plugins/two-factor";
import { getTestInstance } from "better-auth/test";
import { assert, describe, expect, it } from "vitest";
import { apiKey } from ".";

/**
 * Sessions synthesized from an API key have no session-store row, so routes
 * that read the request's session must not turn them into session cookies.
 */
describe("API-key sessions on session routes", () => {
	async function setup() {
		let emailCode = "";
		const instance = await getTestInstance({
			session: {
				cookieCache: {
					enabled: true,
				},
			},
			plugins: [
				apiKey({
					enableSessionForAPIKeys: true,
				}),
				twoFactor(),
				emailOTP({
					sendVerificationOTP: async ({ otp }) => {
						emailCode = otp;
					},
				}),
			],
		});
		const { headers, user } = await instance.signInWithTestUser();
		const created = await instance.auth.api.createApiKey({
			body: {
				name: "automation",
			},
			headers,
		});
		const apiKeyHeaders = new Headers({
			"x-api-key": created.key,
		});
		return {
			...instance,
			headers,
			user,
			apiKeyHeaders,
			readEmailOTP: () => emailCode,
		};
	}

	it("does not write session cookies when updating the user", async () => {
		const { auth, user, apiKeyHeaders } = await setup();

		const { headers } = await auth.api.updateUser({
			body: {
				name: "Renamed with a key",
			},
			headers: apiKeyHeaders,
			returnHeaders: true,
		});

		expect(headers.getSetCookie()).toEqual([]);
		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			name: "Renamed with a key",
		});
	});

	it("does not write the cookie cache when verifying the email", async () => {
		const { auth, user, apiKeyHeaders, readEmailOTP } = await setup();
		await auth.api.sendVerificationOTP({
			body: {
				email: user.email,
				type: "email-verification",
			},
		});

		const { headers } = await auth.api.verifyEmailOTP({
			body: {
				email: user.email,
				otp: readEmailOTP(),
			},
			headers: apiKeyHeaders,
			returnHeaders: true,
		});

		expect(headers.getSetCookie()).toEqual([]);
		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			emailVerified: true,
		});
	});

	it("refuses to finish TOTP enrollment and keeps the stored sessions", async () => {
		const { auth, testUser, user, headers, apiKeyHeaders } = await setup();
		const enrollment = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
			},
			headers,
		});
		assert(enrollment.method === "totp");
		const secret = new URL(enrollment.totpURI).searchParams.get("secret")!;
		const context = await auth.$context;
		const before = await context.internalAdapter.listSessions(user.id);
		await expect(
			auth.api.getSession({
				headers: apiKeyHeaders,
			}),
		).resolves.toMatchObject({
			user: {
				id: user.id,
			},
		});

		await expect(
			auth.api.verifyTOTP({
				body: {
					code: await createOTP(base32.decode(secret)).totp(),
				},
				headers: apiKeyHeaders,
			}),
		).rejects.toMatchObject({
			status: "UNAUTHORIZED",
			body: {
				code: TWO_FACTOR_ERROR_CODES.INVALID_TWO_FACTOR_COOKIE.code,
			},
		});

		const after = await context.internalAdapter.listSessions(user.id);
		expect(after.map((session) => session.token)).toEqual(
			before.map((session) => session.token),
		);
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			twoFactorEnabled: false,
		});
	});
});
