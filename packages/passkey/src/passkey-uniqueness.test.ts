import { memoryAdapter } from "better-auth/adapters/memory";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { createAuthenticator } from "../test/webauthn";
import { passkey } from ".";
import type { Passkey } from "./types";

const ORIGIN = "http://localhost:3000";
const RP_ID = "localhost";

type FetchErrorBody = {
	code?: string;
	message?: string;
};

/**
 * @see https://www.w3.org/TR/webauthn-3/#sctn-registering-a-new-credential
 */
describe("passkey credentialID logical uniqueness", () => {
	async function registerChallenge(
		client: Awaited<ReturnType<typeof getTestInstance>>["client"],
		cookieSetter: Awaited<ReturnType<typeof getTestInstance>>["cookieSetter"],
		headers: Headers,
	) {
		const res = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-register-options",
			{
				method: "GET",
				headers,
				onResponse: cookieSetter(headers),
			},
		);
		expect(res.error).toBeNull();
		return res.data!.challenge;
	}

	async function authChallenge(
		client: Awaited<ReturnType<typeof getTestInstance>>["client"],
		cookieSetter: Awaited<ReturnType<typeof getTestInstance>>["cookieSetter"],
		headers: Headers,
	) {
		const res = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-authenticate-options",
			{
				method: "GET",
				headers,
				onResponse: cookieSetter(headers),
			},
		);
		expect(res.error).toBeNull();
		return res.data!.challenge;
	}

	it("rejects sequential duplicate credentialID registration for same and different users before afterVerification", async () => {
		let afterVerificationCalls = 0;
		const { auth, client, signInWithTestUser, signInWithUser, cookieSetter } =
			await getTestInstance({
				plugins: [
					passkey({
						origin: ORIGIN,
						rpID: RP_ID,
						registration: {
							afterVerification: async () => {
								afterVerificationCalls++;
							},
						},
					}),
				],
			});

		const authenticator = await createAuthenticator(RP_ID);
		const { headers: userAHeaders, user: userA } = await signInWithTestUser();
		userAHeaders.set("origin", ORIGIN);

		// First registration succeeds.
		const challenge1 = await registerChallenge(
			client,
			cookieSetter,
			userAHeaders,
		);
		const firstReg = await client.$fetch<Passkey>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userAHeaders,
				body: {
					response: authenticator.register(challenge1, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(firstReg.error).toBeNull();
		expect(afterVerificationCalls).toBe(1);

		// Same user registering the same credentialID is rejected before afterVerification.
		const challenge2 = await registerChallenge(
			client,
			cookieSetter,
			userAHeaders,
		);
		const sameUserDup = await client.$fetch<Passkey, FetchErrorBody>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userAHeaders,
				body: {
					response: authenticator.register(challenge2, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(sameUserDup.error?.status).toBe(400);
		expect(sameUserDup.error?.code).toBe("PREVIOUSLY_REGISTERED");
		expect(afterVerificationCalls).toBe(1);

		// Consumed challenge cannot be replayed.
		const replay = await client.$fetch<Passkey, FetchErrorBody>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userAHeaders,
				body: {
					response: authenticator.register(challenge2, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(replay.error?.status).toBe(400);
		expect(replay.error?.code).toBe("CHALLENGE_NOT_FOUND");

		// A different user registering the same credentialID gets the same error
		// and does not overwrite userA's passkey.
		await auth.api.signUpEmail({
			body: {
				email: "user-b@example.com",
				password: "password123",
				name: "User B",
			},
		});
		const { headers: userBHeaders } = await signInWithUser(
			"user-b@example.com",
			"password123",
		);
		userBHeaders.set("origin", ORIGIN);
		const challenge3 = await registerChallenge(
			client,
			cookieSetter,
			userBHeaders,
		);
		const crossUserDup = await client.$fetch<Passkey, FetchErrorBody>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userBHeaders,
				body: {
					response: authenticator.register(challenge3, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(crossUserDup.error?.status).toBe(400);
		expect(crossUserDup.error?.code).toBe("PREVIOUSLY_REGISTERED");
		expect(afterVerificationCalls).toBe(1);

		const ctx = await auth.$context;
		const rows = await ctx.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: authenticator.id }],
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]!.userId).toBe(userA.id);
	});

	it("deletes a late-committing createSession registration and revokes its session when another registration commits first", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			passkey: [],
		};

		const { auth, client, signInWithTestUser, signInWithUser, cookieSetter } =
			await getTestInstance({
				database: memoryAdapter(store, { debugLogs: false }),
				plugins: [
					passkey({
						origin: ORIGIN,
						rpID: RP_ID,
					}),
				],
			});

		const authenticator = await createAuthenticator(RP_ID);
		const { headers: userAHeaders, user: userA } = await signInWithTestUser();
		userAHeaders.set("origin", ORIGIN);
		const { user: userB } = await auth.api.signUpEmail({
			body: {
				email: "race-b@example.com",
				password: "password123",
				name: "Race B",
			},
		});
		const { headers: userBHeaders } = await signInWithUser(
			"race-b@example.com",
			"password123",
		);
		userBHeaders.set("origin", ORIGIN);

		const challengeA = await registerChallenge(
			client,
			cookieSetter,
			userAHeaders,
		);
		const challengeB = await registerChallenge(
			client,
			cookieSetter,
			userBHeaders,
		);

		const ctx = await auth.$context;
		const sessionsBeforeB = await ctx.adapter.count({
			model: "session",
			where: [{ field: "userId", value: userB.id }],
		});

		// Pause userB's createSession transaction right after its passkey and session
		// are inserted, let userA register and commit first, then let userB commit.
		let userBInserted!: () => void;
		const bInserted = new Promise<void>((resolve) => {
			userBInserted = resolve;
		});
		let allowBCommit!: () => void;
		const releaseBCommit = new Promise<void>((resolve) => {
			allowBCommit = resolve;
		});
		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		let pausedOnce = false;
		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation((async (
				cb: Parameters<typeof originalTransaction>[0],
			) => {
				return originalTransaction(async (trx) => {
					const result = await cb(trx);
					if (!pausedOnce) {
						pausedOnce = true;
						userBInserted();
						await releaseBCommit;
					}
					return result;
				});
			}) as typeof originalTransaction);

		let setCookieOnB: string | null = null;
		const regBPromise = client.$fetch<Passkey, FetchErrorBody>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userBHeaders,
				body: {
					createSession: true,
					response: authenticator.register(challengeB, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
				onResponse(resCtx) {
					setCookieOnB = resCtx.response.headers.get("set-cookie");
				},
			},
		);

		await bInserted;

		// UserA registers outside a transaction and commits while userB is paused.
		const regA = await client.$fetch<Passkey, FetchErrorBody>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userAHeaders,
				body: {
					response: authenticator.register(challengeA, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(regA.error).toBeNull();

		// Release userB's transaction; its after-commit check must delete userB's
		// passkey, revoke userB's newly created session, and return 400.
		allowBCommit();
		const regB = await regBPromise;
		txSpy.mockRestore();

		expect(regB.error?.status).toBe(400);
		expect(regB.error?.code).toBe("PREVIOUSLY_REGISTERED");
		expect(setCookieOnB).toBeNull();

		const rows = await ctx.adapter.findMany<Passkey>({
			model: "passkey",
			where: [{ field: "credentialID", value: authenticator.id }],
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]!.id).toBe(regA.data!.id);
		expect(rows[0]!.userId).toBe(userA.id);

		const sessionsAfterB = await ctx.adapter.count({
			model: "session",
			where: [{ field: "userId", value: userB.id }],
		});
		expect(sessionsAfterB).toBe(sessionsBeforeB);
	});

	it("does not map a unique violation from createSession to PREVIOUSLY_REGISTERED", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			passkey: [],
		};

		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance({
				database: memoryAdapter(store, { debugLogs: false }),
				plugins: [
					passkey({
						origin: ORIGIN,
						rpID: RP_ID,
					}),
				],
			});

		const authenticator = await createAuthenticator(RP_ID);
		const { headers } = await signInWithTestUser();
		headers.set("origin", ORIGIN);

		const challenge = await registerChallenge(client, cookieSetter, headers);
		const ctx = await auth.$context;

		// Simulate a non-transactional adapter so the inserted passkey remains
		// visible when createSession throws an unrelated unique violation.
		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (cb) => cb(ctx.adapter));
		const sessionSpy = vi
			.spyOn(ctx.internalAdapter, "createSession")
			.mockRejectedValueOnce(
				Object.assign(
					new Error("duplicate key value violates unique constraint"),
					{
						code: "23505",
					},
				),
			);

		try {
			const res = await client.$fetch<Passkey, FetchErrorBody>(
				"/passkey/verify-registration",
				{
					method: "POST",
					headers,
					body: {
						createSession: true,
						response: authenticator.register(challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				},
			);
			expect(res.error?.status).toBe(500);
			expect(res.error?.code).toBe("FAILED_TO_VERIFY_REGISTRATION");
		} finally {
			sessionSpy.mockRestore();
			txSpy.mockRestore();
		}
	});

	it("maps a unique violation from passkey insert to PREVIOUSLY_REGISTERED when a conflicting row exists", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance({
				plugins: [
					passkey({
						origin: ORIGIN,
						rpID: RP_ID,
					}),
				],
			});

		const authenticator = await createAuthenticator(RP_ID);
		const { headers, user } = await signInWithTestUser();
		headers.set("origin", ORIGIN);

		const challenge = await registerChallenge(client, cookieSetter, headers);
		const ctx = await auth.$context;

		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let insertedWinner = false;
		const createSpy = vi
			.spyOn(ctx.adapter, "create")
			.mockImplementation((async (
				args: Parameters<typeof originalCreate>[0],
			) => {
				if (args.model === "passkey" && !insertedWinner) {
					insertedWinner = true;
					await originalCreate({
						model: "passkey",
						data: {
							...(args.data as Record<string, unknown>),
							userId: user.id,
						},
					});
					throw Object.assign(
						new Error("duplicate key value violates unique constraint"),
						{ code: "23505" },
					);
				}
				return originalCreate(args);
			}) as typeof originalCreate);

		try {
			const res = await client.$fetch<Passkey, FetchErrorBody>(
				"/passkey/verify-registration",
				{
					method: "POST",
					headers,
					body: {
						response: authenticator.register(challenge, {
							origin: ORIGIN,
							userVerified: true,
						}),
					},
				},
			);
			expect(res.error?.status).toBe(400);
			expect(res.error?.code).toBe("PREVIOUSLY_REGISTERED");
		} finally {
			createSpy.mockRestore();
		}
	});

	it("rejects authentication and step-up when duplicate credentialID rows exist and recovers after deleting one", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance({
				advanced: { database: { defaultFindManyLimit: 1 } },
				plugins: [
					passkey({
						origin: ORIGIN,
						rpID: RP_ID,
						stepUp: {
							enabled: true,
							authorizeFirstPasskey: async () => true,
						},
					}),
				],
			});

		const authenticator = await createAuthenticator(RP_ID);
		const { headers: userAHeaders, user: userA } = await signInWithTestUser();
		userAHeaders.set("origin", ORIGIN);

		const regChallenge = await registerChallenge(
			client,
			cookieSetter,
			userAHeaders,
		);
		const registered = await client.$fetch<Passkey>(
			"/passkey/verify-registration",
			{
				method: "POST",
				headers: userAHeaders,
				body: {
					response: authenticator.register(regChallenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(registered.error).toBeNull();
		const originalRow = registered.data!;

		// Seed a cross-user duplicate row with the same credentialID.
		const { user: userB } = await auth.api.signUpEmail({
			body: {
				email: "dup-auth-b@example.com",
				password: "password123",
				name: "Dup Auth B",
			},
		});
		const ctx = await auth.$context;
		const duplicateRow = await ctx.adapter.create<Omit<Passkey, "id">, Passkey>(
			{
				model: "passkey",
				data: {
					userId: userB.id,
					credentialID: originalRow.credentialID,
					publicKey: originalRow.publicKey,
					counter: 0,
					deviceType: originalRow.deviceType,
					backedUp: originalRow.backedUp,
					transports: originalRow.transports,
					createdAt: new Date(),
				},
			},
		);

		// Authentication must reject duplicate credentialID rows instead of picking the first row.
		const anonHeaders = new Headers({ origin: ORIGIN });
		const signInChallenge = await authChallenge(
			client,
			cookieSetter,
			anonHeaders,
		);
		const authRes = await client.$fetch<unknown, FetchErrorBody>(
			"/passkey/verify-authentication",
			{
				method: "POST",
				headers: anonHeaders,
				body: {
					response: authenticator.assert(signInChallenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(authRes.error?.status).toBe(401);
		expect(authRes.error?.code).toBe("AUTHENTICATION_FAILED");

		// Counter must not advance on rejected assertion.
		const storedOriginal = await ctx.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "id", value: originalRow.id }],
		});
		expect(storedOriginal?.counter).toBe(0);

		// Step-up for userA must also reject the cross-user duplicate credentialID.
		const stepUpOpts = await client.$fetch<{ challenge: string }>(
			"/passkey/generate-step-up-options",
			{
				method: "POST",
				headers: userAHeaders,
				body: { action: "sensitive-op" },
				onResponse: cookieSetter(userAHeaders),
			},
		);
		expect(stepUpOpts.error).toBeNull();
		await expect(
			auth.api.verifyPasskeyStepUp({
				headers: userAHeaders,
				body: {
					action: "sensitive-op",
					response: authenticator.assert(stepUpOpts.data!.challenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			}),
		).rejects.toMatchObject({
			status: "UNAUTHORIZED",
			body: { code: "AUTHENTICATION_FAILED" },
		});

		// Removing the duplicate row restores normal authentication for userA.
		await ctx.adapter.delete({
			model: "passkey",
			where: [{ field: "id", value: duplicateRow.id }],
		});
		const cleanHeaders = new Headers({ origin: ORIGIN });
		const cleanChallenge = await authChallenge(
			client,
			cookieSetter,
			cleanHeaders,
		);
		const cleanAuth = await client.$fetch<{ user: { id: string } }>(
			"/passkey/verify-authentication",
			{
				method: "POST",
				headers: cleanHeaders,
				body: {
					response: authenticator.assert(cleanChallenge, {
						origin: ORIGIN,
						userVerified: true,
					}),
				},
			},
		);
		expect(cleanAuth.error).toBeNull();
		expect(cleanAuth.data?.user.id).toBe(userA.id);
	});
});
