import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import { describe, expect, it } from "vitest";
import { parseSetCookieHeader } from "../cookies";
import { admin } from "../plugins/admin";
import { adminClient } from "../plugins/admin/client";
import { anonymous } from "../plugins/anonymous";
import { bearer } from "../plugins/bearer";
import { customSession } from "../plugins/custom-session";
import { jwt } from "../plugins/jwt";
import { multiSession } from "../plugins/multi-session";
import { multiSessionClient } from "../plugins/multi-session/client";
import { oneTimeToken } from "../plugins/one-time-token";
import { phoneNumber } from "../plugins/phone-number";
import { getTestInstance } from "../test-utils/test-instance";
import {
	collectSessionTokens,
	omitSessionTokens,
} from "./session-token-response";

const session = { exposeTokenInResponse: false };
const base = "http://localhost:3000/api/auth";

type Auth = { handler: (request: Request) => Promise<Response> };

/** Sends a raw HTTP request, so assertions see the exact response body. */
async function send(
	auth: Auth,
	path: string,
	init: { cookies?: Headers; body?: Record<string, unknown> } = {},
) {
	const headers = new Headers(init.cookies);
	headers.set("origin", "http://localhost:3000");
	if (init.body) headers.set("content-type", "application/json");
	const response = await auth.handler(
		new Request(`${base}${path}`, {
			method: init.body ? "POST" : "GET",
			headers,
			body: init.body ? JSON.stringify(init.body) : undefined,
		}),
	);
	const text = await response.text();
	return { response, text, json: text ? JSON.parse(text) : null };
}

function tokenFromCookie(response: Response) {
	const cookie = parseSetCookieHeader(
		response.headers.get("set-cookie") ?? "",
	).get("better-auth.session_token");
	const token = cookie?.value.split(".")[0];
	if (!token) throw new Error("The response set no session cookie");
	return token;
}

/** Signs the test user in and returns the cookie headers and session token. */
async function signIn(
	auth: Auth,
	testUser: { email: string; password: string },
) {
	const { response, text, json } = await send(auth, "/sign-in/email", {
		body: { email: testUser.email, password: testUser.password },
	});
	expect(response.status).toBe(200);
	const cookies = new Headers({
		cookie: response.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; "),
	});
	return { response, text, json, cookies, token: tokenFromCookie(response) };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12947
 */
describe("session.exposeTokenInResponse", () => {
	it("returns session tokens by default", async () => {
		const { auth, testUser } = await getTestInstance();
		const { json, cookies, token } = await signIn(auth, testUser);

		expect(json.token).toBe(token);
		const current = await send(auth, "/get-session", { cookies });
		expect(current.json.session.token).toBe(token);
	});

	it("omits the token from core responses", async () => {
		const { auth, testUser } = await getTestInstance({ session });

		const signUp = await send(auth, "/sign-up/email", {
			body: { email: "new@test.com", password: "password1234", name: "New" },
		});
		expect(signUp.json.user.email).toBe("new@test.com");
		expect(signUp.json).not.toHaveProperty("token");
		expect(signUp.text).not.toContain(tokenFromCookie(signUp.response));

		const first = await signIn(auth, testUser);
		expect(first.json.user.email).toBe(testUser.email);
		expect(first.json).not.toHaveProperty("token");
		expect(first.text).not.toContain(first.token);

		const { cookies, token } = await signIn(auth, testUser);
		const current = await send(auth, "/get-session", { cookies });
		expect(current.json.session.id).toBeTypeOf("string");
		expect(current.json.session.expiresAt).toBeTypeOf("string");
		expect(current.text).not.toContain(token);

		const list = await send(auth, "/list-sessions", { cookies });
		expect(list.json.length).toBeGreaterThanOrEqual(2);
		for (const item of list.json) {
			expect(item.id).toBeTypeOf("string");
			expect(item).not.toHaveProperty("token");
		}
		expect(list.text).not.toContain(first.token);

		const changed = await send(auth, "/change-password", {
			cookies,
			body: {
				currentPassword: testUser.password,
				newPassword: "new-password1234",
				revokeOtherSessions: true,
			},
		});
		expect(changed.json.user.email).toBe(testUser.email);
		expect(changed.json).not.toHaveProperty("token");
		expect(changed.text).not.toContain(tokenFromCookie(changed.response));
	});

	it("omits the token from /update-session and still updates the session", async () => {
		const { auth, testUser } = await getTestInstance({
			session: {
				...session,
				additionalFields: { theme: { type: "string", required: false } },
			},
		});
		const { cookies, token } = await signIn(auth, testUser);

		const updated = await send(auth, "/update-session", {
			cookies,
			body: { theme: "dark" },
		});
		expect(updated.json.session.theme).toBe("dark");
		expect(updated.text).not.toContain(token);
	});

	it("omits the token when the session comes from the cookie cache", async () => {
		const { auth, testUser } = await getTestInstance({
			session: { ...session, cookieCache: { enabled: true } },
		});
		const { cookies, token } = await signIn(auth, testUser);
		const { adapter } = await auth.$context;
		await adapter.deleteMany({ model: "session", where: [] });

		const cached = await send(auth, "/get-session", { cookies });
		expect(cached.json.user.email).toBe(testUser.email);
		expect(cached.text).not.toContain(token);
	});

	it("omits the token from plugin responses", async () => {
		let code = "";
		const { auth, testUser } = await getTestInstance({
			session,
			plugins: [
				anonymous(),
				phoneNumber({
					sendOTP: (data) => {
						code = data.code;
					},
				}),
			],
		});
		const anon = await send(auth, "/sign-in/anonymous", { body: {} });
		expect(anon.json.user.id).toBeTypeOf("string");
		expect(anon.text).not.toContain(tokenFromCookie(anon.response));

		// Returns the token of the existing session and creates no new one.
		const { cookies, token } = await signIn(auth, testUser);
		const phone = "+15555550100";
		await send(auth, "/phone-number/send-otp", {
			body: { phoneNumber: phone },
		});
		const verified = await send(auth, "/phone-number/verify", {
			cookies,
			body: { phoneNumber: phone, code, updatePhoneNumber: true },
		});
		expect(verified.json.user.phoneNumber).toBe(phone);
		expect(verified.text).not.toContain(token);
	});

	it("omits the token from a customized session", async () => {
		const { auth, testUser } = await getTestInstance({
			session,
			plugins: [
				customSession(async ({ session }) => ({
					nested: { token: session.token, id: session.id },
				})),
			],
		});
		const { cookies } = await signIn(auth, testUser);
		const current = await send(auth, "/get-session", { cookies });
		expect(current.json).toEqual({ nested: { id: expect.any(String) } });
	});

	it("omits tokens from device sessions that customSession reshapes", async () => {
		const { auth, client, cookieSetter, testUser } = await getTestInstance(
			{
				session,
				plugins: [
					multiSession(),
					customSession(
						async ({ session, user }) => ({
							id: session.id,
							token: session.token,
							email: user.email,
						}),
						undefined,
						{ shouldMutateListDeviceSessionsEndpoint: true },
					),
				],
			},
			{ clientOptions: { plugins: [multiSessionClient()] } },
		);
		const headers = new Headers();
		await client.signIn.email(testUser, { onSuccess: cookieSetter(headers) });
		await client.signUp.email(
			{ email: "second@test.com", password: "password1234", name: "Second" },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		const listed = await send(auth, "/multi-session/list-device-sessions", {
			cookies: headers,
		});
		expect(listed.json).toHaveLength(2);
		expect(listed.json).toEqual(
			expect.arrayContaining([
				{ id: expect.any(String), email: testUser.email },
				{ id: expect.any(String), email: "second@test.com" },
			]),
		);
	});

	it("omits tokens that toJSON or a class instance would serialize", async () => {
		const { auth, testUser } = await getTestInstance({
			session,
			hooks: {
				after: createAuthMiddleware(async (ctx) => {
					if (ctx.path !== "/get-session") return;
					const current = ctx.context.session?.session;
					if (!current) return;
					const SessionView = function (this: Record<string, unknown>) {
						this.id = current.id;
						this.token = current.token;
					} as unknown as new () => Record<string, unknown>;
					return ctx.json({
						viaToJSON: {
							toJSON: () => ({ id: current.id, token: current.token }),
						},
						instance: new SessionView(),
					});
				}),
			},
		});
		const { cookies, token } = await signIn(auth, testUser);
		const current = await send(auth, "/get-session", { cookies });
		expect(current.json).toEqual({
			viaToJSON: { id: expect.any(String) },
			instance: { id: expect.any(String) },
		});
		expect(current.text).not.toContain(token);
	});

	it("omits the token when a before hook answers the request", async () => {
		const { auth } = await getTestInstance({
			session,
			hooks: {
				before: createAuthMiddleware(async (ctx) => {
					if (ctx.path !== "/get-session") return;
					return {
						session: {
							id: "id",
							userId: "user",
							token: "hook-token",
							expiresAt: new Date(0),
						},
					};
				}),
			},
		});
		const current = await send(auth, "/get-session");
		expect(current.json).toEqual({
			session: {
				id: "id",
				userId: "user",
				expiresAt: "1970-01-01T00:00:00.000Z",
			},
		});
	});

	it("keeps JWTs, one-time tokens, and the bearer header", async () => {
		const { auth, testUser } = await getTestInstance({
			session,
			plugins: [bearer(), jwt(), oneTimeToken()],
		});
		const { response, text, cookies, token } = await signIn(auth, testUser);
		expect(text).not.toContain(token);
		expect(response.headers.get("set-auth-token")).toContain(token);

		const jwtResponse = await send(auth, "/token", { cookies });
		expect(jwtResponse.json.token.split(".")).toHaveLength(3);

		const generated = await send(auth, "/one-time-token/generate", { cookies });
		expect(generated.json.token).toBeTypeOf("string");
		const verified = await send(auth, "/one-time-token/verify", {
			body: { token: generated.json.token },
		});
		expect(verified.json.user.email).toBe(testUser.email);
		expect(verified.text).not.toContain(token);
	});

	it("returns the token to direct auth.api calls, but not in a Response", async () => {
		const { auth, testUser } = await getTestInstance({ session });
		const body = { email: testUser.email, password: testUser.password };

		const direct = await auth.api.signInEmail({ body });
		expect(direct.token).toBeTypeOf("string");

		const response = await auth.api.signInEmail({ body, asResponse: true });
		const json = await response.json();
		expect(json.user.email).toBe(testUser.email);
		expect(json).not.toHaveProperty("token");
	});

	it("omits the token from an APIError body sent over HTTP", async () => {
		const { auth, testUser } = await getTestInstance({
			session,
			hooks: {
				after: createAuthMiddleware(async (ctx) => {
					if (ctx.path !== "/get-session") return;
					const current = ctx.context.session?.session;
					if (!current) return;
					throw new APIError("CONFLICT", {
						message: "conflict",
						session: { id: current.id, token: current.token },
					});
				}),
			},
		});
		const { cookies, token } = await signIn(auth, testUser);
		const current = await send(auth, "/get-session", { cookies });
		expect(current.response.status).toBe(409);
		expect(current.json).toMatchObject({
			message: "conflict",
			session: { id: expect.any(String) },
		});
		expect(current.text).not.toContain(token);
	});

	it("omits the token from an APIError with a read-only body", async () => {
		let error: APIError | undefined;
		const { auth, testUser } = await getTestInstance({
			session,
			hooks: {
				after: createAuthMiddleware(async (ctx) => {
					if (ctx.path !== "/sign-in/email") return;
					error = new APIError("CONFLICT", {
						message: "conflict",
						session: ctx.context.newSession?.session,
					});
					Object.defineProperty(error, "body", { writable: false });
					throw error;
				}),
			},
		});
		const { response, json } = await send(auth, "/sign-in/email", {
			body: testUser,
		});
		expect(response.status).toBe(409);
		expect(json.message).toBe("conflict");
		expect(json.session.userId).toEqual(expect.any(String));
		expect(json.session).not.toHaveProperty("token");
		expect(error?.body?.session).toHaveProperty("token", expect.any(String));
	});

	it("keeps the positions of array holes", () => {
		const result = omitSessionTokens(
			{ slots: [, "second"] },
			{ options: { session }, session: null, newSession: null },
		);
		expect(JSON.stringify(result)).toBe('{"slots":[null,"second"]}');
	});

	it("collects tokens without running getters", () => {
		let reads = 0;
		const value = {
			sessions: [{ userId: "u", expiresAt: new Date(), token: "secret" }],
			get lazy() {
				reads++;
				return { userId: "u", expiresAt: new Date(), token: "lazy" };
			},
		};
		const tokens = collectSessionTokens(value, {
			options: { session },
			session: null,
			newSession: null,
		});
		expect([...tokens]).toEqual(["secret"]);
		expect(reads).toBe(0);
	});

	it("does not change the original value or unrelated tokens", () => {
		const expiresAt = new Date();
		const value: Record<string, unknown> = {
			token: "unrelated",
			sessions: [{ id: "1", userId: "u", token: "secret", expiresAt }],
		};
		value.self = value;
		const result = omitSessionTokens(value, {
			options: { session },
			session: null,
			newSession: null,
		}) as typeof value;

		expect(result.token).toBe("unrelated");
		expect(result.self).toBe(result);
		expect(result.sessions).toEqual([
			{ id: "1", userId: "u", expiresAt: expiresAt.toISOString() },
		]);
		expect(value.sessions).toEqual([
			{ id: "1", userId: "u", token: "secret", expiresAt },
		]);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12947
 */
describe("managing sessions by id", () => {
	function createStorage() {
		const store = new Map<string, string>();
		return {
			get: (key: string) => store.get(key) ?? null,
			set: (key: string, value: string) => void store.set(key, value),
			delete: (key: string) => void store.delete(key),
			getAndDelete(key: string) {
				const value = store.get(key) ?? null;
				store.delete(key);
				return value;
			},
			increment(key: string) {
				const count = Number(store.get(key) ?? 0) + 1;
				store.set(key, String(count));
				return count;
			},
		};
	}

	it.each([
		{ name: "the database", options: () => ({}) },
		{
			name: "secondary storage",
			options: () => ({ secondaryStorage: createStorage() }),
		},
	])("revokes another session of the user from $name", async ({ options }) => {
		const { auth, client, testUser } = await getTestInstance({
			session,
			...options(),
		});
		const other = await signIn(auth, testUser);
		const { cookies } = await signIn(auth, testUser);
		const otherSession = await send(auth, "/get-session", {
			cookies: other.cookies,
		});

		const revoked = await client.revokeSession({
			sessionId: otherSession.json.session.id,
			fetchOptions: { headers: cookies },
		});
		expect(revoked.data?.status).toBe(true);

		const after = await send(auth, "/get-session", { cookies: other.cookies });
		expect(after.json).toBeNull();
		const own = await send(auth, "/get-session", { cookies });
		expect(own.json.user.email).toBe(testUser.email);
	});

	it("clears the cookie when the current session is revoked", async () => {
		const { auth, testUser } = await getTestInstance({ session });
		const { cookies } = await signIn(auth, testUser);
		const current = await send(auth, "/get-session", { cookies });

		const revoked = await send(auth, "/revoke-session", {
			cookies,
			body: { sessionId: current.json.session.id },
		});
		expect(revoked.json).toEqual({ status: true });
		const cookie = parseSetCookieHeader(
			revoked.response.headers.get("set-cookie") ?? "",
		).get("better-auth.session_token");
		expect(cookie?.["max-age"]).toBe(0);
		const after = await send(auth, "/get-session", { cookies });
		expect(after.json).toBeNull();
	});

	it("does not revoke a session of another user", async () => {
		const { auth, testUser } = await getTestInstance({ session });
		const { cookies } = await signIn(auth, testUser);
		const victim = { email: "victim@test.com", password: "password1234" };
		await send(auth, "/sign-up/email", { body: { ...victim, name: "Victim" } });
		const target = await signIn(auth, victim);
		const targetSession = await send(auth, "/get-session", {
			cookies: target.cookies,
		});

		const revoked = await send(auth, "/revoke-session", {
			cookies,
			body: { sessionId: targetSession.json.session.id },
		});
		expect(revoked.response.status).toBe(200);
		const after = await send(auth, "/get-session", { cookies: target.cookies });
		expect(after.json.user.email).toBe(victim.email);
	});

	it("rejects a request without a token or an id", async () => {
		const { auth, testUser } = await getTestInstance({ session });
		const { cookies } = await signIn(auth, testUser);
		const revoked = await send(auth, "/revoke-session", { cookies, body: {} });
		expect(revoked.response.status).toBe(400);
	});

	it("lets an admin revoke a user session by id", async () => {
		const { auth, client, testUser } = await getTestInstance(
			{
				session,
				plugins: [admin()],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: {
									...user,
									role: user.email === "admin@test.com" ? "admin" : "user",
								},
							}),
						},
					},
				},
			},
			{ clientOptions: { plugins: [adminClient()] } },
		);
		const adminUser = { email: "admin@test.com", password: "password1234" };
		await send(auth, "/sign-up/email", { body: { ...adminUser, name: "A" } });
		const { cookies: headers } = await signIn(auth, adminUser);
		const target = await signIn(auth, testUser);
		const targetSession = await send(auth, "/get-session", {
			cookies: target.cookies,
		});
		const { id: sessionId, userId } = targetSession.json.session;

		const listed = await client.admin.listUserSessions({ userId }, { headers });
		const entry = listed.data?.sessions.find((s) => s.id === sessionId);
		expect(entry?.userId).toBe(userId);
		expect(entry).not.toHaveProperty("token");

		const revoked = await client.admin.revokeUserSession(
			{ userId, sessionId },
			{ headers },
		);
		expect(revoked.data?.success).toBe(true);
		const after = await send(auth, "/get-session", { cookies: target.cookies });
		expect(after.json).toBeNull();
	});

	it("switches and revokes device sessions by id", async () => {
		const { auth, client, cookieSetter, testUser } = await getTestInstance(
			{ session, plugins: [multiSession()] },
			{ clientOptions: { plugins: [multiSessionClient()] } },
		);
		const headers = new Headers();
		await client.signIn.email(testUser, { onSuccess: cookieSetter(headers) });
		await client.signUp.email(
			{ email: "second@test.com", password: "password1234", name: "Second" },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		const listed = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers },
		});
		expect(listed.data).toHaveLength(2);
		const first = listed.data!.find((s) => s.user.email === testUser.email)!;
		expect(first.session).not.toHaveProperty("token");

		// A session of the same user that this device holds no cookie for.
		const elsewhere = await signIn(auth, testUser);
		const foreign = await send(auth, "/get-session", {
			cookies: elsewhere.cookies,
		});
		const denied = await client.multiSession.setActive(
			{ sessionId: foreign.json.session.id },
			{ headers },
		);
		expect(denied.error?.status).toBe(401);
		const deniedRevoke = await client.multiSession.revoke(
			{ sessionId: foreign.json.session.id },
			{ headers },
		);
		expect(deniedRevoke.error?.status).toBe(401);

		const active = await client.multiSession.setActive(
			{ sessionId: first.session.id },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(active.data?.user.email).toBe(testUser.email);
		expect(active.data?.session).not.toHaveProperty("token");

		const revoked = await client.multiSession.revoke(
			{ sessionId: first.session.id },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(revoked.data?.status).toBe(true);
		const current = await client.getSession({ fetchOptions: { headers } });
		expect(current.data?.user.email).toBe("second@test.com");
	});
});
