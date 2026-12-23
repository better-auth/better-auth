import type { SecondaryStorage } from "@better-auth/core/db";
import { createOTP } from "@better-auth/utils/otp";
import { describe, expect, it } from "vitest";
import { symmetricDecrypt } from "../../crypto";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { twoFactor, twoFactorClient } from ".";
import type { TwoFactorTable, UserWithTwoFactor } from "./types";

function createMemoryStorage(): SecondaryStorage {
	const store = new Map<string, string>();
	return {
		get(key) {
			return store.get(key) ?? null;
		},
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
	};
}

async function setup(options?: { preservedSecondaryStorage?: boolean }) {
	let failNextSessionCreate = false;
	let cancelNextSessionCreate = false;
	let failNextSessionDelete = false;
	let failNextUserUpdateAfter = false;
	const instance = await getTestInstance(
		{
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
			...(options?.preservedSecondaryStorage
				? {
						secondaryStorage: createMemoryStorage(),
						session: {
							storeSessionInDatabase: true,
							preserveSessionInDatabase: true,
						},
					}
				: {}),
			databaseHooks: {
				session: {
					create: {
						async before() {
							if (failNextSessionCreate) {
								failNextSessionCreate = false;
								throw new Error("simulated database failure");
							}
							if (cancelNextSessionCreate) {
								cancelNextSessionCreate = false;
								return false;
							}
						},
					},
					delete: {
						async before() {
							if (failNextSessionDelete) {
								failNextSessionDelete = false;
								throw new Error("simulated database failure");
							}
						},
					},
				},
				user: {
					update: {
						async after() {
							if (failNextUserUpdateAfter) {
								failNextUserUpdateAfter = false;
								throw new Error("simulated after hook failure");
							}
						},
					},
				},
			},
		},
		{ clientOptions: { plugins: [twoFactorClient()] } },
	);
	const { client, testUser, cookieSetter, auth } = instance;
	const ctx = await auth.$context;
	const headers = new Headers();
	await client.signIn.email(
		{ email: testUser.email, password: testUser.password },
		{ onSuccess: cookieSetter(headers) },
	);
	const session = await client.getSession({ fetchOptions: { headers } });
	const userId = session.data!.user.id;

	const findUser = () =>
		ctx.adapter.findOne<UserWithTwoFactor>({
			model: "user",
			where: [{ field: "id", value: userId }],
		});
	const findTwoFactor = () =>
		ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
	const totpCode = async () => {
		const row = await findTwoFactor();
		const secret = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: row!.secret,
		});
		return createOTP(secret).totp();
	};

	return {
		...instance,
		headers,
		failNextSessionCreate: () => {
			failNextSessionCreate = true;
		},
		cancelNextSessionCreate: () => {
			cancelNextSessionCreate = true;
		},
		failNextSessionDelete: () => {
			failNextSessionDelete = true;
		},
		failNextUserUpdateAfter: () => {
			failNextUserUpdateAfter = true;
		},
		findUser,
		findTwoFactor,
		totpCode,
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/13085
 */
describe("two-factor state changes are atomic", () => {
	it("rolls back TOTP enrollment when a write fails, keeping the user signed in", async () => {
		const {
			client,
			testUser,
			headers,
			cookieSetter,
			failNextSessionCreate,
			findUser,
			findTwoFactor,
			totpCode,
		} = await setup();
		const enrollment = await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: { headers },
		});
		expect(enrollment.error).toBeNull();

		failNextSessionCreate();
		const failed = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers },
		});
		expect(failed.error?.status).toBe(500);

		expect((await findUser())?.twoFactorEnabled).toBe(false);
		expect((await findTwoFactor())?.verified).toBe(false);
		const stillSignedIn = await client.getSession({
			fetchOptions: { headers },
		});
		expect(stillSignedIn.data?.user.email).toBe(testUser.email);

		const retry = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(retry.error).toBeNull();
		expect((await findUser())?.twoFactorEnabled).toBe(true);
		expect((await findTwoFactor())?.verified).toBe(true);
	});

	it("rolls back disabling two-factor when a write fails, keeping the user signed in", async () => {
		const {
			client,
			testUser,
			headers,
			cookieSetter,
			failNextSessionCreate,
			findUser,
			findTwoFactor,
			totpCode,
		} = await setup();
		await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: { headers },
		});
		const verified = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(verified.error).toBeNull();

		failNextSessionCreate();
		const failed = await client.twoFactor.disable({
			password: testUser.password,
			fetchOptions: { headers },
		});
		expect(failed.error?.status).toBe(500);

		expect((await findUser())?.twoFactorEnabled).toBe(true);
		expect((await findTwoFactor())?.verified).toBe(true);
		const stillSignedIn = await client.getSession({
			fetchOptions: { headers },
		});
		expect(stillSignedIn.data?.user.email).toBe(testUser.email);

		const retry = await client.twoFactor.disable({
			password: testUser.password,
			fetchOptions: { headers },
		});
		expect(retry.data?.status).toBe(true);
		expect((await findUser())?.twoFactorEnabled).toBe(false);
		expect(await findTwoFactor()).toBeNull();
	});

	it("rolls back when a session.create.before hook cancels the new session, keeping the user signed in", async () => {
		const {
			client,
			testUser,
			headers,
			cancelNextSessionCreate,
			findUser,
			findTwoFactor,
			totpCode,
		} = await setup();
		await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: { headers },
		});

		cancelNextSessionCreate();
		const failed = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers },
		});
		expect(failed.error?.status).toBe(500);

		expect((await findUser())?.twoFactorEnabled).toBe(false);
		expect((await findTwoFactor())?.verified).toBe(false);
		const stillSignedIn = await client.getSession({
			fetchOptions: { headers },
		});
		expect(stillSignedIn.data?.user.email).toBe(testUser.email);
	});

	it("sets the new session cookie when a user.update.after hook fails after commit", async () => {
		const {
			client,
			testUser,
			headers,
			cookieSetter,
			failNextUserUpdateAfter,
			findUser,
			totpCode,
		} = await setup();
		await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: { headers },
		});
		const previous = await client.getSession({ fetchOptions: { headers } });

		failNextUserUpdateAfter();
		const verified = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(verified.error).toBeNull();
		expect((await findUser())?.twoFactorEnabled).toBe(true);

		const current = await client.getSession({ fetchOptions: { headers } });
		expect(current.data?.user.email).toBe(testUser.email);
		expect(current.data?.session.token).not.toBe(previous.data?.session.token);
	});

	it("keeps the session in secondary storage when the swap rolls back", async () => {
		const {
			client,
			testUser,
			headers,
			cookieSetter,
			failNextSessionDelete,
			findUser,
			findTwoFactor,
			totpCode,
		} = await setup({ preservedSecondaryStorage: true });
		await client.twoFactor.enable({
			password: testUser.password,
			fetchOptions: { headers },
		});

		failNextSessionDelete();
		const failed = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers },
		});
		expect(failed.error?.status).toBe(500);

		expect((await findUser())?.twoFactorEnabled).toBe(false);
		expect((await findTwoFactor())?.verified).toBe(false);
		const stillSignedIn = await client.getSession({
			fetchOptions: { headers },
		});
		expect(stillSignedIn.data?.user.email).toBe(testUser.email);

		const retry = await client.twoFactor.verifyTotp({
			code: await totpCode(),
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(retry.error).toBeNull();
		expect((await findUser())?.twoFactorEnabled).toBe(true);
	});
});
