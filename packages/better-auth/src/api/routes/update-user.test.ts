import type { DatabaseSync } from "node:sqlite";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuthClient } from "../../client";
import { inferAdditionalFields } from "../../client/plugins";
import { getTestInstance } from "../../test-utils/test-instance";
import type { Account, BetterAuthOptions, Session } from "../../types";
import { createEmailVerificationToken } from "./email-verification";

describe("updateUser", () => {
	it("should update the user's name", async () => {
		const { client, signInWithTestUser } = await getTestInstance();
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const updated = await client.updateUser({
				name: "newName",
				image: "https://example.com/image.jpg",
			});
			const sessionRes = await client.getSession();
			expect(updated.data?.status).toBe(true);
			expect(sessionRes.data?.user.name).toBe("newName");
		});
	});

	it("should unset image", async () => {
		const { client, signInWithTestUser } = await getTestInstance(undefined, {
			testUser: { image: "https://example.com/image.jpg" },
		});
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			await client.updateUser({
				image: null,
			});
			const sessionRes = await client.getSession();
			expect(sessionRes.data?.user.image).toBeNull();
		});
	});

	it("should change email only after confirming both addresses", async () => {
		let confirmationToken = "";
		let verificationToken = "";
		const sendChangeEmailConfirmation = vi.fn(
			async ({ token }: { token: string }) => {
				confirmationToken = token;
			},
		);
		const sendVerificationEmail = vi.fn(
			async ({ token }: { token: string }) => {
				verificationToken = token;
			},
		);
		const { client, testUser, db, signInWithTestUser } = await getTestInstance({
			emailVerification: { sendVerificationEmail },
			user: {
				changeEmail: { enabled: true, sendChangeEmailConfirmation },
			},
		});
		const { runWithUser } = await signInWithTestUser();
		// Ensure user is verified to trigger the confirmation flow
		await db.update({
			model: "user",
			update: {
				emailVerified: true,
			},
			where: [
				{
					field: "email",
					value: testUser.email,
				},
			],
		});

		const newEmail = "new-email@email.com";
		await runWithUser(async () => {
			await client.changeEmail({
				newEmail,
			});
			const sessionRes = await client.getSession();
			// Should NOT update email yet
			expect(sessionRes.data?.user.email).not.toBe(newEmail);
			expect(sessionRes.data?.user.email).toBe(testUser.email);
		});
		expect(sendChangeEmailConfirmation).toHaveBeenCalledOnce();
		expect(sendChangeEmailConfirmation).toHaveBeenCalledWith(
			expect.objectContaining({
				user: expect.objectContaining({ email: testUser.email }),
				newEmail,
			}),
			expect.anything(),
		);
		expect(confirmationToken).not.toBe("");

		await runWithUser(async () => {
			const res = await client.verifyEmail({
				query: {
					token: confirmationToken,
				},
			});
			expect(res.data?.status).toBe(true);

			expect(sendVerificationEmail).toHaveBeenCalledOnce();
			expect(verificationToken).not.toBe("");

			// User email should STILL be old email
			const sessionRes = await client.getSession();
			expect(sessionRes.data?.user.email).toBe(testUser.email);

			// 2. Verify the new email token
			const res2 = await client.verifyEmail({
				query: {
					token: verificationToken,
				},
			});
			expect(res2.data?.status).toBe(true);

			// NOW user email should be updated
			const sessionRes2 = await client.getSession();
			expect(sessionRes2.data?.user.email).toBe(newEmail);
			expect(sessionRes2.data?.user.emailVerified).toBe(true);
		});
	});

	it("should update the user's password", async () => {
		const { client, testUser, signInWithTestUser } = await getTestInstance();
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const updated = await client.changePassword({
				newPassword: "newPassword",
				currentPassword: testUser.password,
				revokeOtherSessions: true,
			});
			expect(updated.data?.token).toEqual(expect.any(String));
		});
		const signInRes = await client.signIn.email({
			email: testUser.email,
			password: "newPassword",
		});
		expect(signInRes.data?.user).toBeDefined();
		const signInCurrentPassword = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(signInCurrentPassword.data).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11597
	 */
	describe("with revokeOtherSessions, when a step fails", () => {
		async function setup(options?: Parameters<typeof getTestInstance>[0]) {
			const instance = await getTestInstance(options);
			const { headers } = await instance.signInWithTestUser();
			const ctx = await instance.auth.$context;
			const changePassword = () =>
				instance.client.changePassword({
					newPassword: "newPassword",
					currentPassword: instance.testUser.password,
					revokeOtherSessions: true,
					fetchOptions: { headers },
				});
			const signInWith = (password: string) =>
				instance.client.signIn.email({
					email: instance.testUser.email,
					password,
				});
			const getExistingSession = () =>
				instance.auth.api.getSession({ headers });
			return {
				...instance,
				ctx,
				changePassword,
				signInWith,
				getExistingSession,
			};
		}

		it("keeps the old password when revocation fails", async () => {
			const { ctx, testUser, changePassword, signInWith, getExistingSession } =
				await setup();
			vi.spyOn(ctx.internalAdapter, "deleteUserSessions").mockRejectedValue(
				new Error("session store unavailable"),
			);

			expect((await changePassword()).error?.status).toBe(500);
			expect((await signInWith("newPassword")).error?.status).toBe(401);
			expect((await signInWith(testUser.password)).data).not.toBeNull();
			expect(await getExistingSession()).not.toBeNull();
		});

		it("keeps existing sessions when the password write fails", async () => {
			const { ctx, testUser, changePassword, signInWith, getExistingSession } =
				await setup();
			vi.spyOn(ctx.internalAdapter, "updateAccount").mockRejectedValue(
				new Error("database unavailable"),
			);

			expect((await changePassword()).error?.status).toBe(500);
			expect(await getExistingSession()).not.toBeNull();
			expect((await signInWith(testUser.password)).data).not.toBeNull();
		});

		it("keeps the old password and sessions when the replacement session cannot be created", async () => {
			const { ctx, testUser, changePassword, signInWith, getExistingSession } =
				await setup();
			const createSession = vi
				.spyOn(ctx.internalAdapter, "createSession")
				.mockResolvedValue(null as never);

			expect((await changePassword()).error?.status).toBe(500);
			createSession.mockRestore();
			expect(await getExistingSession()).not.toBeNull();
			expect((await signInWith("newPassword")).error?.status).toBe(401);
			expect((await signInWith(testUser.password)).data).not.toBeNull();
		});

		it("keeps the old password when secondary storage cannot store the replacement session", async () => {
			const store = new Map<string, string>();
			let failWrites = false;
			const { testUser, changePassword, signInWith } = await setup({
				secondaryStorage: {
					set(key, value) {
						if (failWrites) throw new Error("storage unavailable");
						store.set(key, value);
					},
					get(key) {
						return store.get(key) || null;
					},
					getAndDelete(key) {
						const value = store.get(key) || null;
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
			});
			failWrites = true;

			expect((await changePassword()).error?.status).toBe(500);
			failWrites = false;
			expect((await signInWith("newPassword")).error?.status).toBe(401);
			expect((await signInWith(testUser.password)).data).not.toBeNull();
		});

		it("does not cache the replacement session when the transaction fails", async () => {
			const store = new Map<string, string>();
			const { ctx, changePassword } = await setup({
				secondaryStorage: {
					set(key, value) {
						store.set(key, value);
					},
					get(key) {
						return store.get(key) || null;
					},
					getAndDelete(key) {
						const value = store.get(key) || null;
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
				session: { storeSessionInDatabase: true },
			});
			const transaction = ctx.adapter.transaction;
			vi.spyOn(ctx.adapter, "transaction").mockImplementation(async (cb) => {
				await transaction(cb);
				throw new Error("commit failed");
			});
			const keysBefore = [...store.keys()].sort();

			expect((await changePassword()).error?.status).toBe(500);
			expect([...store.keys()].sort()).toEqual(keysBefore);
		});
	});

	it("should update account's updatedAt when changing password", async () => {
		const { client, sessionSetter, db } = await getTestInstance();
		const newHeaders = new Headers();
		await client.signUp.email({
			name: "Test User",
			email: "test-updated-at@email.com",
			password: "originalPassword",
			fetchOptions: {
				onSuccess: sessionSetter(newHeaders),
			},
		});

		// Get the initial account data
		const initialSession = await client.getSession({
			fetchOptions: {
				headers: newHeaders,
				throw: true,
			},
		});
		const userId = initialSession?.user.id;

		// Get initial account updatedAt
		const initialAccounts: Account[] = await db.findMany({
			model: "account",
			where: [
				{
					field: "userId",
					value: userId!,
				},
				{
					field: "providerId",
					value: "credential",
				},
			],
		});
		expect(initialAccounts.length).toBe(1);
		const initialUpdatedAt = initialAccounts[0]!.updatedAt;

		await new Promise((resolve) => setTimeout(resolve, 100));

		// Change password
		const updated = await client.changePassword({
			newPassword: "newPassword123",
			currentPassword: "originalPassword",
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(updated.data).toBeDefined();

		// Get updated account data
		const updatedAccounts: Account[] = await db.findMany({
			model: "account",
			where: [
				{
					field: "userId",
					value: userId!,
				},
				{
					field: "providerId",
					value: "credential",
				},
			],
		});
		expect(updatedAccounts.length).toBe(1);
		const newUpdatedAt = updatedAccounts[0]!.updatedAt;

		// Verify updatedAt was refreshed
		expect(newUpdatedAt).not.toBe(initialUpdatedAt);
		expect(new Date(newUpdatedAt).getTime()).toBeGreaterThan(
			new Date(initialUpdatedAt).getTime(),
		);
	});

	it("should not update password if current password is wrong", async () => {
		const { client, sessionSetter } = await getTestInstance();
		const newHeaders = new Headers();
		await client.signUp.email({
			name: "name",
			email: "new-email-2@email.com",
			password: "password",
			fetchOptions: {
				onSuccess: sessionSetter(newHeaders),
			},
		});
		const res = await client.changePassword({
			newPassword: "newPassword",
			currentPassword: "wrongPassword",
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(res.data).toBeNull();
		const signInAttempt = await client.signIn.email({
			email: "new-email-2@email.com",
			password: "newPassword",
		});
		expect(signInAttempt.data).toBeNull();
	});

	it("should revoke other sessions", async () => {
		const { client, testUser, sessionSetter, signInWithTestUser } =
			await getTestInstance();
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async (headers) => {
			const newHeaders = new Headers();
			await client.changePassword({
				newPassword: "newPassword",
				currentPassword: testUser.password,
				revokeOtherSessions: true,
				fetchOptions: {
					onSuccess: sessionSetter(newHeaders),
				},
			});
			const cookie = newHeaders.get("cookie");
			const oldCookie = headers.get("cookie");
			expect(cookie).not.toBe(oldCookie);
			// Try to use the old session - it should be revoked
			const sessionAttempt = await client.getSession();
			// The old session should still be invalidated even though we're using runWithClient
			// because revokeOtherSessions should have invalidated it on the server
			expect(sessionAttempt.data).toBeNull();
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10390#discussion_r3585595438
	 */
	it("should preserve the replacement session in secondary storage", async () => {
		const store = new Map<string, string>();
		const {
			client: secondaryStorageClient,
			testUser: secondaryStorageUser,
			signInWithTestUser: signInWithSecondaryStorageUser,
			sessionSetter: setSecondaryStorageSession,
		} = await getTestInstance({
			secondaryStorage: {
				set(key, value) {
					store.set(key, value);
				},
				get(key) {
					return store.get(key) || null;
				},
				getAndDelete(key) {
					const value = store.get(key) || null;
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
		});
		const { headers: previousSessionHeaders, user: signedInUser } =
			await signInWithSecondaryStorageUser();
		const replacementSessionHeaders = new Headers();

		const passwordChange = await secondaryStorageClient.changePassword({
			newPassword: "new-secondary-storage-password",
			currentPassword: secondaryStorageUser.password,
			revokeOtherSessions: true,
			fetchOptions: {
				headers: previousSessionHeaders,
				onSuccess: setSecondaryStorageSession(replacementSessionHeaders),
			},
		});

		expect(passwordChange.data?.token).toBeDefined();
		const previousSession = await secondaryStorageClient.getSession({
			fetchOptions: { headers: previousSessionHeaders },
		});
		expect(previousSession.data).toBeNull();

		const replacementSession = await secondaryStorageClient.getSession({
			fetchOptions: {
				headers: replacementSessionHeaders,
				throw: true,
			},
		});
		if (!replacementSession) {
			throw new Error("Replacement session was not created");
		}
		expect(replacementSession.user.id).toBe(signedInUser.id);
		expect(replacementSession.session.token).toBe(passwordChange.data?.token);

		const activeSessions = JSON.parse(
			store.get(`active-sessions-${signedInUser.id}`) ?? "[]",
		) as { token: string; expiresAt: number }[];
		expect(activeSessions).toEqual([
			expect.objectContaining({ token: passwordChange.data?.token }),
		]);
	});

	it("shouldn't pass defaults", async () => {
		const { client, sessionSetter, db } = await getTestInstance(
			{
				user: {
					additionalFields: {
						newField: {
							type: "string",
							defaultValue: "default",
						},
					},
				},
			},
			{
				disableTestUser: true,
			},
		);
		const headers = new Headers();
		await client.signUp.email({
			email: "new-email@emial.com",
			name: "name",
			password: "password",
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});

		const res = await db.update<{ newField: string }>({
			model: "user",
			update: {
				newField: "new",
			},
			where: [
				{
					field: "email",
					value: "new-email@emial.com",
				},
			],
		});
		expect(res?.newField).toBe("new");

		await client.updateUser({
			name: "newName",
			fetchOptions: {
				headers,
			},
		});
		const session = await client.getSession({
			fetchOptions: {
				headers,
				throw: true,
			},
		});
		// @ts-expect-error
		expect(session?.user.newField).toBe("new");
	});

	it("should propagate updates across sessions when secondaryStorage is enabled", async () => {
		const store = new Map<string, string>();
		const { client: authClient, signInWithTestUser: signIn } =
			await getTestInstance({
				secondaryStorage: {
					set(key, value) {
						store.set(key, value);
					},
					get(key) {
						return store.get(key) || null;
					},
					getAndDelete(key) {
						const value = store.get(key) || null;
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
			});

		const { headers: headers1 } = await signIn();
		const { headers: headers2 } = await signIn();

		await authClient.updateUser({
			name: "updatedName",
			fetchOptions: {
				headers: headers1,
			},
		});

		const secondSession = await authClient.getSession({
			fetchOptions: {
				headers: headers2,
				throw: true,
			},
		});
		expect(secondSession?.user.name).toBe("updatedName");

		const firstSession = await authClient.getSession({
			fetchOptions: {
				headers: headers1,
				throw: true,
			},
		});

		expect(firstSession?.user.name).toBe("updatedName");
	});

	it("should not write to secondary storage multiple times for the same session token during updateUser", async () => {
		const store = new Map<string, string>();
		const writeLog: { key: string; timestamp: number }[] = [];

		const { auth, signInWithTestUser: signIn } = await getTestInstance({
			secondaryStorage: {
				set(key, value) {
					writeLog.push({ key, timestamp: Date.now() });
					store.set(key, value);
				},
				get(key) {
					return store.get(key) || null;
				},
				getAndDelete(key) {
					const value = store.get(key) || null;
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
		});

		// Clear any previous state
		store.clear();
		writeLog.length = 0;

		const { headers } = await signIn();

		// Get the session token that was just created
		const sessionTokens = Array.from(store.keys()).filter(
			(k) => !k.startsWith("active-sessions-"),
		);
		expect(sessionTokens.length).toBe(1);
		const sessionToken = sessionTokens[0];

		// Clear the write log before updateUser call
		writeLog.length = 0;

		// Use auth.api.updateUser directly to reproduce the issue
		await auth.api.updateUser({
			body: {
				name: "updatedName",
			},
			headers,
		});

		// Count how many times the same session token was written
		const sessionTokenWrites = writeLog.filter(
			(log) => log.key === sessionToken,
		);

		// Should only write once per session token, not multiple times
		expect(sessionTokenWrites.length).toBe(1);
	});

	it("should not allow updating user with additional fields that are input: false", async () => {
		const { auth, customFetchImpl, signInWithTestUser } = await getTestInstance(
			{
				user: {
					additionalFields: {
						newField: {
							type: "string",
							defaultValue: "default",
							input: false,
						},
					},
				},
			},
		);
		const client = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
			plugins: [inferAdditionalFields<typeof auth>()],
		});
		const { headers } = await signInWithTestUser();
		const res = await client.updateUser(
			{
				//@ts-expect-error - newField is not available in the user input
				newField: "new",
			},
			{
				headers,
			},
		);
		expect(res.error).toBeDefined();
		expect(res.error?.message).toBe("newField is not allowed to be set");
	});
});

describe("delete user", async () => {
	it("should not delete user if deleteUser is disabled", async () => {
		const { client, signInWithTestUser } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: false,
				},
			},
		});
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const res = await client.deleteUser();
			console.log(res);
		});
	});
	it("should delete the user with a fresh session", async () => {
		const { client, signInWithTestUser } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
				},
			},
			session: {
				freshAge: 1000,
			},
		});
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const res = await client.deleteUser();
			expect(res.data).toMatchObject({
				success: true,
			});
			const session = await client.getSession();
			expect(session.data).toBeNull();
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8173
	 */
	it("should require password when session is no longer fresh", async () => {
		const { client, signInWithTestUser, db } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
				},
			},
			session: {
				freshAge: 1,
			},
		});

		const { headers } = await signInWithTestUser();
		const currentSession = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		const sessionId = currentSession.data?.session.id;
		expect(sessionId).toBeDefined();

		await db.update({
			model: "session",
			where: [
				{
					field: "id",
					value: sessionId!,
				},
			],
			update: {
				createdAt: new Date(Date.now() - 5_000),
			},
		});

		const res = await client.deleteUser({
			fetchOptions: {
				headers,
			},
		});

		expect(res.error?.status).toBe(400);
		expect(res.error?.code).toBe("SESSION_EXPIRED");
	});

	it("should delete every session from deleted user", async () => {
		const store = new Map<string, string>();
		const { client, signInWithTestUser } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
				},
			},
			secondaryStorage: {
				set(key, value) {
					store.set(key, value);
				},
				get(key) {
					return store.get(key) || null;
				},
				getAndDelete(key) {
					const value = store.get(key) || null;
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
		});

		// Create a second session
		const { headers } = await signInWithTestUser();
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});

		// Check if there are multiple sessions
		const userId = session.data!.session.userId;
		const sessions = JSON.parse(
			store.get(`active-sessions-${userId}`)!,
		) as Array<Session>;
		expect(sessions.length).toBe(2);

		// Delete user
		await client.deleteUser({
			fetchOptions: {
				headers,
			},
		});

		expect(store.get(`active-sessions-${userId}`)).toBeUndefined();
		expect([...store.keys()].sort()).toEqual([
			`revoked-sessions-before-${userId}`,
			`revoked-sessions-gen-${userId}`,
		]);
	});

	it("should delete with verification flow and password", async () => {
		let token = "";
		const { client, signInWithTestUser, testUser } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
					async sendDeleteAccountVerification(data, _) {
						token = data.token;
					},
				},
			},
		});
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const res = await client.deleteUser({
				password: testUser.password,
			});
			expect(res.data).toMatchObject({
				success: true,
			});
			expect(token.length).toBe(32);
			const session = await client.getSession();
			expect(session.data).toBeDefined();
			const deleteCallbackRes = await client.deleteUser({
				token,
			});
			expect(deleteCallbackRes.data).toMatchObject({
				success: true,
			});
			const nullSession = await client.getSession();
			expect(nullSession.data).toBeNull();
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12132
	 */
	it("stops serving the cached session after deleting with a token", async () => {
		let token = "";
		const { client, testUser, cookieSetter } = await getTestInstance({
			session: {
				cookieCache: {
					enabled: true,
				},
			},
			user: {
				deleteUser: {
					enabled: true,
					async sendDeleteAccountVerification(data) {
						token = data.token;
					},
				},
			},
		});
		const headers = new Headers();
		await client.signIn.email(
			{
				email: testUser.email,
				password: testUser.password,
			},
			{ onSuccess: cookieSetter(headers) },
		);
		await client.deleteUser({ fetchOptions: { headers } });

		await client.deleteUser({
			token,
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});

		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data).toBeNull();
	});

	// The delete-account token is single-use: two concurrent callbacks with
	// the same token must delete the account exactly once. Whichever request
	// consumes the verification row first wins; the loser sees an invalid
	// token. The destructive beforeDelete/afterDelete hooks must each fire
	// once, and no verification row may survive the deletion.
	it("should delete only once when the same token is used concurrently", async () => {
		let token = "";
		const beforeDelete = vi.fn(async () => {
			// Widen the race so both requests pass the token lookup before
			// either one finishes the destructive work.
			await new Promise((resolve) => setTimeout(resolve, 50));
		});
		const afterDelete = vi.fn(async () => {});
		const { client, signInWithTestUser, testUser, db } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
					async sendDeleteAccountVerification(data, _) {
						token = data.token;
					},
					beforeDelete,
					afterDelete,
				},
			},
		});
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const requestRes = await client.deleteUser({
				password: testUser.password,
			});
			expect(requestRes.data).toMatchObject({ success: true });
			expect(token.length).toBe(32);

			const [first, second] = await Promise.all([
				client.deleteUser({ token }),
				client.deleteUser({ token }),
			]);

			const successes = [first, second].filter(
				(res) => res.data && (res.data as { success?: boolean }).success,
			);
			const failures = [first, second].filter((res) => res.error);
			expect(successes.length).toBe(1);
			expect(failures.length).toBe(1);

			expect(beforeDelete).toHaveBeenCalledTimes(1);
			expect(afterDelete).toHaveBeenCalledTimes(1);

			const remaining = await db.findMany({
				model: "verification",
				where: [{ field: "identifier", value: `delete-account-${token}` }],
			});
			expect(remaining.length).toBe(0);
		});
	});

	it("should ignore cookie cache for sensitive operations like changePassword", async () => {
		const { client: cacheClient, sessionSetter: cacheSessionSetter } =
			await getTestInstance(
				{
					session: {
						cookieCache: {
							enabled: true,
							maxAge: 60,
						},
					},
				},
				{
					disableTestUser: true,
				},
			);

		const uniqueEmail = `cache-test-${Date.now()}@test.com`;
		const testPassword = "testPassword123";

		await cacheClient.signUp.email({
			email: uniqueEmail,
			password: testPassword,
			name: "Cache Test User",
		});

		const cacheHeaders = new Headers();
		await cacheClient.signIn.email({
			email: uniqueEmail,
			password: testPassword,
			fetchOptions: {
				onSuccess: cacheSessionSetter(cacheHeaders),
			},
		});

		const initialSession = await cacheClient.getSession({
			fetchOptions: {
				headers: cacheHeaders,
				throw: true,
			},
		});
		expect(initialSession?.user).toBeDefined();

		const changePasswordResult = await cacheClient.changePassword({
			newPassword: "newSecurePassword123",
			currentPassword: testPassword,
			revokeOtherSessions: true,
			fetchOptions: {
				headers: cacheHeaders,
			},
		});

		expect(changePasswordResult.data).toBeDefined();

		const sessionAfterPasswordChange = await cacheClient.getSession({
			fetchOptions: {
				headers: cacheHeaders,
			},
		});

		expect(sessionAfterPasswordChange.data).toBeNull();
	});

	it("rejects /delete-user/callback when the backing session was revoked", async () => {
		let token = "";
		const { client, auth, db, sessionSetter } = await getTestInstance(
			{
				baseURL: "http://localhost:3000",
				session: { cookieCache: { enabled: true, maxAge: 60 } },
				user: {
					deleteUser: {
						enabled: true,
						async sendDeleteAccountVerification(data) {
							token = data.token;
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const email = `delete-callback-${Date.now()}@test.com`;
		const password = "testPassword123";
		await client.signUp.email({ email, password, name: "Delete Callback" });

		const headers = new Headers();
		await client.signIn.email({
			email,
			password,
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});

		// Materialize the cookie cache and capture the backing session token.
		const sessionRes = await client.getSession({ fetchOptions: { headers } });
		const sessionToken = sessionRes.data?.session.token;
		if (!sessionToken) throw new Error("expected an active session");

		// Request deletion while the session is still valid to obtain a token.
		await client.deleteUser({ password, fetchOptions: { headers } });
		expect(token.length).toBe(32);

		// Revoke the backing session server-side; the signed session_data cookie
		// is still present in `headers`.
		await db.delete({
			model: "session",
			where: [{ field: "token", value: sessionToken }],
		});

		// The GET callback (the email-link path) must not complete deletion from
		// the stale cookie-cache session now that the backing row is gone.
		const response = await auth.handler(
			new Request(
				`http://localhost:3000/api/auth/delete-user/callback?token=${token}`,
				{ method: "GET", headers: { cookie: headers.get("cookie") ?? "" } },
			),
		);
		expect(response.status).toBe(404);
	});

	it("does not consume delete token when visited by a different signed-in user", async () => {
		let token = "";
		const { client, auth, db, sessionSetter } = await getTestInstance(
			{
				baseURL: "http://localhost:3000",
				user: {
					deleteUser: {
						enabled: true,
						async sendDeleteAccountVerification(data) {
							token = data.token;
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		// 1. Create User A (the owner)
		const userAEmail = `delete-owner-${Date.now()}@test.com`;
		const password = "testPassword123";
		await client.signUp.email({ email: userAEmail, password, name: "User A" });
		const headersA = new Headers();
		await client.signIn.email({
			email: userAEmail,
			password,
			fetchOptions: { onSuccess: sessionSetter(headersA) },
		});

		// User A requests account deletion to get token
		await client.deleteUser({ password, fetchOptions: { headers: headersA } });
		expect(token.length).toBe(32);

		// Verify token exists in verification storage
		const tokenKey = `delete-account-${token}`;
		const storedTokenBefore = await db.findOne({
			model: "verification",
			where: [{ field: "identifier", value: tokenKey }],
		});
		expect(storedTokenBefore).toBeDefined();

		// 2. Create User B (different signed-in user / wrong owner)
		const userBEmail = `delete-bystander-${Date.now()}@test.com`;
		await client.signUp.email({ email: userBEmail, password, name: "User B" });
		const headersB = new Headers();
		await client.signIn.email({
			email: userBEmail,
			password,
			fetchOptions: { onSuccess: sessionSetter(headersB) },
		});

		// User B visits User A's deletion callback link
		const bystanderResponse = await auth.handler(
			new Request(
				`http://localhost:3000/api/auth/delete-user/callback?token=${token}`,
				{ method: "GET", headers: { cookie: headersB.get("cookie") ?? "" } },
			),
		);
		expect(bystanderResponse.status).toBe(404);

		// Assert that the token was NOT consumed by the bystander's attempt
		const storedTokenAfterBystander = await db.findOne({
			model: "verification",
			where: [{ field: "identifier", value: tokenKey }],
		});
		expect(storedTokenAfterBystander).toBeDefined();

		// 3. User A (the actual owner) visits the deletion callback link
		const ownerResponse = await auth.handler(
			new Request(
				`http://localhost:3000/api/auth/delete-user/callback?token=${token}`,
				{ method: "GET", headers: { cookie: headersA.get("cookie") ?? "" } },
			),
		);
		expect(ownerResponse.status).toBe(200);

		// Token is now consumed
		const storedTokenFinal = await db.findOne({
			model: "verification",
			where: [{ field: "identifier", value: tokenKey }],
		});
		expect(storedTokenFinal).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11667
 */
describe("delete user when a database statement fails", () => {
	// restoreAllMocks would also undo spies other describes create at collection time.
	const spies: { mockRestore: () => void }[] = [];
	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});

	async function deleteUserWithFailingStatement(
		failing: string | null,
		extraOptions: Partial<BetterAuthOptions> = {},
	) {
		const { auth, client, db, signInWithTestUser } = await getTestInstance({
			user: { deleteUser: { enabled: true } },
			...extraOptions,
		});
		const { user, headers } = await signInWithTestUser();
		const sessionsBefore = await db.findMany({
			model: "session",
			where: [{ field: "userId", value: user.id }],
		});
		expect(sessionsBefore.length).toBeGreaterThan(0);
		// Fail at the driver so the fault also reaches transaction statements.
		const { database } = auth.options as BetterAuthOptions;
		const sqlite = database as DatabaseSync;
		const prepare = sqlite.prepare.bind(sqlite);
		let failed = false;
		const spy = vi
			.spyOn(sqlite, "prepare")
			.mockImplementation((sql: string) => {
				if (!failed && sql === failing) {
					failed = true;
					throw new Error("database statement timed out");
				}
				return prepare(sql);
			});
		spies.push(spy);
		const response = await client.deleteUser({ fetchOptions: { headers } });
		spy.mockRestore();
		return {
			failed,
			response,
			sessionCount: sessionsBefore.length,
			user: await db.findOne({
				model: "user",
				where: [{ field: "id", value: user.id }],
			}),
			sessions: await db.findMany({
				model: "session",
				where: [{ field: "userId", value: user.id }],
			}),
			accounts: await db.findMany({
				model: "account",
				where: [{ field: "userId", value: user.id }],
			}),
		};
	}

	it("fails and deletes nothing when the user lookup fails", async () => {
		const result = await deleteUserWithFailingStatement(
			'select "primary".* from (select * from "user" where "user"."id" = ? limit ?) as "primary"',
		);

		expect(result.failed).toBe(true);
		expect(result.response.data).toBeNull();
		expect(result.response.error?.status).toBe(500);
		expect(result.user).not.toBeNull();
		expect(result.sessions).toHaveLength(result.sessionCount);
		expect(result.accounts).toHaveLength(1);
	});

	it("fails and deletes nothing when the account lookup fails", async () => {
		const result = await deleteUserWithFailingStatement(
			'select "primary".* from (select * from "account" where "account"."userId" = ? order by "id" asc limit ? offset ?) as "primary" order by "id" asc',
			{
				databaseHooks: {
					account: {
						delete: {
							after: async () => {},
						},
					},
				},
			},
		);

		expect(result.failed).toBe(true);
		expect(result.response.error?.status).toBe(500);
		expect(result.user).not.toBeNull();
		expect(result.sessions).toHaveLength(result.sessionCount);
		expect(result.accounts).toHaveLength(1);
	});

	it("fails and deletes nothing when the account delete fails", async () => {
		const result = await deleteUserWithFailingStatement(
			'delete from "account" where "account"."userId" = ?',
		);

		expect(result.failed).toBe(true);
		expect(result.response.error?.status).toBe(500);
		expect(result.user).not.toBeNull();
		expect(result.sessions).toHaveLength(result.sessionCount);
		expect(result.accounts).toHaveLength(1);
	});

	it("keeps the sessions and accounts when the user delete fails", async () => {
		const result = await deleteUserWithFailingStatement(
			'delete from "user" where "user"."id" = ?',
		);

		expect(result.failed).toBe(true);
		expect(result.response.error?.status).toBe(500);
		expect(result.user).not.toBeNull();
		expect(result.sessions).toHaveLength(result.sessionCount);
		expect(result.accounts).toHaveLength(1);
	});

	it("deletes the user, sessions and accounts when every statement succeeds", async () => {
		const result = await deleteUserWithFailingStatement(null);

		expect(result.response.data).toMatchObject({
			success: true,
			message: "User deleted",
		});
		expect(result.user).toBeNull();
		expect(result.sessions).toHaveLength(0);
		expect(result.accounts).toHaveLength(0);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11667
 */
describe("delete user when a user delete.before hook vetoes it", () => {
	it("fails and keeps the user, sessions and accounts", async () => {
		const afterDelete = vi.fn();
		const { client, db, signInWithTestUser } = await getTestInstance({
			user: { deleteUser: { enabled: true, afterDelete } },
			databaseHooks: { user: { delete: { before: async () => false } } },
		});
		const { user, headers } = await signInWithTestUser();

		const response = await client.deleteUser({ fetchOptions: { headers } });

		expect(response.error?.code).toBe("FAILED_TO_DELETE_USER");
		expect(afterDelete).not.toHaveBeenCalled();
		const remaining = await db.findOne({
			model: "user",
			where: [{ field: "id", value: user.id }],
		});
		expect(remaining).not.toBeNull();
		const accounts = await db.findMany({
			model: "account",
			where: [{ field: "userId", value: user.id }],
		});
		expect(accounts).toHaveLength(1);
		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.id).toBe(user.id);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11667
 */
describe("delete user when the database skips the user delete", () => {
	it("fails and keeps the sessions and accounts", async () => {
		const { auth, client, db, signInWithTestUser } = await getTestInstance({
			user: { deleteUser: { enabled: true } },
		});
		const { user, headers } = await signInWithTestUser();
		const { database } = auth.options as BetterAuthOptions;
		const sqlite = database as DatabaseSync;
		sqlite.exec(
			'create trigger keep_user before delete on "user" begin select raise(ignore); end',
		);

		const response = await client.deleteUser({ fetchOptions: { headers } });

		expect(response.error?.code).toBe("FAILED_TO_DELETE_USER");
		const accounts = await db.findMany({
			model: "account",
			where: [{ field: "userId", value: user.id }],
		});
		expect(accounts).toHaveLength(1);
		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.id).toBe(user.id);
	});
});

describe("change-email enumeration protection", async () => {
	const { client, signInWithTestUser, testUser, sessionSetter } =
		await getTestInstance({
			emailVerification: {
				async sendVerificationEmail() {},
			},
			user: {
				changeEmail: {
					enabled: true,
				},
			},
		});

	it("should return 200 when target email already exists", async () => {
		// Create a second user to be the "existing" target
		const headers2 = new Headers();
		await client.signUp.email({
			name: "Other User",
			email: "other-user@test.com",
			password: "password123",
			fetchOptions: {
				onSuccess: sessionSetter(headers2),
			},
		});

		// Sign in as test user and try to change email to the existing one
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const res = await client.changeEmail({
				newEmail: "other-user@test.com",
			});
			// Should return success, not throw
			expect(res.data?.status).toBe(true);
		});
	});

	it("should not change the user's email", async () => {
		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const session = await client.getSession();
			expect(session.data?.user.email).toBe(testUser.email);
		});
	});
});

describe("change-email without sendVerificationEmail", async () => {
	const { client, signInWithTestUser, sessionSetter } = await getTestInstance({
		user: {
			changeEmail: {
				enabled: true,
			},
		},
	});

	it("should return the same error for existing and non-existing emails", async () => {
		// Create a second user
		const headers2 = new Headers();
		await client.signUp.email({
			name: "Existing User",
			email: "existing-no-verif@test.com",
			password: "password123",
			fetchOptions: {
				onSuccess: sessionSetter(headers2),
			},
		});

		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const resExisting = await client.changeEmail({
				newEmail: "existing-no-verif@test.com",
			});
			const resNonExisting = await client.changeEmail({
				newEmail: "does-not-exist@test.com",
			});

			// Both should fail with the same error
			expect(resExisting.error?.status).toBe(400);
			expect(resNonExisting.error?.status).toBe(400);
			expect(resExisting.error?.message).toBe(resNonExisting.error?.message);
		});
	});
});

describe("change-email callbackURL preservation", async () => {
	const sendChangeEmail = vi.fn();
	const { client, testUser, db, signInWithTestUser } = await getTestInstance({
		emailVerification: {
			async sendVerificationEmail() {},
		},
		user: {
			changeEmail: {
				enabled: true,
				sendChangeEmailConfirmation: async ({ url }) => {
					sendChangeEmail(url);
				},
			},
		},
	});

	it("preserves a callbackURL that carries its own query string", async () => {
		// Verified user routes through the sendChangeEmailConfirmation branch.
		await db.update({
			model: "user",
			update: { emailVerified: true },
			where: [{ field: "email", value: testUser.email }],
		});

		const { runWithUser } = await signInWithTestUser();
		const callback = "/dashboard?tab=settings&from=email";

		await runWithUser(async () => {
			await client.changeEmail({
				newEmail: "new-email@email.com",
				callbackURL: callback,
			});
		});

		expect(sendChangeEmail).toHaveBeenCalledOnce();
		const sent = sendChangeEmail.mock.calls[0]?.[0] as string;
		expect(sent).toBeTypeOf("string");

		// Round-tripping through URLSearchParams recovers the callbackURL verbatim.
		const parsed = new URL(sent);
		expect(parsed.searchParams.get("callbackURL")).toBe(callback);
		// The trailing `from=email` segment must not leak into the outer URL.
		expect(parsed.searchParams.get("from")).toBeNull();
	});
});

describe("change-email rejects confirmation-only config for verified users", async () => {
	// Verified user with sendChangeEmailConfirmation but no sendVerificationEmail
	// cannot complete the flow: the confirmation step generates a second token
	// that requires sendVerificationEmail to deliver. The request must fail at
	// the gate rather than return a misleading success.
	const { client, testUser, db, signInWithTestUser } = await getTestInstance({
		user: {
			changeEmail: {
				enabled: true,
				sendChangeEmailConfirmation: async () => {},
			},
		},
	});

	it("returns 400 when sendVerificationEmail is not configured", async () => {
		await db.update({
			model: "user",
			update: { emailVerified: true },
			where: [{ field: "email", value: testUser.email }],
		});

		const { runWithUser } = await signInWithTestUser();
		await runWithUser(async () => {
			const res = await client.changeEmail({
				newEmail: "unreachable@email.com",
			});
			expect(res.error?.status).toBe(400);
		});
	});
});

describe("credential identity across email changes", async () => {
	const { client, db, sessionSetter } = await getTestInstance(
		{
			user: {
				changeEmail: {
					enabled: true,
					updateEmailWithoutVerification: true,
				},
			},
		},
		{ disableTestUser: true },
	);

	it("keeps one credential account when the user changes their sign-in email", async () => {
		const originalEmail = "credential-email-change@example.com";
		const changedEmail = "changed-credential-email@example.com";
		const password = "credential-password";
		const sessionHeaders = new Headers();
		const signUp = await client.signUp.email({
			name: "Credential Email Change",
			email: originalEmail,
			password,
			fetchOptions: {
				onSuccess: sessionSetter(sessionHeaders),
			},
		});
		expect(signUp.error).toBeNull();
		const userId = signUp.data!.user.id;
		const accountsBefore = await db.findMany<Account>({
			model: "account",
			where: [{ field: "userId", value: userId }],
		});
		expect(accountsBefore).toHaveLength(1);
		expect(accountsBefore[0]).toMatchObject({
			providerId: "credential",
			accountId: userId,
		});

		const changeEmail = await client.changeEmail({
			newEmail: changedEmail,
			fetchOptions: { headers: sessionHeaders },
		});
		expect(changeEmail.data?.status).toBe(true);

		const oldEmailSignIn = await client.signIn.email({
			email: originalEmail,
			password,
		});
		expect(oldEmailSignIn.data).toBeNull();
		const changedEmailSignIn = await client.signIn.email({
			email: changedEmail,
			password,
		});
		expect(changedEmailSignIn.data?.user.id).toBe(userId);

		const accountsAfter = await db.findMany<Account>({
			model: "account",
			where: [{ field: "userId", value: userId }],
		});
		expect(accountsAfter).toHaveLength(1);
		expect(accountsAfter[0]).toMatchObject({
			id: accountsBefore[0]!.id,
			providerId: "credential",
			accountId: userId,
		});
	});
});

describe("setPassword", async () => {
	it("sets the password on the existing passwordless credential account", async () => {
		const { auth, signInWithTestUser } = await getTestInstance();
		const context = await auth.$context;
		const { headers, user } = await signInWithTestUser();
		const credentialAccount =
			await context.internalAdapter.findCredentialAccount(user.id);
		expect(credentialAccount).toBeTruthy();
		await context.internalAdapter.updateAccount(credentialAccount!.id, {
			password: null,
		});

		await expect(
			auth.api.setPassword({
				body: { newPassword: "new-password" },
				headers,
			}),
		).resolves.toMatchObject({ status: true });

		const accounts = await context.internalAdapter.findAccounts(user.id);
		const credentialAccounts = accounts.filter(
			(account) => account.providerId === "credential",
		);
		expect(credentialAccounts).toHaveLength(1);
		await expect(
			context.password.verify({
				hash: credentialAccounts[0]!.password!,
				password: "new-password",
			}),
		).resolves.toBe(true);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11323
 */
describe("password length on verify-only fields", async () => {
	const hash = vi.fn(async (password: string) => `hashed:${password}`);
	const verify = vi.fn(
		async ({ hash, password }: { hash: string; password: string }) =>
			hash === `hashed:${password}`,
	);
	const { auth, signInWithTestUser } = await getTestInstance({
		emailAndPassword: {
			enabled: true,
			password: { hash, verify },
		},
		user: {
			deleteUser: {
				enabled: true,
			},
		},
	});

	it("change-password should reject a currentPassword longer than maxPasswordLength before hashing", async () => {
		const { headers } = await signInWithTestUser();
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.changePassword({
				body: {
					newPassword: "newPassword123",
					currentPassword: "x".repeat(129),
				},
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});

	it("delete-user should reject a password longer than maxPasswordLength before hashing", async () => {
		const { headers } = await signInWithTestUser();
		hash.mockClear();
		verify.mockClear();

		await expect(
			auth.api.deleteUser({
				body: {
					password: "x".repeat(129),
				},
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: "PASSWORD_TOO_LONG" },
		});

		expect(hash).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});
});

describe("change-email token binding", async () => {
	const tokensByNewEmail = new Map<string, string>();
	const { client, auth, sessionSetter } = await getTestInstance({
		emailVerification: {
			async sendVerificationEmail({ user, token }) {
				tokensByNewEmail.set(user.email, token);
			},
		},
		user: {
			changeEmail: {
				enabled: true,
			},
		},
	});

	let counter = 0;
	async function signUp(email: string) {
		const headers = new Headers();
		const res = await client.signUp.email({
			name: "user",
			email,
			password: "password123",
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});
		if (!res.data) throw new Error(`sign up failed for ${email}`);
		return {
			headers,
			userId: res.data.user.id,
		};
	}

	async function requestChange(headers: Headers, newEmail: string) {
		tokensByNewEmail.delete(newEmail);
		const res = await client.changeEmail({
			newEmail,
			fetchOptions: { headers },
		});
		expect(res.data?.status).toBe(true);
		const token = tokensByNewEmail.get(newEmail);
		if (!token) throw new Error(`no token captured for ${newEmail}`);
		return token;
	}

	async function emailOf(userId: string) {
		const ctx = await auth.$context;
		const user = await ctx.internalAdapter.findUserById(userId);
		return user?.email;
	}

	it("does not let a stale token act on a later owner of the old address", async () => {
		const suffix = ++counter;
		const originalEmail = `original-${suffix}@example.com`;
		const firstNewEmail = `first-new-${suffix}@example.com`;
		const secondNewEmail = `second-new-${suffix}@example.com`;

		const originalOwner = await signUp(originalEmail);
		const tokenToFirstAddress = await requestChange(
			originalOwner.headers,
			firstNewEmail,
		);
		const tokenToSecondAddress = await requestChange(
			originalOwner.headers,
			secondNewEmail,
		);

		const appliedChange = await client.verifyEmail({
			query: { token: tokenToSecondAddress },
		});
		expect(appliedChange.data?.status).toBe(true);
		expect(await emailOf(originalOwner.userId)).toBe(secondNewEmail);

		const currentOwner = await signUp(originalEmail);

		const responseHeaders = new Headers();
		const res = await client.verifyEmail({
			query: { token: tokenToFirstAddress },
			fetchOptions: { onSuccess: sessionSetter(responseHeaders) },
		});
		expect({
			error: res.error,
			data: res.data,
		}).toMatchObject({
			error: { status: 401 },
			data: null,
		});
		expect(responseHeaders.get("cookie")).toBeFalsy();
		expect(await emailOf(currentOwner.userId)).toBe(originalEmail);
		expect(await emailOf(originalOwner.userId)).toBe(secondNewEmail);
	});

	it("rejects a change-email token once the account's email has changed", async () => {
		const suffix = ++counter;
		const start = `start-${suffix}@example.com`;
		const first = `first-${suffix}@example.com`;
		const second = `second-${suffix}@example.com`;

		const user = await signUp(start);
		const tokenToFirst = await requestChange(user.headers, first);
		const tokenToSecond = await requestChange(user.headers, second);

		const ok = await client.verifyEmail({ query: { token: tokenToSecond } });
		expect(ok.data?.status).toBe(true);
		expect(await emailOf(user.userId)).toBe(second);

		const stale = await client.verifyEmail({ query: { token: tokenToFirst } });
		expect(stale.error?.status).toBe(401);
		expect(await emailOf(user.userId)).toBe(second);
	});

	it("rejects a change-email token on second use", async () => {
		const suffix = ++counter;
		const user = await signUp(`once-${suffix}@example.com`);
		const token = await requestChange(
			user.headers,
			`once-new-${suffix}@example.com`,
		);

		const firstUse = await client.verifyEmail({ query: { token } });
		expect(firstUse.data?.status).toBe(true);

		const secondUse = await client.verifyEmail({ query: { token } });
		expect(secondUse.error?.status).toBe(401);
	});

	it("completes a legitimate change without an active session but does not sign in", async () => {
		const suffix = ++counter;
		const newEmail = `legit-new-${suffix}@example.com`;
		const user = await signUp(`legit-${suffix}@example.com`);
		const token = await requestChange(user.headers, newEmail);

		const fresh = new Headers();
		const res = await client.verifyEmail({
			query: { token },
			fetchOptions: { onSuccess: sessionSetter(fresh) },
		});
		expect(res.data?.status).toBe(true);
		expect(await emailOf(user.userId)).toBe(newEmail);

		const session = await client.getSession({
			fetchOptions: { headers: fresh },
		});
		expect(session.data).toBeNull();
	});

	it("rejects a change-email token redeemed by a different signed-in user", async () => {
		const suffix = ++counter;
		const user = await signUp(`owner-${suffix}@example.com`);
		const other = await signUp(`other-${suffix}@example.com`);
		const token = await requestChange(
			user.headers,
			`owner-new-${suffix}@example.com`,
		);

		const res = await client.verifyEmail({
			query: { token },
			fetchOptions: { headers: other.headers },
		});
		expect(res.error?.status).toBe(401);
		expect(await emailOf(user.userId)).toBe(`owner-${suffix}@example.com`);
	});
});

describe("updateUser cookie cache refresh from persisted row", () => {
	const cookieCacheSession = {
		cookieCache: {
			enabled: true,
			maxAge: 300,
		},
	} as const;

	const createCookieCacheInstance = (
		options?: Omit<BetterAuthOptions, "session">,
		testOptions?: Parameters<typeof getTestInstance>[1],
	) =>
		getTestInstance(
			{
				session: cookieCacheSession,
				...options,
			},
			testOptions,
		);

	it("refreshes the cookie cache with the transformed persisted row", async () => {
		const { client, signInWithTestUser, cookieSetter } =
			await createCookieCacheInstance({
				databaseHooks: {
					user: {
						update: {
							async before(user) {
								return {
									data: {
										...user,
										name: `Persisted:${user.name ?? ""}`,
									},
								};
							},
						},
					},
				},
			});

		const { headers } = await signInWithTestUser();
		const res = await client.updateUser({
			name: "Submitted",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.status).toBe(true);
		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.name).toBe("Persisted:Submitted");
	});

	it("rejects a vetoed update without updating the cookie cache", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await createCookieCacheInstance({
				databaseHooks: {
					user: {
						update: {
							async before() {
								return false;
							},
						},
					},
				},
			});

		const { headers, user } = await signInWithTestUser();
		const res = await client.updateUser({
			name: "Rejected Name",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.FAILED_TO_UPDATE_USER.code,
		});

		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.name).toBe(user.name);

		const ctx = await auth.$context;
		const stored = await ctx.internalAdapter.findUserById(user.id);
		expect(stored?.name).toBe(user.name);
	});

	it("refreshes the cookie cache from findUserById when an idempotent update returns null", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await createCookieCacheInstance();

		const { headers, user } = await signInWithTestUser();
		const ctx = await auth.$context;
		const updateSpy = vi
			.spyOn(ctx.adapter, "update")
			.mockResolvedValueOnce(null);

		const res = await client.updateUser({
			name: "Unpersisted Body Name",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});
		updateSpy.mockRestore();

		expect(res.data?.status).toBe(true);
		const session = await client.getSession({
			fetchOptions: { headers },
		});
		// Must reflect the persisted DB row, not the unpersisted request body
		expect(session.data?.user.name).toBe(user.name);
	});

	it("fails closed when update returns null and the user row no longer exists", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await createCookieCacheInstance();

		const { headers, user } = await signInWithTestUser();
		const ctx = await auth.$context;
		const updateSpy = vi
			.spyOn(ctx.adapter, "update")
			.mockResolvedValueOnce(null);
		const findSpy = vi
			.spyOn(ctx.internalAdapter, "findUserById")
			.mockResolvedValueOnce(null);

		const res = await client.updateUser({
			name: "Ghost Update",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});
		updateSpy.mockRestore();
		findSpy.mockRestore();

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.FAILED_TO_UPDATE_USER.code,
		});
		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.name).toBe(user.name);
	});

	it("returns opaque success for immediate changeEmail when user.update.before vetoes without updating cookie or emailing", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, client, cookieSetter } = await createCookieCacheInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				emailVerification: {
					sendVerificationEmail,
				},
				databaseHooks: {
					user: {
						update: {
							async before() {
								return false;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const originalEmail = "unverified-veto@example.com";
		const registeredEmail = "already-registered@example.com";
		const headers = new Headers();
		await client.signUp.email(
			{
				email: originalEmail,
				password: "password123",
				name: "Unverified User",
			},
			{ onSuccess: cookieSetter(headers) },
		);
		await client.signUp.email({
			email: registeredEmail,
			password: "password123",
			name: "Existing User",
		});

		const ctx = await auth.$context;
		const errorSpy = vi.spyOn(ctx.logger, "error");

		const existingRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/change-email", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: headers.get("cookie") || "",
				},
				body: JSON.stringify({ newEmail: registeredEmail }),
			}),
		);
		const existingBody = await existingRes.json();

		const vetoedRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/change-email", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: headers.get("cookie") || "",
				},
				body: JSON.stringify({ newEmail: "blocked-new@example.com" }),
			}),
		);
		const vetoedBody = await vetoedRes.json();

		expect(vetoedRes.status).toBe(200);
		expect(vetoedRes.status).toBe(existingRes.status);
		expect(vetoedBody).toEqual({ status: true });
		expect(vetoedBody).toEqual(existingBody);
		const cookieNames = (res: Response) =>
			res.headers.getSetCookie().map((c) => c.split("=")[0]);
		expect(cookieNames(vetoedRes)).toEqual(cookieNames(existingRes));
		expect(sendVerificationEmail).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();

		cookieSetter(headers)({ response: vetoedRes });
		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.email).toBe(originalEmail);

		expect(
			await ctx.internalAdapter.findUserByEmail("blocked-new@example.com"),
		).toBeNull();
	});

	it("returns opaque success for immediate changeEmail when user.update.before strips or resets email without writing or emailing", async () => {
		let mode: "strip" | "reset" = "strip";
		const sendVerificationEmail = vi.fn();
		const userUpdateAfter = vi.fn();
		const originalEmail = "unverified-strip@example.com";
		const { auth, client, cookieSetter } = await createCookieCacheInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				emailVerification: {
					sendVerificationEmail,
				},
				databaseHooks: {
					user: {
						update: {
							async before(user) {
								if (mode === "strip") {
									return { data: { ...user, email: undefined } };
								}
								return { data: { ...user, email: originalEmail } };
							},
							after: userUpdateAfter,
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const headers = new Headers();
		await client.signUp.email(
			{
				email: originalEmail,
				password: "password123",
				name: "Strip User",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		for (const nextMode of ["strip", "reset"] as const) {
			mode = nextMode;
			const res = await auth.handler(
				new Request("http://localhost:3000/api/auth/change-email", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						cookie: headers.get("cookie") || "",
					},
					body: JSON.stringify({
						newEmail: `suppressed-${nextMode}@example.com`,
					}),
				}),
			);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ status: true });
		}

		expect(sendVerificationEmail).not.toHaveBeenCalled();
		expect(userUpdateAfter).not.toHaveBeenCalled();
		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.email).toBe(originalEmail);
		const ctx = await auth.$context;
		expect(
			await ctx.internalAdapter.findUserByEmail("suppressed-strip@example.com"),
		).toBeNull();
		expect(
			await ctx.internalAdapter.findUserByEmail("suppressed-reset@example.com"),
		).toBeNull();
	});

	it("still propagates hook-thrown APIErrors in immediate changeEmail", async () => {
		const { APIError } = await import("@better-auth/core/error");
		const { client, cookieSetter } = await createCookieCacheInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				databaseHooks: {
					user: {
						update: {
							async before() {
								throw APIError.from("BAD_REQUEST", {
									code: "CUSTOM_EMAIL_CHANGE_ERROR",
									message: "Domain blocked",
								});
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const headers = new Headers();
		await client.signUp.email(
			{
				email: "api-error-change@example.com",
				password: "password123",
				name: "Error User",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		const res = await client.changeEmail({
			newEmail: "rejected@example.com",
			fetchOptions: { headers },
		});
		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: "CUSTOM_EMAIL_CHANGE_ERROR",
		});
	});

	it("rejects setPassword when account.create.before vetoes", async () => {
		let vetoAccountCreate = false;
		const { auth, signInWithTestUser } = await getTestInstance({
			databaseHooks: {
				account: {
					create: {
						async before(account) {
							if (vetoAccountCreate && account.providerId === "credential") {
								return false;
							}
						},
					},
				},
			},
		});

		const { headers, user } = await signInWithTestUser();
		const ctx = await auth.$context;
		await ctx.adapter.delete({
			model: "account",
			where: [
				{ field: "userId", value: user.id },
				{ field: "providerId", value: "credential" },
			],
		});
		vetoAccountCreate = true;

		await expect(
			auth.api.setPassword({
				body: { newPassword: "new-password-123" },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: { code: BASE_ERROR_CODES.FAILED_TO_UPDATE_USER.code },
		});

		const credential = await ctx.internalAdapter.findCredentialAccount(user.id);
		expect(credential).toBeNull();
	});

	it("uses the hook-transformed persisted email for cookie cache and verification email in immediate changeEmail", async () => {
		const sent: Array<{ email: string; token: string }> = [];
		const { client, cookieSetter } = await createCookieCacheInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				emailVerification: {
					async sendVerificationEmail({ user, token }) {
						sent.push({ email: user.email, token });
					},
				},
				databaseHooks: {
					user: {
						update: {
							async before(user) {
								if (typeof user.email === "string") {
									return {
										data: {
											...user,
											email: `canonical+${user.email}`,
										},
									};
								}
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const headers = new Headers();
		await client.signUp.email(
			{
				email: "unverified-transform@example.com",
				password: "password123",
				name: "Transform User",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		const res = await client.changeEmail({
			newEmail: "requested@example.com",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.status).toBe(true);
		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.email).toBe("canonical+requested@example.com");
		expect(sent).toHaveLength(1);
		expect(sent[0]?.email).toBe("canonical+requested@example.com");

		const verifyRes = await client.verifyEmail({
			query: { token: sent[0]!.token },
		});
		expect(verifyRes.data?.status).toBe(true);
	});

	it("rejects immediate changeEmail when adapter.update returns null and stored email did not change", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, client, cookieSetter } = await createCookieCacheInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				emailVerification: {
					sendVerificationEmail,
				},
			},
			{ disableTestUser: true },
		);

		const originalEmail = "unverified-noop@example.com";
		const headers = new Headers();
		await client.signUp.email(
			{
				email: originalEmail,
				password: "password123",
				name: "Noop User",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		const ctx = await auth.$context;
		const updateSpy = vi
			.spyOn(ctx.adapter, "update")
			.mockResolvedValueOnce(null);

		const res = await client.changeEmail({
			newEmail: "never-applied@example.com",
			fetchOptions: {
				headers,
				onSuccess: cookieSetter(headers),
			},
		});
		updateSpy.mockRestore();

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.FAILED_TO_UPDATE_USER.code,
		});
		expect(sendVerificationEmail).not.toHaveBeenCalled();

		const session = await client.getSession({
			fetchOptions: { headers },
		});
		expect(session.data?.user.email).toBe(originalEmail);
	});

	it("supports DB-less stateless updateUser with hook transformations and vetoes", async () => {
		let vetoUpdate = false;
		const { createAuthEndpoint } = await import("@better-auth/core/api");
		const { betterAuth } = await import("../../index");
		const { setSessionCookie } = await import("../../cookies");
		const now = new Date();
		const sessionUser = {
			id: "stateless-user-1",
			email: "stateless@example.com",
			name: "Initial Stateless",
			emailVerified: true,
			image: null,
			createdAt: now,
			updatedAt: now,
		};
		const sessionRecord = {
			id: "stateless-session-1",
			token: "stateless-session-token-1",
			userId: sessionUser.id,
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: now,
			updatedAt: now,
		};
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "stateless-update-user-test-secret-0123456789",
			session: cookieCacheSession,
			plugins: [
				{
					id: "seed-stateless-session",
					endpoints: {
						seedStatelessSession: createAuthEndpoint(
							"/seed-stateless-session",
							{ method: "POST" },
							async (ctx) => {
								await setSessionCookie(ctx, {
									session: sessionRecord,
									user: sessionUser,
								});
								return ctx.json({ ok: true });
							},
						),
					},
				},
			],
			databaseHooks: {
				user: {
					update: {
						async before(user) {
							if (vetoUpdate) {
								return false;
							}
							return {
								data: {
									...user,
									name: `Stateless:${user.name ?? ""}`,
								},
							};
						},
					},
				},
			},
		});

		const cookieJar = new Map<string, string>();
		const applySetCookies = (headers: Headers) => {
			for (const header of headers.getSetCookie()) {
				const pair = header.split(";")[0];
				if (!pair) continue;
				const eqIdx = pair.indexOf("=");
				if (eqIdx === -1) continue;
				cookieJar.set(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
			}
		};
		const buildCookieHeader = () =>
			Array.from(cookieJar.entries())
				.map(([k, v]) => `${k}=${v}`)
				.join("; ");

		// Seed stateless session cookies (user row is intentionally absent from memoryAdapter)
		const seedRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/seed-stateless-session", {
				method: "POST",
			}),
		);
		expect(seedRes.status).toBe(200);
		applySetCookies(seedRes.headers);

		// Normal stateless update succeeds and reflects user.update.before transformation
		const okRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/update-user", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: buildCookieHeader(),
				},
				body: JSON.stringify({ name: "Updated" }),
			}),
		);
		expect(okRes.status).toBe(200);
		applySetCookies(okRes.headers);

		const sessionAfterOk = await auth.api.getSession({
			headers: new Headers({ cookie: buildCookieHeader() }),
		});
		expect(sessionAfterOk?.user.name).toBe("Stateless:Updated");

		// Vetoed stateless update rejects and leaves cookie unchanged
		vetoUpdate = true;
		const vetoRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/update-user", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: buildCookieHeader(),
				},
				body: JSON.stringify({ name: "Vetoed" }),
			}),
		);
		expect(vetoRes.status).toBe(400);
		const sessionAfterVeto = await auth.api.getSession({
			headers: new Headers({ cookie: buildCookieHeader() }),
		});
		expect(sessionAfterVeto?.user.name).toBe("Stateless:Updated");
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc2606.html#section-2
 * @see https://www.rfc-editor.org/rfc/rfc6761.html#section-6.4
 */
describe("change-email reserved placeholder email guard", async () => {
	it("rejects changing email to a reserved placeholder domain without updating user or sending mail", async () => {
		const sendVerificationEmail = vi.fn();
		const { auth, client, cookieSetter } = await getTestInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
				emailVerification: {
					sendVerificationEmail,
				},
			},
			{ disableTestUser: true },
		);

		const headers = new Headers();
		const originalEmail = "real-user@example.com";
		await client.signUp.email(
			{
				email: originalEmail,
				password: "password123",
				name: "Real User",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		const res = await client.changeEmail({
			newEmail: "user@discord.placeholder.invalid",
			fetchOptions: { headers },
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 400,
			code: BASE_ERROR_CODES.INVALID_EMAIL.code,
		});
		expect(sendVerificationEmail).not.toHaveBeenCalled();

		const ctx = await auth.$context;
		expect(
			await ctx.internalAdapter.findUserByEmail(
				"user@discord.placeholder.invalid",
			),
		).toBeNull();
		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data?.user.email).toBe(originalEmail);
	});

	it("allows a user with an internal placeholder email to change to a normal email", async () => {
		const { auth, client, cookieSetter } = await getTestInstance(
			{
				user: {
					changeEmail: {
						enabled: true,
						updateEmailWithoutVerification: true,
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const passwordHash = await ctx.password.hash("password123");
		const placeholderEmail = "roblox-user-1@roblox.placeholder.invalid";
		const user = await ctx.internalAdapter.createUser(
			{
				email: placeholderEmail,
				name: "Roblox User",
				emailVerified: false,
			},
			{ method: "test" },
		);
		await ctx.internalAdapter.linkAccount({
			userId: user.id,
			providerId: "credential",
			accountId: user.id,
			password: passwordHash,
		});

		const headers = new Headers();
		await client.signIn.email(
			{
				email: placeholderEmail,
				password: "password123",
			},
			{ onSuccess: cookieSetter(headers) },
		);

		const res = await client.changeEmail({
			newEmail: "upgraded@example.com",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});

		expect(res.error).toBeNull();
		expect(res.data?.status).toBe(true);
		const updated = await ctx.internalAdapter.findUserById(user.id);
		expect(updated?.email).toBe("upgraded@example.com");
	});

	it("rejects redeeming a change-email verification token targeting a reserved placeholder email", async () => {
		const { auth, client } = await getTestInstance(
			{
				user: {
					changeEmail: { enabled: true },
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const user = await ctx.internalAdapter.createUser(
			{
				email: "existing@example.com",
				name: "Existing User",
				emailVerified: true,
			},
			{ method: "test" },
		);

		const token = await createEmailVerificationToken(
			ctx.secret,
			user.email,
			"user@roblox.placeholder.invalid",
			60,
			{
				requestType: "change-email-verification",
				userId: user.id,
			},
		);

		const res = await client.verifyEmail({
			query: { token },
		});

		expect(res.data).toBeNull();
		expect(res.error).toMatchObject({
			status: 401,
			code: BASE_ERROR_CODES.INVALID_EMAIL.code,
		});
		const persisted = await ctx.internalAdapter.findUserById(user.id);
		expect(persisted?.email).toBe("existing@example.com");
	});
});
