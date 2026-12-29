import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { oauthProvider } from "../oauth";
import type { SchemaClient } from "../types";

const redirectUri = "https://rp.example.com/callback";

const admin = {
	email: "admin-owner@test.com",
	password: "test123456",
	name: "admin",
};
const targetUser = {
	email: "target-owner@test.com",
	password: "test123456",
	name: "target user",
};

async function setup(clientReference?: () => string | undefined) {
	const referenceSpy = vi.fn(clientReference ?? (() => undefined));
	const { auth, signInWithUser } = await getTestInstance({
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				...(clientReference ? { clientReference: referenceSpy } : {}),
			}),
			jwt(),
		],
	});
	await auth.api.signUpEmail({ body: admin });
	const target = await auth.api.signUpEmail({ body: targetUser });
	const { headers } = await signInWithUser(admin.email, admin.password);
	const context = await auth.$context;
	const adminUser = await context.adapter.findOne<{ id: string }>({
		model: "user",
		where: [{ field: "email", value: admin.email }],
	});
	const readStored = (clientId: string) =>
		context.adapter.findOne<SchemaClient<string[]>>({
			model: "oauthClient",
			where: [{ field: "clientId", value: clientId }],
		});
	return {
		auth,
		headers,
		referenceSpy,
		readStored,
		adminUserId: adminUser!.id,
		targetUserId: target.user.id,
	};
}

describe("adminCreateOAuthClient explicit owner", async () => {
	describe("with clientReference returning an organization", async () => {
		const t = await setup(() => "admin-active-organization");

		it("assigns the client to an explicit user owner", async () => {
			t.referenceSpy.mockClear();
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri], user_id: t.targetUserId },
			});
			expect(created.user_id).toBe(t.targetUserId);
			expect(created.reference_id).toBeUndefined();
			expect(t.referenceSpy).not.toHaveBeenCalled();
			const stored = await t.readStored(created.client_id);
			expect(stored?.userId).toBe(t.targetUserId);
			expect(stored?.referenceId ?? null).toBeNull();
		});

		it("assigns the client to an explicit reference owner", async () => {
			t.referenceSpy.mockClear();
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: {
					redirect_uris: [redirectUri],
					reference_id: "target-organization",
				},
			});
			expect(created.reference_id).toBe("target-organization");
			expect(created.user_id).toBeUndefined();
			expect(t.referenceSpy).not.toHaveBeenCalled();
			const stored = await t.readStored(created.client_id);
			expect(stored?.referenceId).toBe("target-organization");
			expect(stored?.userId ?? null).toBeNull();
		});

		it("keeps the clientReference fallback when no owner is given", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri] },
			});
			expect(created.reference_id).toBe("admin-active-organization");
			expect(created.user_id).toBeUndefined();
		});

		it("rejects user_id and reference_id together", async () => {
			await expect(
				t.auth.api.adminCreateOAuthClient({
					headers: t.headers,
					body: {
						redirect_uris: [redirectUri],
						user_id: t.targetUserId,
						reference_id: "target-organization",
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: expect.objectContaining({
					error_description:
						"user_id and reference_id must not both be provided",
				}),
			});
		});

		it("rejects empty or blank owner values", async () => {
			for (const body of [
				{ user_id: "" },
				{ user_id: "   " },
				{ reference_id: "" },
				{ reference_id: "  " },
			]) {
				await expect(
					t.auth.api.adminCreateOAuthClient({
						headers: t.headers,
						body: { redirect_uris: [redirectUri], ...body },
					}),
				).rejects.toMatchObject({
					statusCode: 400,
					body: expect.objectContaining({
						error: "invalid_client_metadata",
					}),
				});
			}
		});

		it("stores owner values without surrounding whitespace", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: {
					redirect_uris: [redirectUri],
					reference_id: "  target-organization  ",
				},
			});
			const stored = await t.readStored(created.client_id);
			expect(stored?.referenceId).toBe("target-organization");
		});

		it("does not store owner fields inside client metadata", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: {
					redirect_uris: [redirectUri],
					reference_id: "target-organization",
					metadata: { label: "kept" },
				},
			});
			const stored = await t.readStored(created.client_id);
			const metadata =
				typeof stored?.metadata === "string"
					? JSON.parse(stored.metadata)
					: stored?.metadata;
			expect(metadata).toEqual({ label: "kept" });
		});
	});

	describe("with clientReference returning undefined", async () => {
		const t = await setup(() => undefined);

		it("assigns an explicit organization even when the admin has none", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: {
					redirect_uris: [redirectUri],
					reference_id: "organization-without-admin-membership",
				},
			});
			expect(created.reference_id).toBe(
				"organization-without-admin-membership",
			);
			expect(created.user_id).toBeUndefined();
		});

		it("falls back to the signed-in admin when no owner is given", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri] },
			});
			expect(created.user_id).toBe(t.adminUserId);
			expect(created.reference_id).toBeUndefined();
		});
	});

	describe("without clientReference", async () => {
		const t = await setup();

		it("assigns an explicit user owner different from the admin", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri], user_id: t.targetUserId },
			});
			expect(created.user_id).toBe(t.targetUserId);
			expect(created.user_id).not.toBe(t.adminUserId);
		});

		it("assigns an explicit reference owner", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri], reference_id: "some-org" },
			});
			expect(created.reference_id).toBe("some-org");
			expect(created.user_id).toBeUndefined();
		});

		it("falls back to the signed-in admin when no owner is given", async () => {
			const created = await t.auth.api.adminCreateOAuthClient({
				headers: t.headers,
				body: { redirect_uris: [redirectUri] },
			});
			expect(created.user_id).toBe(t.adminUserId);
			expect(created.reference_id).toBeUndefined();
		});

		it("ignores owner fields on the non-admin create endpoint", async () => {
			const created = await t.auth.api.createOAuthClient({
				headers: t.headers,
				body: {
					redirect_uris: [redirectUri],
					reference_id: "attacker-chosen-org",
					user_id: t.targetUserId,
				} as { redirect_uris: string[] },
			});
			expect(created.user_id).toBe(t.adminUserId);
			expect(created.reference_id).toBeUndefined();
		});
	});
});
