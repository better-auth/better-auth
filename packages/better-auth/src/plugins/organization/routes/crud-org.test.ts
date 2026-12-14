import { describe, expect, it, vi } from "vitest";
import { createAuthClient } from "../../../client";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { ORGANIZATION_ERROR_CODES } from "../error-codes";
import { organization } from "../organization";

describe("get-full-organization", async () => {
	const { auth, signInWithTestUser, cookieSetter } = await getTestInstance({
		plugins: [organization()],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});
	const org = await client.organization.create({
		name: "test",
		slug: "test",
		metadata: {
			test: "test",
		},
		fetchOptions: {
			headers,
		},
	});
	const secondOrg = await client.organization.create({
		name: "test-second",
		slug: "test-second",
		metadata: {
			test: "second-org",
		},
		fetchOptions: {
			headers,
		},
	});

	it("should get organization by organizationId", async () => {
		const { headers } = await signInWithTestUser();

		//set the second org as active
		await client.organization.setActive({
			organizationId: secondOrg.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		const orgById = await client.organization.getFullOrganization({
			query: {
				// get the first org
				organizationId: org.data?.id as string,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(orgById.data?.name).toBe("test");
	});

	it("should get organization by organizationSlug", async () => {
		const { headers } = await signInWithTestUser();
		const orgBySlug = await client.organization.getFullOrganization({
			query: {
				organizationSlug: "test",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(orgBySlug.data?.name).toBe("test");
	});

	it("should return null when no active organization and no query params", async () => {
		await client.organization.setActive({
			organizationId: null,
			fetchOptions: {
				headers,
			},
		});
		const result = await client.organization.getFullOrganization({
			fetchOptions: {
				headers: headers,
			},
		});
		expect(result.data).toBeNull();
		expect(result.error).toBeNull();
	});

	it("should throw FORBIDDEN when user is not a member of the organization", async () => {
		const newHeaders = new Headers();
		await client.signUp.email(
			{
				email: "test3@test.com",
				password: "password",
				name: "test3",
			},
			{
				onSuccess: cookieSetter(newHeaders),
			},
		);
		const result = await client.organization.getFullOrganization({
			query: {
				organizationId: org.data?.id as string,
			},
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(result.error?.status).toBe(403);
		expect(result.error?.code).toContain(
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.code,
		);
	});

	it("should throw BAD_REQUEST when organization doesn't exist", async () => {
		const result = await client.organization.getFullOrganization({
			query: {
				organizationId: "non-existent-org-id",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(result.error?.status).toBe(400);
		expect(result.error?.code).toContain(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND.code,
		);
	});

	it("should include invitations in the response", async () => {
		await client.organization.setActive({
			organizationId: org.data?.id as string,
			fetchOptions: {
				headers,
			},
		});

		// Create an invitation
		await client.organization.inviteMember({
			email: "invited@test.com",
			role: "member",
			fetchOptions: {
				headers,
			},
		});

		const fullOrg = await client.organization.getFullOrganization({
			fetchOptions: {
				headers,
			},
		});

		expect(fullOrg.data?.invitations).toBeDefined();
		expect(Array.isArray(fullOrg.data?.invitations)).toBe(true);
		const invitation = fullOrg.data?.invitations.find(
			(inv: any) => inv.email === "invited@test.com",
		);
		expect(invitation).toBeDefined();
		expect(invitation?.role).toBe("member");
	});

	it("should prioritize organizationSlug over organizationId when both are provided", async () => {
		const result = await client.organization.getFullOrganization({
			query: {
				organizationId: org.data?.id as string,
				organizationSlug: secondOrg.data?.slug as string,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(result.data).toBeTruthy();
		expect(result.data?.name).toBe(secondOrg.data?.name);
	});

	it("should allow listing members with membersLimit", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationId: org.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		const newUser = await auth.api.signUpEmail({
			body: {
				email: "test2@test.com",
				password: "password",
				name: "test2",
			},
		});
		await auth.api.addMember({
			body: {
				userId: newUser.user.id,
				role: "member",
				organizationId: org.data?.id as string,
			},
		});
		const FullOrganization = await client.organization.getFullOrganization({
			fetchOptions: {
				headers,
			},
		});
		expect(FullOrganization.data?.members.length).toBe(2);

		const limitedMembers = await client.organization.getFullOrganization({
			query: {
				membersLimit: 1,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(limitedMembers.data?.members.length).toBe(1);
	});

	it("should use default membershipLimit when no membersLimit is specified", async () => {
		await client.organization.setActive({
			organizationId: org.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		for (let i = 3; i <= 5; i++) {
			const newUser = await auth.api.signUpEmail({
				body: {
					email: `test-${i}@test.com`,
					password: "password",
					name: `test${i}`,
				},
			});
			await auth.api.addMember({
				body: {
					userId: newUser.user.id,
					role: "member",
					organizationId: org.data?.id as string,
				},
			});
		}

		const fullOrg = await client.organization.getFullOrganization({
			fetchOptions: {
				headers,
			},
		});

		expect(fullOrg.data?.members.length).toBeGreaterThan(3);
		expect(fullOrg.data?.members.length).toBeLessThanOrEqual(6);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10243
 */
describe("get-organization", async () => {
	const { auth, signInWithTestUser, cookieSetter } = await getTestInstance({
		plugins: [organization()],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});
	const org = await client.organization.create({
		name: "meta-org",
		slug: "meta-org",
		metadata: {
			plan: "pro",
		},
		fetchOptions: {
			headers,
		},
	});
	const secondOrg = await client.organization.create({
		name: "meta-org-second",
		slug: "meta-org-second",
		metadata: {
			plan: "free",
		},
		fetchOptions: {
			headers,
		},
	});

	it("should get organization metadata by organizationId", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationId: secondOrg.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		const result = await client.organization.getOrganization({
			query: {
				organizationId: org.data?.id as string,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(result.data?.id).toBe(org.data?.id);
		expect(result.data?.name).toBe("meta-org");
		expect(result.data?.slug).toBe("meta-org");
		expect(result.data).not.toHaveProperty("members");
		expect(result.data).not.toHaveProperty("invitations");
		expect(result.data).not.toHaveProperty("teams");
	});

	it("should get organization metadata by organizationSlug", async () => {
		const { headers } = await signInWithTestUser();
		const result = await client.organization.getOrganization({
			query: {
				organizationSlug: "meta-org",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(result.data?.name).toBe("meta-org");
		expect(result.data?.slug).toBe("meta-org");
		expect(result.data).not.toHaveProperty("members");
		expect(result.data).not.toHaveProperty("invitations");
	});

	it("should fall back to the active organization", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationId: secondOrg.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		const result = await client.organization.getOrganization({
			fetchOptions: {
				headers,
			},
		});
		expect(result.data?.id).toBe(secondOrg.data?.id);
		expect(result.data?.name).toBe("meta-org-second");
		expect(result.data).not.toHaveProperty("members");
	});

	it("should return null when no active organization and no query params", async () => {
		await client.organization.setActive({
			organizationId: null,
			fetchOptions: {
				headers,
			},
		});
		const result = await client.organization.getOrganization({
			fetchOptions: {
				headers,
			},
		});
		expect(result.data).toBeNull();
		expect(result.error).toBeNull();
	});

	it("should throw FORBIDDEN when user is not a member of the organization", async () => {
		const newHeaders = new Headers();
		await client.signUp.email(
			{
				email: "get-org-outsider@test.com",
				password: "password",
				name: "outsider",
			},
			{
				onSuccess: cookieSetter(newHeaders),
			},
		);
		const result = await client.organization.getOrganization({
			query: {
				organizationId: org.data?.id as string,
			},
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(result.error?.status).toBe(403);
		expect(result.error?.code).toContain(
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.code,
		);
	});

	it("should throw BAD_REQUEST when organization doesn't exist", async () => {
		const result = await client.organization.getOrganization({
			query: {
				organizationId: "non-existent-org-id",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(result.error?.status).toBe(400);
		expect(result.error?.code).toContain(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND.code,
		);
	});

	it("should not include members or invitations unlike getFullOrganization", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationId: org.data?.id as string,
			fetchOptions: {
				headers,
			},
		});
		await client.organization.inviteMember({
			email: "get-org-invited@test.com",
			role: "member",
			fetchOptions: {
				headers,
			},
		});

		const metadataOnly = await client.organization.getOrganization({
			fetchOptions: {
				headers,
			},
		});
		const fullOrg = await client.organization.getFullOrganization({
			fetchOptions: {
				headers,
			},
		});

		expect(metadataOnly.data).not.toHaveProperty("members");
		expect(metadataOnly.data).not.toHaveProperty("invitations");
		expect(fullOrg.data?.members).toBeDefined();
		expect(Array.isArray(fullOrg.data?.members)).toBe(true);
		expect(fullOrg.data?.invitations).toBeDefined();
		expect(Array.isArray(fullOrg.data?.invitations)).toBe(true);
		expect(metadataOnly.data?.id).toBe(fullOrg.data?.id);
		expect(metadataOnly.data?.name).toBe(fullOrg.data?.name);
	});
});

describe("organization hooks", async () => {
	it("should apply beforeCreateOrganization hook", async () => {
		const beforeCreateOrganization = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					organization({
						organizationHooks: {
							beforeCreateOrganization: async (data) => {
								beforeCreateOrganization();
								return {
									data: {
										...data.organization,
										metadata: {
											hookCalled: true,
										},
										name: "changed-name",
									},
								};
							},
						},
					}),
				],
			},
			{
				clientOptions: {
					plugins: [organizationClient()],
				},
			},
		);
		const { headers } = await signInWithTestUser();
		const result = await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(beforeCreateOrganization).toHaveBeenCalled();
		expect(result?.name).toBe("changed-name");
		expect(result?.metadata).toEqual({
			hookCalled: true,
		});
	});

	it("should apply afterCreateOrganization hook", async () => {
		const afterCreateOrganization = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					organizationHooks: {
						afterCreateOrganization: async (data) => {
							afterCreateOrganization();
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(afterCreateOrganization).toHaveBeenCalled();
	});

	it("should apply beforeAddMember hook", async () => {
		const beforeAddMember = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					organizationHooks: {
						beforeAddMember: async (data) => {
							beforeAddMember();
							return {
								data: {
									role: "changed-role",
								},
							};
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(beforeAddMember).toHaveBeenCalled();
		const member = await auth.api.getActiveMember({
			headers,
		});
		expect(member?.role).toBe("changed-role");
	});

	it("should apply afterAddMember hook", async () => {
		const afterAddMember = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					organizationHooks: {
						afterAddMember: async (data) => {
							afterAddMember();
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(afterAddMember).toHaveBeenCalled();
	});

	it("should apply beforeCreateTeam hook", async () => {
		const beforeCreateTeam = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					teams: {
						enabled: true,
					},
					organizationHooks: {
						beforeCreateTeam: async (data) => {
							beforeCreateTeam();
							return {
								data: {
									name: "changed-name",
								},
							};
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const result = await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(beforeCreateTeam).toHaveBeenCalled();
		const team = await auth.api.listOrganizationTeams({
			headers,
			query: {
				organizationId: result?.id,
			},
		});
		expect(team[0]?.name).toBe("changed-name");
	});

	it("should apply afterCreateTeam hook", async () => {
		const afterCreateTeam = vi.fn();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					teams: {
						enabled: true,
					},
					organizationHooks: {
						afterCreateTeam: async (data) => {
							afterCreateTeam();
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		expect(afterCreateTeam).toHaveBeenCalled();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9288
	 */
	it("should allow passing id through `beforeCreateTeam`", async () => {
		const customTeamId = "custom-team-id";
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					teams: {
						enabled: true,
					},
					organizationHooks: {
						beforeCreateTeam: async () => {
							return {
								data: {
									id: customTeamId,
								},
							};
						},
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const result = await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		const teams = await auth.api.listOrganizationTeams({
			headers,
			query: {
				organizationId: result?.id,
			},
		});
		expect(teams[0]?.id).toBe(customTeamId);
	});

	it("should allow passing id through `beforeCreateInvitation`", async () => {
		const customInvitationId = "custom-invitation-id";
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					organizationHooks: {
						beforeCreateInvitation: async () => {
							return {
								data: {
									id: customInvitationId,
								},
							};
						},
					},
					async sendInvitationEmail() {},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
			},
			headers,
		});
		const invitation = await auth.api.createInvitation({
			body: {
				email: "invited@test.com",
				role: "member",
				organizationId: org?.id,
			},
			headers,
		});
		expect(invitation?.id).toBe(customInvitationId);
	});

	it("should allow internal organization creation when disabled for users", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				organization({
					allowUserToCreateOrganization: false,
				}),
			],
		});

		const newUser = await auth.api.signUpEmail({
			body: {
				email: "internal@test.com",
				password: "password",
				name: "Internal User",
			},
		});

		const internalOrg = await auth.api.createOrganization({
			body: {
				name: "Internal Org",
				slug: "internal-org",
				userId: newUser.user.id,
			},
		});
		expect(internalOrg).toBeDefined();
		expect(internalOrg?.name).toBe("Internal Org");
	});
});

describe("updateOrganization", async () => {
	const { auth, signInWithTestUser } = await getTestInstance({
		plugins: [organization()],
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9829
	 */
	it("should clear the logo when passing null", async () => {
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: {
				name: "Logo Org",
				slug: "logo-org",
				logo: "https://example.com/logo.png",
			},
			headers,
		});
		expect(org?.logo).toBe("https://example.com/logo.png");

		const updated = await auth.api.updateOrganization({
			body: {
				organizationId: org!.id,
				data: {
					logo: null,
				},
			},
			headers,
		});
		expect(updated?.logo).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9829
	 */
	it("should accept a null logo on create", async () => {
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: {
				name: "Null Logo Org",
				slug: "null-logo-org",
				logo: null,
			},
			headers,
		});
		expect(org?.logo).toBeNull();
	});
});

describe("side-effect-free GET reads and deleteOrganization session cleanup", () => {
	it("does not clear a valid activeOrganizationId when getOrganization or getFullOrganization returns 403", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					plugins: [organization()],
				},
				{
					clientOptions: {
						plugins: [organizationClient()],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const otherOrg = await auth.api.createOrganization({
			body: { name: "Other Org", slug: "other-org" },
			headers: ownerHeaders,
		});

		const memberHeaders = new Headers();
		await client.signUp.email(
			{
				email: "member-read@test.com",
				password: "password123",
				name: "Member Read",
			},
			{ onSuccess: cookieSetter(memberHeaders) },
		);
		const memberOrg = await auth.api.createOrganization({
			body: { name: "Member Org", slug: "member-org" },
			headers: memberHeaders,
		});
		await auth.api.setActiveOrganization({
			body: { organizationId: memberOrg!.id },
			headers: memberHeaders,
		});

		const getOrgRes = await client.organization.getOrganization({
			query: { organizationId: otherOrg!.id },
			fetchOptions: { headers: memberHeaders },
		});
		expect(getOrgRes.error?.status).toBe(403);
		expect(getOrgRes.error?.code).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.code,
		);

		const sessionAfterGetOrg = await auth.api.getSession({
			headers: memberHeaders,
		});
		expect(sessionAfterGetOrg?.session.activeOrganizationId).toBe(
			memberOrg!.id,
		);

		const getFullOrgRes = await client.organization.getFullOrganization({
			query: { organizationId: otherOrg!.id },
			fetchOptions: { headers: memberHeaders },
		});
		expect(getFullOrgRes.error?.status).toBe(403);
		expect(getFullOrgRes.error?.code).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.code,
		);

		const sessionAfterGetFull = await auth.api.getSession({
			headers: memberHeaders,
		});
		expect(sessionAfterGetFull?.session.activeOrganizationId).toBe(
			memberOrg!.id,
		);
	});

	it.for([
		{ mode: "database" as const },
		{ mode: "secondaryStorage" as const },
	])(
		"clears activeOrganizationId and activeTeamId across all member sessions on deleteOrganization ($mode)",
		async ({ mode }) => {
			const store = new Map<string, string>();
			const { auth, client, signInWithTestUser, cookieSetter, testUser } =
				await getTestInstance(
					{
						...(mode === "secondaryStorage"
							? {
									secondaryStorage: {
										get: async (key) => store.get(key) ?? null,
										getAndDelete: async (key) => {
											const val = store.get(key) ?? null;
											store.delete(key);
											return val;
										},
										increment: async (key) => {
											const next = Number(store.get(key) ?? "0") + 1;
											store.set(key, String(next));
											return next;
										},
										set: async (key, value) => {
											store.set(key, value);
										},
										delete: async (key) => {
											store.delete(key);
										},
									},
								}
							: {}),
						plugins: [organization({ teams: { enabled: true } })],
					},
					{
						clientOptions: {
							plugins: [organizationClient({ teams: { enabled: true } })],
						},
					},
				);

			const { headers: ownerSession1, user: ownerUser } =
				await signInWithTestUser();
			const ownerSession2 = new Headers();
			await client.signIn.email(
				{ email: testUser.email, password: testUser.password },
				{ onSuccess: cookieSetter(ownerSession2) },
			);

			const memberSession1 = new Headers();
			const signUpRes = await client.signUp.email(
				{
					email: `del-member-${mode}@test.com`,
					password: "password123",
					name: "Del Member",
				},
				{ onSuccess: cookieSetter(memberSession1) },
			);
			const memberSession2 = new Headers();
			await client.signIn.email(
				{
					email: `del-member-${mode}@test.com`,
					password: "password123",
				},
				{ onSuccess: cookieSetter(memberSession2) },
			);

			const org = await auth.api.createOrganization({
				body: { name: `Delete Org ${mode}`, slug: `delete-org-${mode}` },
				headers: ownerSession1,
			});
			const team = await auth.api.createTeam({
				body: { name: "Core Team", organizationId: org!.id },
				headers: ownerSession1,
			});
			await auth.api.addTeamMember({
				body: { teamId: team!.id, userId: ownerUser.id },
				headers: ownerSession1,
			});
			await auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: signUpRes.data!.user.id,
					role: "member",
					teamId: team!.id,
				},
			});

			for (const headers of [
				ownerSession1,
				ownerSession2,
				memberSession1,
				memberSession2,
			]) {
				await auth.api.setActiveOrganization({
					body: { organizationId: org!.id },
					headers,
				});
				await auth.api.setActiveTeam({
					body: { teamId: team!.id },
					headers,
				});
			}

			await auth.api.deleteOrganization({
				body: { organizationId: org!.id },
				headers: ownerSession1,
			});

			for (const headers of [
				ownerSession1,
				ownerSession2,
				memberSession1,
				memberSession2,
			]) {
				const active = await auth.api.getSession({ headers });
				expect(active?.session.activeOrganizationId).toBeNull();
				expect(active?.session.activeTeamId).toBeNull();
			}
		},
	);
});
