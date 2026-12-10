import type { BetterAuthPlugin } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import type { GoogleProfile } from "@better-auth/core/social-providers";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createAuthMiddleware, getSessionFromCtx } from "../../api";
import { createAuthClient } from "../../client";
import { signJWT } from "../../crypto";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { createAccessControl } from "../access";
import { phoneNumber } from "../phone-number";
import { admin } from "./admin";
import { ADMIN_ERROR_CODES, adminClient } from "./client";
import type { UserWithRole } from "./types";

let testIdToken: string;
let handlers: ReturnType<typeof http.post>[];

const server = setupServer();

beforeAll(async () => {
	const data: GoogleProfile = {
		email: "user@email.com",
		email_verified: true,
		name: "First Last",
		picture: "https://lh3.googleusercontent.com/a-/AOh14GjQ4Z7Vw",
		exp: 1234567890,
		sub: "1234567890",
		iat: 1234567890,
		aud: "test",
		azp: "test",
		nbf: 1234567890,
		iss: "test",
		locale: "en",
		jti: "test",
		given_name: "First",
		family_name: "Last",
	};
	testIdToken = await signJWT(data, DEFAULT_SECRET);

	handlers = [
		http.post("https://oauth2.googleapis.com/token", () => {
			return HttpResponse.json({
				access_token: "test",
				refresh_token: "test",
				id_token: testIdToken,
			});
		}),
	];

	server.listen({ onUnhandledRequest: "bypass" });
	server.use(...handlers);
});

afterEach(() => {
	server.resetHandlers();
	server.use(...handlers);
});

afterAll(() => server.close());

describe("Admin plugin", async () => {
	const {
		auth,
		signInWithTestUser,
		signInWithUser,
		cookieSetter,
		customFetchImpl,
	} = await getTestInstance(
		{
			trustedOrigins: ["https://frontend.example.com"],
			plugins: [
				admin({
					bannedUserMessage: async (user) =>
						user.banReason
							? `Banned: ${user.banReason}`
							: "Custom banned user message",
				}),
			],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: {
								...user,
								emailVerified: true,
								...(user.name === "Admin" ? { role: "admin" } : {}),
							},
						}),
					},
				},
			},
		},
		{
			testUser: {
				name: "Admin",
			},
		},
	);
	const client = createAuthClient({
		fetchOptions: {
			customFetchImpl,
		},
		plugins: [adminClient()],
		baseURL: "http://localhost:3000",
	});

	const { headers: adminHeaders } = await signInWithTestUser();

	afterEach(() => {
		vi.useRealTimers();
	});

	let newUser: UserWithRole | undefined;
	const testNonAdminUser = {
		id: "123",
		email: "user@test.com",
		password: "password",
		name: "Test User",
	};
	const { data: testNonAdminUserRes } =
		await client.signUp.email(testNonAdminUser);
	testNonAdminUser.id = testNonAdminUserRes?.user.id || "";
	const { headers: userHeaders } = await signInWithUser(
		testNonAdminUser.email,
		testNonAdminUser.password,
	);

	it("should allow admin to get user", async () => {
		const res = await client.admin.getUser(
			{
				query: {
					id: testNonAdminUser.id,
				},
			},
			{
				headers: adminHeaders,
			},
		);

		expect(res.data?.email).toBe(testNonAdminUser.email);
	});

	it("should not allow non-admin to get user", async () => {
		const res = await client.admin.getUser(
			{
				query: {
					id: testNonAdminUser.id,
				},
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_GET_USER");
	});

	it("should allow admin to create users", async () => {
		const res = await client.admin.createUser(
			{
				name: "Test User",
				email: "user@email.com",
				password: "test",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		newUser = res.data?.user;
		expect(newUser?.role).toBe("user");
	});

	it("should allow admin to create users without password", async () => {
		const res = await client.admin.createUser(
			{
				name: "Passwordless User",
				email: "passwordless@email.com",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.email).toBe("passwordless@email.com");
		expect(res.data?.user?.name).toBe("Passwordless User");
		expect(res.data?.user?.role).toBe("user");

		// User should not be able to sign in with password since no credential account exists
		const signInRes = await client.signIn.email({
			email: "passwordless@email.com",
			password: "anypassword",
		});
		expect(signInRes.error).toBeDefined();

		// Clean up
		await client.admin.removeUser(
			{
				userId: res.data?.user?.id || "",
			},
			{
				headers: adminHeaders,
			},
		);
	});

	it("should allow admin to create user with multiple roles", async () => {
		const res = await client.admin.createUser(
			{
				name: "Test User mr",
				email: "testmr@test.com",
				password: "test",
				role: ["user", "admin"],
			},
			{
				headers: adminHeaders,
			},
		);
		const result = await client.admin.listUsers({
			query: {
				filterField: "role",
				filterOperator: "contains",
				filterValue: "admin",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(result.data?.users.length).toBe(2);
		expect(res.data?.user.role).toBe("user,admin");
		await client.admin.removeUser(
			{
				userId: res.data?.user.id || "",
			},
			{
				headers: adminHeaders,
			},
		);
	});

	it("should not allow non-admin to create users", async () => {
		const res = await client.admin.createUser(
			{
				name: "Test User",
				email: "test2@test.com",
				password: "test",
				role: "user",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});
	it("should allow admin to list users", async () => {
		const res = await client.admin.listUsers({
			query: {
				limit: 2,
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.users.length).toBe(2);
	});

	it("should list users with search query", async () => {
		const res = await client.admin.listUsers({
			query: {
				filterField: "role",
				filterOperator: "eq",
				filterValue: "admin",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.total).toBe(1);
	});

	it("should not allow non-admin to list users", async () => {
		const res = await client.admin.listUsers({
			query: {
				limit: 2,
			},
			fetchOptions: {
				headers: userHeaders,
			},
		});
		expect(res.error?.status).toBe(403);
	});

	it("should allow admin to count users", async () => {
		const res = await client.admin.listUsers({
			query: {
				limit: 2,
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.users.length).toBe(2);
		expect(res.data?.total).toBe(3);
	});

	it("should allow to sort users by name", async () => {
		const res = await client.admin.listUsers({
			query: {
				sortBy: "name",
				sortDirection: "desc",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});

		expect(res.data?.users[0]!.name).toBe("Test User");

		const res2 = await client.admin.listUsers({
			query: {
				sortBy: "name",
				sortDirection: "asc",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res2.data?.users[0]!.name).toBe("Admin");
	});

	it("should allow offset and limit", async () => {
		const res = await client.admin.listUsers({
			query: {
				limit: 1,
				offset: 1,
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.users.length).toBe(1);
		expect(res.data?.users[0]!.name).toBe("Test User");
	});

	it("should allow to search users by name", async () => {
		const res = await client.admin.listUsers({
			query: {
				searchValue: "Admin",
				searchField: "name",
				searchOperator: "contains",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.users.length).toBe(1);
	});

	it("should allow to filter users by role", async () => {
		await client.admin.listUsers({
			query: {
				filterValue: "admin",
				filterField: "role",
				filterOperator: "eq",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/7837
	 */
	it("should apply filter when filterValue is defined", async () => {
		// Create a dedicated user for this test to avoid invalidating shared sessions
		const { data: tempUser } = await client.signUp.email({
			email: "falsy-filter-test@test.com",
			password: "password",
			name: "Falsy Filter Test",
		});
		const tempUserId = tempUser!.user.id;

		const allUsers = await auth.api.listUsers({
			headers: adminHeaders,
			query: {},
		});
		const totalBefore = allUsers.total;
		expect(totalBefore).toBeGreaterThanOrEqual(2);

		// Ban the temp user so the dataset has both banned=true and banned=false
		await auth.api.banUser({
			headers: adminHeaders,
			body: { userId: tempUserId },
		});

		// Filter by banned = false should exclude the banned user
		const res = await auth.api.listUsers({
			headers: adminHeaders,
			query: {
				filterField: "banned",
				filterOperator: "eq",
				filterValue: false,
			},
		});

		expect(res.users.length).toBe(totalBefore - 1);
		expect(res.users.every((u) => u.banned === false)).toBe(true);
		expect(res.users.every((u) => u.id !== tempUserId)).toBe(true);

		// Cleanup: unban the user
		await auth.api.unbanUser({
			headers: adminHeaders,
			body: { userId: tempUserId },
		});
	});

	it("should filter users by id with ne operator", async () => {
		const allUsers = await client.admin.listUsers({
			query: {},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const firstUserId = allUsers.data?.users[0]!.id;

		const res = await client.admin.listUsers({
			query: {
				filterValue: firstUserId,
				filterField: "id",
				filterOperator: "ne",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});

		expect(res.data?.users.length).toBe(allUsers.data!.total - 1);
		expect(res.data?.users.every((u) => u.id !== firstUserId)).toBe(true);
	});

	it("should filter users by _id with ne operator", async () => {
		const allUsers = await client.admin.listUsers({
			query: {},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const firstUserId = allUsers.data?.users[0]!.id;

		const res = await client.admin.listUsers({
			query: {
				filterValue: firstUserId,
				filterField: "_id",
				filterOperator: "ne",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});

		expect(res.data?.users.length).toBe(allUsers.data!.total - 1);
		expect(res.data?.users.every((u) => u.id !== firstUserId)).toBe(true);
	});

	it("should allow to combine search and filter", async () => {
		const res = await client.admin.listUsers({
			query: {
				filterValue: "admin",
				filterField: "role",
				filterOperator: "eq",
				searchValue: "test",
				searchField: "email",
				searchOperator: "contains",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(res.data?.users.length).toBe(1);
		expect(res.data?.users[0]!.email).toBe("test@test.com");
	});

	it("should allow to set user role", async () => {
		const res = await client.admin.setRole(
			{
				userId: newUser?.id || "",
				role: "admin",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.role).toBe("admin");
	});

	it("should allow to set multiple user roles", async () => {
		const createdUser = await client.admin.createUser(
			{
				name: "Test User mr",
				email: "testmr@test.com",
				password: "test",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(createdUser.data?.user.role).toBe("user");
		const res = await client.admin.setRole(
			{
				userId: createdUser.data?.user.id || "",
				role: ["user", "admin"],
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.role).toBe("user,admin");
		await client.admin.removeUser(
			{
				userId: createdUser.data?.user.id || "",
			},
			{
				headers: adminHeaders,
			},
		);
	});

	it("should not allow non-admin to set user role", async () => {
		const res = await client.admin.setRole(
			{
				userId: newUser?.id || "",
				role: "admin",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	it("should allow to ban user", async () => {
		const res = await client.admin.banUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.banned).toBe(true);
	});

	it("should not allow non-admin to ban user", async () => {
		const res = await client.admin.banUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	it("should allow to ban user with reason and expiration", async () => {
		const res = await client.admin.banUser(
			{
				userId: newUser?.id || "",
				banReason: "Test reason",
				banExpiresIn: 60 * 60 * 24,
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.banned).toBe(true);
		expect(res.data?.user?.banReason).toBe("Test reason");
		expect(res.data?.user?.banExpires).toBeDefined();
	});

	it("should not allow banned user to sign in", async () => {
		const res = await client.signIn.email({
			email: newUser?.email || "",
			password: "test",
		});
		expect(res.error?.code).toBe("BANNED_USER");
		expect(res.error?.status).toBe(403);
	});

	it("should not allow banned user to sign in with social provider", async () => {
		const headers = new Headers();
		const res = await client.signIn.social(
			{
				provider: "google",
			},
			{
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		);
		const state = new URL(res.url!).searchParams.get("state");
		let errorLocation: string | null = null;
		await client.$fetch("/callback/google", {
			query: {
				state,
				code: "test",
			},
			headers,
			method: "GET",
			onError(context) {
				expect(context.response.status).toBe(302);
				const location = context.response.headers.get("location");
				errorLocation = location;
			},
		});
		expect(errorLocation).toBeDefined();
		expect(errorLocation).toContain("error=BANNED_USER");
	});

	it("should redirect banned social sign-in to a cross-origin errorCallbackURL", async () => {
		const errorCallbackURL = "https://frontend.example.com/auth-error";
		const headers = new Headers();
		const res = await client.signIn.social(
			{
				provider: "google",
				errorCallbackURL,
			},
			{
				throw: true,
				onSuccess: cookieSetter(headers),
			},
		);
		const state = new URL(res.url!).searchParams.get("state");
		let errorLocation: string | null = null;
		await client.$fetch("/callback/google", {
			query: {
				state,
				code: "test",
			},
			headers,
			method: "GET",
			onError(context) {
				expect(context.response.status).toBe(302);
				errorLocation = context.response.headers.get("location");
			},
		});
		expect(errorLocation).toBeTruthy();
		const url = new URL(errorLocation!);
		expect(url.origin).toBe("https://frontend.example.com");
		expect(`${url.origin}${url.pathname}`).toBe(errorCallbackURL);
		expect(url.searchParams.get("error")).toBe("BANNED_USER");
		expect(url.searchParams.get("error_description")).toBe(
			"Banned: Test reason",
		);
	});

	it("should resolve async banned user message", async () => {
		const res = await client.signIn.email({
			email: newUser?.email || "",
			password: "test",
		});
		expect(res.error?.message).toBe("Banned: Test reason");
	});

	it("should allow banned user to sign in if ban expired", async () => {
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(60 * 60 * 24 * 1000);
		const res = await client.signIn.email({
			email: newUser?.email || "",
			password: "test",
		});
		expect(res.data?.user).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10820
	 */
	it("should clear the expired expiration when banning again without a duration", async () => {
		const created = await client.admin.createUser(
			{
				name: "Reban User",
				email: "reban@email.com",
				password: "test",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		const userId = created.data?.user.id || "";
		await client.admin.banUser(
			{
				userId,
				banExpiresIn: 60 * 60,
			},
			{
				headers: adminHeaders,
			},
		);
		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(60 * 60 * 2 * 1000);
		const res = await client.admin.banUser(
			{
				userId,
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.user?.banned).toBe(true);
		expect(res.data?.user?.banExpires).toBeNull();
		const signIn = await client.signIn.email({
			email: "reban@email.com",
			password: "test",
		});
		expect(signIn.error?.status).toBe(403);
	});

	it("should not create a session for a banned user outside an endpoint context", async () => {
		const created = await client.admin.createUser(
			{
				name: "Out Of Context User",
				email: "out-of-context@email.com",
				password: "test",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		const userId = created.data?.user.id || "";
		await client.admin.banUser(
			{
				userId,
			},
			{
				headers: adminHeaders,
			},
		);
		const ctx = await auth.$context;
		await expect(
			ctx.internalAdapter.createSession(userId),
		).rejects.toMatchObject({
			body: {
				code: "BANNED_USER",
			},
		});
	});

	it("should allow to unban user", async () => {
		const res = await client.admin.unbanUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: adminHeaders,
			},
		);

		expect(res.data?.user?.banned).toBe(false);
		expect(res.data?.user?.banExpires).toBeNull();
		expect(res.data?.user?.banReason).toBeNull();
	});

	it("should not allow non-admin to unban user", async () => {
		const res = await client.admin.unbanUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	it("should allow admin to list user sessions", async () => {
		const res = await client.admin.listUserSessions(
			{
				userId: newUser?.id || "",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.sessions.length).toBe(1);
	});

	it("should return 404 from unbanUser when the target user does not exist", async () => {
		const res = await client.admin.unbanUser(
			{
				userId: "nonexistent-user-id",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(404);
		expect(res.error?.code).toBe("USER_NOT_FOUND");
	});

	it("should return 404 from banUser when the target user does not exist", async () => {
		const res = await client.admin.banUser(
			{
				userId: "nonexistent-user-id",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(404);
		expect(res.error?.code).toBe("USER_NOT_FOUND");
	});

	it("should return 404 from setRole when the target user does not exist", async () => {
		const res = await client.admin.setRole(
			{
				userId: "nonexistent-user-id",
				role: "admin",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(404);
		expect(res.error?.code).toBe("USER_NOT_FOUND");
	});

	it("should return 404 from admin.updateUser when the target user does not exist", async () => {
		const res = await client.admin.updateUser(
			{
				userId: "nonexistent-user-id",
				data: {
					name: "John Doe",
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(404);
		expect(res.error?.code).toBe("USER_NOT_FOUND");
	});

	it("should not allow non-admin to list user sessions", async () => {
		const res = await client.admin.listUserSessions(
			{
				userId: newUser?.id || "",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	const data = {
		email: "impersonate@mail.com",
		password: "password",
		name: "Impersonate User",
	};

	const impersonateHeaders = new Headers();
	it("should allow admins to impersonate user", async () => {
		const userToImpersonate = await client.signUp.email(data);
		const session = await client.getSession({
			fetchOptions: {
				headers: new Headers({
					Authorization: `Bearer ${userToImpersonate.data?.token}`,
				}),
			},
		});
		const res = await client.admin.impersonateUser(
			{
				userId: session.data?.user.id || "",
			},
			{
				headers: adminHeaders,
				onSuccess: (ctx) => {
					cookieSetter(impersonateHeaders)(ctx);
				},
			},
		);
		expect(res.data?.session).toBeDefined();
		expect(res.data?.user?.id).toBe(session.data?.user.id);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9401
	 */
	it("should revalidate useSession after admin impersonation", async () => {
		vi.stubGlobal("window", {});
		const { headers } = await signInWithTestUser();
		const browserHeaders = new Headers(headers);
		const browserClient = createAuthClient({
			baseURL: "http://localhost:3000",
			plugins: [adminClient()],
			fetchOptions: {
				customFetchImpl: async (url, init) => {
					const requestHeaders = new Headers(browserHeaders);
					const nextHeaders = init?.headers;
					if (nextHeaders instanceof Headers) {
						for (const [key, value] of nextHeaders.entries()) {
							requestHeaders.set(key, value);
						}
					} else if (nextHeaders && typeof nextHeaders === "object") {
						for (const [key, value] of Object.entries(nextHeaders)) {
							if (typeof value === "string") {
								requestHeaders.set(key, value);
							}
						}
					}
					return customFetchImpl(url, {
						...init,
						headers: requestHeaders,
					});
				},
			},
		});
		type SessionState = ReturnType<typeof browserClient.useSession.get>;
		type SessionData = NonNullable<SessionState["data"]>;
		const waitForSessionData = async (
			matches: (session: SessionData) => boolean,
			triggerRead = false,
		) => {
			return new Promise<SessionData>((resolve, reject) => {
				let unsubscribe = () => {};
				const timeoutId = setTimeout(() => {
					unsubscribe();
					reject(new Error("Timed out waiting for session data"));
				}, 1500);

				unsubscribe = browserClient.useSession.subscribe((state) => {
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

				if (triggerRead) {
					browserClient.useSession.get();
				}
			});
		};
		const targetUser = await client.signUp.email({
			email: "impersonate-reactive@mail.com",
			password: "password",
			name: "Impersonate Reactive User",
		});

		try {
			const freshAdminSession = await browserClient.getSession();
			const reactiveAdminSession = await waitForSessionData(
				(session) => session.user.id === freshAdminSession.data?.user.id,
				true,
			);

			expect(reactiveAdminSession.user.id).toBe(
				freshAdminSession.data?.user.id,
			);

			await browserClient.admin.impersonateUser(
				{
					userId: targetUser.data?.user.id || "",
				},
				{
					onSuccess: (ctx) => {
						cookieSetter(browserHeaders)(ctx);
					},
				},
			);

			const freshImpersonatedSession = await browserClient.getSession();
			expect(freshImpersonatedSession.data?.user.id).toBe(
				targetUser.data?.user.id,
			);

			const reactiveImpersonatedSession = await waitForSessionData(
				(session) => session.user.id === targetUser.data?.user.id,
			);

			expect(reactiveImpersonatedSession.user.id).toBe(
				targetUser.data?.user.id,
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("should not allow non-admin to impersonate user", async () => {
		const res = await client.admin.impersonateUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	it("should not allow to impersonate admins without impersonate-admins permission", async () => {
		const userToImpersonate = await client.signUp.email({
			email: "impersonate-admin@mail.com",
			password: "password",
			name: "Impersonate Admin User",
		});
		const userId = userToImpersonate.data?.user.id || "";
		await client.admin.setRole({
			userId,
			role: "admin",
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const res = await client.admin.impersonateUser(
			{
				userId,
			},
			{ headers: adminHeaders },
		);

		expect(res.error?.status).toBe(403);
	});

	it("should allow impersonating admins with impersonate-admins permission", async () => {
		const ac = createAccessControl({
			user: [
				"create",
				"list",
				"set-role",
				"ban",
				"impersonate",
				"impersonate-admins",
				"delete",
				"set-password",
				"get",
				"update",
			],
			session: ["list", "revoke", "delete"],
		} as const);

		const superAdminRole = ac.newRole({
			user: [
				"create",
				"list",
				"set-role",
				"ban",
				"impersonate",
				"impersonate-admins",
				"delete",
				"set-password",
				"get",
				"update",
			],
			session: ["list", "revoke", "delete"],
		});
		const regularAdminRole = ac.newRole({
			user: [
				"create",
				"list",
				"set-role",
				"ban",
				"impersonate",
				"delete",
				"set-password",
				"get",
				"update",
			],
			session: ["list", "revoke", "delete"],
		});
		const userRole = ac.newRole({
			user: [],
			session: [],
		});

		const {
			signInWithTestUser: signInSuperAdmin,
			signInWithUser: signInAsUser,
			customFetchImpl: fetchImpl,
		} = await getTestInstance(
			{
				plugins: [
					admin({
						ac,
						roles: {
							"super-admin": superAdminRole,
							admin: regularAdminRole,
							user: userRole,
						},
					}),
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								if (user.name === "Super Admin") {
									return { data: { ...user, role: "super-admin" } };
								}
							},
						},
					},
				},
			},
			{ testUser: { name: "Super Admin" } },
		);
		const c = createAuthClient({
			fetchOptions: { customFetchImpl: fetchImpl },
			plugins: [
				adminClient({
					ac,
					roles: {
						"super-admin": superAdminRole,
						admin: regularAdminRole,
						user: userRole,
					},
				}),
			],
			baseURL: "http://localhost:3000",
		});
		const { headers: superAdminHeaders } = await signInSuperAdmin();

		const { data: targetAdmin } = await c.signUp.email({
			email: "target-admin-perm@test.com",
			password: "password",
			name: "Target Admin Perm",
		});
		await c.admin.setRole(
			{ userId: targetAdmin!.user.id, role: "admin" },
			{ headers: superAdminHeaders },
		);

		// super-admin has impersonate-admins permission, should succeed
		const res = await c.admin.impersonateUser(
			{ userId: targetAdmin!.user.id },
			{ headers: superAdminHeaders },
		);
		expect(res.data?.session).toBeDefined();
		expect(res.data?.user?.id).toBe(targetAdmin!.user.id);

		// regular admin does NOT have impersonate-admins permission, should fail
		const { data: regularAdmin } = await c.signUp.email({
			email: "regular-admin-perm@test.com",
			password: "password",
			name: "Regular Admin Perm",
		});
		await c.admin.setRole(
			{ userId: regularAdmin!.user.id, role: "admin" },
			{ headers: superAdminHeaders },
		);
		const { headers: regularAdminHeaders } = await signInAsUser(
			"regular-admin-perm@test.com",
			"password",
		);
		const res2 = await c.admin.impersonateUser(
			{ userId: targetAdmin!.user.id },
			{ headers: regularAdminHeaders },
		);
		expect(res2.error?.status).toBe(403);
	});

	it("should allow impersonating admins with legacy allowImpersonatingAdmins option", async () => {
		const { signInWithTestUser: signInAdmin, customFetchImpl: fetchImpl } =
			await getTestInstance(
				{
					plugins: [
						admin({
							allowImpersonatingAdmins: true,
						}),
					],
					databaseHooks: {
						user: {
							create: {
								before: async (user) => {
									if (user.name === "Admin") {
										return { data: { ...user, role: "admin" } };
									}
								},
							},
						},
					},
				},
				{ testUser: { name: "Admin" } },
			);
		const c = createAuthClient({
			fetchOptions: { customFetchImpl: fetchImpl },
			plugins: [adminClient()],
			baseURL: "http://localhost:3000",
		});
		const { headers: aHeaders } = await signInAdmin();

		const { data: targetAdmin } = await c.signUp.email({
			email: "target-admin-legacy@test.com",
			password: "password",
			name: "Target Admin Legacy",
		});
		await c.admin.setRole(
			{ userId: targetAdmin!.user.id, role: "admin" },
			{ headers: aHeaders },
		);

		const res = await c.admin.impersonateUser(
			{ userId: targetAdmin!.user.id },
			{ headers: aHeaders },
		);
		expect(res.data?.session).toBeDefined();
		expect(res.data?.user?.id).toBe(targetAdmin!.user.id);
	});

	it("should filter impersonated sessions", async () => {
		const { headers } = await signInWithUser(data.email, data.password);
		const res = await client.listSessions({
			fetchOptions: {
				headers,
			},
		});
		expect(res.data?.length).toBe(2);
	});

	it("should allow admin to stop impersonating", async () => {
		const res = await client.admin.stopImpersonating(
			{},
			{
				headers: impersonateHeaders,
				onSuccess: (ctx) => {
					cookieSetter(impersonateHeaders)(ctx);
				},
			},
		);
		expect(res.data?.session).toBeDefined();

		const afterStopImpersonationRes = await client.admin.listUsers({
			fetchOptions: {
				headers: impersonateHeaders,
			},
			query: {
				filterField: "role",
				filterOperator: "eq",
				filterValue: "admin",
			},
		});
		expect(afterStopImpersonationRes.data?.users.length).toBeGreaterThan(1);
	});

	it("should allow admin to revoke user session", async () => {
		const {
			res: { user },
		} = await signInWithUser(data.email, data.password);
		const sessions = await client.admin.listUserSessions(
			{
				userId: user.id,
			},
			{
				headers: adminHeaders,
			},
		);
		expect(sessions.data?.sessions.length).toBe(3);
		const res = await client.admin.revokeUserSession(
			{ sessionToken: sessions.data?.sessions[0]!.token || "" },
			{ headers: adminHeaders },
		);
		expect(res.data?.success).toBe(true);
		const sessions2 = await client.admin.listUserSessions(
			{ userId: user?.id || "" },
			{ headers: adminHeaders },
		);
		expect(sessions2.data?.sessions.length).toBe(2);
	});

	it("should not allow non-admin to revoke user sessions", async () => {
		const res = await client.admin.revokeUserSessions(
			{ userId: newUser?.id || "" },
			{ headers: userHeaders },
		);
		expect(res.error?.status).toBe(403);
	});

	it("should allow admin to revoke user sessions", async () => {
		const res = await client.admin.revokeUserSessions(
			{ userId: newUser?.id || "" },
			{ headers: adminHeaders },
		);
		expect(res.data?.success).toBe(true);
		const sessions2 = await client.admin.listUserSessions(
			{ userId: newUser?.id || "" },
			{ headers: adminHeaders },
		);
		expect(sessions2.data?.sessions.length).toBe(0);
	});

	it("should list with me", async () => {
		const response = await client.admin.listUsers({
			query: {
				sortBy: "createdAt",
				sortDirection: "desc",
				filterField: "role",
				filterOperator: "ne",
				filterValue: "user",
			},
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		expect(response.data?.users.length).toBeGreaterThanOrEqual(2);
		const roles = response.data?.users.map((d) => d.role);
		expect(roles).not.toContain("user");
	});

	it("should allow admin to set user password", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: newUser?.id || "",
				newPassword: "newPassword",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.status).toBe(true);
		const res2 = await client.signIn.email({
			email: newUser?.email || "",
			password: "newPassword",
		});
		expect(res2.data?.user).toBeDefined();
	});
	it("should not allow admin to set user password with empty userId", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: "",
				newPassword: "newPassword",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
	});

	it("should not allow admin to set user password with empty new password", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: newUser?.id || "",
				newPassword: "",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
	});

	it("should not allow admin to set user password with a short new password", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: newUser!.id,
				newPassword: "1234567",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("PASSWORD_TOO_SHORT");
		expect(res.error?.message).toBe("Password too short");
	});

	it("should not allow admin to set user password with a long new password", async () => {
		const longNewPassword = Array(129).fill("a").join("");
		const res = await client.admin.setUserPassword(
			{
				userId: newUser!.id,
				newPassword: longNewPassword,
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("PASSWORD_TOO_LONG");
		expect(res.error?.message).toBe("Password too long");
	});

	it("should not allow non-admin to set user password", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: newUser?.id || "",
				newPassword: "newPassword",
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/3553
	 */
	it("should create a credential account when setting password for a user without one", async () => {
		const created = await client.admin.createUser(
			{
				name: "No Credential User",
				email: "no-credential@email.com",
				role: "user",
			},
			{
				headers: adminHeaders,
			},
		);
		const userId = created.data?.user?.id || "";
		expect(userId).not.toBe("");

		const preSignIn = await client.signIn.email({
			email: "no-credential@email.com",
			password: "newPassword",
		});
		expect(preSignIn.error).toBeDefined();

		const setRes = await client.admin.setUserPassword(
			{
				userId,
				newPassword: "newPassword",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(setRes.data?.status).toBe(true);

		const postSignIn = await client.signIn.email({
			email: "no-credential@email.com",
			password: "newPassword",
		});
		expect(postSignIn.error).toBeNull();
		expect(postSignIn.data?.user.id).toBe(userId);
		await expect(
			(await auth.$context).internalAdapter.findCredentialAccount(userId),
		).resolves.toMatchObject({
			userId,
			providerId: "credential",
			accountId: userId,
		});

		await client.admin.removeUser({ userId }, { headers: adminHeaders });
	});

	it("should return USER_NOT_FOUND when setting password for a non-existent user", async () => {
		const res = await client.admin.setUserPassword(
			{
				userId: "non-existent-user-id",
				newPassword: "newPassword",
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(404);
		expect(res.error?.code).toBe("USER_NOT_FOUND");
	});

	it("should allow admin to delete user", async () => {
		const res = await client.admin.removeUser(
			{
				userId: newUser?.id || "",
			},
			{
				headers: adminHeaders,
			},
		);

		expect(res.data?.success).toBe(true);
	});

	it("should not allow non-admin to delete user", async () => {
		const res = await client.admin.removeUser(
			{ userId: newUser?.id || "" },
			{ headers: userHeaders },
		);
		expect(res.error?.status).toBe(403);
	});

	it("should allow creating users from server", async () => {
		const res = await auth.api.createUser({
			body: {
				email: "test2@test.com",
				password: "password",
				name: "Test User",
			},
		});
		expect(res.user).toMatchObject({
			email: "test2@test.com",
			name: "Test User",
			role: "user",
		});
	});

	it("should allow admin to update user", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					name: "Updated Name",
					customField: "custom value",
					role: ["member", "user"],
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.name).toBe("Updated Name");
		expect(res.data?.role).toBe("member,user");
	});

	it("should not allow non-admin to update user", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					name: "Unauthorized Update",
				},
			},
			{
				headers: userHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_UPDATE_USERS");
	});

	it("should not allow updating password through update-user", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					password: "new-password",
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("PASSWORD_CANNOT_BE_UPDATED_VIA_UPDATE_USER");
	});

	it("should not allow updating the user id through update-user", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					id: "new-user-id",
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("USER_ID_CANNOT_BE_UPDATED");

		const ctx = await auth.$context;
		const user = await ctx.internalAdapter.findUserById(testNonAdminUser.id);
		expect(user?.id).toBe(testNonAdminUser.id);
	});

	it("should revoke sessions when banning a user via update-user", async () => {
		const targetHeaders = new Headers();
		const { data: target } = await client.signUp.email(
			{
				email: "ban-via-update@test.com",
				password: "password",
				name: "Ban Via Update",
			},
			{
				onSuccess: cookieSetter(targetHeaders),
			},
		);
		const targetId = target?.user.id || "";

		const res = await client.admin.updateUser(
			{
				userId: targetId,
				data: {
					banned: true,
					banReason: "Violation",
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.banned).toBe(true);

		const sessions = await client.admin.listUserSessions(
			{
				userId: targetId,
			},
			{
				headers: adminHeaders,
			},
		);
		expect(sessions.data?.sessions.length).toBe(0);
	});

	it("should not allow admins to ban themselves via update-user", async () => {
		const { data: session } = await client.getSession({
			fetchOptions: {
				headers: adminHeaders,
			},
		});
		const res = await client.admin.updateUser(
			{
				userId: session?.user.id || "",
				data: {
					banned: true,
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("YOU_CANNOT_BAN_YOURSELF");
	});

	it("should reject email updates that collide with another user", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					email: "ban-via-update@test.com",
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
	});

	it("should allow admin to update user email and normalize it", async () => {
		const res = await client.admin.updateUser(
			{
				userId: testNonAdminUser.id,
				data: {
					email: "Updated-Email@Test.com",
					emailVerified: false,
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.email).toBe("updated-email@test.com");
		expect(res.data?.emailVerified).toBe(false);
	});
});

describe("access control", async () => {
	const ac = createAccessControl({
		user: [
			"create",
			"read",
			"update",
			"delete",
			"list",
			"bulk-delete",
			"set-role",
		],
		order: ["create", "read", "update", "delete", "update-many"],
	});

	const adminAc = ac.newRole({
		user: ["create", "read", "update", "delete", "list", "set-role"],
		order: ["create", "read", "update", "delete"],
	});
	const userAc = ac.newRole({
		user: ["read"],
		order: ["read"],
	});
	const supportAc = ac.newRole({
		user: ["update"],
		order: ["update"],
	});
	const creatorAc = ac.newRole({
		user: ["create"],
		order: [],
	});

	const { signInWithTestUser, cookieSetter, auth, customFetchImpl } =
		await getTestInstance(
			{
				plugins: [
					admin({
						ac,
						roles: {
							admin: adminAc,
							user: userAc,
							support: supportAc,
							creator: creatorAc,
						},
					}),
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								if (user.name === "Admin") {
									return {
										data: {
											...user,
											role: "admin",
										},
									};
								}
								if (user.name === "Support") {
									return {
										data: {
											...user,
											role: "support",
										},
									};
								}
								if (user.name === "Creator") {
									return {
										data: {
											...user,
											role: "creator",
										},
									};
								}
							},
						},
					},
				},
			},
			{
				testUser: {
					name: "Admin",
				},
			},
		);

	const client = createAuthClient({
		plugins: [
			adminClient({
				ac,
				roles: {
					admin: adminAc,
					user: userAc,
					support: supportAc,
					creator: creatorAc,
				},
			}),
		],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	const { headers, user } = await signInWithTestUser();

	it("should not allow role updates via update-user without user:set-role", async () => {
		const supportHeaders = new Headers();
		const { data: supportSignUp } = await client.signUp.email(
			{
				email: "support@test.com",
				password: "password",
				name: "Support",
			},
			{
				onSuccess: cookieSetter(supportHeaders),
			},
		);
		const supportUserId = supportSignUp?.user.id || "";

		// Non-sensitive updates should still be allowed with `user:update`
		const ok = await client.admin.updateUser(
			{
				userId: supportUserId,
				data: {
					name: "Support Updated",
				},
			},
			{
				headers: supportHeaders,
			},
		);
		expect(ok.data?.name).toBe("Support Updated");

		// But attempting to update `role` must be rejected without `user:set-role`.
		const res = await client.admin.updateUser(
			{
				userId: supportUserId,
				data: {
					role: "admin",
				},
			},
			{
				headers: supportHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
	});

	it("should reject non-existent roles via update-user", async () => {
		const { data: targetUserRes } = await client.signUp.email(
			{
				email: "role-target@test.com",
				password: "password",
				name: "Role Target",
			},
			{
				onSuccess: cookieSetter(new Headers()),
			},
		);
		const targetUserId = targetUserRes?.user.id || "";

		const res = await client.admin.updateUser(
			{
				userId: targetUserId,
				data: {
					role: "non-existent-role",
				},
			},
			{
				headers,
			},
		);
		expect(res.error?.status).toBe(400);
	});

	it("should allow role updates via update-user for valid roles with user:set-role", async () => {
		const { data: targetUserRes } = await client.signUp.email(
			{
				email: "role-valid-target@test.com",
				password: "password",
				name: "Role Valid Target",
			},
			{
				onSuccess: cookieSetter(new Headers()),
			},
		);
		const targetUserId = targetUserRes?.user.id || "";

		const res = await client.admin.updateUser(
			{
				userId: targetUserId,
				data: {
					role: "support",
				},
			},
			{
				headers,
			},
		);
		expect(res.error).toBeNull();
		expect(res.data?.role).toBe("support");
	});

	it("should require user:set-role to assign roles via create-user", async () => {
		const creatorHeaders = new Headers();
		await client.signUp.email(
			{
				email: "creator@test.com",
				password: "password",
				name: "Creator",
			},
			{
				onSuccess: cookieSetter(creatorHeaders),
			},
		);

		// `user:create` alone is enough when no role is requested
		const ok = await client.admin.createUser(
			{
				name: "Created User",
				email: "created-by-creator@test.com",
				password: "password",
			},
			{
				headers: creatorHeaders,
			},
		);
		expect(ok.data?.user.role).toBe("user");

		// but requesting a role requires `user:set-role`
		const res = await client.admin.createUser(
			{
				name: "Role Requested User",
				email: "role-requested@test.com",
				password: "password",
				role: "admin",
			},
			{
				headers: creatorHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE");

		// `data.role` must go through the same check
		const res2 = await client.admin.createUser(
			{
				name: "Role Requested User",
				email: "role-requested2@test.com",
				password: "password",
				data: {
					role: "admin",
				},
			},
			{
				headers: creatorHeaders,
			},
		);
		expect(res2.error?.status).toBe(403);
		expect(res2.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE");
	});

	it("should reject non-existent roles via create-user", async () => {
		const res = await client.admin.createUser(
			{
				name: "Bad Role User",
				email: "bad-role@test.com",
				password: "password",
				data: {
					role: "non-existent-role",
				},
			},
			{
				headers,
			},
		);
		expect(res.error?.status).toBe(400);
	});

	it("should apply a validated data.role for callers with user:set-role", async () => {
		const res = await client.admin.createUser(
			{
				name: "Data Role User",
				email: "data-role@test.com",
				password: "password",
				data: {
					role: "support",
				},
			},
			{
				headers,
			},
		);
		expect(res.data?.user.role).toBe("support");
	});

	it("should require user:ban to update ban fields via update-user", async () => {
		const supportHeaders = new Headers();
		const { data: supportSignUp } = await client.signUp.email(
			{
				email: "support-ban@test.com",
				password: "password",
				name: "Support",
			},
			{
				onSuccess: cookieSetter(supportHeaders),
			},
		);
		const targetUserId = supportSignUp?.user.id || "";

		const res = await client.admin.updateUser(
			{
				userId: targetUserId,
				data: {
					banned: true,
					banReason: "self-served ban",
				},
			},
			{
				headers: supportHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_BAN_USERS");
	});

	it("should require user:set-email to update email fields via update-user", async () => {
		const supportHeaders = new Headers();
		const { data: supportSignUp } = await client.signUp.email(
			{
				email: "support-email@test.com",
				password: "password",
				name: "Support",
			},
			{
				onSuccess: cookieSetter(supportHeaders),
			},
		);
		const targetUserId = supportSignUp?.user.id || "";

		const res = await client.admin.updateUser(
			{
				userId: targetUserId,
				data: {
					email: "new-address@example.com",
					emailVerified: true,
				},
			},
			{
				headers: supportHeaders,
			},
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL");
	});

	it.for([{ phoneNumber: "+15550000001" }, { phoneNumberVerified: true }])(
		"should require user:set-phone to update %o via update-user",
		async (data) => {
			const supportHeaders = new Headers();
			await client.signUp.email(
				{
					email: `support-phone-${Object.keys(data)[0]}@test.com`,
					password: "password",
					name: "Support",
				},
				{
					onSuccess: cookieSetter(supportHeaders),
				},
			);
			const { user: adminUser } = await signInWithTestUser();

			const res = await client.admin.updateUser(
				{
					userId: adminUser.id,
					data,
				},
				{
					headers: supportHeaders,
				},
			);
			expect(res.error?.status).toBe(403);
			expect(res.error?.code).toBe(
				"YOU_ARE_NOT_ALLOWED_TO_SET_USERS_PHONE_NUMBER",
			);
		},
	);

	it("should validate on the client", async () => {
		const canCreateOrder = client.admin.checkRolePermission({
			role: "admin",
			permissions: {
				order: ["create"],
			},
		});
		expect(canCreateOrder).toBe(true);

		// To be removed when `permission` will be removed entirely
		const canCreateOrderLegacy = client.admin.checkRolePermission({
			role: "admin",
			permissions: {
				order: ["create"],
				user: ["read"],
			},
		});
		expect(canCreateOrderLegacy).toBe(true);

		const canCreateOrderAndReadUser = client.admin.checkRolePermission({
			role: "admin",
			permissions: {
				order: ["create"],
				user: ["read"],
			},
		});
		expect(canCreateOrderAndReadUser).toBe(true);

		const canCreateUser = client.admin.checkRolePermission({
			role: "user",
			permissions: {
				user: ["create"],
			},
		});
		expect(canCreateUser).toBe(false);

		const canCreateOrderAndCreateUser = client.admin.checkRolePermission({
			role: "user",
			permissions: {
				order: ["create"],
				user: ["create"],
			},
		});
		expect(canCreateOrderAndCreateUser).toBe(false);
	});

	it("should validate using userId", async () => {
		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: user.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canCreateUserAndCreateOrder = await auth.api.userHasPermission({
			body: {
				userId: user.id,
				permissions: {
					user: ["create"],
					order: ["create"],
				},
			},
		});
		expect(canCreateUserAndCreateOrder.success).toBe(true);

		const canUpdateManyOrder = await auth.api.userHasPermission({
			body: {
				userId: user.id,
				permissions: {
					order: ["update-many"],
				},
			},
		});
		expect(canUpdateManyOrder.success).toBe(false);

		const canUpdateManyOrderAndBulkDeleteUser =
			await auth.api.userHasPermission({
				body: {
					userId: user.id,
					permissions: {
						user: ["bulk-delete"],
						order: ["update-many"],
					},
				},
			});
		expect(canUpdateManyOrderAndBulkDeleteUser.success).toBe(false);
	});

	it("should validate using role", async () => {
		const canCreateUser = await auth.api.userHasPermission({
			body: {
				role: "admin",
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canCreateUserAndCreateOrder = await auth.api.userHasPermission({
			body: {
				role: "admin",
				permissions: {
					user: ["create"],
					order: ["create"],
				},
			},
		});
		expect(canCreateUserAndCreateOrder.success).toBe(true);

		const canUpdateOrder = await auth.api.userHasPermission({
			body: {
				role: "user",
				permissions: {
					order: ["update"],
				},
			},
		});
		expect(canUpdateOrder.success).toBe(false);

		const canUpdateOrderAndUpdateUser = await auth.api.userHasPermission({
			body: {
				role: "user",
				permissions: {
					order: ["update"],
					user: ["update"],
				},
			},
		});
		expect(canUpdateOrderAndUpdateUser.success).toBe(false);
	});

	it("should prioritize role over userId when both are provided", async () => {
		const testUser = await client.signUp.email({
			email: "rolepriority@test.com",
			password: "password",
			name: "Role Priority Test User",
		});
		const userId = testUser.data?.user.id;

		const checkWithAdminRole = await auth.api.userHasPermission({
			body: {
				userId: userId, // non-admin user ID
				role: "admin", // admin role
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(checkWithAdminRole.success).toBe(true);

		const checkWithUserRole = await auth.api.userHasPermission({
			body: {
				userId: userId, // non-admin user ID
				role: "user", // user role
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(checkWithUserRole.success).toBe(false);
	});

	it("should check permissions correctly for banned user with role provided", async () => {
		const bannedUser = await client.signUp.email({
			email: "bannedwithRole@test.com",
			password: "password",
			name: "Banned Role Test User",
		});
		const bannedUserId = bannedUser.data?.user.id;

		await client.admin.banUser(
			{
				userId: bannedUserId || "",
				banReason: "Testing role priority",
			},
			{
				headers: headers,
			},
		);

		const checkWithRole = await auth.api.userHasPermission({
			body: {
				userId: bannedUserId, // banned user ID
				role: "admin", // admin role
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(checkWithRole.success).toBe(true);

		const checkWithoutRole = await auth.api.userHasPermission({
			body: {
				userId: bannedUserId, // banned user ID only
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(checkWithoutRole.success).toBe(false); // User doesn't have admin permissions

		await client.admin.unbanUser(
			{
				userId: bannedUserId || "",
			},
			{
				headers: headers,
			},
		);
	});

	it("shouldn't allow to list users", async () => {
		const { headers } = await signInWithTestUser();
		const adminRes = await client.admin.listUsers({
			query: {
				limit: 10,
			},
			fetchOptions: {
				headers,
			},
		});
		// The exact count may vary based on users created in previous tests
		const adminCount = adminRes.data?.users.length || 0;
		expect(adminCount).toBeGreaterThan(0); // Should have at least the admin user

		const userHeaders = new Headers();
		await client.signUp.email(
			{
				email: "test2@test.com",
				password: "password",
				name: "Test User",
			},
			{
				onSuccess: cookieSetter(userHeaders),
			},
		);
		const userRes = await client.admin.listUsers({
			query: {
				limit: 2,
			},
			fetchOptions: {
				headers: userHeaders,
			},
		});
		expect(userRes.error?.status).toBe(403);
	});

	it("should not allow to set multiple non existent user role", async () => {
		const createdUser = await client.admin.createUser(
			{
				name: "Test User mr",
				email: "testmr@test.com",
				password: "test",
				role: ["user"],
			},
			{
				headers: headers,
			},
		);
		expect(createdUser.data?.user.role).toBe("user");
		const res = await client.admin.setRole(
			{
				userId: createdUser.data?.user.id || "",
				role: ["user", "non-user"] as any[],
			},
			{ headers: headers },
		);
		expect(res.error).toBeDefined();
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe(
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE.code,
		);
		await client.admin.removeUser(
			{ userId: createdUser.data?.user.id || "" },
			{ headers: headers },
		);
	});

	it("should not allow to set non existent user role", async () => {
		const createdUser = await client.admin.createUser(
			{
				name: "Test User mr",
				email: "testmr@test.com",
				password: "test",
				role: "user",
			},
			{
				headers: headers,
			},
		);
		expect(createdUser.data?.user.role).toBe("user");
		const res = await client.admin.setRole(
			{
				userId: createdUser.data?.user.id || "",
				role: "non-user" as any,
			},
			{ headers: headers },
		);
		expect(res.error).toBeDefined();
		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe(
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE.code,
		);
		await client.admin.removeUser(
			{ userId: createdUser.data?.user.id || "" },
			{ headers: headers },
		);
	});

	it("should throw error when assigning non-existent admin roles", async () => {
		expect(() =>
			admin({
				adminRoles: ["non-existent-role"],
			}),
		).toThrowError(BetterAuthError);
	});

	it("should properly type custom roles in createUser", async () => {
		const createdUser = await client.admin.createUser(
			{
				name: "Test User with Support Role",
				email: "support-role@test.com",
				password: "test",
				role: "support", // This should be accepted as "support" is a custom role
			},
			{
				headers: headers,
			},
		);
		expect(createdUser.data?.user.role).toBe("support");
		await client.admin.removeUser(
			{ userId: createdUser.data?.user.id || "" },
			{ headers: headers },
		);
	});
});

describe("edge cases: userId validation", async () => {
	const { signInWithTestUser, customFetchImpl, auth } = await getTestInstance(
		{
			advanced: {
				database: {
					generateId: "serial",
				},
			},
			plugins: [
				admin({
					bannedUserMessage: "Custom banned user message",
				}),
			],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: {
								...user,
								emailVerified: true,
								...(user.name === "Admin" ? { role: "admin" } : {}),
							},
						}),
					},
				},
			},
		},
		{
			testUser: {
				name: "Admin",
			},
		},
	);
	const client = createAuthClient({
		fetchOptions: {
			customFetchImpl,
		},
		plugins: [adminClient()],
		baseURL: "http://localhost:3000",
	});

	const { headers: adminHeaders } = await signInWithTestUser();

	it("should allow admin to check permissions with useNumberId", async () => {
		const res = await client.admin.hasPermission(
			{
				role: "admin",
				permissions: {
					user: ["create"],
				},
			},
			{
				headers: adminHeaders,
			},
		);
		expect(res.data?.success).toBe(true);
	});

	it("should return correct error when userId is missing and not call DB with undefined", async () => {
		await expect(
			auth.api.userHasPermission({
				body: {
					permissions: {
						user: ["list"],
					},
				},
			}),
		).rejects.toThrow("user id or role is required");
	});

	it("should return user not found when userId is empty string", async () => {
		await expect(
			auth.api.userHasPermission({
				body: {
					userId: "",
					permissions: {
						user: ["list"],
					},
				},
			}),
		).rejects.toThrow("user id or role is required");
	});

	it("should not crash if userId is 'NaN'", async () => {
		await expect(
			auth.api.userHasPermission({
				body: {
					userId: "NaN",
					permissions: {
						user: ["list"],
					},
				},
			}),
		).rejects.toThrow("user not found");
	});
});

describe("Admin plugin id-token sign-in", async () => {
	const googleKeyPair = await generateKeyPair("RS256");
	const googleJwk = await exportJWK(googleKeyPair.publicKey);
	const googleKid = "test-admin-google-kid";
	googleJwk.kid = googleKid;
	googleJwk.alg = "RS256";
	googleJwk.use = "sig";

	const clientId = "admin-idtoken-client.googleusercontent.com";

	const signIdToken = (email: string) =>
		new SignJWT({
			email,
			email_verified: true,
			name: "Banned ID Token User",
			sub: "banned-google-sub",
		})
			.setProtectedHeader({ alg: "RS256", kid: googleKid })
			.setIssuedAt()
			.setIssuer("https://accounts.google.com")
			.setAudience(clientId)
			.setExpirationTime("1h")
			.sign(googleKeyPair.privateKey);

	beforeAll(() => {
		server.use(
			http.get("https://www.googleapis.com/oauth2/v3/certs", () =>
				HttpResponse.json({ keys: [googleJwk] }),
			),
		);
	});

	it("should return BANNED_USER 403 JSON for id-token sign-in by banned user", async () => {
		const { client } = await getTestInstance(
			{
				plugins: [admin({ bannedUserMessage: "Custom banned user message" })],
				socialProviders: {
					google: { clientId, clientSecret: "test-secret" },
				},
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: { ...user, emailVerified: true, banned: true },
							}),
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const idToken = await signIdToken("banned-idtoken@test.com");
		const res = await client.signIn.social({
			provider: "google",
			idToken: { token: idToken },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("BANNED_USER");
		expect(res.error?.message).toBe("Custom banned user message");
	});
});

// Admin-created users flow through the createUser seam, so the provisioning
// gate applies to them without the admin plugin calling it directly.
describe("admin createUser validateUserInfo provisioning gate", async () => {
	const { signInWithTestUser, customFetchImpl } = await getTestInstance(
		{
			user: {
				validateUserInfo({ user, source }) {
					if (source.method !== "admin") {
						return;
					}
					expect(source.action).toBe("create-user");
					if ((user.email as string).endsWith("@blocked.com")) {
						return {
							error: "admin_create_blocked",
							errorDescription: "This email domain is not allowed",
						};
					}
				},
			},
			plugins: [admin()],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: {
								...user,
								...(user.name === "Admin" ? { role: "admin" } : {}),
							},
						}),
					},
				},
			},
		},
		{
			testUser: {
				name: "Admin",
			},
		},
	);
	const client = createAuthClient({
		fetchOptions: {
			customFetchImpl,
		},
		plugins: [adminClient()],
		baseURL: "http://localhost:3000",
	});
	const { headers: adminHeaders } = await signInWithTestUser();

	it("rejects an admin-created user when validateUserInfo returns error", async () => {
		const res = await client.admin.createUser(
			{
				name: "Blocked User",
				email: "new@blocked.com",
				password: "password",
				role: "user",
			},
			{ headers: adminHeaders },
		);
		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("admin_create_blocked");
	});

	it("allows an admin-created user that passes validation", async () => {
		const res = await client.admin.createUser(
			{
				name: "Allowed User",
				email: "ok@allowed.com",
				password: "password",
				role: "user",
			},
			{ headers: adminHeaders },
		);
		expect(res.data?.user.email).toBe("ok@allowed.com");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/10187
 */
describe("admin authorization is revocation-aware with cookie cache", async () => {
	const preloadCachedSessionPlugin = {
		id: "preload-cached-session",
		hooks: {
			before: [
				{
					matcher(ctx) {
						return ctx.path?.startsWith("/admin/") === true;
					},
					handler: createAuthMiddleware(async (ctx) => {
						await getSessionFromCtx(ctx);
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;

	const { signInWithTestUser, customFetchImpl, cookieSetter } =
		await getTestInstance(
			{
				plugins: [preloadCachedSessionPlugin, admin()],
				session: {
					cookieCache: {
						enabled: true,
						maxAge: 300,
					},
				},
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: {
									...user,
									emailVerified: true,
									...(user.name === "Admin" ? { role: "admin" } : {}),
								},
							}),
						},
					},
				},
			},
			{
				testUser: {
					name: "Admin",
				},
			},
		);
	const client = createAuthClient({
		fetchOptions: {
			customFetchImpl,
		},
		plugins: [adminClient()],
		baseURL: "http://localhost:3000",
	});

	const { headers: rootHeaders } = await signInWithTestUser();

	// Captures the full cookie set, including the `session_data` cookie cache
	// snapshot, unlike `signInWithUser` which only keeps `session_token`.
	async function signInCapturingCache(email: string, password: string) {
		const headers = new Headers();
		await client.signIn.email(
			{ email, password },
			{ onSuccess: cookieSetter(headers) },
		);
		return headers;
	}

	it("should reject privileged calls from a demoted admin holding a cached admin snapshot", async () => {
		const attacker = {
			name: "Admin",
			email: "attacker-demote@test.com",
			password: "password",
		};
		const victim = {
			name: "Victim",
			email: "victim-demote@test.com",
			password: "password",
		};
		const { data: attackerData } = await client.signUp.email(attacker);
		const { data: victimData } = await client.signUp.email(victim);
		const attackerId = attackerData?.user.id!;
		const victimId = victimData?.user.id!;

		const attackerHeaders = await signInCapturingCache(
			attacker.email,
			attacker.password,
		);

		// Root demotes the attacker to a regular user in the DB.
		const demote = await client.admin.setRole(
			{ userId: attackerId, role: "user" },
			{ headers: rootHeaders },
		);
		expect(demote.data?.user.role).toBe("user");

		// Control proof: the default (cached) session still reports admin,
		// confirming the cookie cache snapshot is stale and exercised here.
		const cachedSession = await client.getSession({
			fetchOptions: { headers: attackerHeaders },
		});
		expect((cachedSession.data?.user as UserWithRole)?.role).toBe("admin");

		// Self re-escalation must be rejected: authorization reads live role.
		const reEscalate = await client.admin.setRole(
			{ userId: attackerId, role: "admin" },
			{ headers: attackerHeaders },
		);
		expect(reEscalate.error?.status).toBe(403);

		const permissionCheck = await client.admin.hasPermission(
			{ permissions: { user: ["set-role"] } },
			{ headers: attackerHeaders },
		);
		expect(permissionCheck.data?.success).toBe(false);

		// Impersonation must be rejected too.
		const impersonate = await client.admin.impersonateUser(
			{ userId: victimId },
			{ headers: attackerHeaders },
		);
		expect(impersonate.error?.status).toBe(403);

		// And the DB role must remain `user` (re-escalation did not persist).
		const liveSession = await client.getSession({
			query: { disableCookieCache: true },
			fetchOptions: { headers: attackerHeaders },
		});
		expect((liveSession.data?.user as UserWithRole)?.role).toBe("user");
	});

	it("should reject a banned admin within the cookie-cache window", async () => {
		const attacker = {
			name: "Admin",
			email: "attacker-ban@test.com",
			password: "password",
		};
		const { data: attackerData } = await client.signUp.email(attacker);
		const attackerId = attackerData?.user.id!;

		const attackerHeaders = await signInCapturingCache(
			attacker.email,
			attacker.password,
		);

		// Root bans the attacker, which deletes their DB session rows.
		const ban = await client.admin.banUser(
			{ userId: attackerId },
			{ headers: rootHeaders },
		);
		expect(ban.data?.user.banned).toBe(true);

		// The cached `session_data` cookie is still present, but the live DB
		// lookup finds no session, so admin routes reject immediately.
		const listUsers = await client.admin.listUsers({
			query: { limit: 10 },
			fetchOptions: { headers: attackerHeaders },
		});
		expect(listUsers.error?.status).toBe(401);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11323
 */
describe("admin create-user password length", async () => {
	const hash = vi.fn(async (password: string) => `hashed:${password}`);
	const verify = vi.fn(
		async ({ hash, password }: { hash: string; password: string }) =>
			hash === `hashed:${password}`,
	);
	const { auth } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
			password: { hash, verify },
		},
		plugins: [admin()],
	});

	it("should reject a password longer than maxPasswordLength before hashing", async () => {
		hash.mockClear();

		await expect(
			auth.api.createUser({
				body: {
					email: "long-password@test.com",
					password: "x".repeat(129),
					name: "Long Password",
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11706
 */
describe("admin create-user failures", async () => {
	const { auth } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
			password: {
				hash: async (password) => {
					if (password === "rejected-password") {
						throw new Error("rejected by hasher");
					}
					return `hashed:${password}`;
				},
				verify: async ({ hash, password }) => hash === `hashed:${password}`,
			},
		},
		databaseHooks: {
			account: {
				create: {
					before: async (account) => {
						if (account.password === "hashed:rejected-account") {
							throw new Error("rejected by account hook");
						}
					},
				},
			},
		},
		plugins: [admin()],
	});

	it("should not leave a user behind when hashing the password fails", async () => {
		const body = {
			email: "hash-first@test.com",
			name: "Hash First",
		};

		await expect(
			auth.api.createUser({
				body: {
					...body,
					password: "rejected-password",
				},
			}),
		).rejects.toThrow("rejected by hasher");

		await expect(
			auth.api.createUser({
				body: {
					...body,
					password: "accepted-password",
				},
			}),
		).resolves.toMatchObject({
			user: {
				email: body.email,
			},
		});
	});

	it("should not leave a user behind when creating the credential account fails", async () => {
		const body = {
			email: "link-fails@test.com",
			name: "Link Fails",
		};

		await expect(
			auth.api.createUser({
				body: {
					...body,
					password: "rejected-account",
				},
			}),
		).rejects.toThrow("rejected by account hook");

		await expect(
			auth.api.createUser({
				body: {
					...body,
					password: "accepted-password",
				},
			}),
		).resolves.toMatchObject({
			user: {
				email: body.email,
			},
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12301
 */
describe("admin revoke-user-session when the session is not deleted", () => {
	async function revokeAnotherUsersSession(vetoDeletion: boolean) {
		const { auth, db, signInWithTestUser } = await getTestInstance({
			plugins: [admin()],
			databaseHooks: vetoDeletion
				? { session: { delete: { before: async () => false } } }
				: {},
		});
		const { user, headers } = await signInWithTestUser();
		await db.update({
			model: "user",
			where: [{ field: "id", value: user.id }],
			update: { role: "admin" },
		});
		const target = await auth.api.signUpEmail({
			body: {
				email: "revoke-target@test.com",
				password: "password1234",
				name: "Revoke Target",
			},
		});
		expect(target.token).toEqual(expect.any(String));

		const response = await auth.api.revokeUserSession({
			body: { sessionToken: target.token! },
			headers,
		});
		const { internalAdapter } = await auth.$context;
		const remaining = await internalAdapter.findSession(target.token!);
		return { response, remaining };
	}

	it("does not report success when a delete.before hook vetoes the deletion", async () => {
		const { response, remaining } = await revokeAnotherUsersSession(true);

		expect(remaining).not.toBeNull();
		expect(response.success).not.toBe(true);
	});

	it("reports success and ends the session when the deletion succeeds", async () => {
		const { response, remaining } = await revokeAnotherUsersSession(false);

		expect(response).toMatchObject({ success: true });
		expect(remaining).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11667
 */
describe("admin remove-user when a user delete.before hook vetoes it", () => {
	it("fails and keeps the user and their sessions", async () => {
		const { auth, db, signInWithTestUser } = await getTestInstance({
			plugins: [admin()],
			databaseHooks: { user: { delete: { before: async () => false } } },
		});
		const { user, headers } = await signInWithTestUser();
		await db.update({
			model: "user",
			where: [{ field: "id", value: user.id }],
			update: { role: "admin" },
		});
		const target = await auth.api.signUpEmail({
			body: {
				email: "remove-target@test.com",
				password: "password1234",
				name: "Remove Target",
			},
		});

		const error = await auth.api
			.removeUser({ body: { userId: target.user.id }, headers })
			.catch((error: unknown) => error);

		expect(error).toMatchObject({ body: { code: "FAILED_TO_DELETE_USER" } });
		const { internalAdapter } = await auth.$context;
		expect(await internalAdapter.findUserById(target.user.id)).not.toBeNull();
		expect(await internalAdapter.findSession(target.token!)).not.toBeNull();
	});
});

describe("admin update-user phone number with default roles", async () => {
	const { auth, signInWithTestUser } = await getTestInstance(
		{
			plugins: [
				admin(),
				phoneNumber({
					async sendOTP() {},
				}),
			],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => {
							if (user.name !== "Admin") return;
							return {
								data: {
									...user,
									role: "admin",
								},
							};
						},
					},
				},
			},
		},
		{
			testUser: {
				name: "Admin",
			},
		},
	);

	it("lets the default admin role change another user's phone number", async () => {
		const { headers } = await signInWithTestUser();
		const target = await auth.api.signUpEmail({
			body: {
				email: "phone-target@test.com",
				password: "password",
				name: "Target",
			},
		});

		const updated = await auth.api.adminUpdateUser({
			body: {
				userId: target.user.id,
				data: {
					phoneNumber: "+15550000003",
				},
			},
			headers,
		});

		expect(updated).toMatchObject({ phoneNumber: "+15550000003" });
	});
});

describe("adminRoles canonicalization and impersonation role trimming", () => {
	it("canonicalizes mixed-case and comma-spaced adminRoles at init and enforces them in impersonateUser", async () => {
		const ac = createAccessControl({
			user: ["impersonate", "set-role"],
		} as const);
		const adminRole = ac.newRole({
			user: ["impersonate", "set-role"],
		});
		const superAdminRole = ac.newRole({
			user: ["impersonate", "set-role"],
		});
		const userRole = ac.newRole({
			user: [],
		});

		const { client, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					admin({
						ac,
						roles: {
							admin: adminRole,
							superAdmin: superAdminRole,
							user: userRole,
						},
						adminRoles: "ADMIN, superadmin",
					}),
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								if (user.name === "Caller Admin") {
									return { data: { ...user, role: "admin" } };
								}
							},
						},
					},
				},
			},
			{
				testUser: { name: "Caller Admin" },
				clientOptions: {
					plugins: [
						adminClient({
							ac,
							roles: {
								admin: adminRole,
								superAdmin: superAdminRole,
								user: userRole,
							},
						}),
					],
				},
			},
		);

		const { headers } = await signInWithTestUser();

		const targetAdmin = await client.signUp.email({
			email: "canonical-admin-target@test.com",
			password: "password",
			name: "Target Admin",
		});
		await client.admin.setRole(
			{ userId: targetAdmin.data!.user.id, role: "admin" },
			{ headers },
		);

		const targetSuperAdmin = await client.signUp.email({
			email: "canonical-superadmin-target@test.com",
			password: "password",
			name: "Target SuperAdmin",
		});
		await client.admin.setRole(
			{ userId: targetSuperAdmin.data!.user.id, role: "superAdmin" },
			{ headers },
		);

		const resAdmin = await client.admin.impersonateUser(
			{ userId: targetAdmin.data!.user.id },
			{ headers },
		);
		expect(resAdmin.error?.status).toBe(403);
		expect(resAdmin.error?.code).toBe("YOU_CANNOT_IMPERSONATE_ADMINS");

		const resSuperAdmin = await client.admin.impersonateUser(
			{ userId: targetSuperAdmin.data!.user.id },
			{ headers },
		);
		expect(resSuperAdmin.error?.status).toBe(403);
		expect(resSuperAdmin.error?.code).toBe("YOU_CANNOT_IMPERSONATE_ADMINS");
	});

	it("canonicalizes mixed-case array adminRoles and trims padded target roles in impersonateUser", async () => {
		const { auth, client, signInWithTestUser, signInWithUser } =
			await getTestInstance(
				{
					plugins: [
						admin({
							adminRoles: [" Admin "],
						}),
					],
					databaseHooks: {
						user: {
							create: {
								before: async (user) => {
									if (user.name === "Caller Admin") {
										return { data: { ...user, role: "admin" } };
									}
								},
							},
						},
					},
				},
				{
					testUser: { name: "Caller Admin" },
					clientOptions: {
						plugins: [adminClient()],
					},
				},
			);

		const { headers } = await signInWithTestUser();
		const target = await client.signUp.email({
			email: "padded-admin-target@test.com",
			password: "password",
			name: "Padded Admin",
		});
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(target.data!.user.id, {
			role: " admin ",
		});

		const impersonateRes = await client.admin.impersonateUser(
			{ userId: target.data!.user.id },
			{ headers },
		);
		expect(impersonateRes.error?.status).toBe(403);
		expect(impersonateRes.error?.code).toBe("YOU_CANNOT_IMPERSONATE_ADMINS");

		// Padded stored roles must still not grant permissions via hasPermission
		const { headers: paddedHeaders } = await signInWithUser(
			"padded-admin-target@test.com",
			"password",
		);
		const permRes = await client.admin.hasPermission(
			{
				permissions: {
					user: ["list"],
				},
			},
			{ headers: paddedHeaders },
		);
		expect(permRes.data?.success).toBe(false);
	});
});

describe("admin listUsers returned:false field guards and impersonateUser session output", async () => {
	it("rejects filtering or sorting by returned:false user fields (canonical and fieldName aliases) while allowing visible fields and internal queries", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				user: {
					additionalFields: {
						secretCode: {
							type: "string",
							required: false,
							returned: false,
							fieldName: "secret_code_col",
						},
						publicTag: {
							type: "string",
							required: false,
							fieldName: "public_tag_col",
						},
					},
				},
				session: {
					additionalFields: {
						internalSessionNote: {
							type: "string",
							required: false,
							returned: false,
							defaultValue: "internal-only-note",
						},
					},
				},
				plugins: [
					admin({
						adminRoles: ["admin"],
					}),
					{
						id: "test-hidden-user-field",
						schema: {
							user: {
								fields: {
									pluginSecret: {
										type: "string",
										required: false,
										returned: false,
										fieldName: "plugin_secret_col",
									},
								},
							},
						},
					},
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								if (user.email === "test@test.com") {
									return { data: { ...user, role: "admin" } };
								}
							},
						},
					},
				},
			},
			{
				clientOptions: {
					plugins: [adminClient()],
				},
			},
		);

		const { headers: adminHeaders } = await signInWithTestUser();
		const target = await client.signUp.email({
			email: "hidden-target@test.com",
			password: "password123",
			name: "Hidden Target",
		});
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "user",
			where: [{ field: "id", value: target.data!.user.id }],
			update: {
				secretCode: "top-secret-42",
				publicTag: "visible-tag-42",
				pluginSecret: "plugin-secret-99",
			},
		});

		for (const blockedField of [
			"secretCode",
			"secret_code_col",
			"pluginSecret",
			"plugin_secret_col",
		]) {
			const filterWithVal = await client.admin.listUsers({
				query: {
					filterField: blockedField,
					filterOperator: "eq",
					filterValue: "top-secret-42",
				},
				fetchOptions: { headers: adminHeaders },
			});
			expect(filterWithVal.error).toMatchObject({
				status: 400,
				code: "FIELD_NOT_ALLOWED",
			});

			const filterOnly = await client.admin.listUsers({
				query: {
					filterField: blockedField,
				},
				fetchOptions: { headers: adminHeaders },
			});
			expect(filterOnly.error).toMatchObject({
				status: 400,
				code: "FIELD_NOT_ALLOWED",
			});

			const sortRes = await client.admin.listUsers({
				query: {
					sortBy: blockedField,
					sortDirection: "asc",
				},
				fetchOptions: { headers: adminHeaders },
			});
			expect(sortRes.error).toMatchObject({
				status: 400,
				code: "FIELD_NOT_ALLOWED",
			});

			const searchRes = await client.admin.listUsers({
				query: {
					searchField: blockedField as any,
					searchValue: "top",
				},
				fetchOptions: { headers: adminHeaders },
			});
			expect(searchRes.error?.status).toBe(400);
		}

		// Visible field works via both canonical key and custom fieldName alias
		for (const visibleField of ["publicTag", "public_tag_col"]) {
			const okRes = await client.admin.listUsers({
				query: {
					filterField: visibleField,
					filterOperator: "eq",
					filterValue: "visible-tag-42",
					sortBy: visibleField,
				},
				fetchOptions: { headers: adminHeaders },
			});
			expect(okRes.error).toBeNull();
			expect(okRes.data?.total).toBe(1);
			expect(okRes.data?.users[0]?.id).toBe(target.data!.user.id);
			expect("secretCode" in (okRes.data?.users[0] ?? {})).toBe(false);
			expect("pluginSecret" in (okRes.data?.users[0] ?? {})).toBe(false);
		}

		// Unknown field keeps existing empty-list compatibility
		const unknownRes = await client.admin.listUsers({
			query: {
				filterField: "nonExistentField",
				filterValue: "anything",
			},
			fetchOptions: { headers: adminHeaders },
		});
		expect(unknownRes.error).toBeNull();
		expect(unknownRes.data).toEqual({ users: [], total: 0 });

		// Internal adapter queries on returned:false fields still work unaffected
		const internalRows = await ctx.adapter.findMany<{ id: string }>({
			model: "user",
			where: [{ field: "secretCode", value: "top-secret-42" }],
		});
		expect(internalRows.map((u) => u.id)).toEqual([target.data!.user.id]);

		// impersonateUser omits returned:false fields from the returned session
		const impersonated = await client.admin.impersonateUser(
			{ userId: target.data!.user.id },
			{ headers: adminHeaders },
		);
		expect(impersonated.error).toBeNull();
		expect(impersonated.data?.session).toBeDefined();
		expect("internalSessionNote" in (impersonated.data?.session ?? {})).toBe(
			false,
		);
	});
});

describe("adminRoles option", async (it) => {
	const ac = createAccessControl({
		user: ["create", "read", "update", "delete"],
		order: ["create", "read", "update", "delete"],
	});

	const superAdminAc = ac.newRole({
		user: ["read"],
		order: ["read"],
	});
	const moderatorAc = ac.newRole({
		user: ["read", "update"],
		order: ["read"],
	});
	const userAc = ac.newRole({
		user: ["read"],
		order: ["read"],
	});

	const { signInWithTestUser, signInWithUser, auth, customFetchImpl } =
		await getTestInstance(
			{
				plugins: [
					admin({
						ac,
						roles: {
							superadmin: superAdminAc,
							moderator: moderatorAc,
							user: userAc,
						},
						adminRoles: ["superadmin", "moderator"],
					}),
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => {
								if (user.name === "Super Admin") {
									return {
										data: {
											...user,
											role: "superadmin",
										},
									};
								}
								if (user.name === "Moderator") {
									return {
										data: {
											...user,
											role: "moderator",
										},
									};
								}
							},
						},
					},
				},
			},
			{
				testUser: {
					name: "Super Admin",
				},
			},
		);

	const client = createAuthClient({
		plugins: [
			adminClient({
				ac,
				roles: {
					superadmin: superAdminAc,
					moderator: moderatorAc,
					user: userAc,
				},
			}),
		],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	const { headers: superAdminHeaders, user: superAdminUser } =
		await signInWithTestUser();

	it("should grant all permissions to superadmin role", async () => {
		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: superAdminUser.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: superAdminUser.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(true);

		const canUpdateOrder = await auth.api.userHasPermission({
			body: {
				userId: superAdminUser.id,
				permissions: {
					order: ["update"],
				},
			},
		});
		expect(canUpdateOrder.success).toBe(true);
	});

	it("should grant all permissions to moderator role", async () => {
		const moderatorUser = await client.signUp.email({
			email: "moderator@test.com",
			password: "password",
			name: "Moderator",
		});
		const { headers: moderatorHeaders } = await signInWithUser(
			"moderator@test.com",
			"password",
		);

		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: moderatorUser.data?.user.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: moderatorUser.data?.user.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(true);

		const canDeleteOrder = await auth.api.userHasPermission({
			body: {
				userId: moderatorUser.data?.user.id,
				permissions: {
					order: ["delete"],
				},
			},
		});
		expect(canDeleteOrder.success).toBe(true);
	});

	it("should not grant all permissions to regular user role", async () => {
		const regularUser = await client.signUp.email({
			email: "regular@test.com",
			password: "password",
			name: "Regular User",
		});

		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: regularUser.data?.user.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(false);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: regularUser.data?.user.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(false);

		const canReadUser = await auth.api.userHasPermission({
			body: {
				userId: regularUser.data?.user.id,
				permissions: {
					user: ["read"],
				},
			},
		});
		expect(canReadUser.success).toBe(true);
	});

	it("should work with role parameter instead of userId", async () => {
		const canCreateUser = await auth.api.userHasPermission({
			body: {
				role: "superadmin",
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canDeleteOrder = await auth.api.userHasPermission({
			body: {
				role: "moderator",
				permissions: {
					order: ["delete"],
				},
			},
		});
		expect(canDeleteOrder.success).toBe(true);

		const canCreateUserAsRegular = await auth.api.userHasPermission({
			body: {
				role: "user",
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUserAsRegular.success).toBe(false);
	});

	it("should work with multiple roles assigned to a user", async () => {
		const multiRoleUser = await client.admin.createUser(
			{
				name: "Multi Role User",
				email: "multirole@test.com",
				password: "password",
				role: ["user", "moderator"],
			},
			{
				headers: superAdminHeaders,
			},
		);

		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: multiRoleUser.data?.user.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: multiRoleUser.data?.user.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(true);

		await client.admin.removeUser(
			{
				userId: multiRoleUser.data?.user.id || "",
			},
			{
				headers: superAdminHeaders,
			},
		);
	});
});

describe("adminRoles as single string", async (it) => {
	const ac = createAccessControl({
		user: ["create", "read", "update", "delete"],
		order: ["create", "read"],
	});

	const adminAc = ac.newRole({
		user: ["read"],
		order: ["read"],
	});
	const userAc = ac.newRole({
		user: ["read"],
		order: ["read"],
	});

	const { signInWithTestUser, auth, customFetchImpl } = await getTestInstance(
		{
			plugins: [
				admin({
					ac,
					roles: {
						admin: adminAc,
						user: userAc,
					},
					adminRoles: "admin",
				}),
			],
			databaseHooks: {
				user: {
					create: {
						before: async (user) => {
							if (user.name === "Admin") {
								return {
									data: {
										...user,
										role: "admin",
									},
								};
							}
						},
					},
				},
			},
		},
		{
			testUser: {
				name: "Admin",
			},
		},
	);

	const client = createAuthClient({
		plugins: [
			adminClient({
				ac,
				roles: {
					admin: adminAc,
					user: userAc,
				},
			}),
		],
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	const { user: adminUser } = await signInWithTestUser();

	it("should grant all permissions when adminRoles is a single string", async () => {
		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: adminUser.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(true);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: adminUser.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(true);

		const canUpdateUser = await auth.api.userHasPermission({
			body: {
				userId: adminUser.id,
				permissions: {
					user: ["update"],
				},
			},
		});
		expect(canUpdateUser.success).toBe(true);
	});

	it("should not grant all permissions to non-admin roles", async () => {
		const regularUser = await client.signUp.email({
			email: "user@test.com",
			password: "password",
			name: "User",
		});

		const canCreateUser = await auth.api.userHasPermission({
			body: {
				userId: regularUser.data?.user.id,
				permissions: {
					user: ["create"],
				},
			},
		});
		expect(canCreateUser.success).toBe(false);

		const canDeleteUser = await auth.api.userHasPermission({
			body: {
				userId: regularUser.data?.user.id,
				permissions: {
					user: ["delete"],
				},
			},
		});
		expect(canDeleteUser.success).toBe(false);
	});
});
