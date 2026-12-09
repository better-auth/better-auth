import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { emailOTP } from "better-auth/plugins/email-otp";
import { organization } from "better-auth/plugins/organization";
import { phoneNumber } from "better-auth/plugins/phone-number";
import { twoFactor } from "better-auth/plugins/two-factor";
import { getTestInstance } from "better-auth/test";
import { assert, describe, expect, it } from "vitest";
import { apiKey } from ".";

/**
 * Sessions synthesized from an API key keep working on routes that read the
 * request's session, and on phone number replacement, which re-reads stored
 * sessions only.
 */
describe("API-key sessions on session routes", () => {
	async function setup() {
		let otp = "";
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
				organization(),
				twoFactor(),
				phoneNumber({
					sendOTP: async ({ code }) => {
						otp = code;
					},
				}),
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
			readOTP: () => otp,
			readEmailOTP: () => emailCode,
		};
	}

	it("invites an organization member", async () => {
		const { auth, headers, apiKeyHeaders } = await setup();
		const org = await auth.api.createOrganization({
			body: {
				name: "Acme",
				slug: "acme-api-key",
			},
			headers,
		});

		const invitation = await auth.api.createInvitation({
			body: {
				organizationId: org!.id,
				email: "invitee@example.com",
				role: "member",
			},
			headers: apiKeyHeaders,
		});

		expect(invitation.email).toBe("invitee@example.com");
	});

	it("starts TOTP enrollment", async () => {
		const { auth, testUser, apiKeyHeaders } = await setup();

		const enrollment = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
			},
			headers: apiKeyHeaders,
		});

		expect(enrollment.method).toBe("totp");
	});

	it("finishes TOTP enrollment", async () => {
		const { auth, testUser, user, apiKeyHeaders } = await setup();
		const enrollment = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
			},
			headers: apiKeyHeaders,
		});
		assert(enrollment.method === "totp");
		const secret = new URL(enrollment.totpURI).searchParams.get("secret")!;
		const code = await createOTP(base32.decode(secret)).totp();

		await expect(
			auth.api.verifyTOTP({
				body: {
					code,
				},
				headers: apiKeyHeaders,
			}),
		).resolves.toMatchObject({
			user: {
				id: user.id,
			},
		});

		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			twoFactorEnabled: true,
		});
	});

	it("keeps the key session when TOTP enrollment finishes", async () => {
		const { auth, testUser, user, apiKeyHeaders } = await setup();
		const enrollment = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
			},
			headers: apiKeyHeaders,
		});
		assert(enrollment.method === "totp");
		const secret = new URL(enrollment.totpURI).searchParams.get("secret")!;
		const context = await auth.$context;
		const before = await context.internalAdapter.listSessions(user.id);

		const { headers } = await auth.api.verifyTOTP({
			body: {
				code: await createOTP(base32.decode(secret)).totp(),
			},
			headers: apiKeyHeaders,
			returnHeaders: true,
		});

		expect(headers.getSetCookie()).toEqual([]);
		const after = await context.internalAdapter.listSessions(user.id);
		expect(after.map((session) => session.token)).toEqual(
			before.map((session) => session.token),
		);
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			twoFactorEnabled: true,
		});
	});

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

	it("generates backup codes once TOTP enrollment is finished", async () => {
		const { auth, testUser, apiKeyHeaders } = await setup();
		const enrollment = await auth.api.enableTwoFactor({
			body: {
				password: testUser.password,
			},
			headers: apiKeyHeaders,
		});
		assert(enrollment.method === "totp");
		const secret = new URL(enrollment.totpURI).searchParams.get("secret")!;
		await auth.api.verifyTOTP({
			body: {
				code: await createOTP(base32.decode(secret)).totp(),
			},
			headers: apiKeyHeaders,
		});

		const result = await auth.api.generateBackupCodes({
			body: {
				password: testUser.password,
			},
			headers: apiKeyHeaders,
		});

		expect(result.status).toBe(true);
		expect(result.backupCodes.length).toBeGreaterThan(0);
	});

	it("replaces the phone number", async () => {
		const { auth, user, apiKeyHeaders, readOTP } = await setup();
		const number = "+15555550123";
		await auth.api.sendPhoneNumberOTP({
			body: {
				phoneNumber: number,
			},
		});

		await auth.api.verifyPhoneNumber({
			body: {
				phoneNumber: number,
				code: readOTP(),
				updatePhoneNumber: true,
			},
			headers: apiKeyHeaders,
		});

		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored).toMatchObject({
			phoneNumber: number,
		});
	});

	it("omits user fields marked returned: false from get-session", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			user: {
				additionalFields: {
					internalScore: {
						type: "number",
						required: false,
						input: false,
						returned: false,
					},
				},
			},
			plugins: [
				apiKey({
					enableSessionForAPIKeys: true,
				}),
			],
		});
		const { headers, user } = await signInWithTestUser();
		const context = await auth.$context;
		await context.adapter.update({
			model: "user",
			where: [{ field: "id", value: user.id }],
			update: { internalScore: 7 },
		});
		const created = await auth.api.createApiKey({
			body: {
				name: "automation",
			},
			headers,
		});

		const session = await auth.api.getSession({
			headers: new Headers({
				"x-api-key": created.key,
			}),
		});

		const stored = await context.adapter.findOne<Record<string, unknown>>({
			model: "user",
			where: [{ field: "id", value: user.id }],
		});
		expect(stored?.internalScore).toBe(7);
		expect(session?.session.id).toBe(created.id);
		expect(session?.user.id).toBe(user.id);
		expect(session?.user).not.toHaveProperty("internalScore");
	});
});
