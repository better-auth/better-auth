import { createAuthMiddleware } from "@better-auth/core/api";
import { describe, expect, it } from "vitest";
import { jwt } from "../../plugins/jwt";
import { jwtClient } from "../../plugins/jwt/client";
import { multiSession } from "../../plugins/multi-session";
import { multiSessionClient } from "../../plugins/multi-session/client";
import { oneTimeToken } from "../../plugins/one-time-token";
import { oneTimeTokenClient } from "../../plugins/one-time-token/client";
import { twoFactor } from "../../plugins/two-factor";
import { twoFactorClient } from "../../plugins/two-factor/client";
import { getTestInstance } from "../../test-utils/test-instance";
import { markSessionOutsideStore } from "../state/session-source";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("authoritative session reads on core and plugin routes", () => {
	it("rejects stale cached sessions on GET /token after server-side revocation", async () => {
		const { client, testUser, cookieSetter, db } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [jwt()],
			},
			{
				clientOptions: {
					plugins: [jwtClient()],
				},
			},
		);

		const headers = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		expect(signInRes.data?.user.id).toBeDefined();

		await db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: signInRes.data!.user.id }],
		});

		const tokenRes = await client.token({ fetchOptions: { headers } });
		expect(tokenRes.data).toBeNull();
		expect(tokenRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on GET /one-time-token/generate after server-side revocation", async () => {
		const { client, testUser, cookieSetter, db } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [oneTimeToken()],
			},
			{
				clientOptions: {
					plugins: [oneTimeTokenClient()],
				},
			},
		);

		const headers = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		expect(signInRes.data?.user.id).toBeDefined();

		await db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: signInRes.data!.user.id }],
		});

		const ottRes = await client.oneTimeToken.generate({
			fetchOptions: { headers },
		});
		expect(ottRes.data).toBeNull();
		expect(ottRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on POST /two-factor/get-totp-uri after server-side revocation", async () => {
		const { client, testUser, cookieSetter, db } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [twoFactor()],
			},
			{
				clientOptions: {
					plugins: [twoFactorClient()],
				},
			},
		);

		const headers = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		expect(signInRes.data?.user.id).toBeDefined();

		const enableRes = await client.twoFactor.enable(
			{ password: testUser.password },
			{ headers, onSuccess: cookieSetter(headers) },
		);
		expect(enableRes.error).toBeNull();

		await db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: signInRes.data!.user.id }],
		});

		const totpRes = await client.twoFactor.getTotpUri(
			{ password: testUser.password },
			{ headers },
		);
		expect(totpRes.data).toBeNull();
		expect(totpRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on POST /multi-session/revoke after server-side revocation", async () => {
		const { client, testUser, cookieSetter, db } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [multiSession()],
			},
			{
				clientOptions: {
					plugins: [multiSessionClient()],
				},
			},
		);

		const headers = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		expect(signInRes.data?.user.id).toBeDefined();
		const sessionRes = await client.getSession({
			fetchOptions: { headers },
		});
		const sessionToken = sessionRes.data!.session.token;

		await db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: signInRes.data!.user.id }],
		});

		const revokeRes = await client.multiSession.revoke(
			{ sessionToken },
			{ headers },
		);
		expect(revokeRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on POST /update-user without mutating the user", async () => {
		const { auth, client, testUser, cookieSetter, db } = await getTestInstance({
			session: {
				cookieCache: {
					enabled: true,
				},
			},
		});

		const headers = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		const userId = signInRes.data!.user.id;

		await db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: userId }],
		});

		const updateRes = await client.updateUser(
			{ name: "Mutated By Revoked Session" },
			{ headers },
		);
		expect(updateRes.error?.status).toBe(401);

		const ctx = await auth.$context;
		const storedUser = await ctx.internalAdapter.findUserById(userId);
		expect(storedUser?.name).toBe(testUser.name);
	});

	it("preserves stateless signed-cookie sessions when no server session store exists", async () => {
		const { client, testUser, cookieSetter } = await getTestInstance({
			database: undefined,
			session: {
				cookieCache: {
					enabled: true,
					strategy: "jwe",
				},
			},
		});

		const headers = new Headers();
		await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);

		const updateRes = await client.updateUser(
			{ name: "Stateless Updated" },
			{ headers },
		);
		expect(updateRes.error).toBeNull();
		expect(updateRes.data).toMatchObject({ status: true });
	});

	it("preserves sessions marked outside the store on /token, /one-time-token/generate, and /multi-session/revoke", async () => {
		const syntheticToken = "synthetic-api-key-session-token";
		let syntheticUserId = "";
		let syntheticUserEmail = "";

		const { auth, client, testUser, cookieSetter } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [jwt(), oneTimeToken(), multiSession()],
				hooks: {
					before: createAuthMiddleware(async (ctx) => {
						if (ctx.headers?.get("x-synthetic-auth") !== "1") return;
						const user =
							await ctx.context.internalAdapter.findUserById(syntheticUserId);
						if (!user) return;
						const now = new Date();
						await markSessionOutsideStore(syntheticToken);
						ctx.context.session = {
							session: {
								id: "synthetic-session-id",
								token: syntheticToken,
								userId: user.id,
								expiresAt: new Date(now.getTime() + 60_000),
								createdAt: now,
								updatedAt: now,
							},
							user,
						};
					}),
				},
			},
			{
				clientOptions: {
					plugins: [jwtClient(), oneTimeTokenClient(), multiSessionClient()],
				},
			},
		);

		const signInHeaders = new Headers();
		const signInRes = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(signInHeaders) },
		);
		syntheticUserId = signInRes.data!.user.id;
		syntheticUserEmail = signInRes.data!.user.email;
		expect(syntheticUserEmail).toBe(testUser.email);

		const sessionRes = await client.getSession({
			fetchOptions: { headers: signInHeaders },
		});
		const deviceSessionToken = sessionRes.data!.session.token;

		const syntheticHeaders = new Headers({ "x-synthetic-auth": "1" });
		const tokenRes = await client.token({
			fetchOptions: { headers: syntheticHeaders },
		});
		expect(tokenRes.error).toBeNull();
		expect(tokenRes.data?.token).toBeTruthy();

		const ottRes = await client.oneTimeToken.generate({
			fetchOptions: { headers: syntheticHeaders },
		});
		expect(ottRes.error).toBeNull();
		expect(ottRes.data?.token).toBeTruthy();

		// Carry only the multi-session device cookie + synthetic header (no active
		// main session cookie) to verify /multi-session/revoke keeps working for
		// outside-store sessions.
		const multiCookie = (signInHeaders.get("cookie") ?? "")
			.split(";")
			.map((part) => part.trim())
			.filter((part) => part.includes("_multi-"))
			.join("; ");
		const revokeHeaders = new Headers({
			"x-synthetic-auth": "1",
			cookie: multiCookie,
		});
		const revokeRes = await auth.api.revokeDeviceSession({
			body: { sessionToken: deviceSessionToken },
			headers: revokeHeaders,
		});
		expect(revokeRes).toEqual({ status: true });
	});
});
