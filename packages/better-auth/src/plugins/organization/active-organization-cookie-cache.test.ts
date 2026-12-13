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

async function setupMemberWithActiveOrg(options: {
	mode: "database" | "secondaryStorage" | "stateless";
	maxAge?: number;
	fakeTimers?: boolean;
}) {
	const { auth, client, signInWithTestUser, cookieSetter } =
		await getTestInstance(
			{
				...(options.mode === "stateless" ? { database: undefined } : {}),
				...(options.mode === "secondaryStorage"
					? { secondaryStorage: createMemorySecondaryStorage() }
					: {}),
				session: {
					cookieCache: {
						enabled: true,
						maxAge: options.maxAge ?? 60,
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
			name: `Cache Org ${options.mode}`,
			slug: `cache-org-${options.mode}`,
		},
		headers: ownerHeaders,
	});

	const memberHeaders = new Headers();
	const signUp = await client.signUp.email(
		{
			email: `member-${options.mode}@test.com`,
			password: "password123",
			name: "Member",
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

	if (options.fakeTimers) {
		vi.useFakeTimers({ toFake: ["Date"] });
	}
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

	return {
		auth,
		ctx: await auth.$context,
		org: org!,
		memberHeaders,
		token: cachedSession!.session.token,
		cacheIssuedAt,
		cookieSetter,
	};
}

describe("active organization cookie cache cleanup", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([
		{ mode: "database" as const },
		{ mode: "secondaryStorage" as const },
	])("does not extend a revoked session on leave ($mode)", async ({ mode }) => {
		const {
			auth,
			ctx,
			org,
			memberHeaders,
			token,
			cacheIssuedAt,
			cookieSetter,
		} = await setupMemberWithActiveOrg({ mode, fakeTimers: true });

		await ctx.internalAdapter.deleteSession(token);
		vi.setSystemTime(cacheIssuedAt + 50_000);

		const response = await auth.api.leaveOrganization({
			body: { organizationId: org.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(response.status).toBe(200);
		expect(liveSetCookies(response)).not.toContain("better-auth.session_data");

		cookieSetter(memberHeaders)({ response });
		vi.setSystemTime(cacheIssuedAt + 65_000);
		expect(await auth.api.getSession({ headers: memberHeaders })).toBeNull();
	});

	it("does not extend an expired database session on leave", async () => {
		const {
			auth,
			ctx,
			org,
			memberHeaders,
			token,
			cacheIssuedAt,
			cookieSetter,
		} = await setupMemberWithActiveOrg({ mode: "database", fakeTimers: true });

		await ctx.internalAdapter.updateSession(token, {
			expiresAt: new Date(cacheIssuedAt - 1_000),
		});
		vi.setSystemTime(cacheIssuedAt + 50_000);

		const response = await auth.api.leaveOrganization({
			body: { organizationId: org.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(response.status).toBe(200);
		expect(liveSetCookies(response)).not.toContain("better-auth.session_data");

		cookieSetter(memberHeaders)({ response });
		vi.setSystemTime(cacheIssuedAt + 65_000);
		expect(await auth.api.getSession({ headers: memberHeaders })).toBeNull();
	});

	it("refreshes the cookie cache for a live stateful session on leave", async () => {
		const { auth, org, memberHeaders, cookieSetter } =
			await setupMemberWithActiveOrg({ mode: "database", maxAge: 300 });

		const response = await auth.api.leaveOrganization({
			body: { organizationId: org.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(response.status).toBe(200);
		const setCookies = liveSetCookies(response);
		expect(setCookies).toContain("better-auth.session_data");
		expect(setCookies).not.toContain("better-auth.session_token");

		cookieSetter(memberHeaders)({ response });
		const session = await auth.api.getSession({ headers: memberHeaders });
		expect(session?.session.activeOrganizationId).toBeNull();
	});

	it("refreshes the cookie cache for a stateless session without a stored row", async () => {
		const { auth, ctx, org, memberHeaders, token, cookieSetter } =
			await setupMemberWithActiveOrg({ mode: "stateless", maxAge: 300 });

		await ctx.internalAdapter.deleteSession(token);

		const response = await auth.api.leaveOrganization({
			body: { organizationId: org.id },
			headers: memberHeaders,
			asResponse: true,
		});
		expect(response.status).toBe(200);
		expect(liveSetCookies(response)).toContain("better-auth.session_data");

		cookieSetter(memberHeaders)({ response });
		const session = await auth.api.getSession({ headers: memberHeaders });
		expect(session?.session.activeOrganizationId).toBeNull();
	});
});
