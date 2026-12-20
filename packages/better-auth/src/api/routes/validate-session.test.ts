import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { parseSetCookieHeader } from "../../cookies";
import { admin } from "../../plugins/admin";
import { multiSession } from "../../plugins/multi-session";
import { multiSessionClient } from "../../plugins/multi-session/client";
import { oneTimeToken } from "../../plugins/one-time-token";
import { getTestInstance } from "../../test-utils/test-instance";
import { findSessionForRequest } from "./session";

const REJECT_HEADER = "x-test-reject-session";

/**
 * A plugin that rejects any session while the request carries the reject
 * header, or while `rejectUserIds` contains the session's user or
 * `rejectTokens` contains its token.
 */
function createGate() {
	const rejectUserIds = new Set<string>();
	const rejectTokens = new Set<string>();
	const validateSession = vi.fn<
		NonNullable<BetterAuthPlugin["validateSession"]>
	>(
		async ({ session }, ctx) =>
			!ctx.headers?.has(REJECT_HEADER) &&
			!rejectUserIds.has(session.userId) &&
			!rejectTokens.has(session.token),
	);
	const plugin = {
		id: "test-session-gate",
		validateSession,
	} satisfies BetterAuthPlugin;
	return { plugin, validateSession, rejectUserIds, rejectTokens };
}

function withReject(headers: Headers) {
	const rejected = new Headers(headers);
	rejected.set(REJECT_HEADER, "1");
	return rejected;
}

describe("plugin validateSession", () => {
	it("rejects a session resolved from the database", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [gate.plugin],
		});
		const { headers } = await signInWithTestUser();

		expect(await auth.api.getSession({ headers })).not.toBeNull();

		const response = await auth.api.getSession({
			headers: withReject(headers),
			asResponse: true,
		});
		expect(await response.json()).toBeNull();
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("does not refresh or re-issue cookies for a rejected session", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [gate.plugin],
			session: { updateAge: 0 },
		});
		const { headers } = await signInWithTestUser();

		const response = await auth.api.getSession({
			headers: withReject(headers),
			asResponse: true,
		});
		expect(await response.json()).toBeNull();
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it.each(["compact", "jwt", "jwe"] as const)(
		"rejects a session served from the %s cookie cache",
		async (strategy) => {
			const gate = createGate();
			const { auth, client, testUser, cookieSetter } = await getTestInstance({
				plugins: [gate.plugin],
				session: { cookieCache: { enabled: true, strategy, maxAge: 300 } },
			});
			const headers = new Headers();
			await client.signIn.email(
				{ email: testUser.email, password: testUser.password },
				{ onSuccess: cookieSetter(headers) },
			);
			expect(headers.get("cookie")).toContain("better-auth.session_data");

			expect(await auth.api.getSession({ headers })).not.toBeNull();
			const call = gate.validateSession.mock.lastCall!;
			expect(call[0].session.expiresAt).toBeInstanceOf(Date);
			expect(call[0].user.createdAt).toBeInstanceOf(Date);

			const response = await auth.api.getSession({
				headers: withReject(headers),
				asResponse: true,
			});
			expect(await response.json()).toBeNull();
			expect(response.headers.get("set-cookie")).toBeNull();
		},
	);

	it("rejects the session on endpoints that require one", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [gate.plugin],
		});
		const { headers } = await signInWithTestUser();

		await expect(
			auth.api.listSessions({ headers: withReject(headers) }),
		).rejects.toMatchObject({ statusCode: 401 });
	});

	it("fails the lookup when a validator throws", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				{
					id: "throwing-gate",
					validateSession: () => {
						throw new Error("gate unavailable");
					},
				},
			],
		});
		const { headers } = await signInWithTestUser();

		await expect(auth.api.getSession({ headers })).rejects.toMatchObject({
			statusCode: 500,
		});
		await expect(auth.api.listSessions({ headers })).rejects.toMatchObject({
			statusCode: 401,
		});
	});

	it("signs a rejected session out of the browser without deleting it", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [gate.plugin],
		});
		const { headers } = await signInWithTestUser();

		const response = await auth.api.signOut({
			headers: withReject(headers),
			asResponse: true,
		});
		expect(response.status).toBe(200);
		const cookies = parseSetCookieHeader(
			response.headers.get("set-cookie") ?? "",
		);
		expect(cookies.get("better-auth.session_token")?.value).toBe("");
		expect(await auth.api.getSession({ headers })).not.toBeNull();
	});

	it.each(["read", "checked"] as const)(
		"fails sign-out without changes when the session cannot be %s",
		async (failure) => {
			const gate = createGate();
			const { auth, signInWithTestUser } = await getTestInstance({
				plugins: [gate.plugin],
				logger: { disabled: true },
			});
			const { headers } = await signInWithTestUser();
			if (failure === "read") {
				const { internalAdapter } = await auth.$context;
				vi.spyOn(internalAdapter, "findSession").mockRejectedValueOnce(
					new Error("database unavailable"),
				);
			} else {
				gate.validateSession.mockRejectedValueOnce(
					new Error("gate unavailable"),
				);
			}

			const response = await auth.api.signOut({ headers, asResponse: true });
			expect(response.status).toBe(500);
			expect(response.headers.get("set-cookie")).toBeNull();
			expect(await auth.api.getSession({ headers })).not.toBeNull();
		},
	);

	it("refuses to redeem a one-time token for a rejected session", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [oneTimeToken(), gate.plugin],
		});
		const { headers } = await signInWithTestUser();
		const { token } = await auth.api.generateOneTimeToken({ headers });

		await expect(
			auth.api.verifyOneTimeToken({
				body: { token },
				headers: withReject(new Headers()),
			}),
		).rejects.toMatchObject({ statusCode: 400 });
	});

	describe("multi-session", () => {
		async function signInTwoUsers() {
			const gate = createGate();
			const instance = await getTestInstance(
				{ plugins: [multiSession(), gate.plugin], logger: { disabled: true } },
				{ clientOptions: { plugins: [multiSessionClient()] } },
			);
			const { client, cookieSetter, testUser } = instance;
			const headers = new Headers();
			const first = await client.signIn.email(testUser, {
				onSuccess: cookieSetter(headers),
			});
			const second = await client.signUp.email(
				{ email: "second@test.com", password: "password", name: "Second" },
				{ headers, onSuccess: cookieSetter(headers) },
			);
			return {
				...instance,
				gate,
				headers,
				firstUser: first.data!.user,
				firstToken: first.data!.token,
				secondToken: second.data!.token!,
			};
		}

		it("refuses to activate a rejected session", async () => {
			const { auth, gate, headers, firstUser, firstToken } =
				await signInTwoUsers();
			await auth.api.setActiveSession({
				body: { sessionToken: firstToken },
				headers,
			});

			gate.rejectUserIds.add(firstUser.id);
			await expect(
				auth.api.setActiveSession({
					body: { sessionToken: firstToken },
					headers,
				}),
			).rejects.toMatchObject({ statusCode: 401 });
		});

		it("reads the device sessions in one batch", async () => {
			const { auth, headers } = await signInTwoUsers();
			const { internalAdapter } = await auth.$context;
			const findSession = vi.spyOn(internalAdapter, "findSession");
			const findSessions = vi.spyOn(internalAdapter, "findSessions");

			expect(await auth.api.listDeviceSessions({ headers })).toHaveLength(2);
			expect(findSessions).toHaveBeenCalledTimes(1);
			expect(findSession).not.toHaveBeenCalled();
		});

		it("omits rejected sessions from the device session list", async () => {
			const { auth, gate, headers, firstUser } = await signInTwoUsers();
			expect(await auth.api.listDeviceSessions({ headers })).toHaveLength(2);

			gate.rejectUserIds.add(firstUser.id);
			const sessions = await auth.api.listDeviceSessions({ headers });
			expect(sessions).toHaveLength(1);
			expect(sessions.map((s) => s.user.id)).not.toContain(firstUser.id);
		});

		it("refuses to revoke a rejected session", async () => {
			const { auth, gate, headers, firstUser, firstToken } =
				await signInTwoUsers();
			gate.rejectUserIds.add(firstUser.id);

			await expect(
				auth.api.revokeDeviceSession({
					body: { sessionToken: firstToken },
					headers,
				}),
			).rejects.toMatchObject({ statusCode: 401 });
			gate.rejectUserIds.clear();
			expect(await auth.api.listDeviceSessions({ headers })).toHaveLength(2);
		});

		it.each(["deleted", "expired"] as const)(
			"clears a session's cookie once the session is %s",
			async (ending) => {
				const { auth, headers, firstToken } = await signInTwoUsers();
				const cookieName = `better-auth.session_token_multi-${firstToken.toLowerCase()}`;
				expect(headers.get("cookie")).toContain(cookieName);
				const { internalAdapter } = await auth.$context;
				if (ending === "deleted") {
					await internalAdapter.deleteSession(firstToken);
				} else {
					await internalAdapter.updateSession(firstToken, {
						expiresAt: new Date(Date.now() - 1000),
					});
				}
				const clearedCookie = (response: Response) =>
					parseSetCookieHeader(response.headers.get("set-cookie") ?? "").get(
						cookieName,
					)?.value;

				const activate = await auth.api.setActiveSession({
					body: { sessionToken: firstToken },
					headers,
					asResponse: true,
				});
				expect(activate.status).toBe(401);
				expect(clearedCookie(activate)).toBe("");

				const revoke = await auth.api.revokeDeviceSession({
					body: { sessionToken: firstToken },
					headers,
					asResponse: true,
				});
				expect(revoke.status).toBe(200);
				expect(clearedCookie(revoke)).toBe("");
			},
		);

		const multiCookie = (token: string) =>
			`better-auth.session_token_multi-${token.toLowerCase()}`;

		it("fails sign-out without changes when it cannot check the active session", async () => {
			const { auth, gate, headers } = await signInTwoUsers();
			gate.validateSession.mockRejectedValue(new Error("gate unavailable"));

			const response = await auth.api.signOut({ headers, asResponse: true });
			expect(response.status).toBe(500);
			expect(response.headers.get("set-cookie")).toBeNull();
			gate.validateSession.mockReset();
			gate.validateSession.mockResolvedValue(true);
			expect(await auth.api.listDeviceSessions({ headers })).toHaveLength(2);
		});

		it("clears the cookie but keeps another session when its check fails", async () => {
			const { auth, gate, headers, firstToken, secondToken } =
				await signInTwoUsers();
			gate.validateSession.mockImplementation(async ({ session }) => {
				if (session.token === firstToken) throw new Error("gate unavailable");
				return true;
			});

			const response = await auth.api.signOut({ headers, asResponse: true });
			expect(response.status).toBe(200);
			const cookies = parseSetCookieHeader(
				response.headers.get("set-cookie") ?? "",
			);
			expect(cookies.get(multiCookie(secondToken))?.value).toBe("");
			expect(cookies.get(multiCookie(firstToken))?.value).toBe("");
			const { internalAdapter } = await auth.$context;
			expect(await internalAdapter.findSession(secondToken)).toBeNull();
			expect(await internalAdapter.findSession(firstToken)).not.toBeNull();
		});

		it("keeps another session that the batch read skips", async () => {
			const { auth, headers, firstToken, secondToken } = await signInTwoUsers();
			const { internalAdapter } = await auth.$context;
			vi.spyOn(internalAdapter, "findSessions").mockResolvedValueOnce([]);

			const response = await auth.api.signOut({ headers, asResponse: true });
			expect(response.status).toBe(200);
			expect(await internalAdapter.findSession(secondToken)).toBeNull();
			expect(await internalAdapter.findSession(firstToken)).not.toBeNull();
		});

		it("clears the cookies but keeps the other sessions when they cannot be read", async () => {
			const { auth, headers, firstToken, secondToken } = await signInTwoUsers();
			const { internalAdapter } = await auth.$context;
			vi.spyOn(internalAdapter, "findSessions").mockRejectedValueOnce(
				new Error("database unavailable"),
			);

			const response = await auth.api.signOut({ headers, asResponse: true });
			expect(response.status).toBe(200);
			const cookies = parseSetCookieHeader(
				response.headers.get("set-cookie") ?? "",
			);
			expect(cookies.get("better-auth.session_token")?.value).toBe("");
			expect(cookies.get(multiCookie(firstToken))?.value).toBe("");
			expect(await internalAdapter.findSession(secondToken)).toBeNull();
			expect(await internalAdapter.findSession(firstToken)).not.toBeNull();
		});

		it("still signs in when checking a previous session fails", async () => {
			const { client, gate, headers, testUser, cookieSetter, firstToken } =
				await signInTwoUsers();
			gate.validateSession.mockImplementation(async ({ session }) => {
				if (session.token === firstToken) throw new Error("gate unavailable");
				return true;
			});

			const signIn = await client.signIn.email(testUser, {
				headers,
				onSuccess: cookieSetter(headers),
			});
			expect(signIn.error).toBeNull();
			expect(signIn.data?.token).not.toBe(firstToken);
		});

		it("keeps a rejected session of the same user when that user signs in again", async () => {
			const gate = createGate();
			const { auth, client, cookieSetter, testUser } = await getTestInstance(
				{ plugins: [multiSession(), gate.plugin] },
				{ clientOptions: { plugins: [multiSessionClient()] } },
			);
			const headers = new Headers();
			const first = await client.signIn.email(testUser, {
				onSuccess: cookieSetter(headers),
			});
			const firstToken = first.data!.token;
			const { internalAdapter } = await auth.$context;

			gate.rejectTokens.add(firstToken);
			const second = await client.signIn.email(testUser, {
				headers,
				onSuccess: cookieSetter(headers),
			});
			expect(second.data?.token).not.toBe(firstToken);
			expect(await internalAdapter.findSession(firstToken)).not.toBeNull();

			// Once accepted, a previous session of the same user is replaced.
			gate.rejectTokens.clear();
			await client.signIn.email(testUser, {
				headers,
				onSuccess: cookieSetter(headers),
			});
			expect(await internalAdapter.findSession(firstToken)).toBeNull();
		});

		it("replaces an expired session of the same user when that user signs in again", async () => {
			const { auth, client, cookieSetter, testUser } = await getTestInstance(
				{ plugins: [multiSession()] },
				{ clientOptions: { plugins: [multiSessionClient()] } },
			);
			const headers = new Headers();
			const first = await client.signIn.email(testUser, {
				onSuccess: cookieSetter(headers),
			});
			const firstToken = first.data!.token;
			const { internalAdapter } = await auth.$context;
			await internalAdapter.updateSession(firstToken, {
				expiresAt: new Date(Date.now() - 1000),
			});

			const second = await client.signIn.email(testUser, {
				headers,
				onSuccess: cookieSetter(headers),
			});
			expect(second.data?.token).not.toBe(firstToken);
			expect(await internalAdapter.findSession(firstToken)).toBeNull();
		});

		it("does not switch to a rejected session after revoking the active one", async () => {
			const { auth, gate, headers, firstUser, secondToken } =
				await signInTwoUsers();
			gate.rejectUserIds.add(firstUser.id);

			const response = await auth.api.revokeDeviceSession({
				body: { sessionToken: secondToken },
				headers,
				asResponse: true,
			});
			expect(response.status).toBe(200);
			const cookies = parseSetCookieHeader(
				response.headers.get("set-cookie") ?? "",
			);
			expect(cookies.get("better-auth.session_token")?.value).toBe("");
		});
	});

	it("refuses to restore a rejected admin session after impersonation", async () => {
		const gate = createGate();
		const { auth, signInWithTestUser, cookieSetter } = await getTestInstance({
			plugins: [admin(), gate.plugin],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: {
								...user,
								role: user.email === "test@test.com" ? "admin" : "user",
							},
						}),
					},
				},
			},
		});
		const { headers: adminHeaders, user: adminUser } =
			await signInWithTestUser();
		const target = await auth.api.createUser({
			body: { email: "target@test.com", password: "password123", name: "T" },
			headers: adminHeaders,
		});
		const impersonating = new Headers(adminHeaders);
		const impersonation = await auth.api.impersonateUser({
			body: { userId: target.user.id },
			headers: adminHeaders,
			asResponse: true,
		});
		cookieSetter(impersonating)({ response: impersonation });
		expect(
			(await auth.api.getSession({ headers: impersonating }))?.user.id,
		).toBe(target.user.id);

		gate.rejectUserIds.add(adminUser.id);
		await expect(
			auth.api.stopImpersonating({ headers: impersonating }),
		).rejects.toMatchObject({ statusCode: 401 });
	});
});

describe("findSessionForRequest", () => {
	it("treats a session with an unreadable expiry as expired", async () => {
		const probe = {
			id: "session-probe",
			endpoints: {
				probeSession: createAuthEndpoint(
					"/probe-session",
					{ method: "POST", body: z.object({ token: z.string() }) },
					async (ctx) =>
						ctx.json(await findSessionForRequest(ctx, ctx.body.token)),
				),
			},
		} satisfies BetterAuthPlugin;
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [probe],
		});
		const { headers } = await signInWithTestUser();
		const current = (await auth.api.getSession({ headers }))!;
		const { internalAdapter } = await auth.$context;
		vi.spyOn(internalAdapter, "findSession").mockResolvedValueOnce({
			session: { ...current.session, expiresAt: new Date("invalid") },
			user: current.user,
		});

		const result = await auth.api.probeSession({
			body: { token: current.session.token },
		});
		expect(result.status).toBe("expired");
	});

	it("tells what a session token resolves to for the request", async () => {
		const gate = createGate();
		const probe = {
			id: "session-probe",
			endpoints: {
				probeSession: createAuthEndpoint(
					"/probe-session",
					{ method: "POST", body: z.object({ token: z.string() }) },
					async (ctx) => {
						const result = await findSessionForRequest(ctx, ctx.body.token);
						return ctx.json(
							result.status === "accepted" || result.status === "expired"
								? {
										status: result.status,
										token: result.session.token,
										userId: result.user.id,
									}
								: { status: result.status },
						);
					},
				),
			},
		} satisfies BetterAuthPlugin;
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [probe, gate.plugin],
		});
		const { headers, user } = await signInWithTestUser();
		const { token } = (await auth.api.getSession({ headers }))!.session;
		const probeSession = (sessionToken: string, headers = new Headers()) =>
			auth.api.probeSession({ body: { token: sessionToken }, headers });

		expect(await probeSession(token)).toEqual({
			status: "accepted",
			token,
			userId: user.id,
		});
		expect(await probeSession(token, withReject(new Headers()))).toEqual({
			status: "rejected",
		});
		expect(await probeSession("no-such-session")).toEqual({
			status: "missing",
		});

		const context = await auth.$context;
		await context.internalAdapter.updateSession(token, {
			expiresAt: new Date(Date.now() - 1000),
		});
		gate.validateSession.mockClear();
		// The reject header shows that plugins do not check an expired session.
		expect(await probeSession(token, withReject(new Headers()))).toEqual({
			status: "expired",
			token,
			userId: user.id,
		});
		expect(gate.validateSession).not.toHaveBeenCalled();
	});
});
