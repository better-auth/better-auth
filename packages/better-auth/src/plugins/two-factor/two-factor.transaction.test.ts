import { createOTP } from "@better-auth/utils/otp";
import { describe, expect, it } from "vitest";
import { symmetricDecrypt } from "../../crypto";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { twoFactor, twoFactorClient } from ".";
import type { TwoFactorTable, UserWithTwoFactor } from "./types";

async function setup() {
	let failNextSessionCreate = false;
	const instance = await getTestInstance(
		{
			secret: DEFAULT_SECRET,
			plugins: [twoFactor()],
			databaseHooks: {
				session: {
					create: {
						async before() {
							if (failNextSessionCreate) {
								failNextSessionCreate = false;
								throw new Error("simulated database failure");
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
});
