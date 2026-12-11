import type { SecondaryStorage } from "@better-auth/core/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { getTestInstance } from "../../test-utils/test-instance";
import { organizationClient } from "./client";
import { organization } from "./organization";

function createMemorySecondaryStorage(): SecondaryStorage {
	const store = new Map<string, string>();
	return {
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
	};
}

function liveSetCookies(response: Response) {
	const cookies = parseSetCookieHeader(
		response.headers.get("set-cookie") ?? "",
	);
	return [...cookies.entries()]
		.filter(([, cookie]) => cookie.value !== "" && cookie["max-age"] !== 0)
		.map(([name]) => name);
}

describe("active organization cookie cache cleanup", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([
		{ mode: "database" as const },
		{ mode: "secondaryStorage" as const },
	])(
		"does not refresh cookie cache or extend a revoked session past maxAge on leaveOrganization ($mode)",
		async ({ mode }) => {
			const { auth, client, signInWithTestUser, cookieSetter } =
				await getTestInstance(
					{
						...(mode === "secondaryStorage"
							? { secondaryStorage: createMemorySecondaryStorage() }
							: {}),
						session: {
							cookieCache: {
								enabled: true,
								maxAge: 60,
							},
						},
						plugins: [organization()],
					},
					{
						clientOptions: {
							plugins: [organizationClient()],
						},
					},
				);

			const { headers: ownerHeaders } = await signInWithTestUser();
			const org = await auth.api.createOrganization({
				body: {
					name: `Revoked Leave Org ${mode}`,
					slug: `revoked-leave-org-${mode}`,
				},
				headers: ownerHeaders,
			});

			const memberHeaders = new Headers();
			const signUp = await client.signUp.email(
				{
					email: `revoked-leaver-${mode}@test.com`,
					password: "password123",
					name: "Revoked Leaver",
				},
				{ onSuccess: cookieSetter(memberHeaders) },
			);
			await auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: signUp.data!.user.id,
					role: "member",
				},
			});

			vi.useFakeTimers({ toFake: ["Date"] });
			const cacheIssuedAt = Date.now();
			const setActiveRes = await client.organization.setActive({
				organizationId: org!.id,
				fetchOptions: {
					headers: memberHeaders,
					onSuccess: cookieSetter(memberHeaders),
				},
			});
			expect(setActiveRes.error).toBeNull();

			const cachedSession = await auth.api.getSession({
				headers: memberHeaders,
			});
			expect(cachedSession?.session.activeOrganizationId).toBe(org!.id);

			const ctx = await auth.$context;
			await ctx.internalAdapter.deleteSession(cachedSession!.session.token);

			// Advance near the original 60s cookieCache.maxAge deadline.
			vi.setSystemTime(cacheIssuedAt + 50_000);

			const leaveResponse = await auth.api.leaveOrganization({
				body: { organizationId: org!.id },
				headers: memberHeaders,
				asResponse: true,
			});
			expect(leaveResponse.status).toBe(200);
			expect(liveSetCookies(leaveResponse)).not.toContain(
				"better-auth.session_data",
			);

			// Apply any Set-Cookie headers as a browser would, then move past the
			// original 60s maxAge (still inside a newly minted 50s + 60s window).
			cookieSetter(memberHeaders)({ response: leaveResponse });
			vi.setSystemTime(cacheIssuedAt + 65_000);
			expect(await auth.api.getSession({ headers: memberHeaders })).toBeNull();
		},
	);

	it("does not refresh cookie cache or extend an expired database session on leaveOrganization", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					session: {
						cookieCache: {
							enabled: true,
							maxAge: 60,
						},
					},
					plugins: [organization()],
				},
				{
					clientOptions: {
						plugins: [organizationClient()],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Expired DB Leave Org", slug: "expired-db-leave-org" },
			headers: ownerHeaders,
		});

		const memberHeaders = new Headers();
		const signUp = await client.signUp.email(
			{
				email: "expired-db-leaver@test.com",
				password: "password123",
				name: "Expired DB Leaver",
			},
			{ onSuccess: cookieSetter(memberHeaders) },
		);
		await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: signUp.data!.user.id,
				role: "member",
			},
		});

		vi.useFakeTimers({ toFake: ["Date"] });
		const cacheIssuedAt = Date.now();
		const setActiveRes = await client.organization.setActive({
			organizationId: org!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		expect(setActiveRes.error).toBeNull();

		const cachedSession = await auth.api.getSession({ headers: memberHeaders });
		expect(cachedSession?.session.activeOrganizationId).toBe(org!.id);

		// End the stored session row in place without deleting it.
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateSession(cachedSession!.session.token, {
			expiresAt: new Date(cacheIssuedAt - 1_000),
		});

		vi.setSystemTime(cacheIssuedAt + 50_000);
		const leaveResponse = await auth.api.leaveOrganization({
			body: { organizationId: org!.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(leaveResponse.status).toBe(200);
		expect(liveSetCookies(leaveResponse)).not.toContain(
			"better-auth.session_data",
		);

		cookieSetter(memberHeaders)({ response: leaveResponse });
		vi.setSystemTime(cacheIssuedAt + 65_000);
		expect(await auth.api.getSession({ headers: memberHeaders })).toBeNull();
	});

	it("does not refresh cookie cache or extend a revoked session past maxAge on self-removeMember", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					session: {
						cookieCache: {
							enabled: true,
							maxAge: 60,
						},
					},
					plugins: [organization()],
				},
				{
					clientOptions: {
						plugins: [organizationClient()],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Revoked Self Remove Org", slug: "revoked-self-remove" },
			headers: ownerHeaders,
		});

		const adminHeaders = new Headers();
		const signUp = await client.signUp.email(
			{
				email: "revoked-self-admin@test.com",
				password: "password123",
				name: "Revoked Self Admin",
			},
			{ onSuccess: cookieSetter(adminHeaders) },
		);
		const createdMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: signUp.data!.user.id,
				role: "admin",
			},
		});

		vi.useFakeTimers({ toFake: ["Date"] });
		const cacheIssuedAt = Date.now();
		const setActiveRes = await client.organization.setActive({
			organizationId: org!.id,
			fetchOptions: {
				headers: adminHeaders,
				onSuccess: cookieSetter(adminHeaders),
			},
		});
		expect(setActiveRes.error).toBeNull();

		const cachedSession = await auth.api.getSession({ headers: adminHeaders });
		expect(cachedSession?.session.activeOrganizationId).toBe(org!.id);

		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteSession(cachedSession!.session.token);

		vi.setSystemTime(cacheIssuedAt + 50_000);
		const removeResponse = await auth.api.removeMember({
			body: {
				organizationId: org!.id,
				memberIdOrEmail: createdMember!.id,
			},
			headers: adminHeaders,
			asResponse: true,
		});
		expect(removeResponse.status).toBe(200);
		expect(liveSetCookies(removeResponse)).not.toContain(
			"better-auth.session_data",
		);

		cookieSetter(adminHeaders)({ response: removeResponse });
		vi.setSystemTime(cacheIssuedAt + 65_000);
		expect(await auth.api.getSession({ headers: adminHeaders })).toBeNull();
	});

	it.for([
		{ mode: "database" as const },
		{ mode: "secondaryStorage" as const },
	])(
		"does not refresh cookie cache or extend a revoked session past maxAge on deleteOrganization ($mode)",
		async ({ mode }) => {
			const { auth, client, signInWithTestUser, cookieSetter } =
				await getTestInstance(
					{
						...(mode === "secondaryStorage"
							? { secondaryStorage: createMemorySecondaryStorage() }
							: {}),
						session: {
							cookieCache: {
								enabled: true,
								maxAge: 60,
							},
						},
						plugins: [organization()],
					},
					{
						clientOptions: {
							plugins: [organizationClient()],
						},
					},
				);

			const { headers: ownerHeaders } = await signInWithTestUser();
			const org = await auth.api.createOrganization({
				body: {
					name: `Revoked Delete Org ${mode}`,
					slug: `revoked-delete-org-${mode}`,
				},
				headers: ownerHeaders,
			});

			vi.useFakeTimers({ toFake: ["Date"] });
			const cacheIssuedAt = Date.now();
			const setActiveRes = await client.organization.setActive({
				organizationId: org!.id,
				fetchOptions: {
					headers: ownerHeaders,
					onSuccess: cookieSetter(ownerHeaders),
				},
			});
			expect(setActiveRes.error).toBeNull();

			const cachedSession = await auth.api.getSession({
				headers: ownerHeaders,
			});
			expect(cachedSession?.session.activeOrganizationId).toBe(org!.id);

			const ctx = await auth.$context;
			await ctx.internalAdapter.deleteSession(cachedSession!.session.token);

			vi.setSystemTime(cacheIssuedAt + 50_000);
			const deleteResponse = await auth.api.deleteOrganization({
				body: { organizationId: org!.id },
				headers: ownerHeaders,
				asResponse: true,
			});
			expect(deleteResponse.status).toBe(200);
			expect(liveSetCookies(deleteResponse)).not.toContain(
				"better-auth.session_data",
			);

			cookieSetter(ownerHeaders)({ response: deleteResponse });
			vi.setSystemTime(cacheIssuedAt + 65_000);
			expect(await auth.api.getSession({ headers: ownerHeaders })).toBeNull();
		},
	);

	it("still refreshes the cookie cache for live stateful sessions without extending session_token", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					session: {
						cookieCache: {
							enabled: true,
							maxAge: 300,
						},
					},
					plugins: [organization({ teams: { enabled: true } })],
				},
				{
					clientOptions: {
						plugins: [organizationClient({ teams: { enabled: true } })],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Live Leave Cache Org", slug: "live-leave-cache-org" },
			headers: ownerHeaders,
		});
		const team = await auth.api.createTeam({
			body: { name: "Live Leave Team", organizationId: org!.id },
			headers: ownerHeaders,
		});

		const memberHeaders = new Headers();
		const signUp = await client.signUp.email(
			{
				email: "live-leaver@test.com",
				password: "password123",
				name: "Live Leaver",
			},
			{ onSuccess: cookieSetter(memberHeaders) },
		);
		await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: signUp.data!.user.id,
				role: "member",
				teamId: team!.id,
			},
		});

		await client.organization.setActive({
			organizationId: org!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		await client.organization.setActiveTeam({
			teamId: team!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});

		const leaveResponse = await auth.api.leaveOrganization({
			body: { organizationId: org!.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(leaveResponse.status).toBe(200);
		const setCookies = liveSetCookies(leaveResponse);
		expect(setCookies).toContain("better-auth.session_data");
		expect(setCookies).not.toContain("better-auth.session_token");

		cookieSetter(memberHeaders)({ response: leaveResponse });
		const session = await auth.api.getSession({ headers: memberHeaders });
		expect(session?.session.activeOrganizationId).toBeNull();
		expect(session?.session.activeTeamId).toBeNull();
	});

	it("still refreshes the cookie cache for verified stateless cookie sessions without a stored row", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					database: undefined,
					session: {
						cookieCache: {
							enabled: true,
							maxAge: 300,
						},
					},
					plugins: [organization()],
				},
				{
					clientOptions: {
						plugins: [organizationClient()],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Stateless Leave Org", slug: "stateless-leave-org" },
			headers: ownerHeaders,
		});

		const memberHeaders = new Headers();
		const signUp = await client.signUp.email(
			{
				email: "stateless-leaver@test.com",
				password: "password123",
				name: "Stateless Leaver",
			},
			{ onSuccess: cookieSetter(memberHeaders) },
		);
		await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: signUp.data!.user.id,
				role: "member",
			},
		});

		const setActiveRes = await client.organization.setActive({
			organizationId: org!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		expect(setActiveRes.error).toBeNull();

		const cachedSession = await auth.api.getSession({
			headers: memberHeaders,
		});
		expect(cachedSession?.session.activeOrganizationId).toBe(org!.id);

		// Remove the ephemeral in-memory session row so updateSession returns null,
		// simulating a cross-instance stateless cookie request.
		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteSession(cachedSession!.session.token);

		const leaveResponse = await auth.api.leaveOrganization({
			body: { organizationId: org!.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(leaveResponse.status).toBe(200);
		expect(liveSetCookies(leaveResponse)).toContain("better-auth.session_data");

		cookieSetter(memberHeaders)({ response: leaveResponse });
		const updatedSession = await auth.api.getSession({
			headers: memberHeaders,
		});
		expect(updatedSession?.session.activeOrganizationId).toBeNull();
	});
});
