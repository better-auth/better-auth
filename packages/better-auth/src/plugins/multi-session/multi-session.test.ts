import { describe, expect, it } from "vitest";
import { APIError, createAuthMiddleware } from "../../api";
import { parseSetCookieHeader } from "../../cookies";
import { getTestInstance } from "../../test-utils/test-instance";
import { multiSession } from ".";
import { multiSessionClient } from "./client";

/**
 * @see https://github.com/better-auth/better-auth/issues/11713
 */
describe("multi-session database fallback", () => {
	async function createDeviceSessions() {
		const store = new Map<string, string>();
		const { auth, client, cookieSetter, testUser } = await getTestInstance(
			{
				plugins: [multiSession()],
				session: { storeSessionInDatabase: true },
				secondaryStorage: {
					get: (key) => store.get(key) ?? null,
					set(key, value) {
						store.set(key, value);
					},
					getAndDelete(key) {
						const value = store.get(key) ?? null;
						store.delete(key);
						return value;
					},
					increment(key) {
						const count = Number(store.get(key) ?? 0) + 1;
						store.set(key, String(count));
						return count;
					},
					delete(key) {
						store.delete(key);
					},
				},
			},
			{ clientOptions: { plugins: [multiSessionClient()] } },
		);
		const headers = new Headers();
		const first = await client.signIn.email(testUser, {
			onSuccess: cookieSetter(headers),
		});
		const second = await client.signUp.email(
			{ email: "second@test.com", password: "password", name: "Second user" },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(first.error).toBeNull();
		expect(second.error).toBeNull();
		expect(second.data?.token).toBeTypeOf("string");
		const firstToken = first.data!.token;
		const secondToken = second.data!.token!;
		const before = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers },
		});
		expect(before.data).toHaveLength(2);

		return {
			auth,
			client,
			cookieSetter,
			headers,
			store,
			firstToken,
			secondToken,
		};
	}

	it("lists database-backed device sessions after cache eviction", async () => {
		const { client, headers, store, firstToken, secondToken } =
			await createDeviceSessions();
		store.clear();

		const listed = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers },
		});
		expect(listed.error).toBeNull();
		expect(listed.data?.map(({ session }) => session.token).sort()).toEqual(
			[firstToken, secondToken].sort(),
		);
	});

	it("activates a remaining database session after revoking the active session", async () => {
		const {
			auth,
			client,
			cookieSetter,
			headers,
			store,
			firstToken,
			secondToken,
		} = await createDeviceSessions();
		store.clear();

		const current = await client.getSession({ fetchOptions: { headers } });
		expect(current.data?.session.token).toBe(secondToken);
		const revoked = await client.multiSession.revoke(
			{ sessionToken: secondToken },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(revoked.error).toBeNull();
		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findSession(secondToken)).toBeNull();

		const active = await client.getSession({ fetchOptions: { headers } });
		expect(active.data?.session.token).toBe(firstToken);
	});

	it("selects the first held session after revocation across mixed cache hits", async () => {
		const { client, cookieSetter, headers, store, firstToken } =
			await createDeviceSessions();
		const third = await client.signUp.email(
			{ email: "third@test.com", password: "password", name: "Third user" },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(third.error).toBeNull();
		expect(third.data?.token).toBeTypeOf("string");
		store.delete(firstToken);

		const revoked = await client.multiSession.revoke(
			{ sessionToken: third.data!.token! },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(revoked.error).toBeNull();
		const active = await client.getSession({ fetchOptions: { headers } });
		expect(active.data?.session.token).toBe(firstToken);
	});
});

describe("multi-session", async () => {
	const { client, testUser, cookieSetter } = await getTestInstance(
		{
			plugins: [
				multiSession({
					maximumSessions: 2,
				}),
			],
		},
		{
			clientOptions: {
				plugins: [multiSessionClient()],
			},
		},
	);

	const headers = new Headers();
	const testUser2 = {
		email: "second-email@test.com",
		password: "password",
		name: "Name",
	};

	it("should set multi session when there is set-cookie header", async () => {
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{
				onResponse(context) {
					const setCookieString = context.response.headers.get("set-cookie");
					const setCookies = parseSetCookieHeader(setCookieString || "");
					const sessionToken = setCookies
						.get("better-auth.session_token")
						?.value.split(".")[0];
					const multiSession = setCookies.get(
						`better-auth.session_token_multi-${sessionToken?.toLowerCase()}`,
					)?.value;
					expect(sessionToken).not.toBe(null);
					expect(multiSession).not.toBe(null);
					expect(multiSession).toContain(sessionToken);
					expect(setCookieString).toContain("better-auth.session_token_multi-");
				},
				onSuccess: cookieSetter(headers),
			},
		);
		await client.signUp.email(testUser2, {
			onSuccess: cookieSetter(headers),
		});
	});

	it("should get active session", async () => {
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.user.email).toBe(testUser2.email);
	});

	let sessionToken = "";
	it("should list all device sessions", async () => {
		const res = await client.multiSession.listDeviceSessions({
			fetchOptions: {
				headers,
			},
		});
		if (res.data) {
			sessionToken =
				res.data.find((s) => s.user.email === testUser.email)?.session.token ||
				"";
		}
		expect(res.data).toHaveLength(2);
	});

	it("should set active session when only multi-session cookies are present", async () => {
		const existingCookieHeader = headers.get("cookie") || "";
		const multiOnlyCookieHeader = existingCookieHeader
			.split(";")
			.map((cookie) => cookie.trim())
			.filter(Boolean)
			.filter((cookie) => !cookie.startsWith("better-auth.session_token="))
			.join("; ");

		const multiOnlyHeaders = new Headers();
		multiOnlyHeaders.set("cookie", multiOnlyCookieHeader);

		const res = await client.multiSession.setActive({
			sessionToken,
			fetchOptions: {
				headers: multiOnlyHeaders,
			},
		});
		expect(res.error).toBeNull();
		expect(res.data?.user.email).toBe(testUser.email);
	});

	it("should set active session", async () => {
		const res = await client.multiSession.setActive({
			sessionToken,
			fetchOptions: {
				headers,
			},
		});
		expect(res.data?.user.email).toBe(testUser.email);
	});

	it("should revoke a session and set the next active", async () => {
		const testUser3 = {
			email: "my-email@email.com",
			password: "password",
			name: "Name",
		};
		let token = "";
		await client.signUp.email(testUser3, {
			onSuccess: (ctx) => {
				const header = ctx.response.headers.get("set-cookie");
				expect(header).toContain("better-auth.session_token");
				const cookies = parseSetCookieHeader(header || "");
				token =
					cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
			},
		});
		await client.multiSession.revoke(
			{
				sessionToken: token,
			},
			{
				onSuccess(context) {
					expect(context.response.headers.get("set-cookie")).toContain(
						`better-auth.session_token=`,
					);
				},
				headers,
			},
		);
		const res = await client.multiSession.listDeviceSessions({
			fetchOptions: {
				headers,
			},
		});
		expect(res.data).toHaveLength(2);
	});

	it("should sign-out all sessions", async () => {
		const newHeaders = new Headers();
		await client.signOut({
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(newHeaders),
			},
		});
		const res = await client.multiSession.listDeviceSessions({
			fetchOptions: {
				headers,
			},
		});
		expect(res.data).toHaveLength(0);
		const res2 = await client.multiSession.listDeviceSessions({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(res2.data).toHaveLength(0);
	});

	it("should replace old multi-session cookie when same user signs in again", async () => {
		const sameUserHeaders = new Headers();
		const sameUser = {
			email: "same-user@test.com",
			password: "password",
			name: "Same User",
		};

		let firstSessionToken = "";
		await client.signUp.email(sameUser, {
			onSuccess: cookieSetter(sameUserHeaders),
			onResponse(context) {
				const header = context.response.headers.get("set-cookie");
				const cookies = parseSetCookieHeader(header || "");
				firstSessionToken =
					cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
			},
		});

		const sessionsAfterFirst = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers: sameUserHeaders },
		});
		const firstUserSessions = sessionsAfterFirst.data?.filter(
			(s) => s.user.email === sameUser.email,
		);
		expect(firstUserSessions).toHaveLength(1);

		let secondSessionToken = "";
		await client.signIn.email(
			{
				email: sameUser.email,
				password: sameUser.password,
			},
			{
				onSuccess: cookieSetter(sameUserHeaders),
				onResponse(context) {
					const header = context.response.headers.get("set-cookie");
					const cookies = parseSetCookieHeader(header || "");
					secondSessionToken =
						cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
					// Verify old cookie is being deleted
					const oldCookieName = `better-auth.session_token_multi-${firstSessionToken.toLowerCase()}`;
					const oldCookie = cookies.get(oldCookieName);
					expect(oldCookie?.["max-age"]).toBe(0);
				},
				headers: sameUserHeaders,
			},
		);

		expect(secondSessionToken).not.toBe(firstSessionToken);
		const sessionsAfterSecond = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers: sameUserHeaders },
		});
		const secondUserSessions = sessionsAfterSecond.data?.filter(
			(s) => s.user.email === sameUser.email,
		);
		expect(secondUserSessions).toHaveLength(1);
		expect(secondUserSessions?.[0]?.session.token).toBe(secondSessionToken);
	});

	it("should reject forged multi-session cookies on sign-out", async () => {
		const attackerUser = {
			email: "attacker@test.com",
			password: "password",
			name: "Attacker",
		};
		const victimUser = {
			email: "victim@test.com",
			password: "password",
			name: "Victim",
		};

		const attackerHeaders = new Headers();
		await client.signUp.email(attackerUser, {
			onSuccess: cookieSetter(attackerHeaders),
		});

		const victimHeaders = new Headers();
		let victimSessionToken = "";
		await client.signUp.email(victimUser, {
			onSuccess: cookieSetter(victimHeaders),
			onResponse(context) {
				const header = context.response.headers.get("set-cookie");
				const cookies = parseSetCookieHeader(header || "");
				victimSessionToken =
					cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
			},
		});

		const attackerSession = await client.getSession({
			fetchOptions: { headers: attackerHeaders },
		});
		const victimSession = await client.getSession({
			fetchOptions: { headers: victimHeaders },
		});
		expect(attackerSession.data?.user.email).toBe(attackerUser.email);
		expect(victimSession.data?.user.email).toBe(victimUser.email);

		const forgedCookieName = `better-auth.session_token_multi-${victimSessionToken.toLowerCase()}`;
		const forgedCookieValue = `${victimSessionToken}.fake-signature`;

		const signOutHeaders = new Headers(attackerHeaders);
		signOutHeaders.set(
			"cookie",
			`${attackerHeaders.get("cookie")}; ${forgedCookieName}=${forgedCookieValue}`,
		);

		await client.signOut({
			fetchOptions: {
				headers: signOutHeaders,
			},
		});

		const victimSessionAfter = await client.getSession({
			fetchOptions: { headers: victimHeaders },
		});
		expect(victimSessionAfter.data?.user.email).toBe(victimUser.email);
		expect(victimSessionAfter.data?.session.token).toBe(victimSessionToken);

		const attackerSessionAfter = await client.getSession({
			fetchOptions: { headers: attackerHeaders },
		});
		expect(attackerSessionAfter.data).toBeNull();
	});

	it("binds set-active and revoke to the signed cookie value, not the body token", async () => {
		// A validly-signed multi-session cookie must only act on the session it was
		// signed for. The signature covers the cookie value, not its name, so a
		// request that presents its own valid cookie under another session's cookie
		// name (naming that other token in the body) must not revoke the other
		// session.
		const callerUser = {
			email: "ms-bind-caller@test.com",
			password: "password",
			name: "Caller",
		};
		const otherUser = {
			email: "ms-bind-other@test.com",
			password: "password",
			name: "Other",
		};

		const callerHeaders = new Headers();
		let callerToken = "";
		let callerSignedMultiCookie = "";
		await client.signUp.email(callerUser, {
			onSuccess: cookieSetter(callerHeaders),
			onResponse(context) {
				const cookies = parseSetCookieHeader(
					context.response.headers.get("set-cookie") || "",
				);
				callerToken =
					cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
				callerSignedMultiCookie =
					cookies.get(
						`better-auth.session_token_multi-${callerToken.toLowerCase()}`,
					)?.value || "";
			},
		});

		const otherHeaders = new Headers();
		let otherToken = "";
		await client.signUp.email(otherUser, {
			onSuccess: cookieSetter(otherHeaders),
			onResponse(context) {
				const cookies = parseSetCookieHeader(
					context.response.headers.get("set-cookie") || "",
				);
				otherToken =
					cookies.get("better-auth.session_token")?.value.split(".")[0] || "";
			},
		});
		expect(callerSignedMultiCookie).not.toBe("");
		expect(otherToken).not.toBe("");

		// Place the caller's own validly-signed multi-session cookie under the other
		// session's cookie name and name the other token in the request body.
		const craftedHeaders = new Headers(callerHeaders);
		craftedHeaders.set(
			"cookie",
			`${callerHeaders.get("cookie")}; better-auth.session_token_multi-${otherToken.toLowerCase()}=${callerSignedMultiCookie}`,
		);

		await client.multiSession.revoke(
			{ sessionToken: otherToken },
			{ headers: craftedHeaders },
		);

		const otherAfter = await client.getSession({
			fetchOptions: { headers: otherHeaders },
		});
		expect(otherAfter.data?.session.token).toBe(otherToken);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13263
	 */
	it("preserves saved device sessions and cookies when hooks.before blocks /sign-out with an APIError", async () => {
		const { auth, client, cookieSetter, testUser } = await getTestInstance(
			{
				plugins: [multiSession()],
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						if (ctx.path === "/sign-out") {
							throw new APIError("FORBIDDEN", {
								code: "SIGN_OUT_BLOCKED",
								message: "Sign-out blocked",
							});
						}
					}),
					after: createAuthMiddleware(async (ctx) => {
						if (
							ctx.path === "/sign-out" &&
							ctx.headers?.get("x-wrap-error") === "1"
						) {
							return { blocked: true };
						}
					}),
				},
			},
			{
				clientOptions: {
					plugins: [multiSessionClient()],
				},
			},
		);

		const headers = new Headers();
		const first = await client.signIn.email(testUser, {
			onSuccess: cookieSetter(headers),
		});
		const second = await client.signUp.email(
			{
				email: "ms-blocked-signout@test.com",
				password: "password",
				name: "Second user",
			},
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(first.error).toBeNull();
		expect(second.error).toBeNull();
		const firstToken = first.data!.token;
		const secondToken = second.data!.token!;

		const signOutRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-out", {
				method: "POST",
				headers: { cookie: headers.get("cookie") || "" },
			}),
		);
		expect(signOutRes.status).toBe(403);
		expect(await signOutRes.json()).toMatchObject({
			code: "SIGN_OUT_BLOCKED",
			message: "Sign-out blocked",
		});
		expect(
			signOutRes.headers
				.getSetCookie()
				.filter((cookie) => cookie.includes("_multi-")),
		).toEqual([]);

		const wrappedSignOutRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-out", {
				method: "POST",
				headers: {
					cookie: headers.get("cookie") || "",
					"x-wrap-error": "1",
				},
			}),
		);
		expect(wrappedSignOutRes.status).toBe(403);
		expect(await wrappedSignOutRes.json()).toEqual({ blocked: true });
		expect(
			wrappedSignOutRes.headers
				.getSetCookie()
				.filter((cookie) => cookie.includes("_multi-")),
		).toEqual([]);

		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findSession(firstToken)).not.toBeNull();
		expect(await internalAdapter.findSession(secondToken)).not.toBeNull();

		const remaining = await client.multiSession.listDeviceSessions({
			fetchOptions: { headers },
		});
		expect(remaining.error).toBeNull();
		expect(remaining.data?.map(({ session }) => session.token).sort()).toEqual(
			[firstToken, secondToken].sort(),
		);
	});

	it("still revokes saved device sessions when /sign-out succeeds and an earlier after hook throws an APIError", async () => {
		const { auth, client, cookieSetter, testUser } = await getTestInstance(
			{
				plugins: [multiSession()],
				hooks: {
					after: createAuthMiddleware(async (ctx) => {
						if (ctx.path === "/sign-out") {
							throw new APIError("INTERNAL_SERVER_ERROR", {
								code: "POST_SIGN_OUT_FAILED",
								message: "Post sign-out hook failed",
							});
						}
					}),
				},
			},
			{
				clientOptions: {
					plugins: [multiSessionClient()],
				},
			},
		);

		const headers = new Headers();
		const first = await client.signIn.email(testUser, {
			onSuccess: cookieSetter(headers),
		});
		const second = await client.signUp.email(
			{
				email: "ms-after-error-signout@test.com",
				password: "password",
				name: "Second user",
			},
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(first.error).toBeNull();
		expect(second.error).toBeNull();
		const firstToken = first.data!.token;
		const secondToken = second.data!.token!;

		const signOutRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/sign-out", {
				method: "POST",
				headers: { cookie: headers.get("cookie") || "" },
			}),
		);
		expect(
			signOutRes.headers
				.getSetCookie()
				.filter((cookie) => cookie.includes("_multi-")),
		).toHaveLength(2);

		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findSession(firstToken)).toBeNull();
		expect(await internalAdapter.findSession(secondToken)).toBeNull();
	});
});
