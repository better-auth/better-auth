import { createHmac } from "node:crypto";
import type { BetterAuthOptions } from "@better-auth/core";
import type { SecondaryStorage } from "@better-auth/core/db";
import { createOTP } from "@better-auth/utils/otp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../adapters/memory-adapter";
import { symmetricDecrypt } from "../../crypto";
import { convertSetCookieToCookie } from "../../test-utils/headers";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { TWO_FACTOR_ERROR_CODES, twoFactor } from ".";
import type { TwoFactorTable } from "./types";

function createSecondaryStorage(): SecondaryStorage {
	const values = new Map<string, string>();
	return {
		get: (key) => values.get(key) ?? null,
		getAndDelete: (key) => {
			const value = values.get(key) ?? null;
			values.delete(key);
			return value;
		},
		increment: (key) => {
			const value = Number(values.get(key) ?? 0) + 1;
			values.set(key, String(value));
			return value;
		},
		set: (key, value) => {
			values.set(key, value);
		},
		delete: (key) => {
			values.delete(key);
		},
	};
}

async function setup(options: Partial<BetterAuthOptions> = {}) {
	const { auth, signInWithTestUser, testUser } = await getTestInstance({
		secret: DEFAULT_SECRET,
		...options,
		plugins: [twoFactor()],
	});
	const { headers, user } = await signInWithTestUser();
	await auth.api.enableTwoFactor({
		body: { password: testUser.password },
		headers,
	});
	const ctx = await auth.$context;
	const row = await ctx.adapter.findOne<TwoFactorTable>({
		model: "twoFactor",
		where: [{ field: "userId", value: user.id }],
	});
	const secret = await symmetricDecrypt({
		key: DEFAULT_SECRET,
		data: row!.secret,
	});

	/** The code for the time step `offset` steps from the current one. */
	function codeAt(offset: number) {
		return createOTP(secret).hotp(Math.floor(Date.now() / 30_000) + offset);
	}

	function verify(code: string, requestHeaders: Headers) {
		return auth.api.verifyTOTP({
			body: { code },
			headers: requestHeaders,
			asResponse: true,
		});
	}

	const enrollCode = await codeAt(-1);
	const enrolled = await verify(enrollCode, headers);
	expect(enrolled.status).toBe(200);
	const sessionHeaders = convertSetCookieToCookie(enrolled.headers);

	async function startChallenge() {
		const signIn = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			asResponse: true,
		});
		expect(await signIn.json()).toMatchObject({ twoFactorRedirect: true });
		return convertSetCookieToCookie(signIn.headers);
	}

	return {
		ctx,
		secret,
		codeAt,
		verify,
		enrollCode,
		sessionHeaders,
		startChallenge,
	};
}

/**
 * Finds the first step from `from` whose six-digit code equals the next
 * step's code. Synchronous HMAC keeps the one-in-a-million search fast.
 */
function findStepSharingNextCode(secret: string, from: number) {
	const code = (step: number) => {
		const counter = Buffer.alloc(8);
		counter.writeBigUInt64BE(BigInt(step));
		const mac = createHmac("sha1", secret).update(counter).digest();
		const value = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff;
		return String(value % 1_000_000).padStart(6, "0");
	};
	let previous = code(from);
	for (let step = from; ; step++) {
		const next = code(step + 1);
		if (previous === next) return step;
		previous = next;
	}
}

function hasSessionCookie(response: Response) {
	return response.headers
		.getSetCookie()
		.some((cookie) => cookie.startsWith("better-auth.session_token="));
}

async function expectInvalidCode(response: Response) {
	expect(response.status).toBe(401);
	expect(hasSessionCookie(response)).toBe(false);
	expect(await response.json()).toMatchObject({
		code: "INVALID_CODE",
		message: TWO_FACTOR_ERROR_CODES.INVALID_CODE.message,
	});
}

/**
 * @see https://github.com/better-auth/better-auth/issues/13533
 */
describe("TOTP codes verify only once", () => {
	beforeEach(() => {
		// Ten seconds into a time step, so a test cannot cross a step boundary.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("rejects a reused code on the step-up path", async () => {
		const { codeAt, verify, sessionHeaders } = await setup();
		const code = await codeAt(0);

		expect((await verify(code, sessionHeaders)).status).toBe(200);
		await expectInvalidCode(await verify(code, sessionHeaders));
		expect((await verify(await codeAt(1), sessionHeaders)).status).toBe(200);
	});

	it("rejects a code used on one sign-in challenge on the next challenge", async () => {
		const { codeAt, verify, startChallenge } = await setup();
		const code = await codeAt(0);

		const first = await verify(code, await startChallenge());
		expect(first.status).toBe(200);
		expect(hasSessionCookie(first)).toBe(true);

		const challenge = await startChallenge();
		await expectInvalidCode(await verify(code, challenge));
		// The rejection counted as one failed attempt, so the same challenge
		// still accepts an unused code.
		const fresh = await verify(await codeAt(1), challenge);
		expect(fresh.status).toBe(200);
		expect(hasSessionCookie(fresh)).toBe(true);
	});

	it("rejects the code that completed enrollment", async () => {
		const { verify, enrollCode, sessionHeaders, startChallenge } =
			await setup();

		await expectInvalidCode(await verify(enrollCode, await startChallenge()));
		await expectInvalidCode(await verify(enrollCode, sessionHeaders));
	});

	it("accepts a code from the previous step once", async () => {
		const { codeAt, verify, startChallenge } = await setup();
		vi.setSystemTime(new Date("2026-01-01T00:00:40.000Z"));
		const previous = await codeAt(-1);

		expect((await verify(previous, await startChallenge())).status).toBe(200);
		await expectInvalidCode(await verify(previous, await startChallenge()));
	});

	it("spends every step that shares the accepted code", async () => {
		const { secret, verify, startChallenge } = await setup();
		const step = findStepSharingNextCode(
			secret,
			Math.floor(Date.now() / 30_000) + 2,
		);
		const code = await createOTP(secret).hotp(step);
		expect(await createOTP(secret).hotp(step + 1)).toBe(code);

		// During `step + 1` the code matches both `step` and `step + 1`.
		vi.setSystemTime(new Date((step + 1) * 30_000 + 10_000));
		expect((await verify(code, await startChallenge())).status).toBe(200);

		// During `step + 2` only `step + 1` is still in the window.
		vi.setSystemTime(new Date((step + 2) * 30_000 + 10_000));
		await expectInvalidCode(await verify(code, await startChallenge()));
	}, 60_000);

	it("lets only one of two concurrent sign-ins with the same code succeed", async () => {
		const { codeAt, verify, startChallenge } = await setup();
		const code = await codeAt(0);
		const [first, second] = [await startChallenge(), await startChallenge()];

		const responses = await Promise.all([
			verify(code, first),
			verify(code, second),
		]);

		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 401,
		]);
		expect(responses.filter(hasSessionCookie)).toHaveLength(1);
	});

	it("keeps the attempt when the used step cannot be recorded", async () => {
		const { ctx, codeAt, verify, startChallenge } = await setup();
		const code = await codeAt(0);
		const challenge = await startChallenge();
		const create = vi
			.spyOn(ctx.adapter, "incrementOne")
			.mockRejectedValueOnce(new Error("database unavailable"));

		try {
			await expect(verify(code, challenge)).rejects.toThrow(
				"database unavailable",
			);
		} finally {
			create.mockRestore();
		}
		const retried = await verify(code, challenge);
		expect(retried.status).toBe(200);
		expect(hasSessionCookie(retried)).toBe(true);
	});

	it("refuses the code when a hook cancels the used-step record", async () => {
		const { auth, signInWithTestUser, testUser } = await getTestInstance({
			secret: DEFAULT_SECRET,
			databaseHooks: {
				verification: {
					create: {
						before: async (verification) => {
							if (verification.identifier.startsWith("totp-used:")) {
								return false;
							}
						},
					},
				},
			},
			plugins: [twoFactor()],
		});
		const { headers, user } = await signInWithTestUser();
		await auth.api.enableTwoFactor({
			body: { password: testUser.password },
			headers,
		});
		const ctx = await auth.$context;
		const row = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		const secret = await symmetricDecrypt({
			key: DEFAULT_SECRET,
			data: row!.secret,
		});
		const code = await createOTP(secret).hotp(
			Math.floor(Date.now() / 30_000) - 1,
		);

		await expect(
			auth.api.verifyTOTP({ body: { code }, headers, asResponse: true }),
		).rejects.toThrow("cancelled the record of a used TOTP code");
		const after = await ctx.adapter.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: user.id }],
		});
		expect(after!.verified).not.toBe(true);
	});

	it("lets only one of two concurrent sign-ins succeed with serial ids", async () => {
		const { codeAt, verify, startChallenge } = await setup({
			advanced: { database: { generateId: "serial" } },
		});
		const code = await codeAt(0);
		const [first, second] = [await startChallenge(), await startChallenge()];

		const responses = await Promise.all([
			verify(code, first),
			verify(code, second),
		]);

		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 401,
		]);
	});

	it.for([
		{ name: "default ids", options: () => ({}) },
		{
			name: "serial ids",
			options: () => ({
				advanced: { database: { generateId: "serial" as const } },
			}),
		},
		{
			name: "custom ids",
			options: () => ({
				advanced: {
					database: { generateId: () => crypto.randomUUID() },
				},
			}),
		},
		{ name: "secondary storage", options: () => secondaryOnly() },
	])(
		"lets exactly one of six concurrent sign-ins with the same code succeed with $name",
		async ({ options }) => {
			for (let round = 0; round < 5; round++) {
				const { codeAt, verify, startChallenge } = await setup(options());
				const code = await codeAt(0);
				const challenges = await Promise.all(
					Array.from({ length: 6 }, () => startChallenge()),
				);

				const responses = await Promise.all(
					challenges.map((headers) => verify(code, headers)),
				);

				expect(
					responses.filter((response) => response.status === 200),
				).toHaveLength(1);
				expect(responses.filter(hasSessionCookie)).toHaveLength(1);
			}
		},
	);

	it("lets concurrent sign-ins with different codes both succeed", async () => {
		const { codeAt, verify, startChallenge } = await setup();
		const [first, second] = [await startChallenge(), await startChallenge()];

		const responses = await Promise.all([
			verify(await codeAt(0), first),
			verify(await codeAt(1), second),
		]);

		expect(responses.map((response) => response.status)).toEqual([200, 200]);
	});

	it("still rejects reuse after the two-factor record is re-read from the database", async () => {
		const { ctx, codeAt, verify, startChallenge } = await setup();
		const code = await codeAt(0);
		expect((await verify(code, await startChallenge())).status).toBe(200);
		const rows = await ctx.adapter.findMany<{ identifier: string }>({
			model: "verification",
		});
		expect(
			rows.filter((row) => row.identifier.startsWith("totp-used:")),
		).toHaveLength(1);
		await expectInvalidCode(await verify(code, await startChallenge()));
	});

	it("accepts a new code after the earlier used-step record expired", async () => {
		const { codeAt, verify, startChallenge, sessionHeaders } = await setup();
		expect((await verify(await codeAt(0), sessionHeaders)).status).toBe(200);

		vi.setSystemTime(new Date("2026-01-01T00:10:10.000Z"));
		const later = await codeAt(0);
		expect((await verify(later, await startChallenge())).status).toBe(200);
		await expectInvalidCode(await verify(later, await startChallenge()));
	});

	it.for([
		{ name: "secondary storage", options: () => secondaryOnly() },
		{
			name: "secondary storage mirrored to the database",
			options: () => ({
				...secondaryOnly(),
				verification: { storeInDatabase: true },
			}),
		},
		{
			name: "serial ids",
			options: () => ({
				advanced: { database: { generateId: "serial" as const } },
			}),
		},
		{
			name: "custom ids",
			options: () => ({
				advanced: {
					database: { generateId: () => crypto.randomUUID() },
				},
			}),
		},
		{
			name: "hashed verification identifiers",
			options: () => ({
				verification: { storeIdentifier: "hashed" as const },
			}),
		},
		{
			name: "the memory adapter",
			options: () => ({
				database: memoryAdapter({
					user: [],
					session: [],
					account: [],
					verification: [],
					twoFactor: [],
				}),
			}),
		},
	])("rejects a reused code with $name", async ({ options }) => {
		const { codeAt, verify, startChallenge, sessionHeaders } = await setup(
			options(),
		);
		const code = await codeAt(0);

		expect((await verify(code, await startChallenge())).status).toBe(200);
		await expectInvalidCode(await verify(code, await startChallenge()));
		await expectInvalidCode(await verify(code, sessionHeaders));
	});

	it("lets only one of two concurrent sign-ins succeed with secondary storage", async () => {
		const { codeAt, verify, startChallenge } = await setup(secondaryOnly());
		const code = await codeAt(0);
		const [first, second] = [await startChallenge(), await startChallenge()];

		const responses = await Promise.all([
			verify(code, first),
			verify(code, second),
		]);

		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 401,
		]);
	});
});

function secondaryOnly(): Partial<BetterAuthOptions> {
	return { secondaryStorage: createSecondaryStorage() };
}
