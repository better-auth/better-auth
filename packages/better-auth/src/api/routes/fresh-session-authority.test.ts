import type { BetterAuthPlugin } from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { markSessionOutsideStore } from "../state/session-source";
import {
	freshSessionMiddleware,
	getAuthoritativeSessionFromCtx,
	getSessionFromCtx,
	isStateful,
	sensitiveSessionMiddleware,
} from "./session";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("freshSessionMiddleware and listUserAccounts authoritative session reads", () => {
	async function setupCookieCachedUser(options?: {
		freshAge?: number;
		extraPlugins?: BetterAuthPlugin[];
	}) {
		const instance = await getTestInstance({
			session: {
				freshAge: options?.freshAge ?? 60 * 10,
				cookieCache: {
					enabled: true,
					maxAge: 60 * 5,
				},
			},
			account: {
				accountLinking: {
					allowUnlinkingAll: true,
				},
			},
			plugins: options?.extraPlugins ?? [],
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
		const current = await instance.client.getSession({
			fetchOptions: {
				headers,
				onSuccess: instance.cookieSetter(headers),
			},
		});
		expect(current.data?.session.token).toBeDefined();
		expect(headers.get("cookie")).toContain("session_data");

		const ctx = await instance.auth.$context;
		return {
			...instance,
			ctx,
			headers,
			session: current.data!,
		};
	}

	it("rejects unlinkAccount with a revoked cookie-cached session even when a before hook resolved it", async () => {
		const sessionReadingPlugin = {
			id: "session-reading-hook",
			hooks: {
				before: [
					{
						matcher: (c) => c.path === "/unlink-account",
						handler: createAuthMiddleware(async (c) => {
							await getSessionFromCtx(c);
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers, session } = await setupCookieCachedUser({
			extraPlugins: [sessionReadingPlugin],
		});

		const linkedAccount = await ctx.internalAdapter.createAccount({
			userId: session.user.id,
			providerId: "github",
			accountId: "gh-authoritative-1",
		});

		await ctx.internalAdapter.deleteSession(session.session.token);

		const res = await client.$fetch("/unlink-account", {
			method: "POST",
			headers,
			body: { accountId: linkedAccount.id },
		});
		expect(res.data).toBeNull();
		expect(res.error?.status).toBe(401);

		const accounts = await ctx.internalAdapter.findAccounts(session.user.id);
		expect(accounts.some((a) => a.id === linkedAccount.id)).toBe(true);
	});

	it("rejects listSessions with a revoked cookie-cached session even when a before hook resolved it", async () => {
		const sessionReadingPlugin = {
			id: "session-reading-hook",
			hooks: {
				before: [
					{
						matcher: (c) => c.path === "/list-sessions",
						handler: createAuthMiddleware(async (c) => {
							await getSessionFromCtx(c);
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers, session } = await setupCookieCachedUser({
			extraPlugins: [sessionReadingPlugin],
		});

		const beforeRevoke = await client.listSessions({
			fetchOptions: { headers },
		});
		expect(beforeRevoke.error).toBeNull();
		expect(beforeRevoke.data?.length).toBeGreaterThan(0);

		await ctx.internalAdapter.deleteSession(session.session.token);

		const afterRevoke = await client.listSessions({
			fetchOptions: { headers },
		});
		expect(afterRevoke.data).toBeNull();
		expect(afterRevoke.error?.status).toBe(401);
	});

	it("rejects listUserAccounts with a revoked cookie-cached session even when a before hook resolved it", async () => {
		const sessionReadingPlugin = {
			id: "session-reading-hook",
			hooks: {
				before: [
					{
						matcher: (c) => c.path === "/list-accounts",
						handler: createAuthMiddleware(async (c) => {
							await getSessionFromCtx(c);
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers, session } = await setupCookieCachedUser({
			extraPlugins: [sessionReadingPlugin],
		});

		const beforeRevoke = await client.listAccounts({
			fetchOptions: { headers },
		});
		expect(beforeRevoke.error).toBeNull();
		expect(beforeRevoke.data?.length).toBeGreaterThan(0);

		await ctx.internalAdapter.deleteSession(session.session.token);

		const afterRevoke = await client.listAccounts({
			fetchOptions: { headers },
		});
		expect(afterRevoke.data).toBeNull();
		expect(afterRevoke.error?.status).toBe(401);
	});

	it("reads authoritative createdAt in freshSessionMiddleware even when cookie cache is enabled", async () => {
		const freshPlugin = {
			id: "fresh-authority-check",
			endpoints: {
				freshCheck: createAuthEndpoint(
					"/fresh-authority-check",
					{
						method: "GET",
						use: [freshSessionMiddleware],
					},
					async () => ({ status: true }),
				),
			},
		} satisfies BetterAuthPlugin;

		const { client, db, headers, session } = await setupCookieCachedUser({
			freshAge: 60,
			extraPlugins: [freshPlugin],
		});

		const beforeStale = await client.$fetch("/fresh-authority-check", {
			method: "GET",
			headers,
		});
		expect(beforeStale.error).toBeNull();

		await db.update({
			model: "session",
			where: [{ field: "id", value: session.session.id }],
			update: {
				createdAt: new Date(Date.now() - 5 * 60 * 1000),
			},
		});

		const afterStale = await client.$fetch("/fresh-authority-check", {
			method: "GET",
			headers,
		});
		expect(afterStale.data).toBeNull();
		expect(afterStale.error).toMatchObject({
			status: 403,
			code: "SESSION_NOT_FRESH",
		});
	});

	it("does not duplicate authoritative session store lookups when sensitiveSessionMiddleware precedes freshSessionMiddleware", async () => {
		const stackedPlugin = {
			id: "stacked-authority-check",
			endpoints: {
				stackedCheck: createAuthEndpoint(
					"/stacked-authority-check",
					{
						method: "GET",
						use: [sensitiveSessionMiddleware, freshSessionMiddleware],
					},
					async () => ({ status: true }),
				),
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers } = await setupCookieCachedUser({
			extraPlugins: [stackedPlugin],
		});

		const findSessionSpy = vi.spyOn(ctx.internalAdapter, "findSession");
		try {
			const res = await client.$fetch<{ status: boolean }>(
				"/stacked-authority-check",
				{ method: "GET", headers },
			);
			expect(res.error).toBeNull();
			expect(res.data?.status).toBe(true);
			expect(findSessionSpy).toHaveBeenCalledTimes(1);
		} finally {
			findSessionSpy.mockRestore();
		}
	});

	it("does not duplicate authoritative session store lookups when a before hook already verified the session for listUserAccounts", async () => {
		const authoritativeHookPlugin = {
			id: "authoritative-before-hook",
			hooks: {
				before: [
					{
						matcher: (c) => c.path === "/list-accounts",
						handler: createAuthMiddleware(async (c) => {
							await getAuthoritativeSessionFromCtx(c);
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers } = await setupCookieCachedUser({
			extraPlugins: [authoritativeHookPlugin],
		});

		const findSessionSpy = vi.spyOn(ctx.internalAdapter, "findSession");
		try {
			const res = await client.listAccounts({
				fetchOptions: { headers },
			});
			expect(res.error).toBeNull();
			expect(res.data?.length).toBeGreaterThan(0);
			expect(findSessionSpy).toHaveBeenCalledTimes(1);
		} finally {
			findSessionSpy.mockRestore();
		}
	});

	it("preserves explicitly marked outside-store sessions on listSessions, listUserAccounts, and unlinkAccount", async () => {
		let outsideUser: {
			id: string;
			email: string;
			name: string;
			emailVerified: boolean;
			createdAt: Date;
			updatedAt: Date;
		} | null = null;

		const outsideStorePlugin = {
			id: "outside-store-session-test",
			hooks: {
				before: [
					{
						matcher: (c) =>
							c.path === "/list-sessions" ||
							c.path === "/list-accounts" ||
							c.path === "/unlink-account",
						handler: createAuthMiddleware(async (c) => {
							if (
								c.headers?.get("x-outside-session") !== "valid" ||
								!outsideUser
							) {
								return;
							}
							const token = "synthetic-outside-store-token";
							await markSessionOutsideStore(token);
							c.context.session = {
								user: outsideUser,
								session: {
									id: "synthetic-session-id",
									token,
									userId: outsideUser.id,
									createdAt: new Date(),
									updatedAt: new Date(),
									expiresAt: new Date(Date.now() + 60 * 60 * 1000),
								},
							};
							return { context: c };
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, session } = await setupCookieCachedUser({
			extraPlugins: [outsideStorePlugin],
		});
		outsideUser = session.user;

		const linkedAccount = await ctx.internalAdapter.createAccount({
			userId: session.user.id,
			providerId: "github",
			accountId: "gh-outside-1",
		});

		const apiHeaders = new Headers({ "x-outside-session": "valid" });

		const listedSessions = await client.listSessions({
			fetchOptions: { headers: apiHeaders },
		});
		expect(listedSessions.error).toBeNull();
		expect(listedSessions.data?.length).toBeGreaterThan(0);

		const listedAccounts = await client.listAccounts({
			fetchOptions: { headers: apiHeaders },
		});
		expect(listedAccounts.error).toBeNull();
		expect(listedAccounts.data?.some((a) => a.id === linkedAccount.id)).toBe(
			true,
		);

		const unlinked = await client.$fetch<{ status: boolean }>(
			"/unlink-account",
			{
				method: "POST",
				headers: apiHeaders,
				body: { accountId: linkedAccount.id },
			},
		);
		expect(unlinked.error).toBeNull();
		expect(unlinked.data?.status).toBe(true);
	});

	it("continues to allow fresh stateless signed-cookie sessions in freshSessionMiddleware", async () => {
		const freshPlugin = {
			id: "stateless-fresh-check",
			endpoints: {
				freshCheck: createAuthEndpoint(
					"/stateless-fresh-check",
					{
						method: "GET",
						use: [freshSessionMiddleware],
					},
					async (c) => ({
						userId: c.context.session.user.id,
						stateful: isStateful(c),
					}),
				),
				mintStatelessSession: createAuthEndpoint(
					"/mint-stateless-session",
					{
						method: "POST",
					},
					async (c) => {
						const { setSessionCookie } = await import("../../cookies");
						const now = new Date();
						await setSessionCookie(c, {
							session: {
								id: "stateless-sess-1",
								token: "stateless-token-1",
								userId: "stateless-user-1",
								createdAt: now,
								updatedAt: now,
								expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
							},
							user: {
								id: "stateless-user-1",
								email: "stateless@example.com",
								name: "Stateless User",
								emailVerified: true,
								createdAt: now,
								updatedAt: now,
							},
						});
						return { ok: true };
					},
				),
			},
		} satisfies BetterAuthPlugin;

		const { client, cookieSetter } = await getTestInstance(
			{
				database: undefined,
				session: {
					freshAge: 60 * 10,
					cookieCache: {
						enabled: true,
						maxAge: 60 * 5,
					},
				},
				plugins: [freshPlugin],
			},
			{
				disableTestUser: true,
			},
		);

		const headers = new Headers();
		const minted = await client.$fetch("/mint-stateless-session", {
			method: "POST",
			onSuccess: cookieSetter(headers),
		});
		expect(minted.error).toBeNull();
		expect(headers.get("cookie")).toContain("session_data");

		const res = await client.$fetch<{ userId: string; stateful: boolean }>(
			"/stateless-fresh-check",
			{
				method: "GET",
				headers,
			},
		);
		expect(res.error).toBeNull();
		expect(res.data).toEqual({
			userId: "stateless-user-1",
			stateful: false,
		});
	});
});
