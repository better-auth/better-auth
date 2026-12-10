import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { getSessionFromCtx, sessionMiddleware } from "better-auth/api";
import { emailOTP } from "better-auth/plugins/email-otp";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { phoneNumber } from "better-auth/plugins/phone-number";
import { twoFactor } from "better-auth/plugins/two-factor";
import { getTestInstance } from "better-auth/test";
import { assert, describe, expect, it } from "vitest";
import { apiKey } from ".";

/**
 * Sessions synthesized from an API key keep working on routes that read the
 * request's session and on enrollment routes that allow them, but not on
 * routes that expose session tokens or grant lasting access.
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
				jwt(),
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

	it("does not invite an organization member", async () => {
		const { auth, headers, apiKeyHeaders } = await setup();
		const org = await auth.api.createOrganization({
			body: {
				name: "Acme",
				slug: "acme-api-key",
			},
			headers,
		});

		const response = await auth.api.createInvitation({
			body: {
				organizationId: org!.id,
				email: "invitee@example.com",
				role: "member",
			},
			headers: apiKeyHeaders,
			asResponse: true,
		});

		expect(response.status).toBe(401);
		const context = await auth.$context;
		const invitations = await context.adapter.findMany({
			model: "invitation",
			where: [{ field: "organizationId", value: org!.id }],
		});
		expect(invitations).toEqual([]);
	});

	it("does not list session tokens", async () => {
		const { auth, apiKeyHeaders } = await setup();
		const current = await auth.api.getSession({ headers: apiKeyHeaders });

		const response = await auth.api.listSessions({
			headers: apiKeyHeaders,
			asResponse: true,
		});

		expect(current?.session).toBeDefined();
		expect(response.status).toBe(401);
	});

	it("issues a JWT", async () => {
		const { auth, apiKeyHeaders } = await setup();

		await expect(
			auth.api.getToken({ headers: apiKeyHeaders }),
		).resolves.toMatchObject({ token: expect.any(String) });
	});

	it("does not create, update, or delete API keys", async () => {
		const { auth, headers, apiKeyHeaders } = await setup();
		const target = await auth.api.createApiKey({
			body: { name: "target" },
			headers,
		});

		const created = await auth.api.createApiKey({
			body: { name: "created by a key" },
			headers: apiKeyHeaders,
			asResponse: true,
		});
		const updated = await auth.api.updateApiKey({
			body: { keyId: target.id, name: "renamed by a key" },
			headers: apiKeyHeaders,
			asResponse: true,
		});
		const deleted = await auth.api.deleteApiKey({
			body: { keyId: target.id },
			headers: apiKeyHeaders,
			asResponse: true,
		});

		expect(created.status).toBe(401);
		expect(updated.status).toBe(401);
		expect(deleted.status).toBe(401);
		const keys = await auth.api.listApiKeys({ headers });
		expect(keys.apiKeys.map((key) => key.name).sort()).toEqual([
			"automation",
			"target",
		]);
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

/**
 * Creating, updating, or deleting a key requires a session read from the
 * store, even when a before hook memoized a cookie-cache snapshot first.
 */
describe("API-key routes with a revoked cookie-cache session", () => {
	async function setup() {
		const instance = await getTestInstance({
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
			plugins: [apiKey()],
		});
		const headers = new Headers();
		await instance.client.signIn.email(
			{
				email: instance.testUser.email,
				password: instance.testUser.password,
			},
			{
				onSuccess: instance.cookieSetter(headers),
			},
		);
		const session = await instance.auth.api.getSession({ headers });
		const existing = await instance.auth.api.createApiKey({
			body: { name: "existing" },
			headers,
		});
		const context = await instance.auth.$context;
		await context.internalAdapter.deleteSession(session!.session.token);
		return { ...instance, headers, context, existing, user: session!.user };
	}

	it("rejects creating, updating, and deleting keys", async () => {
		const { auth, headers, context, existing, user } = await setup();

		const created = await auth.api.createApiKey({
			body: { name: "created after revocation" },
			headers,
			asResponse: true,
		});
		const updated = await auth.api.updateApiKey({
			body: { keyId: existing.id, name: "renamed after revocation" },
			headers,
			asResponse: true,
		});
		const deleted = await auth.api.deleteApiKey({
			body: { keyId: existing.id },
			headers,
			asResponse: true,
		});

		expect(created.status).toBe(401);
		expect(updated.status).toBe(401);
		expect(deleted.status).toBe(401);
		const keys = await context.adapter.findMany<{ name: string }>({
			model: "apikey",
			where: [{ field: "referenceId", value: user.id }],
		});
		expect(keys.map((key) => key.name)).toEqual(["existing"]);
	});
});

describe("API-key session hook preserves earlier before-hook transformations", () => {
	it("keeps transformed body, query, and headers from user before hooks while setting the API-key session", async () => {
		let seenQuery: Record<string, unknown> | undefined;
		let seenBody: Record<string, unknown> | undefined;
		let seenCustomHeader: string | null | undefined;
		let seenUserId: string | undefined;

		const { auth, testUser, signInWithTestUser } = await getTestInstance({
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					if (ctx.path === "/update-user") {
						return {
							context: {
								body: {
									...ctx.body,
									name: "Transformed Name",
								},
							},
						};
					}
					if (ctx.path === "/custom-echo") {
						const headers = new Headers(ctx.headers);
						headers.set("x-custom-hook", "rewritten-header");
						return {
							context: {
								body: {
									...ctx.body,
									tag: "from-before-hook",
								},
								query: {
									...ctx.query,
									filter: "rewritten",
								},
								headers,
							},
						};
					}
				}),
			},
			plugins: [
				apiKey({
					enableSessionForAPIKeys: true,
				}),
				{
					id: "custom-echo",
					endpoints: {
						customEcho: createAuthEndpoint(
							"/custom-echo",
							{
								method: "POST",
								use: [sessionMiddleware],
							},
							async (ctx) => {
								seenBody = ctx.body as Record<string, unknown>;
								seenQuery = ctx.query as Record<string, unknown>;
								seenCustomHeader = ctx.headers?.get("x-custom-hook");
								seenUserId = ctx.context.session.user.id;
								return ctx.json({
									ok: true,
									body: ctx.body,
									query: ctx.query,
									userId: ctx.context.session.user.id,
								});
							},
						),
					},
				},
			],
		});

		const { headers, user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: { name: "hook-compat-key" },
			headers,
		});
		const apiKeyHeaders = new Headers({
			"x-api-key": created.key,
		});

		await auth.api.updateUser({
			body: { name: "Original Name" },
			headers: apiKeyHeaders,
		});

		const context = await auth.$context;
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored?.name).toBe("Transformed Name");

		const response = await auth.handler(
			new Request(
				"http://localhost:3000/api/auth/custom-echo?filter=original",
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-api-key": created.key,
						"x-custom-hook": "original-header",
					},
					body: JSON.stringify({ tag: "original" }),
				},
			),
		);
		expect(response.status).toBe(200);
		expect(seenUserId).toBe(user.id);
		expect(seenBody).toEqual({ tag: "from-before-hook" });
		expect(seenQuery).toEqual({ filter: "rewritten" });
		expect(seenCustomHeader).toBe("rewritten-header");

		// /get-session short-circuit still returns the API-key session
		const session = await auth.api.getSession({
			headers: apiKeyHeaders,
		});
		expect(session?.user.email).toBe(testUser.email);
	});
});
