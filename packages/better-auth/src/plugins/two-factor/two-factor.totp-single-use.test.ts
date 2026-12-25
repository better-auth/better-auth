import type { BetterAuthOptions } from "@better-auth/core";
import type { SecondaryStorage } from "@better-auth/core/db";
import { createOTP } from "@better-auth/utils/otp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter } from "../../adapters/memory-adapter";
import { symmetricDecrypt, symmetricEncrypt } from "../../crypto";
import { convertSetCookieToCookie } from "../../test-utils/headers";
import { getTestInstance } from "../../test-utils/test-instance";
import { DEFAULT_SECRET } from "../../utils/constants";
import { TWO_FACTOR_ERROR_CODES, twoFactor } from ".";
import { createTotpCodes } from "./test-utils";
import type { TwoFactorTable } from "./types";

function createSecondaryStorage() {
	const values = new Map<string, { value: string; expiresAt: number | null }>();
	/** The live entry for `key`, dropping it first when its TTL has passed. */
	function live(key: string) {
		const entry = values.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
			values.delete(key);
			return undefined;
		}
		return entry;
	}
	function expiry(ttl: number | undefined) {
		return ttl ? Date.now() + ttl * 1000 : null;
	}
	const storage: SecondaryStorage = {
		get: (key) => live(key)?.value ?? null,
		getAndDelete: (key) => {
			const entry = live(key);
			values.delete(key);
			return entry?.value ?? null;
		},
		increment: (key, ttl) => {
			const entry = live(key);
			const value = Number(entry?.value ?? 0) + 1;
			// The TTL is only applied when the counter is created.
			values.set(key, {
				value: String(value),
				expiresAt: entry ? entry.expiresAt : expiry(ttl),
			});
			return value;
		},
		set: (key, value, ttl) => {
			values.set(key, { value, expiresAt: expiry(ttl) });
		},
		delete: (key) => {
			values.delete(key);
		},
	};
	return { storage, values };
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
 * A fixed secret with a known pair of neighbouring steps that share a code,
 * so the test does not search for one.
 */
const SHARED_CODE_SECRET = "fixture-secret-0";
const SHARED_CODE_STEP = 59_815_566;

async function useSecret(
	ctx: Awaited<ReturnType<typeof setup>>["ctx"],
	secret: string,
) {
	const rows = await ctx.adapter.findMany<TwoFactorTable>({
		model: "twoFactor",
	});
	expect(rows).toHaveLength(1);
	await ctx.adapter.update({
		model: "twoFactor",
		where: [{ field: "id", value: rows[0]!.id }],
		update: {
			secret: await symmetricEncrypt({ key: DEFAULT_SECRET, data: secret }),
		},
	});
}

/** Removes the used-step row that enrollment wrote, so no marker exists yet. */
async function clearUsedSteps(ctx: Awaited<ReturnType<typeof setup>>["ctx"]) {
	await ctx.adapter.deleteMany({
		model: "verification",
		where: [
			{ field: "identifier", operator: "starts_with", value: "totp-used:" },
		],
	});
	const left = await ctx.adapter.findMany<{ identifier: string }>({
		model: "verification",
	});
	expect(
		left.filter((row) => row.identifier.startsWith("totp-used:")),
	).toHaveLength(0);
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
		const { ctx, verify, startChallenge } = await setup();
		const secret = SHARED_CODE_SECRET;
		const step = SHARED_CODE_STEP;
		await useSecret(ctx, secret);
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
	])(
		"lets only one of two concurrent first verifications succeed with $name when no used-step row exists",
		async ({ options }) => {
			for (let round = 0; round < 5; round++) {
				const { ctx, codeAt, verify, startChallenge } = await setup(options());
				await clearUsedSteps(ctx);
				const code = await codeAt(0);
				const [first, second] = [
					await startChallenge(),
					await startChallenge(),
				];

				const responses = await Promise.all([
					verify(code, first),
					verify(code, second),
				]);

				expect(responses.map((response) => response.status).sort()).toEqual([
					200, 401,
				]);
				expect(responses.filter(hasSessionCookie)).toHaveLength(1);
			}
		},
	);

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

	it("stores the used-step row under an id of at most 36 characters", async () => {
		const { ctx, codeAt, verify, sessionHeaders } = await setup();
		expect((await verify(await codeAt(0), sessionHeaders)).status).toBe(200);
		const rows = await ctx.adapter.findMany<{ id: string; identifier: string }>(
			{
				model: "verification",
			},
		);
		const markers = rows.filter((row) =>
			row.identifier.startsWith("totp-used:"),
		);
		expect(markers).toHaveLength(1);
		expect(String(markers[0]!.id).length).toBeLessThanOrEqual(36);
	});

	it("drops steps past their retention window from the used-step row", async () => {
		const { ctx, codeAt, verify, sessionHeaders } = await setup();
		const markerSteps = async () => {
			const rows = await ctx.adapter.findMany<{
				identifier: string;
				value: string;
			}>({ model: "verification" });
			const markers = rows.filter((row) =>
				row.identifier.startsWith("totp-used:"),
			);
			expect(markers).toHaveLength(1);
			return JSON.parse(markers[0]!.value) as number[];
		};
		const start = Math.floor(Date.now() / 30_000);
		// Enrollment already spent the previous step.
		expect((await verify(await codeAt(0), sessionHeaders)).status).toBe(200);
		expect(await markerSteps()).toEqual([start - 1, start]);

		// Keep verifying so the row itself never expires.
		for (let offset = 1; offset <= 3; offset++) {
			vi.setSystemTime(
				new Date("2026-01-01T00:00:10.000Z").getTime() + offset * 30_000,
			);
			expect((await verify(await codeAt(0), sessionHeaders)).status).toBe(200);
		}
		// The enrollment step and the first step are now past their window.
		expect(await markerSteps()).toEqual([start + 1, start + 2, start + 3]);
	});

	it("gives back claimed steps when a later step of the same code is already used in secondary storage", async () => {
		const { storage } = createSecondaryStorage();
		const { ctx, verify, startChallenge } = await setup({
			secondaryStorage: storage,
		});
		await useSecret(ctx, SHARED_CODE_SECRET);
		const step = SHARED_CODE_STEP;
		const code = await createOTP(SHARED_CODE_SECRET).hotp(step);
		const row = (
			await ctx.adapter.findMany<TwoFactorTable>({ model: "twoFactor" })
		)[0];
		const prefix = `totp-used:${row!.id}`;

		// During `step + 1` the code matches both `step` and `step + 1`.
		vi.setSystemTime(new Date((step + 1) * 30_000 + 10_000));
		await storage.set(`${prefix}:${step + 1}`, "1", 300);
		await expectInvalidCode(await verify(code, await startChallenge()));
		expect(await storage.get(`${prefix}:${step}`)).toBeNull();

		// Once the later step is free again, the code still works.
		await storage.delete(`${prefix}:${step + 1}`);
		expect((await verify(code, await startChallenge())).status).toBe(200);
	});

	it("forgets secondary storage entries once their TTL has passed", async () => {
		const { storage } = createSecondaryStorage();
		await storage.set("a", "1", 10);
		await storage.increment("b", 10);
		vi.setSystemTime(Date.now() + 11_000);
		expect(await storage.get("a")).toBeNull();
		expect(await storage.getAndDelete("a")).toBeNull();
		// An expired counter starts over at 1.
		expect(await storage.increment("b", 10)).toBe(1);
	});

	it("lets only one of two concurrent first verifications succeed with serial ids when an insert is delayed", async () => {
		const { ctx, codeAt, verify, startChallenge } = await setup({
			advanced: { database: { generateId: "serial" } },
		});
		await clearUsedSteps(ctx);
		const code = await codeAt(0);
		const [first, second] = [await startChallenge(), await startChallenge()];

		// Hold back the first used-step insert until the other request has
		// inserted and finished. Its `createdAt` is still the earlier one.
		const adapter = ctx.adapter;
		const create = adapter.create.bind(adapter);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let delayed = false;
		const spy = vi.spyOn(adapter, "create").mockImplementation(async (data) => {
			const identifier = (data.data as { identifier?: unknown }).identifier;
			if (
				data.model === "verification" &&
				typeof identifier === "string" &&
				identifier.startsWith("totp-used:") &&
				!delayed
			) {
				delayed = true;
				await held;
			}
			return create(data);
		});
		let responses: Response[];
		try {
			const slow = verify(code, first);
			await vi.waitFor(() => expect(delayed).toBe(true));
			const fast = await verify(code, second);
			release();
			responses = [await slow, fast];
		} finally {
			release();
			spy.mockRestore();
		}

		expect(responses.map((response) => response.status).sort()).toEqual([
			200, 401,
		]);
		expect(responses.filter(hasSessionCookie)).toHaveLength(1);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/13533
 */
describe("createTotpCodes", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("advances the fake clock instead of waiting in real time", async () => {
		const step = Math.floor(Date.now() / 30_000);
		const nextTotp = createTotpCodes(SHARED_CODE_SECRET);
		await nextTotp();
		await nextTotp();
		await nextTotp();

		const started = performance.now();
		const fourth = await nextTotp();

		expect(performance.now() - started).toBeLessThan(2_000);
		expect(Date.now()).toBeGreaterThanOrEqual((step + 1) * 30_000);
		expect(fourth).toBe(await createOTP(SHARED_CODE_SECRET).hotp(step + 2));
	}, 3_000);

	it("skips a step whose code repeats the previous code", async () => {
		vi.setSystemTime(new Date((SHARED_CODE_STEP + 1) * 30_000 + 10_000));
		const nextTotp = createTotpCodes(SHARED_CODE_SECRET);

		const first = await nextTotp();
		const second = await nextTotp();

		expect(first).toBe(
			await createOTP(SHARED_CODE_SECRET).hotp(SHARED_CODE_STEP),
		);
		expect(second).not.toBe(first);
		expect(second).toBe(
			await createOTP(SHARED_CODE_SECRET).hotp(SHARED_CODE_STEP + 2),
		);
	});
});

function secondaryOnly(): Partial<BetterAuthOptions> {
	return { secondaryStorage: createSecondaryStorage().storage };
}
