import type { BetterAuthPlugin } from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../adapters/memory-adapter";
import { dispatchAuthEndpoint } from "../../api/dispatch";
import { getSessionFromCtx } from "../../api/routes/session";
import { betterAuth } from "../../auth/full";
import { getCookieCache, parseSetCookieHeader } from "../../cookies";
import { getTestInstance } from "../../test-utils/test-instance";
import { isAPIError } from "../../utils/is-api-error";
import { bearer } from "./index";

describe("bearer", async () => {
	const { client, auth, testUser } = await getTestInstance(
		{},
		{
			disableTestUser: true,
		},
	);

	let token: string;
	it("should get session", async () => {
		await client.signUp.email(
			{
				email: testUser.email,
				password: testUser.password,
				name: testUser.name,
			},
			{
				onSuccess: (ctx) => {
					token = ctx.response.headers.get("set-auth-token") || "";
				},
			},
		);
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${token}`,
				},
			},
		});
		expect(session.data?.session).toBeDefined();
	});

	it("should list session", async () => {
		const sessions = await client.listSessions({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${token}`,
				},
			},
		});
		expect(sessions.data).toHaveLength(1);
	});

	it("should work on server actions", async () => {
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${token}`,
			}),
		});
		expect(session?.session).toBeDefined();
	});

	it("should work with an unsigned token", async () => {
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					authorization: `Bearer ${token.split(".")[0]}`,
				},
			},
		});
		expect(session.data?.session).toBeDefined();
	});

	it("should work if valid cookie is provided even if authorization header isn't valid", async () => {
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer invalid.token`,
					cookie: `better-auth.session_token=${token}`,
				},
			},
		});
		expect(session.data?.session).toBeDefined();
	});

	it.each([
		["lowercase 'bearer'", "bearer"],
		["uppercase 'BEARER'", "BEARER"],
		["mixed case 'BeArEr'", "BeArEr"],
		["extra whitespace", "Bearer "],
	])("should work with %s prefix (RFC 7235)", async (_, prefix) => {
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `${prefix} ${token}`,
			}),
		});
		expect(session?.session).toBeDefined();
	});

	it.each([
		["Raw (already URL-encoded from header)", (t: string) => t],
		["URL-decoded", (t: string) => decodeURIComponent(t)],
	])("should work with %s token", async (_, transform) => {
		const testToken = transform(token);
		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${testToken}`,
			}),
		});
		expect(session?.session).toBeDefined();
	});
});

/**
 * @see https://datatracker.ietf.org/doc/html/rfc6750#section-3.1
 */
describe("bearer credential ordering and conflict detection", () => {
	async function createAuthWithUsers(options?: {
		cookiePrefix?: string;
		cookieCache?: boolean;
		requireSignature?: boolean;
		onBeforeHook?: (
			ctx: Parameters<Parameters<typeof createAuthMiddleware>[0]>[0],
		) => Promise<unknown>;
		onPluginBeforeHook?: (
			ctx: Parameters<Parameters<typeof createAuthMiddleware>[0]>[0],
		) => Promise<unknown>;
	}) {
		const observerPlugin: BetterAuthPlugin = {
			id: "observer",
			hooks: {
				before: [
					{
						matcher: () => true,
						handler: createAuthMiddleware(async (ctx) => {
							await options?.onPluginBeforeHook?.(ctx);
						}),
					},
				],
			},
		};

		// `getTestInstance` always prepends its own `bearer()` plugin, so build
		// directly here to register `observerPlugin` ahead of `bearer()`.
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "test-secret-for-bearer-ordering-0123456789",
			database: memoryAdapter({
				user: [],
				session: [],
				account: [],
				verification: [],
			}),
			emailAndPassword: {
				enabled: true,
			},
			session: options?.cookieCache
				? {
						cookieCache: {
							enabled: true,
							maxAge: 300,
						},
					}
				: undefined,
			advanced: options?.cookiePrefix
				? { cookiePrefix: options.cookiePrefix }
				: undefined,
			// Intentionally register another plugin ahead of `bearer()` to verify
			// registration-order independence.
			plugins: [
				observerPlugin,
				bearer(
					options?.requireSignature !== undefined
						? { requireSignature: options.requireSignature }
						: undefined,
				),
			],
			hooks: options?.onBeforeHook
				? {
						before: createAuthMiddleware(async (ctx) => {
							return await options.onBeforeHook!(ctx);
						}),
					}
				: undefined,
		});

		const signUpUser = async (email: string, name: string) => {
			const res = await auth.api.signUpEmail({
				body: {
					email,
					password: "password123",
					name,
				},
				returnHeaders: true,
			});
			const bearerToken = res.headers.get("set-auth-token") ?? "";
			const setCookies = res.headers.getSetCookie();
			const cookieHeader = setCookies
				.map((header) => header.split(";")[0])
				.filter(Boolean)
				.join("; ");
			const prefix = options?.cookiePrefix ?? "better-auth";
			const parsed = parseSetCookieHeader(res.headers.get("set-cookie") ?? "");
			const sessionCookie = parsed.get(`${prefix}.session_token`);
			return {
				user: res.response.user,
				bearerToken,
				rawToken: bearerToken.slice(0, bearerToken.lastIndexOf(".")),
				cookieHeader,
				sessionCookieOnly: `${prefix}.session_token=${encodeURIComponent(sessionCookie?.value ?? "")}`,
			};
		};

		const userA = await signUpUser("alice@example.com", "Alice");
		const userB = await signUpUser("bob@example.com", "Bob");

		return { auth, userA, userB };
	}

	it("normalizes bearer credentials before user hooks.before and earlier plugins", async () => {
		const seenByUserHook: (string | null)[] = [];
		const seenByPluginHook: (string | null)[] = [];
		const { auth, userB } = await createAuthWithUsers({
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/get-session") {
					const session = await getSessionFromCtx(ctx);
					seenByUserHook.push(session?.user.id ?? null);
				}
			},
			onPluginBeforeHook: async (ctx) => {
				if (ctx.path === "/get-session") {
					const session = await getSessionFromCtx(ctx);
					seenByPluginHook.push(session?.user.id ?? null);
				}
			},
		});

		// HTTP auth.handler path
		const httpRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(httpRes.status).toBe(200);
		expect((await httpRes.json())?.user.id).toBe(userB.user.id);

		// auth.api({ headers }) path
		const apiRes = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${userB.bearerToken}`,
			}),
		});
		expect(apiRes?.user.id).toBe(userB.user.id);

		expect(seenByUserHook).toEqual([userB.user.id, userB.user.id]);
		expect(seenByPluginHook).toEqual([userB.user.id, userB.user.id]);
	});

	it("preserves normalized bearer headers when user hooks.before spreads ctx", async () => {
		const { auth, userB } = await createAuthWithUsers({
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/update-user") {
					return {
						context: {
							...ctx,
							body: {
								...ctx.body,
								name: "Bob Updated",
							},
						},
					};
				}
			},
		});

		const res = await auth.handler(
			new Request("http://localhost:3000/api/auth/update-user", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${userB.bearerToken}`,
				},
				body: JSON.stringify({ name: "Initial" }),
			}),
		);
		expect(res.status).toBe(200);

		const session = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${userB.bearerToken}`,
			}),
		});
		expect(session?.user.name).toBe("Bob Updated");
	});

	it("rejects conflicting live cookie and bearer sessions before user hooks.before and handler run", async () => {
		const beforeHookSpy = vi.fn();
		const { auth, userA, userB } = await createAuthWithUsers({
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/update-user" || ctx.path === "/get-session") {
					beforeHookSpy(ctx.path);
				}
			},
		});

		// Signed bearer B + live cookie A on mutation endpoint
		const updateRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/update-user", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.bearerToken}`,
				},
				body: JSON.stringify({ name: "Updated" }),
			}),
		);
		expect(updateRes.status).toBe(400);
		expect(await updateRes.json()).toMatchObject({
			code: "CONFLICTING_SESSION_CREDENTIALS",
		});
		expect(beforeHookSpy).not.toHaveBeenCalled();

		// Neither user was mutated
		const checkA = await auth.api.getSession({
			headers: new Headers({ cookie: userA.cookieHeader }),
		});
		const checkB = await auth.api.getSession({
			headers: new Headers({
				authorization: `Bearer ${userB.bearerToken}`,
			}),
		});
		expect(checkA?.user.name).toBe("Alice");
		expect(checkB?.user.name).toBe("Bob");

		// Unsigned bearer B + live cookie A also rejected with no-store
		const unsignedRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.rawToken}`,
				},
			}),
		);
		expect(unsignedRes.status).toBe(400);
		expect(unsignedRes.headers.get("cache-control")).toBe("no-store");

		// auth.api non-response path rejects with APIError(400)
		await expect(
			auth.api.getSession({
				headers: new Headers({
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.bearerToken}`,
				}),
			}),
		).rejects.toSatisfy(
			(err) =>
				isAPIError(err) &&
				err.statusCode === 400 &&
				(err.body as { code?: string })?.code ===
					"CONFLICTING_SESSION_CREDENTIALS",
		);
	});

	it("rejects two distinct live sessions for the same user", async () => {
		const { auth, userA } = await createAuthWithUsers();
		const secondSignIn = await auth.api.signInEmail({
			body: {
				email: "alice@example.com",
				password: "password123",
			},
			returnHeaders: true,
		});
		const secondBearer = secondSignIn.headers.get("set-auth-token") ?? "";
		expect(secondBearer).toBeTruthy();
		expect(secondBearer).not.toBe(userA.bearerToken);

		const res = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${secondBearer}`,
				},
			}),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			code: "CONFLICTING_SESSION_CREDENTIALS",
		});
	});

	it("allows matching cookie and bearer credentials for the same session", async () => {
		const seenUserIds: (string | null)[] = [];
		const { auth, userA } = await createAuthWithUsers({
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/get-session") {
					seenUserIds.push((await getSessionFromCtx(ctx))?.user.id ?? null);
				}
			},
		});

		for (const bearerValue of [
			userA.bearerToken,
			encodeURIComponent(userA.bearerToken),
			userA.rawToken,
		]) {
			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/get-session", {
					headers: {
						cookie: userA.sessionCookieOnly,
						authorization: `Bearer ${bearerValue}`,
					},
				}),
			);
			expect(res.status).toBe(200);
			expect((await res.json())?.user.id).toBe(userA.user.id);
		}
		expect(seenUserIds).toEqual([userA.user.id, userA.user.id, userA.user.id]);
	});

	it("accepts a live bearer when the cookie session is revoked and scrubs stale cookie cache", async () => {
		const hookSeenUsers: (string | null)[] = [];
		const hookCachedUsers: (string | null)[] = [];
		const { auth, userA, userB } = await createAuthWithUsers({
			cookieCache: true,
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/get-session") {
					const cached = await getCookieCache(ctx.headers!, {
						secret: ctx.context.secret,
					});
					hookCachedUsers.push(cached?.user?.id ?? null);
					const session = await getSessionFromCtx(ctx);
					hookSeenUsers.push(session?.user.id ?? null);
				}
			},
		});

		// Revoke User A's session in the store while keeping User A's signed
		// session_token and session_data cookies in the request.
		await auth.api.signOut({
			headers: new Headers({ cookie: userA.cookieHeader }),
		});

		const res = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(res.status).toBe(200);
		expect((await res.json())?.user.id).toBe(userB.user.id);
		expect(hookCachedUsers).toEqual([null]);
		expect(hookSeenUsers).toEqual([userB.user.id]);
	});

	it("preserves a live cookie when the bearer token is revoked or non-session", async () => {
		const hookSeenUsers: (string | null)[] = [];
		const { auth, userA, userB } = await createAuthWithUsers({
			onBeforeHook: async (ctx) => {
				if (ctx.path === "/get-session") {
					const session = await getSessionFromCtx(ctx);
					hookSeenUsers.push(session?.user.id ?? null);
				}
			},
		});

		await auth.api.signOut({
			headers: new Headers({
				authorization: `Bearer ${userB.bearerToken}`,
			}),
		});

		// Revoked signed bearer + live cookie -> cookie wins consistently
		const revokedRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(revokedRes.status).toBe(200);
		expect((await revokedRes.json())?.user.id).toBe(userA.user.id);

		// Opaque non-session bearer + live cookie -> cookie wins consistently
		const opaqueRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: "Bearer unrelated-opaque-api-token",
				},
			}),
		);
		expect(opaqueRes.status).toBe(200);
		expect((await opaqueRes.json())?.user.id).toBe(userA.user.id);
		expect(hookSeenUsers).toEqual([userA.user.id, userA.user.id]);
	});

	it("respects requireSignature and custom cookiePrefix", async () => {
		const {
			auth: strictAuth,
			userA,
			userB,
		} = await createAuthWithUsers({
			requireSignature: true,
			cookiePrefix: "custom-app",
		});

		// Unsigned bearer ignored when requireSignature: true -> live cookie wins
		const unsignedRes = await strictAuth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.rawToken}`,
				},
			}),
		);
		expect(unsignedRes.status).toBe(200);
		expect((await unsignedRes.json())?.user.id).toBe(userA.user.id);

		// Signed bearer mismatch with custom cookiePrefix -> 400
		const conflictRes = await strictAuth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookieHeader,
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(conflictRes.status).toBe(400);
		expect(await conflictRes.json()).toMatchObject({
			code: "CONFLICTING_SESSION_CREDENTIALS",
		});
	});

	it("enforces conflict rejection and revoked-bearer fallback with secondaryStorage-only sessions", async () => {
		const store = new Map<string, string>();
		const { auth } = await getTestInstance(
			{
				secondaryStorage: {
					get: async (key) => store.get(key) ?? null,
					set: async (key, value) => {
						store.set(key, value);
					},
					delete: async (key) => {
						store.delete(key);
					},
					getAndDelete: async (key) => {
						const value = store.get(key) ?? null;
						store.delete(key);
						return value;
					},
					increment: async (key) => {
						const count = Number(store.get(key) ?? 0) + 1;
						store.set(key, String(count));
						return count;
					},
				},
			},
			{ disableTestUser: true },
		);

		const signUp = async (email: string, name: string) => {
			const res = await auth.api.signUpEmail({
				body: { email, password: "password123", name },
				returnHeaders: true,
			});
			const bearerToken = res.headers.get("set-auth-token") ?? "";
			const cookie = res.headers
				.getSetCookie()
				.map((h) => h.split(";")[0])
				.filter(Boolean)
				.join("; ");
			return { user: res.response.user, bearerToken, cookie };
		};

		const userA = await signUp("sec-a@example.com", "Sec A");
		const userB = await signUp("sec-b@example.com", "Sec B");

		const conflict = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookie,
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(conflict.status).toBe(400);
		expect(await conflict.json()).toMatchObject({
			code: "CONFLICTING_SESSION_CREDENTIALS",
		});

		await auth.api.signOut({
			headers: new Headers({ authorization: `Bearer ${userB.bearerToken}` }),
		});

		const fallback = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: {
					cookie: userA.cookie,
					authorization: `Bearer ${userB.bearerToken}`,
				},
			}),
		);
		expect(fallback.status).toBe(200);
		expect((await fallback.json())?.user.id).toBe(userA.user.id);
	});

	it("preserves an already-established session on resumed dispatches", async () => {
		const { auth } = await getTestInstance({}, { disableTestUser: true });
		const signUp = async (email: string, name: string) => {
			const res = await auth.api.signUpEmail({
				body: { email, password: "password123", name },
				returnHeaders: true,
			});
			const bearerToken = res.headers.get("set-auth-token") ?? "";
			const cookieHeader = res.headers
				.getSetCookie()
				.map((h) => h.split(";")[0])
				.filter(Boolean)
				.join("; ");
			return { user: res.response.user, bearerToken, cookieHeader };
		};

		const userA = await signUp("resumed-a@example.com", "Resumed A");
		const userB = await signUp("resumed-b@example.com", "Resumed B");
		const authCtx = await auth.$context;
		const resumedSession = await auth.api.getSession({
			headers: new Headers({ cookie: userA.cookieHeader }),
		});
		expect(resumedSession?.user.id).toBe(userA.user.id);

		const inspectEndpoint = createAuthEndpoint(
			"/resumed-check",
			{ method: "GET" },
			async (ctx) => ({
				sessionUserId: ctx.context.session?.user.id ?? null,
			}),
		);

		const result = await dispatchAuthEndpoint(inspectEndpoint, {
			context: {
				...authCtx,
				session: resumedSession,
			},
			headers: new Headers({
				cookie: userA.cookieHeader,
				authorization: `Bearer ${userB.bearerToken}`,
			}),
		});
		expect(result).toEqual({ sessionUserId: userA.user.id });
	});
});
