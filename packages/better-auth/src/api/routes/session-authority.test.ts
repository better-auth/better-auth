import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import type { SecondaryStorage } from "@better-auth/core/db";
import { describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { jwt } from "../../plugins/jwt";
import { organization } from "../../plugins/organization";
import { getTestInstance } from "../../test-utils/test-instance";
import { getSessionFromCtx } from "./session";

function createSecondaryStorage(): SecondaryStorage {
	const store = new Map<string, string>();
	return {
		get: (key) => store.get(key) ?? null,
		set: (key, value) => {
			store.set(key, value);
		},
		getAndDelete: (key) => {
			const value = store.get(key) ?? null;
			store.delete(key);
			return value;
		},
		increment: (key) => {
			const count = Number(store.get(key) ?? 0) + 1;
			store.set(key, String(count));
			return count;
		},
		delete: (key) => {
			store.delete(key);
		},
	};
}

async function setup(options: Partial<BetterAuthOptions> = {}) {
	const instance = await getTestInstance({
		...options,
		session: {
			cookieCache: {
				enabled: true,
				maxAge: 300,
			},
			...options.session,
		},
		plugins: [jwt(), organization(), ...(options.plugins ?? [])],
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
	const context = await instance.auth.$context;
	const cached = await instance.auth.api.getSession({ headers });
	if (!cached) {
		throw new Error("Sign-in did not produce a session");
	}
	/**
	 * Deletes the session from the store, as revoking it from another device or
	 * banning the user does, while the client still sends its cached cookies.
	 */
	async function revoke() {
		await context.internalAdapter.deleteSession(cached!.session.token);
		expect(
			await context.internalAdapter.findSession(cached!.session.token),
		).toBeNull();
	}
	return { ...instance, headers, context, user: cached.user, revoke };
}

/**
 * Cookies a response sets with a value, ignoring cookies it expires.
 */
function liveSetCookies(response: Response) {
	const cookies = parseSetCookieHeader(
		response.headers.get("set-cookie") ?? "",
	);
	return [...cookies.entries()]
		.filter(([, cookie]) => cookie.value !== "" && cookie["max-age"] !== 0)
		.map(([name]) => name);
}

describe("revoked sessions with an active cookie cache", () => {
	it("serves the cached session on /get-session, but without a JWT", async () => {
		const { auth, headers, revoke } = await setup();
		const live = await auth.api.getSession({ headers, asResponse: true });
		expect(live.headers.get("set-auth-jwt")).toBeTruthy();

		await revoke();
		const response = await auth.api.getSession({ headers, asResponse: true });

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			session: { token: expect.any(String) },
		});
		expect(response.headers.get("set-auth-jwt")).toBeNull();
	});

	it("rejects /token", async () => {
		const { auth, headers, revoke } = await setup();
		await expect(auth.api.getToken({ headers })).resolves.toMatchObject({
			token: expect.any(String),
		});

		await revoke();
		const response = await auth.api.getToken({ headers, asResponse: true });

		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain('"token"');
	});

	it("rejects /update-user without updating the user or setting a session cookie", async () => {
		const { auth, headers, context, user, revoke } = await setup();
		await revoke();

		const response = await auth.api.updateUser({
			body: { name: "renamed by a revoked session" },
			headers,
			asResponse: true,
		});

		expect(response.status).toBe(401);
		expect(liveSetCookies(response)).toEqual([]);
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored?.name).toBe(user.name);
	});

	it("rejects /list-sessions without returning session tokens", async () => {
		const { auth, headers, context, user, revoke } = await setup();
		const other = await context.internalAdapter.createSession(user.id);
		await revoke();

		const response = await auth.api.listSessions({
			headers,
			asResponse: true,
		});

		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(other.token);
	});

	it("rejects /organization/invite-member without creating an invitation", async () => {
		const { auth, headers, revoke } = await setup();
		const org = await auth.api.createOrganization({
			body: { name: "Acme", slug: "acme-revoked" },
			headers,
		});
		await revoke();

		const response = await auth.api.createInvitation({
			body: {
				organizationId: org!.id,
				email: "invitee@example.com",
				role: "owner",
			},
			headers,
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

	it("rejects strict reads after a before hook memoized the cached session", async () => {
		const { auth, headers, context, user, revoke } = await setup({
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					await getSessionFromCtx(ctx);
				}),
			},
		});
		const [account] = await context.internalAdapter.findAccounts(user.id);
		await revoke();

		const response = await auth.api.getAccessToken({
			body: { accountId: account!.id },
			headers,
			asResponse: true,
		});

		expect(response.status).toBe(401);
	});
});

describe("store-verified sessions on sensitive routes", () => {
	it("updates the user and re-signs the session cookie", async () => {
		const { auth, headers, context, user } = await setup();

		const response = await auth.api.updateUser({
			body: { name: "renamed" },
			headers,
			asResponse: true,
		});

		expect(response.status).toBe(200);
		expect(liveSetCookies(response)).toEqual(
			expect.arrayContaining([
				"better-auth.session_token",
				"better-auth.session_data",
			]),
		);
		const stored = await context.internalAdapter.findUserById(user.id);
		expect(stored?.name).toBe("renamed");
	});

	it("lists sessions and invites members", async () => {
		const { auth, headers } = await setup();
		const current = await auth.api.getSession({ headers });
		await expect(auth.api.listSessions({ headers })).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ token: current!.session.token }),
			]),
		);
		const org = await auth.api.createOrganization({
			body: { name: "Acme", slug: "acme-live" },
			headers,
		});

		const invitation = await auth.api.createInvitation({
			body: {
				organizationId: org!.id,
				email: "invitee@example.com",
				role: "member",
			},
			headers,
		});

		expect(invitation.email).toBe("invitee@example.com");
	});

	it("reuses a session read from the store instead of reading it again", async () => {
		const { auth, headers, context } = await setup({
			session: { cookieCache: { enabled: false } },
		});
		const findSession = vi.spyOn(context.internalAdapter, "findSession");

		await auth.api.updateUser({
			body: { name: "renamed" },
			headers,
		});

		expect(findSession).toHaveBeenCalledTimes(1);
	});
});

describe.each([
	{ name: "secondary storage only", storeSessionInDatabase: false },
	{ name: "secondary storage and database", storeSessionInDatabase: true },
])("with $name", ({ storeSessionInDatabase }) => {
	it("rejects a revoked session with an active cookie cache", async () => {
		const { auth, headers, revoke } = await setup({
			secondaryStorage: createSecondaryStorage(),
			session: {
				cookieCache: { enabled: true, maxAge: 300 },
				storeSessionInDatabase,
			},
		});
		await expect(auth.api.getToken({ headers })).resolves.toMatchObject({
			token: expect.any(String),
		});

		await revoke();

		const response = await auth.api.getToken({ headers, asResponse: true });
		expect(response.status).toBe(401);
	});
});

describe("stateless sessions", () => {
	it("keep the signed cookie as the session record on sensitive routes", async () => {
		const { auth, testUser } = await getTestInstance({
			database: undefined,
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
		});
		const signIn = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			returnHeaders: true,
		});
		const headers = new Headers();
		headers.set("cookie", signIn.headers.getSetCookie().join("; "));

		const response = await auth.api.updateUser({
			body: { name: "renamed" },
			headers,
			asResponse: true,
		});

		expect(response.status).toBe(200);
		expect(liveSetCookies(response)).toEqual(
			expect.arrayContaining(["better-auth.session_data"]),
		);
	});
});
