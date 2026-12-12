import { DatabaseSync } from "node:sqlite";
import { runWithTransaction } from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { memoryAdapter } from "@better-auth/memory-adapter";
import type { Prettify } from "better-call";
import { Kysely } from "kysely";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	expectTypeOf,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { betterAuth } from "../../auth/full";
import type {
	BetterFetchError,
	PreinitializedWritableAtom,
} from "../../client";
import { createAuthClient } from "../../client";
import { parseSetCookieHeader } from "../../cookies";
import { getMigrations } from "../../db/get-migration";
import { nextCookies } from "../../integrations/next-js";
import { getTestInstance } from "../../test-utils/test-instance";
import type { User } from "../../types";
import type { PrettifyDeep } from "../../types/helper";
import { isAPIError } from "../../utils/is-api-error";
import { createAccessControl } from "../access";
import { admin } from "../admin";
import { bearer } from "../bearer";
import { adminAc, defaultStatements, memberAc, ownerAc } from "./access";
import { inferOrgAdditionalFields, organizationClient } from "./client";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import { organization } from "./organization";
import type {
	InferInvitation,
	InferMember,
	InferTeam,
	InvitationStatus,
} from "./schema";
import type { OrganizationOptions } from "./types";

describe("organization type", () => {
	it("empty org type should works", () => {
		expectTypeOf({} satisfies OrganizationOptions);
		expectTypeOf({ schema: {} } satisfies OrganizationOptions);
	});

	/**
	 * A member's or invitation's stored role can be several roles persisted comma-joined
	 * (e.g. `"owner,analyst"`) and may include custom role names, so the returned `role`
	 * type must accept an arbitrary string, not only the configured single-role union.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/10533
	 */
	it("member/invitation role output accepts comma-joined and custom roles", () => {
		type Options = {
			roles: {
				owner: typeof ownerAc;
				admin: typeof adminAc;
				member: typeof memberAc;
				analyst: typeof memberAc;
			};
		};
		// Known roles still keep autocomplete...
		expectTypeOf<InferMember<Options>["role"]>().toEqualTypeOf<
			"owner" | "admin" | "member" | "analyst" | (string & {})
		>();
		// ...while the comma-joined / custom string the runtime returns stays assignable.
		const memberRole: InferMember<Options>["role"] = "owner,analyst";
		const invitationRole: InferInvitation<Options>["role"] = "owner,analyst";
		expect(memberRole).toBe("owner,analyst");
		expect(invitationRole).toBe("owner,analyst");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9135
	 */
	it("allows dynamic roles in create invitation input", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				organization({
					roles: {
						admin: adminAc,
						member: memberAc,
					},
					dynamicAccessControl: {
						enabled: true,
					},
				}),
			],
		});

		const dynamicRole = "contractor" as string;
		const dynamicRoles = ["contractor", "reviewer"] as string[];

		if (false) {
			void auth.api.createInvitation({
				headers: new Headers(),
				body: {
					email: "dynamic-role@example.com",
					role: dynamicRole,
				},
			});
			void auth.api.createInvitation({
				headers: new Headers(),
				body: {
					email: "dynamic-roles@example.com",
					role: dynamicRoles,
				},
			});
		}
	});
});

describe("organization", async () => {
	const { auth, signInWithTestUser, signInWithUser, cookieSetter } =
		await getTestInstance({
			user: {
				modelName: "users",
			},
			plugins: [
				organization({
					membershipLimit: 6,
					async sendInvitationEmail(data, request) {},
					schema: {
						organization: {
							modelName: "team",
						},
						member: {
							modelName: "teamMembers",
							fields: {
								userId: "user_id",
							},
						},
					},
					invitationLimit: 3,
				}),
			],
			logger: {
				level: "error",
			},
			databaseHooks: {
				session: {
					update: {
						before: async (data, ctx) => {},
					},
				},
				// Pre-verify every user created in this suite so invitation
				// acceptance tests focus on role/membership logic rather than
				// email-ownership; the dedicated emailVerified gate is exercised
				// in `routes/crud-invites.test.ts`.
				user: {
					create: {
						before: async (user) => ({
							data: { ...user, emailVerified: true },
						}),
					},
				},
			},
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

	it("should have correct schema order when dynamicAccessControl is enabled", () => {
		const orgPlugin = organization({
			dynamicAccessControl: {
				enabled: true,
			},
		});

		const schema = orgPlugin.schema;

		// Check that organization table is defined before organizationRole table
		const organizationIndex = Object.keys(schema).indexOf("organization");
		const organizationRoleIndex =
			Object.keys(schema).indexOf("organizationRole");

		expect(organizationIndex).toBeLessThan(organizationRoleIndex);
		expect(organizationIndex).not.toBe(-1);
		expect(organizationRoleIndex).not.toBe(-1);
	});

	it("should include activeTeamId when both dynamicAccessControl and teams are enabled", () => {
		const orgPlugin = organization({
			dynamicAccessControl: {
				enabled: true,
			},
			teams: {
				enabled: true,
			},
		});

		const schema = orgPlugin.schema;

		type SessionFields = {
			activeOrganizationId: {
				type: "string";
				required: false;
				input: false;
			};
		} & {
			activeTeamId: {
				type: "string";
				required: false;
				input: false;
			};
		};

		expectTypeOf<typeof schema.session.fields>().toEqualTypeOf<SessionFields>();

		expect(schema.session).toBeDefined();
		expect(schema.session.fields.activeTeamId).toBeDefined();
		expect(schema.session.fields.activeTeamId.type).toBe("string");
		expect(schema.session.fields.activeTeamId.required).toBe(false);

		expect(schema.team).toBeDefined();
		expect(schema.teamMember).toBeDefined();

		expect(schema.organizationRole).toBeDefined();
	});

	let organizationId: string;
	let organization2Id: string;
	let createdOrganization: Awaited<
		ReturnType<typeof client.organization.create>
	>;
	let createdOrganization2: Awaited<
		ReturnType<typeof auth.api.createOrganization>
	>;
	beforeAll(async () => {
		createdOrganization = await client.organization.create({
			name: "test",
			slug: "test",
			metadata: {
				test: "test",
			},
			fetchOptions: {
				headers,
			},
		});
		organizationId = createdOrganization.data?.id as string;
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		createdOrganization2 = await auth.api.createOrganization({
			body: {
				name: "test2",
				slug: "test2",
				userId: session.data?.session.userId,
			},
		});
		organization2Id = createdOrganization2?.id as string;
	});
	it("create organization", async () => {
		expect(createdOrganization.data?.name).toBeDefined();
		expect(createdOrganization.data?.metadata).toBeDefined();
		expect(createdOrganization.data?.members.length).toBe(1);
		expect(createdOrganization.data?.members[0]?.role).toBe("owner");
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.session?.activeOrganizationId).toBe(organizationId);
	});
	it("should check if organization slug is available", async () => {
		const { headers } = await signInWithTestUser();

		const unusedSlug = await client.organization.checkSlug({
			slug: "unused-slug",
			fetchOptions: {
				headers,
			},
		});
		expect(unusedSlug.data?.status).toBe(true);

		const existingSlug = await client.organization.checkSlug({
			slug: "test",
			fetchOptions: {
				headers,
			},
		});
		expect(existingSlug.error?.status).toBe(400);
		expect(existingSlug.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_SLUG_ALREADY_TAKEN.message,
		);
	});

	it("should prevent creating organization with empty slug", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.create({
			name: "test-empty-slug",
			slug: "",
			fetchOptions: {
				headers,
			},
		});
		expect(organization.error?.status).toBe(400);
	});

	it("should prevent creating organization with empty name", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.create({
			name: "",
			slug: "test-empty-name",
			fetchOptions: {
				headers,
			},
		});
		expect(organization.error?.status).toBe(400);
	});

	it("should create organization directly in the server without cookie", async () => {
		expect(createdOrganization2?.name).toBe("test2");
		expect(createdOrganization2?.members.length).toBe(1);
		expect(createdOrganization2?.members[0]?.role).toBe("owner");
	});
	it("should allow listing organizations", async () => {
		const organizations = await client.organization.list({
			fetchOptions: {
				headers,
			},
		});
		expect(organizations.data?.length).toBe(2);
	});

	it("should allow updating organization", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.update({
			organizationId,
			data: {
				name: "test2",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(organization.data?.name).toBe("test2");
	});

	it("should prevent updating organization to duplicate slug", async () => {
		const { headers } = await signInWithTestUser();

		// Try to update organization2 (slug: "test2") to use organization1's slug ("test")
		const organization = await client.organization.update({
			organizationId: organization2Id,
			data: {
				slug: "test",
			},
			fetchOptions: {
				headers,
			},
		});

		// This should fail with duplicate slug error
		expect(organization.error?.status).toBe(400);
		expect(organization.error?.code).toContain(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_SLUG_ALREADY_TAKEN.code,
		);
	});

	it("should allow updating organization metadata", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.update({
			organizationId,
			data: {
				metadata: {
					test: "test2",
				},
			},
			fetchOptions: {
				headers,
			},
		});
		expect(organization.data?.metadata?.test).toBe("test2");
	});

	it("should allow updating organization metadata with a constructor key", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await auth.api.updateOrganization({
			body: {
				organizationId,
				data: {
					metadata: {
						constructor: "acme",
					},
				},
			},
			headers,
		});
		expect(organization?.metadata).toEqual({ constructor: "acme" });
	});

	it("should prevent updating organization to empty slug", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.update({
			organizationId,
			data: {
				slug: "",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(organization.error?.status).toBe(400);
	});

	it("should prevent updating organization to empty name", async () => {
		const { headers } = await signInWithTestUser();
		const organization = await client.organization.update({
			organizationId,
			data: {
				name: "",
			},
			fetchOptions: {
				headers,
			},
		});
		expect(organization.error?.status).toBe(400);
	});

	it("should allow activating organization and set session", async () => {
		const organization = await client.organization.setActive({
			organizationId,
			fetchOptions: {
				headers,
			},
		});

		expect(organization.data?.id).toBe(organizationId);
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.session.activeOrganizationId).toBe(organizationId);
	});
	it("should allow activating organization by slug", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationSlug: "test2",
			fetchOptions: {
				headers,
			},
		});
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.session.activeOrganizationId).toBe(organization2Id);
	});

	it("should allow getting full org on server", async () => {
		const org = await auth.api.getFullOrganization({
			headers,
		});
		expect(org?.members.length).toBe(1);
	});

	it("should allow getting full org on server using slug", async () => {
		const org = await auth.api.getFullOrganization({
			headers,
			query: {
				organizationSlug: "test",
			},
		});
		expect(org?.members.length).toBe(1);
	});

	it.for([
		{
			role: "owner" as const,
			newUser: {
				email: "test2@test.com",
				password: "test123456",
				name: "test2",
			},
		},
		{
			role: "admin" as const,
			newUser: {
				email: "test3@test.com",
				password: "test123456",
				name: "test3",
			},
		},
		{
			role: "member" as const,
			newUser: {
				email: "test4@test.com",
				password: "test123456",
				name: "test4",
			},
		},
	])("invites user to organization with role", async ({ role, newUser }) => {
		const { headers } = await signInWithTestUser();
		const invite = await client.organization.inviteMember({
			organizationId: organizationId,
			email: newUser.email,
			role,
			fetchOptions: {
				headers,
			},
		});
		if (!invite.data) throw new Error("Invitation not created");
		expect(invite.data.email).toBe(newUser.email);
		expect(invite.data.role).toBe(role);
		await client.signUp.email({
			email: newUser.email,
			password: newUser.password,
			name: newUser.name,
		});
		const { headers: headers2 } = await signInWithUser(
			newUser.email,
			newUser.password,
		);

		const wrongInvitation = await client.organization.acceptInvitation({
			invitationId: "123",
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(wrongInvitation.error?.status).toBe(400);

		const wrongPerson = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers,
			},
		});
		expect(wrongPerson.error?.status).toBe(403);

		const invitation = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(invitation.data?.invitation.status).toBe("accepted");
		const invitedUserSession = await client.getSession({
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(invitedUserSession.data?.session.activeOrganizationId).toBe(
			organizationId,
		);
	});

	it("should create invitation with multiple roles", async () => {
		const invite = await client.organization.inviteMember({
			organizationId: organizationId,
			email: "test5@test.com",
			role: ["admin", "member"],
			fetchOptions: {
				headers,
			},
		});
		expect(invite.data?.role).toBe("admin,member");
	});

	it("should not allow inviting a user twice regardless of email casing", async () => {
		const rng = crypto.randomUUID();
		const user = {
			email: `${rng}@email.com`,
			password: rng,
			name: rng,
		};
		const { headers } = await signInWithTestUser();

		const invite = await client.organization.inviteMember({
			organizationId,
			email: user.email,
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		if (!invite.data) throw new Error("Invitation not created");
		expect(invite.data.createdAt).toBeInstanceOf(Date);
		expect(invite.data.email).toBe(user.email);

		const inviteAgain = await client.organization.inviteMember({
			organizationId,
			email: user.email,
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(inviteAgain.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION
				.message,
		);

		const inviteAgainUpper = await client.organization.inviteMember({
			organizationId,
			email: user.email.toUpperCase(),
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(inviteAgainUpper.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION
				.message,
		);

		await client.signUp.email({
			email: user.email,
			password: user.password,
			name: user.name,
		});
		const { headers: userHeaders } = await signInWithUser(
			user.email,
			user.password,
		);
		const acceptRes = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: userHeaders,
			},
		});
		expect(acceptRes.data?.invitation.status).toBe("accepted");

		const inviteMemberAgain = await client.organization.inviteMember({
			organizationId,
			email: user.email,
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(inviteMemberAgain.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION
				.message,
		);

		const inviteMemberAgainUpper = await client.organization.inviteMember({
			organizationId,
			email: user.email.toUpperCase(),
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(inviteMemberAgainUpper.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION
				.message,
		);
	});

	/**
	 * Tests that users can accept invitations sent to mixed-case emails
	 * when they sign up with different casing. This ensures email case
	 * normalization is consistent across the invitation flow.
	 */
	it("should allow accepting invitation when user signs up with different email casing", async () => {
		const rng = crypto.randomUUID();
		const mixedCaseEmail = `Test.User.${rng}@Example.COM`;
		const user = {
			email: mixedCaseEmail,
			password: rng,
			name: `Test User ${rng}`,
		};
		const { headers } = await signInWithTestUser();

		const org = await client.organization.create({
			name: `test-org-${rng}`,
			slug: `test-org-${rng}`,
			fetchOptions: {
				headers,
			},
		});
		if (!org.data) throw new Error("Organization not created");

		const invite = await client.organization.inviteMember({
			organizationId: org.data.id,
			email: mixedCaseEmail,
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		if (!invite.data)
			throw new Error(`Invitation not created: ${invite.error?.message}`);
		expect(invite.data.email).toBe(mixedCaseEmail.toLowerCase());

		await client.signUp.email({
			email: user.email.toLowerCase(),
			password: user.password,
			name: user.name,
		});
		const { headers: userHeaders } = await signInWithUser(
			user.email.toLowerCase(),
			user.password,
		);

		const userInvitations = await client.organization.listUserInvitations({
			fetchOptions: {
				headers: userHeaders,
			},
		});
		expect(userInvitations.data?.length).toBeGreaterThanOrEqual(1);
		const matchingInvite = userInvitations.data?.find(
			(i) => i.id === invite.data!.id,
		);
		expect(matchingInvite).toBeDefined();

		const acceptRes = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: userHeaders,
			},
		});
		expect(acceptRes.data?.invitation.status).toBe("accepted");
	});

	it("should allow getting a member", async () => {
		const { headers } = await signInWithTestUser();
		await client.organization.setActive({
			organizationId,
			fetchOptions: {
				headers,
			},
		});
		const member = await client.organization.getActiveMember({
			fetchOptions: {
				headers,
			},
		});
		expect(member.data).toMatchObject({
			role: "owner",
		});
	});

	it("should allow updating member", async () => {
		const { headers } = await signInWithTestUser();
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});
		if (!org.data) throw new Error("Organization not found");
		const memberUser = org.data.members.find((x) => x.role === "member");
		if (!memberUser) throw new Error("Member not found");
		const member = await client.organization.updateMemberRole({
			organizationId: org.data!.id,
			memberId: memberUser!.id,
			role: "admin",
			fetchOptions: {
				headers,
			},
		});
		expect(member.data?.role).toBe("admin");
	});

	it("should allow setting multiple roles", async () => {
		const { headers } = await signInWithTestUser();
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});
		const c = await client.organization.updateMemberRole({
			organizationId: org.data!.id,
			role: ["member", "admin"],
			memberId: org.data!.members.find((m) => m.role === "member")!.id,
			fetchOptions: {
				headers,
			},
		});
		expect(c.data?.role).toBe("member,admin");
	});

	it("should allow setting multiple roles when you have multiple yourself", async () => {
		const { headers, user } = await signInWithTestUser();
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});

		const activeMember = org?.data?.members.find(
			(m) => m.userId === user.id && m.role === "owner",
		);
		if (!activeMember) throw new Error("Active member not found");
		const c1 = await client.organization.updateMemberRole({
			organizationId: org.data?.id as string,
			role: ["owner", "admin"],
			memberId: activeMember?.id as string,
			fetchOptions: {
				headers,
			},
		});

		expect(c1.data?.role).toBe("owner,admin");

		const c2 = await client.organization.updateMemberRole({
			organizationId: org.data?.id as string,
			role: ["owner"],
			memberId: activeMember!.id as string,
			fetchOptions: {
				headers,
			},
		});

		expect(c2.data?.role).toBe("owner");

		await client.organization.updateMemberRole({
			organizationId: org.data?.id as string,
			role: ["admin"],
			memberId: activeMember!.id as string,
			fetchOptions: {
				headers,
			},
		});
	});

	const adminUser = {
		email: "test3@test.com",
		password: "test123456",
		name: "test3",
	};

	it("should not allow inviting member with a creator role unless they are creator", async () => {
		const { headers } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);
		const invite = await client.organization.inviteMember({
			organizationId: organizationId,
			email: adminUser.email,
			role: "owner",
			fetchOptions: {
				headers,
			},
		});
		expect(invite.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE
				.message,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8385
	 */
	it("should allow multi-role owner to invite with owner role", async () => {
		const { headers } = await signInWithTestUser();
		// Create a fresh org for this test
		const org = await client.organization.create({
			name: "multi-role-test-org",
			slug: "multi-role-test-org",
			fetchOptions: { headers },
		});
		const orgId = org.data!.id;
		const memberId = org.data!.members[0]!.id;

		// Set the member to have multiple roles including owner
		const updatedMember = await auth.api.updateMemberRole({
			headers,
			body: {
				organizationId: orgId,
				role: ["owner", "admin"],
				memberId,
			},
		});
		expect(updatedMember?.role).toBe("owner,admin");

		const invite = await client.organization.inviteMember({
			organizationId: orgId,
			email: "multi-role-invite-test@test.com",
			role: "owner",
			fetchOptions: { headers },
		});
		expect(invite.error).toBeNull();
		expect(invite.data?.role).toBe("owner");
	});

	it("should allow leaving organization", async () => {
		const newUser = {
			email: "leave@org.com",
			name: "leaving member",
			password: "password",
		};
		const headers = new Headers();
		const res = await client.signUp.email(newUser, {
			onSuccess: cookieSetter(headers),
		});
		await auth.api.addMember({
			body: {
				organizationId,
				userId: res.data?.user.id!,
				role: "admin",
			},
		});
		const leaveRes = await client.organization.leave(
			{
				organizationId,
			},
			{
				headers,
			},
		);
		expect(leaveRes.data).toMatchObject({
			userId: res.data?.user.id!,
		});
	});

	it("shouldn't allow updating owner role if you're not owner", async () => {
		const { headers } = await signInWithTestUser();
		const { members } = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
				throw: true,
			},
		});
		const { headers: adminHeaders } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);

		const res = await client.organization.updateMemberRole({
			organizationId: organizationId,
			role: "admin",
			memberId: members.find((m) => m.role === "owner")?.id!,
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.error?.status).toBe(403);
	});

	it("should allow removing member from organization", async () => {
		const { headers } = await signInWithTestUser();
		const orgBefore = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});

		expect(orgBefore.data?.members.length).toBe(5);
		await client.organization.removeMember({
			organizationId: organizationId,
			memberIdOrEmail: adminUser.email,
			fetchOptions: {
				headers,
			},
		});
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(org.data?.members.length).toBe(4);
	});

	it("shouldn't allow removing last owner from organization", async () => {
		const { headers } = await signInWithTestUser();
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers,
			},
		});

		if (!org.data) throw new Error("Organization not found");
		const owner = org.data?.members.find((m) => m.role === "owner")!;
		const removedOwner = await client.organization.removeMember({
			organizationId: org.data.id,
			memberIdOrEmail: owner.id,
			fetchOptions: {
				headers,
			},
		});

		expect(removedOwner.error?.status).toBe(400);

		await client.organization.updateMemberRole({
			organizationId: organizationId,
			role: ["owner", "admin"],
			memberId: org.data?.members.find((m) => m.role === "owner")?.id!,
			fetchOptions: {
				headers,
			},
		});

		const removedMultipleRoleOwner = await client.organization.removeMember({
			organizationId: org.data.id,
			memberIdOrEmail: org.data?.members.find((m) => m.role === "owner")!.id,
			fetchOptions: {
				headers,
			},
		});
		expect(removedMultipleRoleOwner.error?.status).toBe(400);
	});

	it("should validate permissions", async () => {
		await client.organization.setActive({
			organizationId,
			fetchOptions: {
				headers,
			},
		});
		const hasPermission = await client.organization.hasPermission({
			permissions: {
				member: ["update"],
			},
			fetchOptions: {
				headers,
			},
		});
		expect(hasPermission.data?.success).toBe(true);

		const hasMultiplePermissions = await client.organization.hasPermission({
			permissions: {
				member: ["update"],
				invitation: ["create"],
			},
			fetchOptions: {
				headers,
			},
		});
		expect(hasMultiplePermissions.data?.success).toBe(true);
	});

	it("should return BAD_REQUEST when non-member tries to delete organization", async () => {
		// Create an organization first
		const testOrg = await client.organization.create({
			name: "test-delete-org",
			slug: "test-delete-org",
			fetchOptions: {
				headers,
			},
		});

		// Create a new user who is not a member of any organization
		const nonMemberUser = {
			email: "nonmember@test.com",
			password: "password123",
			name: "Non Member User",
		};

		await client.signUp.email(nonMemberUser);
		const { headers: nonMemberHeaders } = await signInWithUser(
			nonMemberUser.email,
			nonMemberUser.password,
		);

		// Try to delete an organization they're not a member of
		const deleteResult = await client.organization.delete({
			organizationId: testOrg.data?.id as string,
			fetchOptions: {
				headers: nonMemberHeaders,
			},
		});

		expect(deleteResult.error?.status).toBe(400);
		expect(deleteResult.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.message,
		);
	});

	it("should allow deleting organization", async () => {
		const { headers: adminHeaders } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);

		await client.organization.delete({
			organizationId,
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const org = await client.organization.getFullOrganization({
			query: {
				organizationId,
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(org.error?.status).toBe(403);
	});

	it("should have server side methods", async () => {
		expectTypeOf(auth.api.createOrganization).toBeFunction();
		expectTypeOf(auth.api.getInvitation).toBeFunction();
	});

	it("should add member on the server directly", async () => {
		const newUser = await auth.api.signUpEmail({
			body: {
				email: "new-member@email.com",
				password: "password",
				name: "new member",
			},
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				Authorization: `Bearer ${newUser?.token}`,
			}),
		});
		const org = await auth.api.createOrganization({
			body: {
				name: "test2",
				slug: "test3",
			},
			headers,
		});
		const member = await auth.api.addMember({
			body: {
				organizationId: org?.id,
				userId: session?.user.id!,
				role: "admin",
			},
		});
		expect(member?.role).toBe("admin");
	});

	it("should add member on the server with multiple roles", async () => {
		const newUser = await auth.api.signUpEmail({
			body: {
				email: "new-member-mr@email.com",
				password: "password",
				name: "new member mr",
			},
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				Authorization: `Bearer ${newUser?.token}`,
			}),
		});
		const org = await auth.api.createOrganization({
			body: {
				name: "test2",
				slug: "test4",
			},
			headers,
		});
		const member = await auth.api.addMember({
			body: {
				organizationId: org?.id,
				userId: session?.user.id!,
				role: ["admin", "member"],
			},
		});
		expect(member?.role).toBe("admin,member");
	});

	it("should respect membershipLimit when adding members to organization", async () => {
		const org = await auth.api.createOrganization({
			body: {
				name: "test-5-membership-limit",
				slug: "test-5-membership-limit",
			},
			headers,
		});

		const users = [
			"user1@emial.com",
			"user2@email.com",
			"user3@email.com",
			"user4@email.com",
		];

		// Create all users in parallel
		const userPromises = users.map(async (user) => {
			const newUser = await auth.api.signUpEmail({
				body: {
					email: user,
					password: "password",
					name: user,
				},
			});
			return { user, newUser };
		});

		const createdUsers = await Promise.all(userPromises);

		// Add all members to organization in parallel
		const memberPromises = createdUsers.map(async ({ newUser }) => {
			const session = await auth.api.getSession({
				headers: new Headers({
					Authorization: `Bearer ${newUser?.token}`,
				}),
			});
			return auth.api.addMember({
				body: {
					organizationId: org?.id,
					userId: session?.user.id!,
					role: "admin",
				},
			});
		});

		await Promise.all(memberPromises);

		const userOverLimit = {
			email: "shouldthrowerror@email.com",
			password: "password",
			name: "name",
		};
		const userOverLimit2 = {
			email: "shouldthrowerror2@email.com",
			password: "password",
			name: "name",
		};

		// test API method
		const newUser = await auth.api.signUpEmail({
			body: {
				email: userOverLimit.email,
				password: userOverLimit.password,
				name: userOverLimit.name,
			},
		});
		const session = await auth.api.getSession({
			headers: new Headers({
				Authorization: `Bearer ${newUser?.token}`,
			}),
		});
		await auth.api
			.addMember({
				body: {
					organizationId: org?.id,
					userId: session?.user.id!,
					role: "admin",
				},
			})
			.catch((e: APIError) => {
				expect(e).not.toBeNull();
				expect(isAPIError(e)).toBeTruthy();
				expect(e.message).toBe(
					ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED,
				);
			});
		const invite = await client.organization.inviteMember({
			organizationId: org?.id,
			email: userOverLimit2.email,
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		if (!invite.data) throw new Error("Invitation not created");
		const headers2 = new Headers();
		await client.signUp.email(
			{
				email: userOverLimit2.email,
				password: userOverLimit2.password,
				name: userOverLimit2.name,
			},
			{
				onSuccess: cookieSetter(headers2),
			},
		);

		const invitation = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(invitation.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED.message,
		);

		const getFullOrganization = await client.organization.getFullOrganization({
			query: {
				organizationId: org?.id,
			},
			fetchOptions: {
				headers,
			},
		});
		expect(getFullOrganization.data?.members.length).toBe(6);
	});

	it("should respect membershipLimit function when adding members to organization", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			user: {
				modelName: "users",
			},
			plugins: [
				organization({
					membershipLimit: (user, organization) => {
						// For organizations with "limit" in name, limit to 2 members
						if (organization.name.includes("limit")) {
							return 2;
						}
						return 100;
					},
					async sendInvitationEmail(data, request) {},
				}),
			],
			logger: {
				level: "error",
			},
		});

		const { headers: headers2 } = await signInWithTestUser();
		const client2 = createAuthClient({
			plugins: [organizationClient()],
			baseURL: "http://localhost:3000/api/auth",
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					return auth.handler(new Request(url, init));
				},
			},
		});

		const org = await auth.api.createOrganization({
			body: {
				name: "test-membership-limit-func",
				slug: "test-membership-limit-func",
			},
			headers: headers2,
		});

		// Create both users in parallel to save time
		const [newUser, secondUser] = await Promise.all([
			auth.api.signUpEmail({
				body: {
					email: "user1@email.com",
					password: "password",
					name: "user1",
				},
			}),
			auth.api.signUpEmail({
				body: {
					email: "user2@email.com",
					password: "password",
					name: "user2",
				},
			}),
		]);

		// Add 1 member, now count = 2 (creator + 1)
		const session = await auth.api.getSession({
			headers: new Headers({
				Authorization: `Bearer ${newUser?.token}`,
			}),
		});
		await auth.api.addMember({
			body: {
				organizationId: org?.id,
				userId: session?.user.id!,
				role: "admin",
			},
		});

		// Try to add a second member, should fail since limit is 2
		const session2 = await auth.api.getSession({
			headers: new Headers({
				Authorization: `Bearer ${secondUser?.token}`,
			}),
		});
		await auth.api
			.addMember({
				body: {
					organizationId: org?.id,
					userId: session2?.user.id!,
					role: "admin",
				},
			})
			.catch((e: APIError) => {
				expect(e).not.toBeNull();
				expect(isAPIError(e)).toBeTruthy();
				expect(e.message).toBe(
					ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED
						.message,
				);
			});

		// Check that only 2 members (creator + 1 added)
		const getFullOrganization = await client2.organization.getFullOrganization({
			query: {
				organizationId: org?.id,
			},
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(getFullOrganization.data?.members.length).toBe(2);
	});

	it("should allow listing invitations for an org", async () => {
		const invitations = await client.organization.listInvitations({
			query: {
				organizationId: organizationId,
			},
			fetchOptions: {
				headers: headers,
			},
		});
		// The caller was demoted to admin above, so the owner invitation is hidden.
		expect(invitations.data?.length).toBe(4);
	});

	it("should allow listing invitations for a user using authClient", async () => {
		const rng = crypto.randomUUID();
		const user = {
			email: `${rng}@email.com`,
			password: rng,
			name: rng,
		};
		const rng2 = crypto.randomUUID();
		const orgAdminUser = {
			email: `${rng2}@email.com`,
			password: rng2,
			name: rng2,
		};
		await auth.api.signUpEmail({
			body: user,
		});
		await auth.api.signUpEmail({
			body: orgAdminUser,
		});
		const { headers: headers2 } = await signInWithUser(
			user.email,
			user.password,
		);
		const { headers: adminHeaders } = await signInWithUser(
			orgAdminUser.email,
			orgAdminUser.password,
		);
		const orgRng = crypto.randomUUID();
		const org = await auth.api.createOrganization({
			body: {
				name: orgRng,
				slug: orgRng,
			},
			headers: adminHeaders,
		});
		const invitation = await client.organization.inviteMember({
			organizationId: org?.id,
			email: user.email,
			role: "member",
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const userInvitations = await client.organization.listUserInvitations({
			fetchOptions: {
				headers: headers2,
			},
		});
		expect(userInvitations.data?.[0]!.id).toBe(invitation.data?.id);
		expect(userInvitations.data?.[0]!.organizationName).toBe(orgRng);
		expect(userInvitations.data?.length).toBe(1);
	});

	it("should allow listing invitations for a user using server", async () => {
		const orgInvitations = await client.organization.listInvitations({
			fetchOptions: {
				headers,
			},
		});

		if (!orgInvitations.data?.[0]!.email) throw new Error("No email found");

		const invitations = await auth.api.listUserInvitations({
			query: {
				email: orgInvitations.data?.[0]!.email,
			},
		});

		expect(invitations?.length).toBe(
			orgInvitations.data!.filter(
				(x) => x.email === orgInvitations.data?.[0]!.email,
			).length,
		);

		const invitationsUpper = await auth.api.listUserInvitations({
			query: {
				email: orgInvitations.data?.[0]!.email.toUpperCase(),
			},
		});

		expect(invitationsUpper?.length).toBe(
			orgInvitations.data!.filter(
				(x) => x.email === orgInvitations.data?.[0]!.email,
			).length,
		);
	});
});

describe("invitation expiration and filtering", async () => {
	const { auth, signInWithUser } = await getTestInstance({
		plugins: [
			organization({
				invitationExpiresIn: 1, // 1 second expiration for testing
				async sendInvitationEmail() {},
			}),
		],
		databaseHooks: {
			user: {
				create: {
					before: async (user) => ({
						data: { ...user, emailVerified: true },
					}),
				},
			},
		},
	});

	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});

	it("should allow rejecting expired invitations", async () => {
		const rng = crypto.randomUUID();
		const adminUser = {
			email: `admin-${rng}@email.com`,
			password: rng,
			name: `admin-${rng}`,
		};
		const invitedUser = {
			email: `invited-${rng}@email.com`,
			password: rng,
			name: `invited-${rng}`,
		};

		await auth.api.signUpEmail({ body: adminUser });
		await auth.api.signUpEmail({ body: invitedUser });

		const { headers: adminHeaders } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);
		const { headers: invitedHeaders } = await signInWithUser(
			invitedUser.email,
			invitedUser.password,
		);

		// Create organization and send invitation
		const org = await auth.api.createOrganization({
			body: { name: rng, slug: rng },
			headers: adminHeaders,
		});

		const invitation = await client.organization.inviteMember({
			organizationId: org?.id,
			email: invitedUser.email,
			role: "member",
			fetchOptions: { headers: adminHeaders },
		});

		expect(invitation.data).toBeDefined();

		// Wait for invitation to expire
		await new Promise((resolve) => setTimeout(resolve, 1100));

		// Rejecting expired invitation should succeed
		const rejectResult = await client.organization.rejectInvitation({
			invitationId: invitation.data!.id!,
			fetchOptions: { headers: invitedHeaders },
		});

		expect(rejectResult.error).toBeFalsy();
		expect(rejectResult.data?.invitation?.status).toBe("rejected");
	});

	it("should only list pending invitations for a user", async () => {
		const rng = crypto.randomUUID();
		const adminUser = {
			email: `admin2-${rng}@email.com`,
			password: rng,
			name: `admin2-${rng}`,
		};
		const invitedUser = {
			email: `invited2-${rng}@email.com`,
			password: rng,
			name: `invited2-${rng}`,
		};

		await auth.api.signUpEmail({ body: adminUser });
		await auth.api.signUpEmail({ body: invitedUser });

		const { headers: adminHeaders } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);
		const { headers: invitedHeaders } = await signInWithUser(
			invitedUser.email,
			invitedUser.password,
		);

		// Create two organizations
		const org1 = await auth.api.createOrganization({
			body: { name: `${rng}-org1`, slug: `${rng}-org1` },
			headers: adminHeaders,
		});
		const org2 = await auth.api.createOrganization({
			body: { name: `${rng}-org2`, slug: `${rng}-org2` },
			headers: adminHeaders,
		});

		// Create invitations
		const invitation1 = await client.organization.inviteMember({
			organizationId: org1?.id,
			email: invitedUser.email,
			role: "member",
			fetchOptions: { headers: adminHeaders },
		});
		const invitation2 = await client.organization.inviteMember({
			organizationId: org2?.id,
			email: invitedUser.email,
			role: "member",
			fetchOptions: { headers: adminHeaders },
		});

		expect(invitation1.data).toBeDefined();
		expect(invitation2.data).toBeDefined();

		// Accept one invitation
		await client.organization.acceptInvitation({
			invitationId: invitation1.data!.id!,
			fetchOptions: { headers: invitedHeaders },
		});

		// List user invitations - should only show pending ones (not accepted)
		const userInvitations = await client.organization.listUserInvitations({
			fetchOptions: { headers: invitedHeaders },
		});

		expect(userInvitations.data?.length).toBe(1);
		expect(userInvitations.data?.[0]?.id).toBe(invitation2.data?.id);
		expect(userInvitations.data?.[0]?.status).toBe("pending");
	});

	it("should not list rejected invitations", async () => {
		const rng = crypto.randomUUID();
		const adminUser = {
			email: `admin3-${rng}@email.com`,
			password: rng,
			name: `admin3-${rng}`,
		};
		const invitedUser = {
			email: `invited3-${rng}@email.com`,
			password: rng,
			name: `invited3-${rng}`,
		};

		await auth.api.signUpEmail({ body: adminUser });
		await auth.api.signUpEmail({ body: invitedUser });

		const { headers: adminHeaders } = await signInWithUser(
			adminUser.email,
			adminUser.password,
		);
		const { headers: invitedHeaders } = await signInWithUser(
			invitedUser.email,
			invitedUser.password,
		);

		// Create organization
		const org = await auth.api.createOrganization({
			body: { name: `${rng}-org`, slug: `${rng}-org` },
			headers: adminHeaders,
		});

		// Create invitation
		const invitation = await client.organization.inviteMember({
			organizationId: org?.id,
			email: invitedUser.email,
			role: "member",
			fetchOptions: { headers: adminHeaders },
		});

		expect(invitation.data).toBeDefined();

		// Reject the invitation
		await client.organization.rejectInvitation({
			invitationId: invitation.data!.id!,
			fetchOptions: { headers: invitedHeaders },
		});

		// List user invitations - should be empty since the only invitation was rejected
		const userInvitations = await client.organization.listUserInvitations({
			fetchOptions: { headers: invitedHeaders },
		});

		expect(userInvitations.data?.length).toBe(0);
	});
});

describe("access control", async () => {
	const ac = createAccessControl({
		project: ["create", "read", "update", "delete"],
		sales: ["create", "read", "update", "delete"],
		...defaultStatements,
	});
	const owner = ac.newRole({
		project: ["create", "delete", "update", "read"],
		sales: ["create", "read", "update", "delete"],
		...ownerAc.statements,
	});
	const admin = ac.newRole({
		project: ["create", "read"],
		sales: ["create", "read"],
		...adminAc.statements,
	});
	const member = ac.newRole({
		project: ["read"],
		sales: ["read"],
		...memberAc.statements,
	});
	const { customFetchImpl, sessionSetter, signInWithTestUser } =
		await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: {
						admin,
						member,
						owner,
					},
					dynamicAccessControl: {
						enabled: true,
					},
				}),
			],
		});

	const authClient = createAuthClient({
		baseURL: "http://localhost:3000",
		plugins: [
			organizationClient({
				ac,
				roles: {
					admin,
					member,
					owner,
				},
				dynamicAccessControl: {
					enabled: true,
				},
			}),
		],
		fetchOptions: {
			customFetchImpl,
		},
	});
	const {
		organization: { checkRolePermission, hasPermission, create },
	} = authClient;

	const { headers } = await signInWithTestUser();

	const org = await create(
		{
			name: "test",
			slug: "test",
			metadata: {
				test: "test",
			},
		},
		{
			onSuccess: sessionSetter(headers),
			headers,
		},
	);
	if (!org.data) throw new Error("Organization not created");

	it("should return success", async () => {
		const canCreateProject = await checkRolePermission({
			role: "admin",
			permissions: {
				project: ["create"],
			},
		});
		expect(canCreateProject).toBe(true);

		// To be removed when `permission` will be removed entirely
		const canCreateProjectLegacy = await checkRolePermission({
			role: "admin",
			permissions: {
				project: ["create"],
			},
		});
		expect(canCreateProjectLegacy).toBe(true);

		const canCreateProjectServer = await hasPermission({
			permissions: {
				project: ["create"],
			},
			fetchOptions: {
				headers,
			},
		});
		expect(canCreateProjectServer.data?.success).toBe(true);
	});

	it("should return not success", async () => {
		const canCreateProject = await checkRolePermission({
			role: "admin",
			permissions: {
				project: ["delete"],
			},
		});
		expect(canCreateProject).toBe(false);
	});

	it("should return not success", async () => {
		const res = await checkRolePermission({
			role: "admin",
			permissions: {
				project: ["read"],
				sales: ["delete"],
			},
		});
		expect(res).toBe(false);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/7822
 */
describe("dynamic access control should merge DB permissions with built-in roles", async () => {
	// Extend default ac with a custom resource that default roles don't cover
	const ac = createAccessControl({
		...defaultStatements,
		sales: ["create", "read", "update", "delete"],
	});
	const { auth, signInWithTestUser, db } = await getTestInstance({
		plugins: [
			organization({
				ac,
				roles: {
					owner: ownerAc,
					admin: adminAc,
					member: memberAc,
				},
				dynamicAccessControl: {
					enabled: true,
				},
			}),
		],
	});

	const { headers } = await signInWithTestUser();

	const org = await auth.api.createOrganization({
		body: {
			name: "test-dac",
			slug: "test-dac",
		},
		headers,
	});
	if (!org) throw new Error("Organization not created");

	it("should merge DB permissions with built-in role permissions", async () => {
		// Insert an "owner" role record in DB with only sales permissions.
		// The built-in ownerAc does NOT have sales at all.
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org.id,
				role: "owner",
				permission: JSON.stringify({
					sales: ["create", "read", "delete"],
				}),
				createdAt: new Date(),
			},
		});

		// DB adds sales:delete which the built-in owner doesn't have
		const salesDelete = await auth.api.hasPermission({
			headers,
			body: {
				permissions: {
					sales: ["delete"],
				},
			},
		});
		expect(salesDelete.success).toBe(true);

		// Built-in ownerAc has organization:["update","delete"], which is NOT in the DB record.
		// Merge should preserve it.
		const orgDelete = await auth.api.hasPermission({
			headers,
			body: {
				permissions: {
					organization: ["delete"],
				},
			},
		});
		expect(orgDelete.success).toBe(true);
	});

	it("should not lose built-in actions when DB defines partial actions for the same resource", async () => {
		// Clean up previous test data
		await db.delete({
			model: "organizationRole",
			where: [{ field: "organizationId", value: org.id }],
		});

		// Built-in ownerAc has organization:["update","delete"].
		// DB only defines organization:["update"] (missing "delete").
		// Merge should preserve both actions.
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org.id,
				role: "owner",
				permission: JSON.stringify({
					organization: ["update"],
				}),
				createdAt: new Date(),
			},
		});

		const orgUpdate = await auth.api.hasPermission({
			headers,
			body: {
				permissions: {
					organization: ["update"],
				},
			},
		});
		expect(orgUpdate.success).toBe(true);

		// "delete" is only in built-in, not in DB -> must still be preserved
		const orgDelete = await auth.api.hasPermission({
			headers,
			body: {
				permissions: {
					organization: ["delete"],
				},
			},
		});
		expect(orgDelete.success).toBe(true);
	});
});

describe("invitation limit", async () => {
	const { customFetchImpl, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				invitationLimit: 1,
				async sendInvitationEmail(data, request) {},
			}),
		],
	});
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl,
		},
	});
	const { headers } = await signInWithTestUser();
	const org = await client.organization.create(
		{
			name: "test",
			slug: "test",
		},
		{
			headers,
		},
	);

	it("should invite member to organization", async () => {
		const invite = await client.organization.inviteMember({
			organizationId: org.data?.id as string,
			email: "test6@test.com",
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(invite.data?.status).toBe("pending");
	});

	it("should throw error when invitation limit is reached", async () => {
		const invite = await client.organization.inviteMember({
			organizationId: org.data?.id as string,
			email: "test7@test.com",
			role: "member",
			fetchOptions: {
				headers,
			},
		});
		expect(invite.error?.status).toBe(403);
		expect(invite.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.INVITATION_LIMIT_REACHED.message,
		);
	});

	it("should throw error with custom invitation limit", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					invitationLimit: async (data, ctx) => {
						return 0;
					},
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
		await auth.api
			.createInvitation({
				body: {
					email: "test8@test.com",
					role: "member",
					organizationId: org?.id as string,
				},
				headers,
			})
			.catch((e: APIError) => {
				expect(e.message).toBe(
					ORGANIZATION_ERROR_CODES.INVITATION_LIMIT_REACHED.message,
				);
			});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12698
 */
describe("limits past the default findMany limit", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("refuses an invitation once the live pending invitations reach the limit", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ invitationLimit: 3, invitationExpiresIn: 60 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Organization", slug: "organization" },
		});
		const invite = (email: string) =>
			auth.api.createInvitation({
				headers,
				body: { organizationId: org!.id, email, role: "member" },
			});
		await invite("expired@example.com");
		vi.setSystemTime(new Date("2030-01-01T00:01:01.000Z"));
		for (let i = 0; i < 3; i++) {
			await invite(`fresh-${i}@example.com`);
		}

		await expect(invite("overflow@example.com")).rejects.toThrow(
			ORGANIZATION_ERROR_CODES.INVITATION_LIMIT_REACHED.message,
		);
	});

	it("refuses an organization past a numeric organizationLimit above the default read", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ organizationLimit: 3 })],
		});
		const { adapter } = await auth.$context;
		const { headers } = await signInWithTestUser();
		const create = (slug: string) =>
			auth.api.createOrganization({
				headers,
				body: { name: slug, slug },
			});
		await create("first");
		await create("second");

		await runWithTransaction(adapter, async () => {
			await create("third");
			await expect(create("fourth")).rejects.toThrow(
				ORGANIZATION_ERROR_CODES
					.YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS.message,
			);
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12053
 */
describe("owner checks past the default findMany limit", () => {
	async function createOrganizationWithLateOwner() {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: 2 })],
		});
		const { adapter } = await auth.$context;
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Organization", slug: "organization" },
		});
		const addMember = async (name: string, role: string) => {
			const user = await adapter.create<{ id: string }>({
				model: "user",
				data: { email: `${name}@example.com`, name },
			});
			return adapter.create<{ id: string }>({
				model: "member",
				data: {
					organizationId: org.id,
					userId: user.id,
					role,
					createdAt: new Date(),
				},
			});
		};
		await addMember("member-filler", "member");
		await addMember("first", "owner-billing");
		await addMember("second", "owner-billing");
		const lateOwner = await addMember("late-owner", "owner");
		return {
			auth,
			headers,
			organizationId: org.id,
			ownMemberId: org.members[0]!.id,
			lateOwnerId: lateOwner.id,
		};
	}

	it("lets an owner remove another owner listed after other members", async () => {
		const { auth, headers, organizationId, lateOwnerId } =
			await createOrganizationWithLateOwner();

		const result = await auth.api.removeMember({
			headers,
			body: { organizationId, memberIdOrEmail: lateOwnerId },
		});

		expect(result?.member).toMatchObject({ id: lateOwnerId, role: "owner" });
	});

	it("lets an owner leave when another owner is listed after other members", async () => {
		const { auth, headers, organizationId, ownMemberId } =
			await createOrganizationWithLateOwner();

		const result = await auth.api.leaveOrganization({
			headers,
			body: { organizationId },
		});

		expect(result).toMatchObject({ id: ownMemberId });
	});

	it("lets an owner give up the owner role when another owner is listed after other members", async () => {
		const { auth, headers, organizationId, ownMemberId } =
			await createOrganizationWithLateOwner();

		const result = await auth.api.updateMemberRole({
			headers,
			body: { organizationId, memberId: ownMemberId, role: "admin" },
		});

		expect(result).toMatchObject({ role: "admin" });
	});

	it("removes an owner from a 150-member organization in statements of at most 100 bound parameters", async () => {
		// Cloudflare D1 rejects a statement with more than 100 bound parameters.
		let trackParameters = false;
		let maxParameters = 0;
		const db = new Kysely({
			dialect: new NodeSqliteDialect({
				database: new DatabaseSync(":memory:"),
			}),
			log(event) {
				if (!trackParameters) return;
				maxParameters = Math.max(maxParameters, event.query.parameters.length);
			},
		});
		const options = {
			baseURL: "http://localhost:3000",
			secret: "better-auth-secret-that-is-long-enough-for-validation-test",
			database: { db, type: "sqlite" as const },
			emailAndPassword: { enabled: true },
			plugins: [bearer(), organization({ membershipLimit: 200 })],
		};
		const { runMigrations } = await getMigrations(options);
		await runMigrations();
		const auth = betterAuth(options);
		const { adapter } = await auth.$context;

		const signedUp = await auth.api.signUpEmail({
			body: { email: "owner@example.com", password: "password", name: "Owner" },
		});
		const headers = new Headers({ authorization: `Bearer ${signedUp.token}` });
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Organization", slug: "organization" },
		});
		const addMember = async (name: string, role: string) => {
			const user = await adapter.create<{ id: string }>({
				model: "user",
				data: { email: `${name}@example.com`, name },
			});
			return adapter.create<{ id: string }>({
				model: "member",
				data: {
					organizationId: org.id,
					userId: user.id,
					role,
					createdAt: new Date(),
				},
			});
		};
		for (let i = 0; i < 148; i++) {
			await addMember(`member-${i}`, "member");
		}
		const secondOwner = await addMember("second-owner", "owner");

		trackParameters = true;
		const result = await auth.api.removeMember({
			headers,
			body: { organizationId: org.id, memberIdOrEmail: secondOwner.id },
		});
		trackParameters = false;

		expect(result?.member).toMatchObject({ id: secondOwner.id, role: "owner" });
		expect(maxParameters).toBeGreaterThan(0);
		expect(maxParameters).toBeLessThanOrEqual(100);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12053
 */
it("lists members and loads full organization in statements of at most 100 bound parameters", async () => {
	// Cloudflare D1 rejects a statement with more than 100 bound parameters.
	let trackParameters = false;
	let maxParameters = 0;
	const db = new Kysely({
		dialect: new NodeSqliteDialect({
			database: new DatabaseSync(":memory:"),
		}),
		log(event) {
			if (!trackParameters) return;
			maxParameters = Math.max(maxParameters, event.query.parameters.length);
		},
	});
	const options = {
		baseURL: "http://localhost:3000",
		secret: "better-auth-secret-that-is-long-enough-for-validation-test",
		database: { db, type: "sqlite" as const },
		emailAndPassword: { enabled: true },
		plugins: [bearer(), organization()],
	};
	const { runMigrations } = await getMigrations(options);
	await runMigrations();
	const auth = betterAuth(options);
	const { adapter } = await auth.$context;

	const signedUp = await auth.api.signUpEmail({
		body: { email: "owner@example.com", password: "password", name: "Owner" },
	});
	const headers = new Headers({ authorization: `Bearer ${signedUp.token}` });
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Organization", slug: "organization" },
	});
	const expectedUserIds = [signedUp.user.id];
	const expectedUsers = new Map<string, { email: string; name: string }>([
		[signedUp.user.id, { email: "owner@example.com", name: "Owner" }],
	]);
	for (let i = 0; i < 104; i++) {
		const email = `member-${i}@example.com`;
		const name = `Member ${i}`;
		const user = await adapter.create<{ id: string }>({
			model: "user",
			data: { email, name },
		});
		expectedUserIds.push(user.id);
		expectedUsers.set(user.id, { email, name });
		await adapter.create({
			model: "member",
			data: {
				organizationId: org.id,
				userId: user.id,
				role: "member",
				createdAt: new Date(Date.UTC(2030, 0, 1, 0, 0, i + 1)),
			},
		});
	}

	maxParameters = 0;
	trackParameters = true;
	const listed = await auth.api.listMembers({
		headers,
		query: {
			organizationId: org.id,
			sortBy: "createdAt",
			sortDirection: "asc",
		},
	});
	trackParameters = false;

	expect(listed.total).toBe(105);
	expect(listed.members.map((member) => member.userId)).toEqual(
		expectedUserIds.slice(0, 100),
	);
	for (const member of listed.members) {
		expect(member.user).toMatchObject({
			id: member.userId,
			...expectedUsers.get(member.userId),
		});
	}
	expect(maxParameters).toBeGreaterThan(0);
	expect(maxParameters).toBeLessThanOrEqual(100);

	maxParameters = 0;
	trackParameters = true;
	const defaultFullOrg = await auth.api.getFullOrganization({
		headers,
		query: { organizationId: org.id },
	});
	trackParameters = false;

	expect(defaultFullOrg?.members).toHaveLength(100);
	for (const member of defaultFullOrg?.members ?? []) {
		expect(member.user).toMatchObject({
			id: member.userId,
			...expectedUsers.get(member.userId),
		});
	}
	expect(maxParameters).toBeGreaterThan(0);
	expect(maxParameters).toBeLessThanOrEqual(100);

	maxParameters = 0;
	trackParameters = true;
	const expandedFullOrg = await auth.api.getFullOrganization({
		headers,
		query: { organizationId: org.id, membersLimit: 105 },
	});
	trackParameters = false;

	expect(expandedFullOrg?.members).toHaveLength(105);
	for (const member of expandedFullOrg?.members ?? []) {
		expect(member.user).toMatchObject({
			id: member.userId,
			...expectedUsers.get(member.userId),
		});
	}
	expect(maxParameters).toBeGreaterThan(0);
	expect(maxParameters).toBeLessThanOrEqual(100);

	// A low defaultFindManyLimit must not truncate chunked user lookups.
	const lowLimitAuth = betterAuth({
		...options,
		advanced: { database: { defaultFindManyLimit: 2 } },
	});
	const lowLimitListed = await lowLimitAuth.api.listMembers({
		headers,
		query: { organizationId: org.id, limit: 10 },
	});
	expect(lowLimitListed.members).toHaveLength(10);
	for (const member of lowLimitListed.members) {
		expect(member.user).toMatchObject({
			id: member.userId,
			...expectedUsers.get(member.userId),
		});
	}
	const lowLimitFullOrg = await lowLimitAuth.api.getFullOrganization({
		headers,
		query: { organizationId: org.id, membersLimit: 10 },
	});
	expect(lowLimitFullOrg?.members).toHaveLength(10);
	for (const member of lowLimitFullOrg?.members ?? []) {
		expect(member.user).toMatchObject({
			id: member.userId,
			...expectedUsers.get(member.userId),
		});
	}
});

describe("cancel pending invitations on re-invite", async () => {
	const { customFetchImpl, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				cancelPendingInvitationsOnReInvite: true,
			}),
		],
	});
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl,
		},
	});
	const { headers } = await signInWithTestUser();
	const org = await client.organization.create(
		{
			name: "test",
			slug: "test",
		},
		{
			headers,
		},
	);

	it("should cancel pending invitations on re-invite", async () => {
		const invite = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite.data?.status).toBe("pending");
		const invite2 = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9@test.com",
				role: "member",
				resend: true,
			},
			{
				headers,
			},
		);
		expect(invite2.data?.status).toBe("pending");
		const listInvitations = await client.organization.listInvitations({
			fetchOptions: {
				headers,
			},
		});
		expect(
			listInvitations.data?.filter((invite) => invite.status === "pending")
				.length,
		).toBe(1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9452
	 */
	it("should cancel pending invitation and create a new one when re-inviting without resend", async () => {
		const invite = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9b@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite.data?.status).toBe("pending");
		const originalInviteId = invite.data?.id;

		const invite2 = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9b@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite2.error).toBeNull();
		expect(invite2.data?.status).toBe("pending");
		expect(invite2.data?.id).not.toBe(originalInviteId);

		const listInvitations = await client.organization.listInvitations({
			fetchOptions: {
				headers,
			},
		});
		expect(
			listInvitations.data?.filter(
				(i) => i.email === "test9b@test.com" && i.status === "pending",
			).length,
		).toBe(1);
		expect(
			listInvitations.data?.filter(
				(i) => i.email === "test9b@test.com" && i.status === "canceled",
			).length,
		).toBe(1);
	});
});

describe("re-invite without cancelPendingInvitationsOnReInvite still throws", async () => {
	const { customFetchImpl, signInWithTestUser } = await getTestInstance({
		plugins: [organization()],
	});
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl,
		},
	});
	const { headers } = await signInWithTestUser();
	const org = await client.organization.create(
		{
			name: "test",
			slug: "test",
		},
		{
			headers,
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9452
	 */
	it("should still throw USER_IS_ALREADY_INVITED when option is disabled", async () => {
		const invite = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9c@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite.data?.status).toBe("pending");

		const invite2 = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test9c@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite2.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION
				.message,
		);
	});
});

describe("resend invitation should reuse existing", async () => {
	const { customFetchImpl, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				async sendInvitationEmail(data, request) {},
			}),
		],
	});
	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl,
		},
	});
	const { headers } = await signInWithTestUser();
	const org = await client.organization.create(
		{
			name: "test",
			slug: "test",
		},
		{
			headers,
		},
	);

	it("should reuse existing invitation when resend is true", async () => {
		const invite = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test10@test.com",
				role: "member",
			},
			{
				headers,
			},
		);
		expect(invite.data?.status).toBe("pending");
		const originalInviteId = invite.data?.id;

		const invite2 = await client.organization.inviteMember(
			{
				organizationId: org.data?.id as string,
				email: "test10@test.com",
				role: "member",
				resend: true,
			},
			{
				headers,
			},
		);
		expect(invite2.data?.status).toBe("pending");
		// Should return the same invitation ID, not create a new one
		expect(invite2.data?.id).toBe(originalInviteId);

		const listInvitations = await client.organization.listInvitations({
			fetchOptions: {
				headers,
			},
		});
		// Should still only have 1 pending invitation, not 2
		expect(
			listInvitations.data?.filter((invite) => invite.status === "pending")
				.length,
		).toBe(1);
	});
});

describe("owner can update roles", async () => {
	const statement = {
		custom: ["custom"],
	} as const;

	const ac = createAccessControl(statement);

	const custom = ac.newRole({
		custom: ["custom"],
	});

	const { auth } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
		},
		plugins: [
			admin(),
			organization({
				ac,
				roles: {
					custom,
					owner: ownerAc,
				},
			}),
		],
	});

	const adminEmail = "admin@email.com";
	const adminPassword = "adminpassword";

	await auth.api.createUser({
		body: {
			email: adminEmail,
			password: adminPassword,
			name: "Admin",
			role: "admin",
		},
	});

	const { headers } = await auth.api.signInEmail({
		returnHeaders: true,
		body: {
			email: adminEmail,
			password: adminPassword,
		},
	});

	const adminCookie = headers.getSetCookie()[0]!;

	const org = await auth.api.createOrganization({
		headers: { cookie: adminCookie },
		body: {
			name: "Org",
			slug: "org",
		},
	});

	if (!org) {
		throw new Error("couldn't create an organization");
	}

	const ownerId = org.members.at(0)?.id;
	if (!ownerId) {
		throw new Error("couldn't get the owner id");
	}

	it("allows setting custom role to a user", async () => {
		const userEmail = "user@email.com";
		const userPassword = "userpassword";

		const { user } = await auth.api.createUser({
			headers: { cookie: adminCookie },
			body: {
				name: "user",
				email: userEmail,
				password: userPassword,
			},
		});

		const addMemberRes = await auth.api.addMember({
			headers: { cookie: adminCookie },
			body: {
				organizationId: org.id,
				userId: user.id,
				role: [],
			},
		});

		if (!addMemberRes) {
			throw new Error("couldn't add user as a member to a repo");
		}

		await auth.api.updateMemberRole({
			headers: { cookie: adminCookie },
			body: {
				organizationId: org.id,
				memberId: addMemberRes.id,
				role: ["custom", "owner"],
			},
		});

		const signInRes = await auth.api.signInEmail({
			returnHeaders: true,
			body: {
				email: userEmail,
				password: userPassword,
			},
		});

		const userCookie = signInRes.headers.getSetCookie()[0]!;

		const permissionRes = await auth.api.hasPermission({
			headers: { cookie: userCookie },
			body: {
				organizationId: org.id,
				permissions: {
					custom: ["custom"],
				},
			},
		});

		expect(permissionRes.success).toBe(true);
		expect(permissionRes.error).toBeNull();
	});

	it("allows org owner to set a custom role for themselves", async () => {
		await auth.api.updateMemberRole({
			headers: { cookie: adminCookie },
			body: {
				organizationId: org.id,
				memberId: ownerId,
				role: ["owner", "custom"],
			},
		});

		const permissionRes = await auth.api.hasPermission({
			headers: { cookie: adminCookie },
			body: {
				organizationId: org.id,
				permissions: {
					custom: ["custom"],
				},
			},
		});

		expect(permissionRes.success).toBe(true);
		expect(permissionRes.error).toBeNull();
	});

	it("allows an org owner to remove their own creator role if not sole owner", async () => {
		const updated = await auth.api.updateMemberRole({
			headers: { cookie: adminCookie },
			body: {
				organizationId: org.id,
				memberId: ownerId,
				role: ["custom"],
			},
		});
		expect(updated.role).toBe("custom");
	});

	it("should throw error if sole org owner tries to remove creator role"),
		async () => {
			const userEmail = "user@email.com";
			const userPassword = "userpassword";

			const signInRes = await auth.api.signInEmail({
				returnHeaders: true,
				body: {
					email: userEmail,
					password: userPassword,
				},
			});

			const userCookie = signInRes.headers.getSetCookie()[0]!;

			await auth.api
				.updateMemberRole({
					headers: { cookie: userCookie },
					body: {
						organizationId: org.id,
						memberId: ownerId,
						role: [],
					},
				})
				.catch((e: APIError) => {
					expect(e.message).toBe(
						ORGANIZATION_ERROR_CODES.YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER,
					);
				});
		};
});

describe("types", async () => {
	const { auth } = await getTestInstance({
		plugins: [organization({})],
	});

	it("should infer active organization", async () => {
		type ActiveOrganization = typeof auth.$Infer.ActiveOrganization;

		type FullOrganization = Awaited<
			ReturnType<typeof auth.api.getFullOrganization>
		>;
		expectTypeOf<FullOrganization>().toEqualTypeOf<ActiveOrganization | null>();
	});
});

describe("Additional Fields", async () => {
	const db = {
		users: [],
		sessions: [],
		account: [],
		organization: [],
		invitation: [] as {
			id: string;
			invitationRequiredField: string;
			invitationOptionalField?: string | undefined;
			invitationHiddenField?: string | undefined;
		}[],
		member: [] as {
			id: string;
			memberRequiredField: string;
			memberOptionalField?: string | undefined;
		}[],
		team: [] as {
			id: string;
			teamRequiredField: string;
			teamOptionalField?: string | undefined;
		}[],
		teamMember: [] as {
			id: string;
		}[],
	};

	const orgOptions = {
		teams: {
			enabled: true,
		},
		schema: {
			organization: {
				additionalFields: {
					someRequiredField: {
						type: "string",
					},
					someOptionalField: {
						type: "string",
						required: false,
					},
					someHiddenField: {
						type: "string",
						required: false,
						input: false,
					},
				},
			},
			member: {
				additionalFields: {
					memberRequiredField: {
						type: "string",
					},
					memberOptionalField: {
						type: "string",
						required: false,
					},
					memberHiddenField: {
						type: "string",
						required: false,
						input: false,
					},
				},
			},
			team: {
				additionalFields: {
					teamRequiredField: {
						type: "string",
					},
					teamOptionalField: {
						type: "string",
						required: false,
					},
					teamHiddenField: {
						type: "string",
						required: false,
						input: false,
					},
				},
			},
			invitation: {
				additionalFields: {
					invitationRequiredField: {
						type: "string",
					},
					invitationOptionalField: {
						type: "string",
						required: false,
					},
					invitationHiddenField: {
						type: "string",
						required: false,
						input: false,
					},
				},
			},
		},
		invitationLimit: 3,
	} satisfies OrganizationOptions;

	const orgClientPlugin = organizationClient({
		schema: inferOrgAdditionalFields<typeof auth>(),
		teams: { enabled: true },
	});

	const { auth, signInWithTestUser } = await getTestInstance({
		database: memoryAdapter(db, {
			debugLogs: false,
		}),
		user: {
			modelName: "users",
		},
		plugins: [organization(orgOptions), nextCookies()],
		logger: {
			level: "error",
		},
		databaseHooks: {
			user: {
				create: {
					before: async (user) => ({
						data: { ...user, emailVerified: true },
					}),
				},
			},
		},
	});

	const { headers } = await signInWithTestUser();

	const client = createAuthClient({
		plugins: [orgClientPlugin],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
			headers,
		},
	});

	// The second client is to test passing the schema object directly to test type inference
	const client2 = createAuthClient({
		plugins: [
			organizationClient({
				schema: inferOrgAdditionalFields(orgOptions.schema),
				teams: { enabled: true },
			}),
		],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});

	it("Expect team endpoints to still be defined", async () => {
		const teams = client.organization.createTeam;
		expect(teams).toBeDefined();
		expectTypeOf<typeof teams>().not.toEqualTypeOf<undefined>();
	});

	it("Should infer the organization schema", async () => {
		const org = client.organization.create;
		const org2 = client2.organization.create;
		type Params = Omit<Parameters<typeof org>[0], "fetchOptions">;
		type Params2 = Omit<Parameters<typeof org2>[0], "fetchOptions">;
		expect(org).toBeDefined();
		expectTypeOf<Params>().toEqualTypeOf<{
			name: string;
			slug: string;
			logo?: string | null | undefined;
			userId?: string | undefined;
			metadata?: Record<string, any> | undefined;
			someRequiredField: string;
			someOptionalField?: string | undefined;
			keepCurrentActiveOrganization?: boolean | undefined;
		}>();
		expectTypeOf<Params2>().toEqualTypeOf<{
			name: string;
			slug: string;
			logo?: string | null | undefined;
			userId?: string | undefined;
			metadata?: Record<string, any> | undefined;
			someRequiredField: string;
			someOptionalField?: string | undefined;
			keepCurrentActiveOrganization?: boolean | undefined;
		}>();
	});

	type ExpectedResult = {
		id: string;
		name: string;
		slug: string;
		createdAt: Date;
		logo?: string | null | undefined;
		metadata: any;
		someRequiredField: string;
		someOptionalField?: string | undefined;
		someHiddenField?: string | undefined;
		members: (
			| {
					id: string;
					organizationId: string;
					userId: string;
					role: string;
					createdAt: Date;
					memberRequiredField: string;
					memberOptionalField?: string | undefined;
					memberHiddenField?: string | undefined;
			  }
			| undefined
		)[];
	} | null;
	let org: NonNullable<ExpectedResult>;
	beforeAll(async () => {
		const orgRes = await auth.api.createOrganization({
			body: {
				name: "test",
				slug: "test",
				someRequiredField: "hey",
				someOptionalField: "hey",
			},
			headers,
		});

		type Result = PrettifyDeep<typeof orgRes>;
		expectTypeOf<Result>().toMatchTypeOf<ExpectedResult>();
		if (!orgRes) throw new Error("Organization is null");
		org = orgRes;
	});
	it("create organization", async () => {
		expect(org).not.toBeNull();
		expect(org.someRequiredField).toBeDefined();
		expect(org.someRequiredField).toBe("hey");
		expect(org.someOptionalField).toBe("hey");
		expect(org.someHiddenField).toBeUndefined();
		//@ts-expect-error
		expect(db.organization[0]?.someRequiredField).toBe("hey");
	});

	it("update organization", async () => {
		const updatedOrg = await auth.api.updateOrganization({
			body: {
				data: {
					someRequiredField: "hey2",
				},
				organizationId: org.id,
			},
			headers,
		});
		expect(updatedOrg?.someRequiredField).toBe("hey2");
		//@ts-expect-error
		expect(db.organization[0]?.someRequiredField).toBe("hey2");
	});

	it("list user organizations", async () => {
		const orgs = await auth.api.listOrganizations({
			headers,
		});
		expect(orgs?.length).toBe(1);
		expect(orgs?.[0]?.someRequiredField).toBeDefined();
		expect(orgs?.[0]?.someOptionalField).toBeDefined();
		expect(orgs?.[0]?.someHiddenField).toBeUndefined();

		type Result = PrettifyDeep<typeof orgs>;
		expectTypeOf<Result>().toEqualTypeOf<
			{
				id: string;
				name: string;
				slug: string;
				createdAt: Date;
				logo?: string | null | undefined;
				metadata?: any;
				someRequiredField: string;
				someOptionalField?: string | undefined;
				someHiddenField?: string | undefined;
			}[]
		>();
	});

	it("useListOrganizations hook", async () => {
		const { data, error } = await getAtomValue(
			() => orgClientPlugin.getAtoms(client.$fetch).listOrganizations,
		);

		expect(error).toBeNull();
		expectTypeOf<typeof data>().toEqualTypeOf<
			| {
					id: string;
					name: string;
					slug: string;
					createdAt: Date;
					logo?: string | null | undefined;
					metadata?: any;
					someRequiredField: string;
					someOptionalField?: string | undefined;
					someHiddenField?: string | undefined;
			  }[]
			| null
		>();
		expect(data?.length).toBe(1);
		expect(data?.[0]?.someRequiredField).toBe("hey2");
		expect(data?.[0]?.someOptionalField).toBe("hey");
		expect(data?.[0]?.someHiddenField).toBeUndefined();
	});

	it("set active organization", async () => {
		const res = await auth.api.setActiveOrganization({
			body: {
				organizationId: org.id,
			},
			headers,
		});
		type Result = PrettifyDeep<typeof res>;
		type Members = NonNullable<Result>["members"];
		type Team = NonNullable<Result>["teams"][number];
		expectTypeOf<Members>().toEqualTypeOf<
			{
				id: string;
				organizationId: string;
				role: "member" | "admin" | "owner" | (string & {});
				createdAt: Date;
				userId: string;
				teamId?: string | undefined;
				user: {
					id: string;
					email: string;
					name: string;
					image?: string;
				};
				memberRequiredField: string;
				memberOptionalField?: string | undefined;
				memberHiddenField?: string | undefined;
			}[]
		>();
		expectTypeOf<Team>().toEqualTypeOf<{
			id: string;
			name: string;
			organizationId: string;
			createdAt: Date;
			updatedAt?: Date | undefined;
			teamRequiredField: string;
			teamOptionalField?: string | undefined;
			teamHiddenField?: string | undefined;
		}>();
	});

	it("should infer team additional fields on $Infer.Team", () => {
		type Team = typeof auth.$Infer.Team;
		expectTypeOf<Team>().toEqualTypeOf<{
			id: string;
			name: string;
			organizationId: string;
			createdAt: Date;
			updatedAt?: Date | undefined;
			teamRequiredField: string;
			teamOptionalField?: string | undefined;
			teamHiddenField?: string | undefined;
		}>();
	});

	it("should infer organization additional fields on $Infer.Organization", () => {
		type Organization = typeof auth.$Infer.Organization;
		expectTypeOf<Organization>().toEqualTypeOf<{
			id: string;
			name: string;
			slug: string;
			createdAt: Date;
			logo?: string | null | undefined;
			metadata?: any;
			someRequiredField: string;
			someOptionalField?: string | undefined;
			someHiddenField?: string | undefined;
		}>();
	});

	it("should infer member additional fields on $Infer.Member", () => {
		type Member = typeof auth.$Infer.Member;
		expectTypeOf<Member>().toEqualTypeOf<{
			id: string;
			organizationId: string;
			userId: string;
			role: "member" | "admin" | "owner" | (string & {});
			createdAt: Date;
			teamId?: string | undefined;
			user: {
				id: string;
				email: string;
				name: string;
				image?: string | undefined;
			};
			memberRequiredField: string;
			memberOptionalField?: string | undefined;
			memberHiddenField?: string | undefined;
		}>();
	});

	it("useActiveOrganization hook", async () => {
		const { data, error } = await getAtomValue(
			() => orgClientPlugin.getAtoms(client.$fetch).activeOrganization,
		);
		type Data = PrettifyDeep<typeof data>;

		expect(error).toBeNull();
		expectTypeOf<Data>().toMatchTypeOf<{
			id: string;
			name: string;
			slug: string;
			createdAt: Date;
			logo?: string | null | undefined;
			metadata?: any;
			someRequiredField: string;
			someOptionalField?: string | undefined;
			someHiddenField?: string | undefined;
			members: any[];
			invitations: any[];
		} | null>();
		if (data === null) return expect(data).not.toBe(null);
		expect(data.someRequiredField).toBe("hey2");
		expect(data.someOptionalField).toBe("hey");
		expect(data.someHiddenField).toBeUndefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/7981
	 */
	describe("active organization hook refresh", () => {
		type QueryState<T> = {
			data: T | null;
			isPending: boolean;
			isRefetching: boolean;
		};

		type QueryAtomLike<T> = {
			get: () => QueryState<T>;
			subscribe: (listener: (state: QueryState<T>) => void) => () => void;
		};

		const startClientSideQuery = () => {
			const previousWindow = global.window as
				| (Window & typeof globalThis)
				| undefined;
			global.window = {} as unknown as Window & typeof globalThis;
			return () => {
				global.window = previousWindow as unknown as Window & typeof globalThis;
			};
		};

		const registerActiveOrganizationCleanup = (restoreWindow: () => void) => {
			onTestFinished(async () => {
				restoreWindow();
				await client.organization
					.setActive({
						organizationId: org.id,
						fetchOptions: {
							headers,
						},
					})
					.catch(() => undefined);
			});
		};

		const waitForQueryData = async <T>(
			query: QueryAtomLike<T>,
			matches: (data: T) => boolean,
			triggerFetch = false,
		) => {
			return new Promise<T>((resolve, reject) => {
				let unsubscribe = () => {};
				const timeoutId = setTimeout(() => {
					unsubscribe();
					reject(new Error("Timed out waiting for query data"));
				}, 1000);

				unsubscribe = query.subscribe((state) => {
					if (state.isPending || state.isRefetching || state.data === null) {
						return;
					}
					if (!matches(state.data)) {
						return;
					}
					clearTimeout(timeoutId);
					unsubscribe();
					resolve(state.data);
				});

				if (triggerFetch) {
					query.get();
				}
			});
		};

		it("updates active member when setActive changes organization", async () => {
			await client.organization.setActive({
				organizationId: org.id,
				fetchOptions: {
					headers,
				},
			});

			const secondOrganization = await auth.api.createOrganization({
				body: {
					name: "test-issue-7981",
					slug: "test-issue-7981",
					someRequiredField: "issue-7981-required",
					keepCurrentActiveOrganization: true,
				},
				headers,
			});

			if (!secondOrganization) {
				throw new Error("Second organization is null");
			}

			const restoreWindow = startClientSideQuery();
			registerActiveOrganizationCleanup(restoreWindow);

			const activeMemberQuery = orgClientPlugin.getAtoms(
				client.$fetch,
			).activeMember;
			await waitForQueryData(
				activeMemberQuery,
				(member) => member.organizationId === org.id,
				true,
			);
			const switchedMember = waitForQueryData(
				activeMemberQuery,
				(member) => member.organizationId === secondOrganization.id,
			);

			await client.organization.setActive({
				organizationId: secondOrganization.id,
				fetchOptions: {
					headers,
				},
			});

			const updatedMember = await switchedMember;
			expect(updatedMember.organizationId).toBe(secondOrganization.id);
		});

		it("updates session and active member when create switches active organization", async () => {
			await client.organization.setActive({
				organizationId: org.id,
				fetchOptions: {
					headers,
				},
			});

			const restoreWindow = startClientSideQuery();
			registerActiveOrganizationCleanup(restoreWindow);

			const activeMemberQuery = orgClientPlugin.getAtoms(
				client.$fetch,
			).activeMember;
			const sessionQuery = client.useSession;

			await Promise.all([
				waitForQueryData(
					activeMemberQuery,
					(member) => member.organizationId === org.id,
					true,
				),
				waitForQueryData(
					sessionQuery,
					(session) => session.session.activeOrganizationId === org.id,
					true,
				),
			]);
			await new Promise((resolve) => setTimeout(resolve, 30));

			const switchedMember = waitForQueryData(
				activeMemberQuery,
				(member) => member.organizationId !== org.id,
			);
			const switchedSession = waitForQueryData(
				sessionQuery,
				(session) =>
					Boolean(session.session.activeOrganizationId) &&
					session.session.activeOrganizationId !== org.id,
			);

			const createdOrganization = await client.organization.create({
				name: "test-issue-7981-create",
				slug: "test-issue-7981-create",
				someRequiredField: "issue-7981-create-required",
				fetchOptions: {
					headers,
				},
			});
			if (!createdOrganization.data) {
				throw createdOrganization.error || new Error("Create failed");
			}

			const [updatedMember, updatedSession] = await Promise.all([
				switchedMember,
				switchedSession,
			]);
			expect(updatedMember.organizationId).toBe(createdOrganization.data.id);
			expect(updatedSession.session.activeOrganizationId).toBe(
				createdOrganization.data.id,
			);
		});
	});

	it("getFullOrganization", async () => {
		const res = await auth.api.getFullOrganization({
			query: {
				organizationId: org.id,
			},
			headers,
		});
		type Result = PrettifyDeep<typeof res>;
		type ExpectedMembers = {
			id: string;
			organizationId: string;
			role: "member" | "admin" | "owner" | (string & {});
			createdAt: Date;
			userId: string;
			teamId?: string | undefined;
			user: {
				id: string;
				email: string;
				name: string;
				image?: string;
			};
			memberRequiredField: string;
			memberOptionalField?: string | undefined;
			memberHiddenField?: string | undefined;
		}[];
		type ExpectedInvitations = {
			id: string;
			organizationId: string;
			email: string;
			role: "member" | "admin" | "owner" | (string & {});
			status: InvitationStatus;
			inviterId: string;
			expiresAt: Date;
			createdAt: Date;
			teamId?: string | undefined;
			invitationRequiredField: string;
			invitationOptionalField?: string | undefined;
			invitationHiddenField?: string | undefined;
		}[];
		type ExpectedTeams = {
			id: string;
			name: string;
			organizationId: string;
			createdAt: Date;
			updatedAt?: Date | undefined;
			teamRequiredField: string;
			teamOptionalField?: string | undefined;
			teamHiddenField?: string | undefined;
		}[];

		type O = typeof orgOptions;
		type Members = PrettifyDeep<InferMember<O, false>>[];
		type Invitations = PrettifyDeep<InferInvitation<O, false>>[];
		type Teams = PrettifyDeep<InferTeam<O, false>>[];

		expectTypeOf<Members>().toEqualTypeOf<ExpectedMembers>();
		expectTypeOf<Invitations>().toEqualTypeOf<ExpectedInvitations>();
		expectTypeOf<Teams>().toEqualTypeOf<ExpectedTeams>();

		expectTypeOf<NonNullable<Result>>().toEqualTypeOf<{
			id: string;
			metadata?: any;
			createdAt: Date;
			name: string;
			slug: string;
			logo?: string | null | undefined;
			someRequiredField: string;
			someOptionalField?: string | undefined;
			someHiddenField?: string | undefined;
			members: ExpectedMembers;
			invitations: ExpectedInvitations;
			teams: ExpectedTeams;
		}>();
	});

	const addedMemberHeaders = new Headers();

	const { data: addedMember, error } = await client.signUp.email({
		email: "new-member-for-org@email.com",
		password: "password",
		name: "new member for org",
		fetchOptions: {
			onSuccess(context) {
				const header = context.response.headers.get("set-cookie");
				const cookies = parseSetCookieHeader(header || "");
				const signedCookie = cookies.get("better-auth.session_token")?.value;
				addedMemberHeaders.set(
					"cookie",
					`better-auth.session_token=${signedCookie}`,
				);
			},
		},
	});
	if (!addedMember) throw error;

	it("add member", async () => {
		const member = await auth.api.addMember({
			body: {
				organizationId: org.id,
				userId: addedMember.user.id,
				role: "member",
				memberRequiredField: "hey",
				memberOptionalField: "hey2",
			},
		});
		if (!member) throw new Error("Member is null");
		expect(member?.memberRequiredField).toBe("hey");
		expectTypeOf<typeof member.memberRequiredField>().toEqualTypeOf<string>();
		expect(member?.memberOptionalField).toBe("hey2");
		expectTypeOf<typeof member.memberOptionalField>().toEqualTypeOf<
			string | undefined
		>();
		expect(member?.memberHiddenField).toBeUndefined();
		const row = db.member.find((x) => x.id === member?.id)!;
		expect(row).toBeDefined();
		expect(row.memberRequiredField).toBe("hey");
		expect(row.memberOptionalField).toBe("hey2");
	});

	it("list members", async () => {
		const members = await auth.api.listMembers({
			query: {
				organizationId: org.id,
			},
			headers,
		});
		type Result = PrettifyDeep<typeof members>;
		type ExpectedResult = {
			members: ({
				id: string;
				organizationId: string;
				role: "member" | "admin" | "owner" | (string & {});
				createdAt: Date;
				userId: string;
				teamId?: string | undefined;
				user: {
					id: string;
					email: string;
					name: string;
					image?: string;
				};
				memberRequiredField: string;
				memberOptionalField?: string | undefined;
				memberHiddenField?: string | undefined;
			} & {
				user: {
					id: string;
					name: string;
					email: string;
					image: string | null | undefined;
				};
			})[];
			total: number;
		};
		expectTypeOf<Result>().toEqualTypeOf<ExpectedResult>();
		expect(members?.members?.[1]?.memberRequiredField).toBe("hey");
		expect(members?.members?.[1]?.memberOptionalField).toBe("hey2");
	});

	it("get active member", async () => {
		await auth.api.setActiveOrganization({
			body: { organizationId: org.id },
			headers: addedMemberHeaders,
		});
		const activeMember = await auth.api.getActiveMember({
			headers: addedMemberHeaders,
		});
		type Result = PrettifyDeep<
			Pick<
				NonNullable<typeof activeMember>,
				"memberRequiredField" | "memberOptionalField" | "memberHiddenField"
			>
		>;
		type ExpectedResult = {
			memberRequiredField: string;
			memberOptionalField?: string | undefined;
			memberHiddenField?: string | undefined;
		};
		expectTypeOf<ExpectedResult>().toEqualTypeOf<Result>();
		expect(activeMember?.memberRequiredField).toBe("hey");
		expect(activeMember?.memberOptionalField).toBe("hey2");
		expect(activeMember?.memberHiddenField).toBeUndefined();
		expect(activeMember?.user.email).toBe(addedMember.user.email);
		expect(activeMember?.user.name).toBe(addedMember.user.name);
		expect(activeMember?.user.image).toBe(addedMember.user.image);
	});

	it("remove member", async () => {
		const removedMember = await auth.api.removeMember({
			body: {
				organizationId: org.id,
				memberIdOrEmail: addedMember.user.email,
			},
			headers,
		});
		type Result = typeof removedMember extends infer U | null ? U : never;
		type ExpectedResult = {
			member: {
				id: string;
				organizationId: string;
				role: "member" | "admin" | "owner" | (string & {});
				createdAt: Date;
				userId: string;
				teamId?: string | undefined;
				user: {
					id: string;
					email: string;
					name: string;
					image?: string | undefined;
				};
				memberRequiredField: string;
				memberOptionalField?: string | undefined;
				memberHiddenField?: string | undefined;
			};
		};
		expectTypeOf<Result>().toMatchObjectType<ExpectedResult>();
		expect(removedMember?.member.user.email).toBe(addedMember.user.email);
		expect(removedMember?.member.memberRequiredField).toBe("hey");
		expect(removedMember?.member.memberOptionalField).toBe("hey2");
		expect(removedMember?.member.memberHiddenField).toBeUndefined();
		const row = db.member.find((x) => x.id === removedMember?.member.id)!;
		expect(row).toBeUndefined();
	});

	let invitation: {
		id: string;
		organizationId: string;
		email: string;
		role: "member" | "admin" | "owner" | (string & {});
		status: InvitationStatus;
		inviterId: string;
		expiresAt: Date;
		teamId?: string | undefined;
		invitationRequiredField: string;
		invitationOptionalField?: string | undefined;
		invitationHiddenField?: string | undefined;
	};

	const { headers: invitedHeaders, user: invitedUser2User } =
		await signInWithInvitationUser();

	async function signInWithInvitationUser() {
		const testUser = {
			email: "test-user-email-12333@test.com",
			emailVerified: true,
			name: "test user",
			createdAt: new Date(),
			updatedAt: new Date(),
			password: "password",
		} satisfies Omit<User, "id"> & { password: string };
		const headers = new Headers();
		const setCookie = (name: string, value: string) => {
			const current = headers.get("cookie");
			headers.set("cookie", `${current || ""}; ${name}=${value}`);
		};

		const { data } = await client.signUp.email({
			email: testUser.email,
			password: testUser.password,
			name: testUser.name,
			fetchOptions: {
				onSuccess(context) {
					const header = context.response.headers.get("set-cookie");
					const cookies = parseSetCookieHeader(header || "");
					const signedCookie = cookies.get("better-auth.session_token")?.value;
					headers.set("cookie", `better-auth.session_token=${signedCookie}`);
				},
			},
		});
		const session = await client.getSession({ fetchOptions: { headers } });
		return {
			session: session,
			user: data?.user as User,
			headers,
			setCookie,
		};
	}

	it("create invitation", async () => {
		invitation = await auth.api.createInvitation({
			body: {
				email: invitedUser2User.email,
				role: "member",
				invitationRequiredField: "hey",
				invitationOptionalField: "hey2",
				organizationId: org.id,
			},
			headers,
		});

		expect(invitation?.invitationRequiredField).toBe("hey");
		expectTypeOf<
			typeof invitation.invitationRequiredField
		>().toEqualTypeOf<string>();
		expect(invitation?.invitationOptionalField).toBe("hey2");
		expectTypeOf<typeof invitation.invitationOptionalField>().toEqualTypeOf<
			string | undefined
		>();
		expectTypeOf<typeof invitation.invitationHiddenField>().toEqualTypeOf<
			string | undefined
		>();
		expect(invitation.invitationHiddenField).toBeUndefined();
		const row = db.invitation.find((x) => x.id === invitation?.id)!;
		expect(row).toBeDefined();
		expect(row.invitationRequiredField).toBe("hey");
		expect(row.invitationOptionalField).toBe("hey2");
		expect(row.invitationHiddenField).toBeUndefined();
	});

	it("get invitation", async () => {
		const receivedInvitation = await auth.api.getInvitation({
			query: {
				id: invitation.id,
			},
			headers: invitedHeaders,
		});
		type Result = PrettifyDeep<typeof receivedInvitation>;
		type ExpectedResult = {
			id: string;
			organizationId: string;
			email: string;
			role: "member" | "admin" | "owner" | (string & {});
			status: InvitationStatus;
			inviterId: string;
			createdAt: Date;
			expiresAt: Date;
			teamId?: string | undefined;
			invitationRequiredField: string;
			invitationOptionalField?: string | undefined;
			invitationHiddenField?: string | undefined;
			organizationName: string;
			organizationSlug: string;
			inviterEmail: string;
		};
		expectTypeOf<Result>().toEqualTypeOf<ExpectedResult>();
		expect(receivedInvitation?.invitationRequiredField).toBe("hey");
		expect(receivedInvitation?.invitationOptionalField).toBe("hey2");
		expect(receivedInvitation?.invitationHiddenField).toBeUndefined();
		expect(receivedInvitation?.organizationName).toBe(org.name);
		expect(receivedInvitation?.organizationSlug).toBe(org.slug);
	});

	it("accept invitation", async () => {
		const acceptedInvitation = await auth.api.acceptInvitation({
			body: {
				invitationId: invitation.id,
			},
			headers: invitedHeaders,
		});
		type Result = PrettifyDeep<typeof acceptedInvitation>;
		type ExpectedResult = {
			invitation: {
				id: string;
				organizationId: string;
				email: string;
				role: "member" | "admin" | "owner" | (string & {});
				status: InvitationStatus;
				inviterId: string;
				createdAt: Date;
				expiresAt: Date;
				teamId?: string | undefined;
				invitationRequiredField: string;
				invitationOptionalField?: string | undefined;
				invitationHiddenField?: string | undefined;
			};
			member: {
				id: string;
				organizationId: string;
				userId: string;
				role: string;
				createdAt: Date;
				memberRequiredField: string;
				memberOptionalField?: string | undefined;
				memberHiddenField?: string | undefined;
			};
		};
		expectTypeOf<Result>().toEqualTypeOf<ExpectedResult>();
		expect("memberRequiredField" in acceptedInvitation.member).toBeTruthy();
		expect("memberOptionalField" in acceptedInvitation.member).toBeTruthy();
		expect("memberHiddenField" in acceptedInvitation.member).toBeTruthy();
		expect(
			acceptedInvitation?.invitation.invitationHiddenField,
		).toBeUndefined();
		expect(acceptedInvitation?.invitation.invitationOptionalField).toBe("hey2");
		expect(acceptedInvitation?.invitation.status).toBe("accepted");
	});
	it("list invitations", async () => {
		const invitations = await auth.api.listInvitations({
			query: {
				organizationId: org.id,
			},
			headers,
		});

		expect(invitations?.length).toBe(1);
		const invitation = invitations[0]!;
		type ResultInvitation = Prettify<typeof invitation>;
		expectTypeOf<ResultInvitation>().toEqualTypeOf<{
			id: string;
			organizationId: string;
			email: string;
			role: "member" | "admin" | "owner" | (string & {});
			status: InvitationStatus;
			createdAt: Date;
			expiresAt: Date;
			inviterId: string;
			invitationRequiredField: string;
			invitationOptionalField?: string | undefined;
			invitationHiddenField?: string | undefined;
			teamId?: string | undefined;
		}>();
		expect(invitation.invitationRequiredField).toBe("hey");
		expect(invitation.invitationOptionalField).toBe("hey2");
	});

	let team: {
		id: string;
		name: string;
		organizationId: string;
		createdAt: Date;
		updatedAt?: Date | undefined;
		teamRequiredField: string;
		teamOptionalField?: string | undefined;
	} | null = null;

	it("create team", async () => {
		team = await auth.api.createTeam({
			body: {
				name: "test",
				teamRequiredField: "hey",
				teamOptionalField: "hey2",
				organizationId: org.id,
			},
			headers,
		});

		expect(team.teamRequiredField).toBe("hey");
		expect(team.teamOptionalField).toBe("hey2");
		const row = db.team.find((x) => x.id === team?.id)!;
		expect(row).toBeDefined();
		expect(row.teamRequiredField).toBe("hey");
		expect(row.teamOptionalField).toBe("hey2");
	});

	it("update team", async () => {
		if (!team) throw new Error("Team is null");
		const updatedTeam = await auth.api.updateTeam({
			body: {
				teamId: team.id,
				data: {
					teamOptionalField: "hey3",
					teamRequiredField: "hey4",
				},
			},
			headers,
		});

		if (!updatedTeam) throw new Error("Updated team is null");
		expect(updatedTeam?.teamOptionalField).toBe("hey3");
		expect(updatedTeam?.teamRequiredField).toBe("hey4");
		expectTypeOf<
			typeof updatedTeam.teamRequiredField
		>().toEqualTypeOf<string>();
		expectTypeOf<typeof updatedTeam.teamOptionalField>().toEqualTypeOf<
			string | undefined
		>();
		const row = db.team.find((x) => x.id === updatedTeam?.id)!;
		expect(row).toBeDefined();
		expect(row.teamOptionalField).toBe("hey3");
		expect(row.teamRequiredField).toBe("hey4");
	});
});

/**
 * Get the value of an atom without running the hook.
 */
async function getAtomValue<Result>(
	getHook: () => PreinitializedWritableAtom<{
		data: Result | null;
		error: null | BetterFetchError;
		isPending: boolean;
		isRefetching: boolean;
		refetch: () => void;
	}> &
		object,
) {
	// Trick the authClient to think it's on the client side in order to trigger the useAuthQuery hook
	global.window = {} as unknown as Window & typeof globalThis;

	// Run the hook and wait for the result
	const res = await new Promise<{
		data: Result | null;
		error: null | BetterFetchError;
	}>((resolve) => {
		const { subscribe, get } = getHook();
		subscribe((res) => {
			if (res.isPending || res.isRefetching) return;
			resolve({ data: res.data, error: res.error });
		});
		get();
	});

	// Reset the window object
	global.window = undefined as unknown as Window & typeof globalThis;

	// Return the result
	return res as
		| { data: Result; error: null }
		| { data: null; error: BetterFetchError };
}
describe("organization hooks", async () => {
	let hooksCalled: string[] = [];

	const { auth, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				organizationHooks: {
					beforeCreateOrganization: async (data) => {
						hooksCalled.push("beforeCreateOrganization");
						return {
							data: {
								...data.organization,
								metadata: { hookCalled: true },
							},
						};
					},
					afterCreateOrganization: async (data) => {
						hooksCalled.push("afterCreateOrganization");
					},
					beforeCreateInvitation: async (data) => {
						hooksCalled.push("beforeCreateInvitation");
					},
					afterCreateInvitation: async (data) => {
						hooksCalled.push("afterCreateInvitation");
					},
					beforeAddMember: async (data) => {
						hooksCalled.push("beforeAddMember");
					},
					afterAddMember: async (data) => {
						hooksCalled.push("afterAddMember");
					},
				},
				async sendInvitationEmail() {},
			}),
		],
	});

	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});

	const { headers } = await signInWithTestUser();

	it("should call organization creation hooks", async () => {
		hooksCalled = [];
		const organization = await client.organization.create({
			name: "Test Org with Hooks",
			slug: "test-org-hooks",
			fetchOptions: { headers },
		});

		expect(hooksCalled).toContain("beforeCreateOrganization");
		expect(hooksCalled).toContain("afterCreateOrganization");
		expect(organization.data?.metadata).toEqual({ hookCalled: true });
	});

	it("should call invitation hooks", async () => {
		hooksCalled = [];

		await client.organization.inviteMember({
			email: "test@example.com",
			role: "member",
			fetchOptions: { headers },
		});

		expect(hooksCalled).toContain("beforeCreateInvitation");
		expect(hooksCalled).toContain("afterCreateInvitation");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8494
 */
describe("organization delete hooks receive endpoint context", async () => {
	const seen: Record<string, { hasCtx: boolean; hasRequest: boolean }> = {};

	const { auth, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				organizationHooks: {
					beforeDeleteOrganization: async (_data, ctx) => {
						seen.beforeDeleteOrganization = {
							hasCtx: !!ctx,
							hasRequest: !!ctx?.request,
						};
					},
					afterDeleteOrganization: async (_data, ctx) => {
						seen.afterDeleteOrganization = {
							hasCtx: !!ctx,
							hasRequest: !!ctx?.request,
						};
					},
				},
				async sendInvitationEmail() {},
			}),
		],
	});

	const client = createAuthClient({
		plugins: [organizationClient()],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
		},
	});

	const { headers } = await signInWithTestUser();

	it("passes endpoint context to beforeDeleteOrganization and afterDeleteOrganization", async () => {
		const created = await client.organization.create({
			name: "Org For Delete Ctx",
			slug: "org-for-delete-ctx",
			fetchOptions: { headers },
		});
		expect(created.data?.id).toBeTruthy();

		await client.organization.delete({
			organizationId: created.data!.id,
			fetchOptions: { headers },
		});

		expect(seen.beforeDeleteOrganization?.hasCtx).toBe(true);
		expect(seen.beforeDeleteOrganization?.hasRequest).toBe(true);
		expect(seen.afterDeleteOrganization?.hasCtx).toBe(true);
		expect(seen.afterDeleteOrganization?.hasRequest).toBe(true);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10590
 */
describe("organization delete rejected by beforeDeleteOrganization", async () => {
	const { auth, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				organizationHooks: {
					beforeDeleteOrganization: async () => {
						throw new APIError("BAD_REQUEST", {
							message: "deletion refused",
						});
					},
				},
			}),
		],
	});

	const { headers } = await signInWithTestUser();

	it("keeps the active organization", async () => {
		const org = await auth.api.createOrganization({
			headers,
			body: {
				name: "Kept Org",
				slug: "kept-org",
			},
		});

		await expect(
			auth.api.deleteOrganization({
				headers,
				body: {
					organizationId: org.id,
				},
			}),
		).rejects.toThrow("deletion refused");

		const session = await auth.api.getSession({ headers });
		expect(session?.session.activeOrganizationId).toBe(org.id);
	});
});

describe("organization additionalFields with returned: false", async () => {
	const db = {
		user: [] as { id: string }[],
		session: [] as { id: string }[],
		account: [] as { id: string }[],
		verification: [] as { id: string }[],
		organization: [] as {
			id: string;
			publicField: string;
			secretField: string;
		}[],
		member: [] as {
			id: string;
			memberPublicField: string;
			memberSecretField: string;
		}[],
		invitation: [] as {
			id: string;
			invitationPublicField: string;
			invitationSecretField: string;
		}[],
	};

	const orgOptions = {
		schema: {
			organization: {
				additionalFields: {
					publicField: {
						type: "string",
						required: true,
					},
					secretField: {
						type: "string",
						required: false,
						returned: false,
						input: true,
					},
				},
			},
			member: {
				additionalFields: {
					memberPublicField: {
						type: "string",
						required: true,
					},
					memberSecretField: {
						type: "string",
						required: false,
						returned: false,
						input: true,
					},
				},
			},
			invitation: {
				additionalFields: {
					invitationPublicField: {
						type: "string",
						required: true,
					},
					invitationSecretField: {
						type: "string",
						required: false,
						returned: false,
						input: true,
					},
				},
			},
		},
		invitationLimit: 3,
	} satisfies OrganizationOptions;

	const { auth, signInWithTestUser } = await getTestInstance({
		database: memoryAdapter(db, {
			debugLogs: false,
		}),
		plugins: [organization(orgOptions)],
		logger: {
			level: "error",
		},
	});

	const { headers } = await signInWithTestUser();

	it("inferOrgAdditionalFields should filter out schema keys without additionalFields", async () => {
		const { auth: authWithSession } = await getTestInstance({
			plugins: [
				organization({
					schema: {
						organization: {
							additionalFields: {
								logo: { type: "string", required: false },
							},
						},
						session: {
							fields: { activeOrganizationId: "orgId" },
						},
					},
				}),
			],
		});
		const inferred = inferOrgAdditionalFields<typeof authWithSession>();
		type Schema = NonNullable<typeof inferred>;
		// session has no additionalFields, should not be in inferred schema keys
		type HasSession = "session" extends keyof Schema ? true : false;
		expectTypeOf<HasSession>().toEqualTypeOf<false>();
	});

	const client = createAuthClient({
		plugins: [
			organizationClient({
				schema: inferOrgAdditionalFields(orgOptions.schema),
			}),
		],
		baseURL: "http://localhost:3000/api/auth",
		fetchOptions: {
			customFetchImpl: async (url, init) => {
				return auth.handler(new Request(url, init));
			},
			headers,
		},
	});

	it("should save field with returned: false but not return it in response", async () => {
		const org = await client.organization.create({
			name: "Test Org",
			slug: "test-org-secret",
			publicField: "public-value",
			secretField: "secret-value",
		});

		expect(org.data).toBeDefined();
		// Note: publicField and secretField use `as any` because endpoint response types
		// are inferred from adapter return values which include all fields.
		// The runtime correctly filters returned: false fields.
		expect((org.data as any).publicField).toBe("public-value");
		expect((org.data as any).secretField).toBeUndefined();

		const dbOrg = db.organization.find((o) => o.id === org.data?.id);
		expect(dbOrg).toBeDefined();
		expect(dbOrg?.secretField).toBe("secret-value");
	});

	it("should not return secret field when getting organization by slug", async () => {
		await client.organization.create({
			name: "Test Org 2",
			slug: "test-org-secret-2",
			publicField: "public-value-2",
			secretField: "secret-value-2",
		});

		// Get organization - secret field should not be returned
		const fullOrg = await client.organization.getFullOrganization({
			query: { organizationSlug: "test-org-secret-2" },
		});

		expect(fullOrg.data).toBeDefined();
		expect(fullOrg.data?.publicField).toBe("public-value-2");
		// @ts-expect-error - secretField has returned: false
		expect(fullOrg.data?.secretField).toBeUndefined();
	});

	it("should not return secret field when listing organizations", async () => {
		const orgs = await client.organization.list();

		expect(orgs.data).toBeDefined();
		expect(orgs.data!.length).toBeGreaterThan(0);

		for (const org of orgs.data!) {
			expect((org as any).secretField).toBeUndefined();
			expect((org as any).publicField).toBeDefined();
		}
	});

	it("should not return member secret field in full organization response", async () => {
		// Create organization first
		const org = await client.organization.create({
			name: "Member Test Org",
			slug: "member-test-org",
			publicField: "public",
		});

		// Create a new user using auth API directly
		const signUpRes = await auth.api.signUpEmail({
			body: {
				email: "member-test@example.com",
				password: "password123",
				name: "Member Test",
			},
		});

		// Add member with secret field via server API
		await auth.api.addMember({
			body: {
				userId: signUpRes.user.id,
				role: "member",
				organizationId: org.data!.id,
				memberPublicField: "member-public",
				memberSecretField: "member-secret",
			},
			headers,
		});

		// Get full organization - member secret field should not be returned
		const fullOrg = await client.organization.getFullOrganization({
			query: { organizationId: org.data!.id },
		});

		expect(fullOrg.data?.members).toBeDefined();
		const addedMember = fullOrg.data?.members?.find(
			(m) => m.userId === signUpRes.user.id,
		);
		expect(addedMember).toBeDefined();
		expect(addedMember?.memberPublicField).toBe("member-public");
		// @ts-expect-error - memberSecretField has returned: false
		expect(addedMember?.memberSecretField).toBeUndefined();

		const dbMember = db.member.find((m) => m.id === addedMember?.id);
		expect(dbMember?.memberSecretField).toBe("member-secret");
	});

	it("should not return invitation secret field", async () => {
		const org = await client.organization.create({
			name: "Invitation Test Org",
			slug: "invitation-test-org",
			publicField: "public",
		});

		// Invite member with secret field
		await client.organization.inviteMember({
			email: "invite-test@example.com",
			role: "member",
			organizationId: org.data!.id,
			invitationPublicField: "invite-public",
			invitationSecretField: "invite-secret",
		});

		// Get full organization - invitation secret field should not be returned
		const fullOrg = await client.organization.getFullOrganization({
			query: { organizationId: org.data!.id },
		});

		expect(fullOrg.data?.invitations).toBeDefined();
		const invitation = fullOrg.data?.invitations?.find(
			(i) => i.email === "invite-test@example.com",
		);
		expect(invitation).toBeDefined();
		expect(invitation?.invitationPublicField).toBe("invite-public");
		// @ts-expect-error - invitationSecretField has returned: false
		expect(invitation?.invitationSecretField).toBeUndefined();

		const dbInvitation = db.invitation.find((i) => i.id === invitation?.id);
		expect(dbInvitation?.invitationSecretField).toBe("invite-secret");
	});

	it("should not return secret field after updating organization", async () => {
		const org = await client.organization.create({
			name: "Update Test Org",
			slug: "update-test-org",
			publicField: "original-public",
			secretField: "original-secret",
		});

		// Update organization
		const updated = await client.organization.update({
			organizationId: org.data!.id,
			data: {
				name: "Updated Test Org",
				publicField: "updated-public",
				secretField: "updated-secret",
			},
		});

		expect(updated.data).toBeDefined();
		expect((updated.data as any).publicField).toBe("updated-public");
		expect((updated.data as any).secretField).toBeUndefined();

		const dbOrg = db.organization.find((o) => o.id === org.data?.id);
		expect(dbOrg?.secretField).toBe("updated-secret");
	});

	it("omits member returned:false fields across all member endpoints", async () => {
		const org = await client.organization.create({
			name: "Member Surface Org",
			slug: "member-surface-org",
			publicField: "public",
		});
		const organizationId = org.data!.id;

		const memberUser = await auth.api.signUpEmail({
			body: {
				email: "member-surface@example.com",
				password: "password123",
				name: "Member Surface",
			},
		});
		const leaveUser = await auth.api.signUpEmail({
			body: {
				email: "member-leave@example.com",
				password: "password123",
				name: "Member Leave",
			},
		});

		const added = await auth.api.addMember({
			body: {
				userId: memberUser.user.id,
				role: "member",
				organizationId,
				memberPublicField: "pub-member",
				memberSecretField: "sec-member",
			},
			headers,
		});
		expect(added?.memberPublicField).toBe("pub-member");
		expect("memberSecretField" in (added ?? {})).toBe(false);
		expect(db.member.find((m) => m.id === added?.id)?.memberSecretField).toBe(
			"sec-member",
		);

		const listed = await client.organization.listMembers({
			query: { organizationId },
		});
		const listedMember = listed.data?.members.find((m) => m.id === added?.id);
		expect(listedMember?.memberPublicField).toBe("pub-member");
		expect("memberSecretField" in (listedMember ?? {})).toBe(false);

		const memberSignInHeaders = new Headers();
		await auth.api
			.signInEmail({
				body: {
					email: "member-surface@example.com",
					password: "password123",
				},
				asResponse: true,
			})
			.then((res) => {
				const cookie = res.headers.get("set-cookie");
				if (cookie) memberSignInHeaders.set("cookie", cookie);
			});
		await auth.api.setActiveOrganization({
			body: { organizationId },
			headers: memberSignInHeaders,
		});
		const activeMember = await auth.api.getActiveMember({
			headers: memberSignInHeaders,
		});
		expect(activeMember?.memberPublicField).toBe("pub-member");
		expect("memberSecretField" in (activeMember ?? {})).toBe(false);

		const updated = await auth.api.updateMemberRole({
			body: {
				memberId: added!.id,
				role: "admin",
				organizationId,
			},
			headers,
		});
		expect((updated as any)?.memberPublicField).toBe("pub-member");
		expect("memberSecretField" in (updated ?? {})).toBe(false);

		const removedByEmail = await auth.api.removeMember({
			body: {
				memberIdOrEmail: "member-surface@example.com",
				organizationId,
			},
			headers,
		});
		expect(removedByEmail?.member?.memberPublicField).toBe("pub-member");
		expect("memberSecretField" in (removedByEmail?.member ?? {})).toBe(false);

		const addedForLeave = await auth.api.addMember({
			body: {
				userId: leaveUser.user.id,
				role: "member",
				organizationId,
				memberPublicField: "pub-leave",
				memberSecretField: "sec-leave",
			},
			headers,
		});
		const leaveHeaders = new Headers();
		await auth.api
			.signInEmail({
				body: {
					email: "member-leave@example.com",
					password: "password123",
				},
				asResponse: true,
			})
			.then((res) => {
				const cookie = res.headers.get("set-cookie");
				if (cookie) leaveHeaders.set("cookie", cookie);
			});
		const left = await auth.api.leaveOrganization({
			body: { organizationId },
			headers: leaveHeaders,
		});
		expect(left?.memberPublicField).toBe("pub-leave");
		expect("memberSecretField" in (left ?? {})).toBe(false);

		const addedForIdRemoval = await auth.api.addMember({
			body: {
				userId: leaveUser.user.id,
				role: "member",
				organizationId,
				memberPublicField: "pub-remove-id",
				memberSecretField: "sec-remove-id",
			},
			headers,
		});
		const removedById = await auth.api.removeMember({
			body: {
				memberIdOrEmail: addedForIdRemoval!.id,
				organizationId,
			},
			headers,
		});
		expect(removedById?.member?.memberPublicField).toBe("pub-remove-id");
		expect("memberSecretField" in (removedById?.member ?? {})).toBe(false);
		expect(addedForLeave?.id).toBeDefined();
	});

	it("omits invitation returned:false fields across all invitation endpoints", async () => {
		const org = await client.organization.create({
			name: "Invite Surface Org",
			slug: "invite-surface-org",
			publicField: "public",
		});
		const organizationId = org.data!.id;

		const inviteeEmail = "invite-surface-accept@example.com";
		const inviteeSignUp = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Invitee Accept",
			},
		});
		const orgCtx = await auth.$context;
		await orgCtx.internalAdapter.updateUser(inviteeSignUp.user.id, {
			emailVerified: true,
		});
		const inviteeHeaders = new Headers();
		await auth.api
			.signInEmail({
				body: { email: inviteeEmail, password: "password123" },
				asResponse: true,
			})
			.then((res) => {
				const cookie = res.headers.get("set-cookie");
				if (cookie) inviteeHeaders.set("cookie", cookie);
			});

		const created = await client.organization.inviteMember({
			email: inviteeEmail,
			role: "member",
			organizationId,
			invitationPublicField: "pub-inv",
			invitationSecretField: "sec-inv",
		});
		expect(created.data?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (created.data ?? {})).toBe(false);
		expect(
			db.invitation.find((i) => i.id === created.data?.id)
				?.invitationSecretField,
		).toBe("sec-inv");

		const resent = await client.organization.inviteMember({
			email: inviteeEmail,
			role: "member",
			organizationId,
			resend: true,
			invitationPublicField: "pub-inv",
			invitationSecretField: "sec-inv",
		});
		expect(resent.data?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (resent.data ?? {})).toBe(false);

		const fetched = await auth.api.getInvitation({
			query: { id: created.data!.id },
			headers: inviteeHeaders,
		});
		expect(fetched?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (fetched ?? {})).toBe(false);

		const orgInvites = await auth.api.listInvitations({
			query: { organizationId },
			headers,
		});
		const listedOrgInv = orgInvites.find((i) => i.id === created.data?.id);
		expect(listedOrgInv?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (listedOrgInv ?? {})).toBe(false);

		const userInvites = await auth.api.listUserInvitations({
			headers: inviteeHeaders,
		});
		const listedUserInv = userInvites.find((i) => i.id === created.data?.id);
		expect(listedUserInv?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (listedUserInv ?? {})).toBe(false);

		const accepted = await auth.api.acceptInvitation({
			body: { invitationId: created.data!.id },
			headers: inviteeHeaders,
		});
		expect(accepted?.invitation?.invitationPublicField).toBe("pub-inv");
		expect("invitationSecretField" in (accepted?.invitation ?? {})).toBe(false);
		expect("memberSecretField" in (accepted?.member ?? {})).toBe(false);

		const rejectEmail = "invite-surface-reject@example.com";
		const rejectSignUp = await auth.api.signUpEmail({
			body: {
				email: rejectEmail,
				password: "password123",
				name: "Invitee Reject",
			},
		});
		await orgCtx.internalAdapter.updateUser(rejectSignUp.user.id, {
			emailVerified: true,
		});
		const rejectHeaders = new Headers();
		await auth.api
			.signInEmail({
				body: { email: rejectEmail, password: "password123" },
				asResponse: true,
			})
			.then((res) => {
				const cookie = res.headers.get("set-cookie");
				if (cookie) rejectHeaders.set("cookie", cookie);
			});
		const toReject = await client.organization.inviteMember({
			email: rejectEmail,
			role: "member",
			organizationId,
			invitationPublicField: "pub-reject",
			invitationSecretField: "sec-reject",
		});
		const rejected = await auth.api.rejectInvitation({
			body: { invitationId: toReject.data!.id },
			headers: rejectHeaders,
		});
		expect((rejected?.invitation as any)?.invitationPublicField).toBe(
			"pub-reject",
		);
		expect("invitationSecretField" in (rejected?.invitation ?? {})).toBe(false);

		const toCancel = await client.organization.inviteMember({
			email: "invite-surface-cancel@example.com",
			role: "member",
			organizationId,
			invitationPublicField: "pub-cancel",
			invitationSecretField: "sec-cancel",
		});
		const canceled = await auth.api.cancelInvitation({
			body: { invitationId: toCancel.data!.id },
			headers,
		});
		expect(canceled?.invitationPublicField).toBe("pub-cancel");
		expect("invitationSecretField" in (canceled ?? {})).toBe(false);
	});

	it("rejects filtering or sorting members by returned:false fields including fieldName aliases", async () => {
		const {
			auth: aliasAuth,
			client: aliasClient,
			signInWithTestUser: signIn,
		} = await getTestInstance(
			{
				plugins: [
					organization({
						schema: {
							member: {
								additionalFields: {
									secretNote: {
										type: "string",
										required: false,
										returned: false,
										fieldName: "secret_note_col",
									},
									visibleNote: {
										type: "string",
										required: false,
										fieldName: "visible_note_col",
									},
								},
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
		const { headers: ownerHeaders } = await signIn();
		const org = await aliasClient.organization.create({
			name: "Member Query Org",
			slug: "member-query-org",
			fetchOptions: { headers: ownerHeaders },
		});
		const organizationId = org.data!.id;

		const memberUser = await aliasAuth.api.signUpEmail({
			body: {
				email: "member-query@example.com",
				password: "password123",
				name: "Member Query",
			},
		});
		await aliasAuth.api.addMember({
			body: {
				userId: memberUser.user.id,
				role: "member",
				organizationId,
				secretNote: "hidden-val",
				visibleNote: "shown-val",
			} as any,
			headers: ownerHeaders,
		});

		for (const field of ["secretNote", "secret_note_col"]) {
			const filterRes = await aliasClient.organization.listMembers({
				query: {
					organizationId,
					filterField: field,
					filterValue: "hidden-val",
					filterOperator: "eq",
				},
				fetchOptions: { headers: ownerHeaders },
			});
			expect(filterRes.error).toMatchObject({
				status: 400,
				code: "FIELD_NOT_ALLOWED",
			});

			const sortRes = await aliasClient.organization.listMembers({
				query: {
					organizationId,
					sortBy: field,
				},
				fetchOptions: { headers: ownerHeaders },
			});
			expect(sortRes.error).toMatchObject({
				status: 400,
				code: "FIELD_NOT_ALLOWED",
			});
		}

		for (const field of ["visibleNote", "visible_note_col"]) {
			const okRes = await aliasClient.organization.listMembers({
				query: {
					organizationId,
					filterField: field,
					filterValue: "shown-val",
					filterOperator: "eq",
				},
				fetchOptions: { headers: ownerHeaders },
			});
			expect(okRes.error).toBeNull();
			expect(okRes.data?.total).toBe(1);
			expect(okRes.data?.members[0]?.userId).toBe(memberUser.user.id);
		}
	});

	it("passes returned:false fields to organization hooks and omits them from responses", async () => {
		let hookMember: Record<string, unknown> | undefined;
		let hookInvitation: Record<string, unknown> | undefined;
		let emailInvitation: Record<string, unknown> | undefined;
		let roleHookMember: Record<string, unknown> | undefined;
		const {
			auth: hookAuth,
			client: hookClient,
			signInWithTestUser: signIn,
		} = await getTestInstance(
			{
				plugins: [
					organization({
						async sendInvitationEmail({ invitation }) {
							emailInvitation = invitation as Record<string, unknown>;
						},
						schema: {
							member: {
								additionalFields: {
									memberPublic: {
										type: "string",
										required: false,
										defaultValue: "public-default",
									},
									memberSecret: {
										type: "string",
										required: false,
										returned: false,
										defaultValue: "secret-default",
									},
								},
							},
							invitation: {
								additionalFields: {
									invPublic: { type: "string", required: false },
									invSecret: {
										type: "string",
										required: false,
										returned: false,
									},
								},
							},
						},
						organizationHooks: {
							afterAddMember: async ({ member }) => {
								hookMember = member as Record<string, unknown>;
							},
							afterCreateInvitation: async ({ invitation }) => {
								hookInvitation = invitation as Record<string, unknown>;
							},
							beforeUpdateMemberRole: async ({ newRole }) => ({
								data: { role: newRole },
							}),
							afterUpdateMemberRole: async ({ member }) => {
								roleHookMember = member as Record<string, unknown>;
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
		const { headers: ownerHeaders } = await signIn();
		const createdOrg = await hookClient.organization.create({
			name: "Hook Filter Org",
			slug: "hook-filter-org",
			fetchOptions: { headers: ownerHeaders },
		});
		expect(createdOrg.error).toBeNull();
		const foundingMember = createdOrg.data?.members?.[0] as
			| Record<string, unknown>
			| undefined;
		expect(foundingMember?.memberPublic).toBe("public-default");
		expect("memberSecret" in (foundingMember ?? {})).toBe(false);
		expect(hookMember?.memberPublic).toBe("public-default");
		expect(hookMember?.memberSecret).toBe("secret-default");

		const createdInv = await hookAuth.api.createInvitation({
			body: {
				email: "hook-invitee@example.com",
				role: "member",
				organizationId: createdOrg.data!.id,
				invPublic: "pub-hook-inv",
				invSecret: "sec-hook-inv",
			} as any,
			headers: ownerHeaders,
		});
		expect("invSecret" in createdInv).toBe(false);
		expect(hookInvitation?.invPublic).toBe("pub-hook-inv");
		expect(hookInvitation?.invSecret).toBe("sec-hook-inv");
		expect(emailInvitation?.invSecret).toBe("sec-hook-inv");

		const memberUser = await hookAuth.api.signUpEmail({
			body: {
				email: "hook-role@example.com",
				password: "password123",
				name: "Hook Role",
			},
		});
		const addedMember = await hookAuth.api.addMember({
			body: {
				userId: memberUser.user.id,
				role: "member",
				organizationId: createdOrg.data!.id,
			},
			headers: ownerHeaders,
		});
		const updatedMember = await hookAuth.api.updateMemberRole({
			body: {
				memberId: addedMember!.id,
				role: "admin",
				organizationId: createdOrg.data!.id,
			},
			headers: ownerHeaders,
		});
		expect(updatedMember.role).toBe("admin");
		expect("memberSecret" in updatedMember).toBe(false);
		expect(roleHookMember?.memberSecret).toBe("secret-default");
	});

	it("checks invitation expiry when expiresAt is configured with returned: false", async () => {
		const {
			auth: expiryAuth,
			signInWithTestUser: signIn,
			signInWithUser,
		} = await getTestInstance({
			plugins: [
				organization({
					async sendInvitationEmail() {},
					schema: {
						invitation: {
							additionalFields: {
								expiresAt: {
									type: "date",
									required: false,
									input: false,
									returned: false,
								},
							},
						},
					},
				}),
			],
		});
		const { headers: ownerHeaders } = await signIn();
		const org = await expiryAuth.api.createOrganization({
			body: {
				name: "Expiry Org",
				slug: "expiry-org",
			},
			headers: ownerHeaders,
		});
		const inviteeEmail = "expiry-invitee@example.com";
		const invitation = await expiryAuth.api.createInvitation({
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
			},
			headers: ownerHeaders,
		});
		const ctx = await expiryAuth.$context;
		await ctx.adapter.update({
			model: "invitation",
			where: [{ field: "id", value: invitation.id }],
			update: { expiresAt: new Date(Date.now() - 60_000) },
		});

		const invitee = await expiryAuth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Expiry Invitee",
			},
		});
		await ctx.internalAdapter.updateUser(invitee.user.id, {
			emailVerified: true,
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);

		await expect(
			expiryAuth.api.acceptInvitation({
				body: { invitationId: invitation.id },
				headers: inviteeHeaders,
			}),
		).rejects.toMatchObject({
			body: { code: "INVITATION_NOT_FOUND" },
		});
		const membership = await ctx.adapter.findOne({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: invitee.user.id },
			],
		});
		expect(membership).toBeNull();
	});

	it("passes returned:false fields to invitation and member lifecycle hooks", async () => {
		const hookPayloads = new Map<string, Record<string, unknown>>();
		const capture = (name: string, value: unknown) => {
			hookPayloads.set(name, value as Record<string, unknown>);
		};
		const {
			auth: lifecycleAuth,
			signInWithTestUser: signIn,
			signInWithUser,
		} = await getTestInstance({
			plugins: [
				organization({
					async sendInvitationEmail({ invitation }) {
						capture("sendInvitationEmail", invitation);
					},
					schema: {
						member: {
							additionalFields: {
								memberSecret: {
									type: "string",
									required: false,
									input: false,
									returned: false,
									defaultValue: "member-secret",
								},
							},
						},
						invitation: {
							additionalFields: {
								invSecret: {
									type: "string",
									required: false,
									input: false,
									returned: false,
									defaultValue: "invitation-secret",
								},
							},
						},
					},
					organizationHooks: {
						afterAcceptInvitation: async ({ invitation, member }) => {
							capture("afterAcceptInvitation.invitation", invitation);
							capture("afterAcceptInvitation.member", member);
						},
						afterRejectInvitation: async ({ invitation }) => {
							capture("afterRejectInvitation", invitation);
						},
						afterCancelInvitation: async ({ invitation }) => {
							capture("afterCancelInvitation", invitation);
						},
						afterRemoveMember: async ({ member }) => {
							capture("afterRemoveMember", member);
						},
					},
				}),
			],
		});
		const ctx = await lifecycleAuth.$context;
		const signInVerified = async (email: string) => {
			const { user } = await lifecycleAuth.api.signUpEmail({
				body: {
					email,
					password: "password123",
					name: email,
				},
			});
			await ctx.internalAdapter.updateUser(user.id, { emailVerified: true });
			const { headers } = await signInWithUser(email, "password123");
			return headers;
		};
		const { headers: ownerHeaders } = await signIn();
		const org = await lifecycleAuth.api.createOrganization({
			body: {
				name: "Lifecycle Hook Org",
				slug: "lifecycle-hook-org",
			},
			headers: ownerHeaders,
		});
		const invite = (email: string, resend?: boolean) =>
			lifecycleAuth.api.createInvitation({
				body: {
					email,
					role: "member",
					organizationId: org!.id,
					resend,
				},
				headers: ownerHeaders,
			});

		const acceptEmail = "lifecycle-accept@example.com";
		const invitation = await invite(acceptEmail);
		hookPayloads.delete("sendInvitationEmail");
		const resent = await invite(acceptEmail, true);
		expect(resent.id).toBe(invitation.id);
		expect("invSecret" in resent).toBe(false);
		expect(hookPayloads.get("sendInvitationEmail")?.invSecret).toBe(
			"invitation-secret",
		);

		const accepted = await lifecycleAuth.api.acceptInvitation({
			body: { invitationId: invitation.id },
			headers: await signInVerified(acceptEmail),
		});
		expect("invSecret" in accepted.invitation).toBe(false);
		expect("memberSecret" in accepted.member).toBe(false);
		expect(
			hookPayloads.get("afterAcceptInvitation.invitation")?.invSecret,
		).toBe("invitation-secret");
		expect(hookPayloads.get("afterAcceptInvitation.member")?.memberSecret).toBe(
			"member-secret",
		);

		const rejectEmail = "lifecycle-reject@example.com";
		const toReject = await invite(rejectEmail);
		const rejected = await lifecycleAuth.api.rejectInvitation({
			body: { invitationId: toReject.id },
			headers: await signInVerified(rejectEmail),
		});
		expect("invSecret" in rejected.invitation!).toBe(false);
		expect(hookPayloads.get("afterRejectInvitation")?.invSecret).toBe(
			"invitation-secret",
		);

		const toCancel = await invite("lifecycle-cancel@example.com");
		const canceled = await lifecycleAuth.api.cancelInvitation({
			body: { invitationId: toCancel.id },
			headers: ownerHeaders,
		});
		expect("invSecret" in canceled!).toBe(false);
		expect(hookPayloads.get("afterCancelInvitation")?.invSecret).toBe(
			"invitation-secret",
		);

		const removed = await lifecycleAuth.api.removeMember({
			body: {
				memberIdOrEmail: accepted.member.id,
				organizationId: org!.id,
			},
			headers: ownerHeaders,
		});
		expect("memberSecret" in removed!.member).toBe(false);
		expect(hookPayloads.get("afterRemoveMember")?.memberSecret).toBe(
			"member-secret",
		);
	});

	it("checks roles when member and invitation role are configured with returned: false", async () => {
		const {
			auth: roleAuth,
			signInWithTestUser: signIn,
			signInWithUser,
		} = await getTestInstance({
			plugins: [
				organization({
					async sendInvitationEmail() {},
					schema: {
						member: {
							additionalFields: {
								role: {
									type: "string",
									required: true,
									input: false,
									returned: false,
									defaultValue: "member",
								},
							},
						},
						invitation: {
							additionalFields: {
								role: {
									type: "string",
									required: false,
									input: false,
									returned: false,
								},
							},
						},
					},
				}),
			],
		});
		const ctx = await roleAuth.$context;
		const signInVerified = async (email: string) => {
			const { user } = await roleAuth.api.signUpEmail({
				body: {
					email,
					password: "password123",
					name: email,
				},
			});
			await ctx.internalAdapter.updateUser(user.id, { emailVerified: true });
			const { headers } = await signInWithUser(email, "password123");
			return { user, headers };
		};
		const { headers: ownerHeaders } = await signIn();
		const org = await roleAuth.api.createOrganization({
			body: {
				name: "Hidden Role Org",
				slug: "hidden-role-org",
			},
			headers: ownerHeaders,
		});
		const admin = await signInVerified("hidden-role-admin@example.com");
		const plain = await signInVerified("hidden-role-plain@example.com");
		await roleAuth.api.addMember({
			body: {
				userId: admin.user.id,
				role: "admin",
				organizationId: org!.id,
			},
		});
		await roleAuth.api.addMember({
			body: {
				userId: plain.user.id,
				role: "member",
				organizationId: org!.id,
			},
		});

		await expect(
			roleAuth.api.createInvitation({
				body: {
					email: "hidden-role-denied@example.com",
					role: "member",
					organizationId: org!.id,
				},
				headers: plain.headers,
			}),
		).rejects.toMatchObject({
			body: {
				code: "YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION",
			},
		});

		await roleAuth.api.createInvitation({
			body: {
				email: "hidden-role-owner@example.com",
				role: "owner",
				organizationId: org!.id,
			},
			headers: ownerHeaders,
		});
		const inviteeEmail = "hidden-role-invitee@example.com";
		const adminInvitation = await roleAuth.api.createInvitation({
			body: {
				email: inviteeEmail,
				role: "admin",
				organizationId: org!.id,
			},
			headers: ownerHeaders,
		});

		const full = await roleAuth.api.getFullOrganization({
			query: { organizationId: org!.id },
			headers: admin.headers,
		});
		expect(full?.invitations.map((i) => i.id)).toEqual([adminInvitation.id]);
		expect("role" in full!.invitations[0]!).toBe(false);
		expect(full?.members.some((m) => "role" in m)).toBe(false);

		const ownRole = await roleAuth.api.getActiveMemberRole({
			query: { organizationId: org!.id },
			headers: plain.headers,
		});
		expect("role" in ownRole).toBe(false);
		const otherRole = await roleAuth.api.getActiveMemberRole({
			query: {
				organizationId: org!.id,
				userId: admin.user.id,
			},
			headers: plain.headers,
		});
		expect("role" in otherRole).toBe(false);

		const invitee = await signInVerified(inviteeEmail);
		await roleAuth.api.acceptInvitation({
			body: { invitationId: adminInvitation.id },
			headers: invitee.headers,
		});
		const inviteeMember = await ctx.adapter.findOne<{ role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: invitee.user.id },
			],
		});
		expect(inviteeMember?.role).toBe("admin");
	});
});

describe("delete cascade rollback", async () => {
	it("rolls back deleteOrganization when an intermediate step throws", async () => {
		const db: Record<string, any[]> = {
			users: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
			team: [],
			teamMember: [],
		};
		const { auth, signInWithTestUser, client } = await getTestInstance(
			{
				database: memoryAdapter(db, { debugLogs: false }),
				user: { modelName: "users" },
				plugins: [
					organization({
						async sendInvitationEmail() {},
						teams: { enabled: true },
					}),
				],
				logger: { level: "error" },
			},
			{
				clientOptions: {
					plugins: [organizationClient({ teams: { enabled: true } })],
				},
			},
		);
		const ctx = await auth.$context;
		const { headers } = await signInWithTestUser();

		const orgRes = await client.organization.create({
			name: "Cascade Org",
			slug: "cascade-org",
			fetchOptions: { headers },
		});
		const organizationId = orgRes.data?.id as string;
		expect(organizationId).toBeDefined();

		const inviteRes = await client.organization.inviteMember(
			{
				email: "invitee@email.com",
				role: "member",
				organizationId,
			},
			{ headers },
		);
		expect(inviteRes.data).toBeDefined();

		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		const spy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (cb: any) => {
				return originalTransaction(async (trx: any) => {
					const originalDeleteMany = trx.deleteMany.bind(trx);
					trx.deleteMany = async (args: any) => {
						if (args.model === "invitation") {
							throw new Error("simulated mid-cascade failure");
						}
						return originalDeleteMany(args);
					};
					return cb(trx);
				});
			});

		try {
			await expect(
				auth.api.deleteOrganization({
					headers,
					body: { organizationId },
				}),
			).rejects.toThrow();
		} finally {
			spy.mockRestore();
		}

		const memberCount = await ctx.adapter.count({
			model: "member",
			where: [{ field: "organizationId", value: organizationId }],
		});
		expect(memberCount).toBeGreaterThan(0);
		const invitationCount = await ctx.adapter.count({
			model: "invitation",
			where: [{ field: "organizationId", value: organizationId }],
		});
		expect(invitationCount).toBeGreaterThan(0);
		const org = await ctx.adapter.findOne({
			model: "organization",
			where: [{ field: "id", value: organizationId }],
		});
		expect(org).not.toBeNull();
	});

	it("rolls back removeMember when an intermediate step throws", async () => {
		const db: Record<string, any[]> = {
			users: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
			team: [],
			teamMember: [],
		};
		const { auth, signInWithTestUser, client, cookieSetter } =
			await getTestInstance(
				{
					database: memoryAdapter(db, { debugLogs: false }),
					user: { modelName: "users" },
					plugins: [
						organization({
							async sendInvitationEmail() {},
							teams: { enabled: true },
						}),
					],
					logger: { level: "error" },
				},
				{
					clientOptions: {
						plugins: [organizationClient({ teams: { enabled: true } })],
					},
				},
			);
		const ctx = await auth.$context;
		const { headers } = await signInWithTestUser();

		const orgRes = await client.organization.create({
			name: "Cascade Member Org",
			slug: "cascade-member-org",
			fetchOptions: { headers },
		});
		const organizationId = orgRes.data?.id as string;

		const teamRes = await client.organization.createTeam(
			{ name: "Cascade Team", organizationId },
			{ headers },
		);
		const teamId = teamRes.data?.id as string;

		const newUserHeaders = new Headers();
		const signUpRes = await client.signUp.email(
			{
				email: "memberuser@email.com",
				password: "password",
				name: "Member User",
			},
			{ onSuccess: cookieSetter(newUserHeaders) },
		);
		const newUserId = signUpRes.data?.user.id as string;

		const addedMember = await auth.api.addMember({
			body: { organizationId, userId: newUserId, role: "member" },
		});
		const memberId = addedMember!.id;

		await auth.api.addTeamMember({
			headers,
			body: { userId: newUserId, teamId, organizationId },
		});

		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		const spy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (cb: any) => {
				return originalTransaction(async (trx: any) => {
					const originalDeleteMany = trx.deleteMany.bind(trx);
					trx.deleteMany = async (args: any) => {
						if (args.model === "teamMember") {
							throw new Error("simulated mid-cascade failure");
						}
						return originalDeleteMany(args);
					};
					return cb(trx);
				});
			});

		try {
			await expect(
				auth.api.removeMember({
					headers,
					body: { organizationId, memberIdOrEmail: memberId },
				}),
			).rejects.toThrow();
		} finally {
			spy.mockRestore();
		}

		const memberStillThere = await ctx.adapter.findOne({
			model: "member",
			where: [{ field: "id", value: memberId }],
		});
		expect(memberStillThere).not.toBeNull();
		const teamMemberCount = await ctx.adapter.count({
			model: "teamMember",
			where: [
				{ field: "teamId", value: teamId },
				{ field: "userId", value: newUserId },
			],
		});
		expect(teamMemberCount).toBe(1);
	});
});

describe("organization hooks normalize returned roles", () => {
	it("normalizes role returned by beforeUpdateMemberRole", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					organization({
						organizationHooks: {
							beforeUpdateMemberRole: async () => {
								return {
									data: {
										role: " admin , member ",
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
		const org = await client.organization.create({
			name: "Hook Role Org",
			slug: "hook-role-org",
			fetchOptions: { headers },
		});
		const organizationId = org.data!.id;

		const memberUser = await client.signUp.email({
			email: "hook-member@test.com",
			password: "password123",
			name: "Hook Member",
		});
		const addedMember = await auth.api.addMember({
			body: {
				organizationId,
				userId: memberUser.data!.user.id,
				role: "member",
			},
		});

		const updated = await client.organization.updateMemberRole({
			memberId: addedMember!.id,
			organizationId,
			role: "admin",
			fetchOptions: { headers },
		});

		expect(updated.data?.role).toBe("admin,member");
	});

	it("normalizes role returned by beforeCreateInvitation", async () => {
		const { client, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					organization({
						organizationHooks: {
							beforeCreateInvitation: async () => {
								return {
									data: {
										role: " admin , member ",
									},
								};
							},
						},
						async sendInvitationEmail() {},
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
		const org = await client.organization.create({
			name: "Hook Invite Org",
			slug: "hook-invite-org",
			fetchOptions: { headers },
		});

		const invitation = await client.organization.inviteMember({
			email: "hook-invitee@test.com",
			role: "member",
			organizationId: org.data!.id,
			fetchOptions: { headers },
		});

		expect(invitation.data?.role).toBe("admin,member");
	});

	it("preserves explicit empty role returned by beforeCreateInvitation and beforeUpdateMemberRole", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					organization({
						organizationHooks: {
							beforeCreateInvitation: async () => ({
								data: { role: "" },
							}),
							beforeUpdateMemberRole: async () => ({
								data: { role: " , " },
							}),
						},
						async sendInvitationEmail() {},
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
		const org = await client.organization.create({
			name: "Hook Empty Role Org",
			slug: "hook-empty-role-org",
			fetchOptions: { headers },
		});
		const organizationId = org.data!.id;

		const invitation = await client.organization.inviteMember({
			email: "hook-empty-invitee@test.com",
			role: "admin",
			organizationId,
			fetchOptions: { headers },
		});
		expect(invitation.data?.role).toBe("");

		const memberUser = await client.signUp.email({
			email: "hook-empty-member@test.com",
			password: "password123",
			name: "Hook Empty Member",
		});
		const addedMember = await auth.api.addMember({
			body: {
				organizationId,
				userId: memberUser.data!.user.id,
				role: "member",
			},
		});
		const updated = await client.organization.updateMemberRole({
			memberId: addedMember!.id,
			organizationId,
			role: "admin",
			fetchOptions: { headers },
		});
		expect(updated.data?.role).toBe("");
	});
});
