import { createOTP } from "@better-auth/utils/otp";
import { describe, expect, it } from "vitest";
import { symmetricDecrypt } from "../../crypto";
import { convertSetCookieToCookie } from "../../test-utils/headers";
import { getTestInstance } from "../../test-utils/test-instance";
import type { User } from "../../types";
import { DEFAULT_SECRET } from "../../utils/constants";
import { TWO_FACTOR_ERROR_CODES, twoFactor } from ".";
import { DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS } from "./constant";
import type { TwoFactorOptions, TwoFactorTable } from "./types";

/**
 * A single 2FA sign-in challenge must grant only a bounded number of guesses.
 * `verify-otp` already consumes its code row and caps attempts; `verify-totp`
 * and `verify-backup-code` had no per-challenge cap, so one live challenge could
 * absorb unlimited guesses against the TOTP code space (or the backup-code set)
 * for the full challenge TTL.
 */

/**
 * Returns codes for successive unused TOTP steps in the acceptance window,
 * since each step verifies only once.
 */
function createTotpCodes(secret: string) {
	let lastStep = Number.NEGATIVE_INFINITY;
	return async () => {
		// Near a step boundary, wait for the next step so the returned code
		// cannot age out of the window before the request checks it.
		const remaining = 30_000 - (Date.now() % 30_000);
		if (remaining < 2_000) {
			await new Promise((resolve) => setTimeout(resolve, remaining + 50));
		}
		const current = Math.floor(Date.now() / 30_000);
		const step = Math.max(current - 1, lastStep + 1);
		if (step > current + 1) {
			throw new Error("no unused TOTP step left in the window");
		}
		lastStep = step;
		return createOTP(secret).hotp(step);
	};
}

async function setupTwoFactorChallenge(twoFactorOptions?: TwoFactorOptions) {
	const { auth, signInWithTestUser, testUser, db } = await getTestInstance({
		secret: DEFAULT_SECRET,
		plugins: [twoFactor(twoFactorOptions)],
	});
	const { headers } = await signInWithTestUser();
	const dbUser = await db.findOne<User>({
		model: "user",
		where: [{ field: "email", value: testUser.email }],
	});
	const userId = dbUser?.id as string;
	const enrollment = await auth.api.enableTwoFactor({
		body: { password: testUser.password },
		headers,
	});
	if (enrollment.method !== "totp") {
		throw new Error("expected totp enrollment");
	}
	const row = await db.findOne<TwoFactorTable>({
		model: "twoFactor",
		where: [{ field: "userId", value: userId }],
	});
	const secret = await symmetricDecrypt({
		key: DEFAULT_SECRET,
		data: row!.secret,
	});
	const nextTotp = createTotpCodes(secret);
	await auth.api.verifyTOTP({
		body: { code: await nextTotp() },
		headers,
	});

	async function startChallenge(): Promise<Headers> {
		const signIn = await auth.api.signInEmail({
			body: { email: testUser.email, password: testUser.password },
			asResponse: true,
		});
		expect(signIn.status).toBe(200);
		return convertSetCookieToCookie(signIn.headers);
	}

	return {
		auth,
		db,
		userId,
		secret,
		nextTotp,
		backupCodes: enrollment.backupCodes,
		startChallenge,
	};
}

describe("two-factor security: TOTP enforces a per-challenge attempt cap", async () => {
	const { auth, db, userId, nextTotp, startChallenge } =
		await setupTwoFactorChallenge();

	function verifyTotp(challengeHeaders: Headers, code: string) {
		return auth.api.verifyTOTP({
			body: { code },
			headers: challengeHeaders,
			asResponse: true,
		});
	}

	it("locks out after the limit and cancels the challenge", async () => {
		const challengeHeaders = await startChallenge();

		for (let i = 0; i < DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS; i++) {
			const res = await verifyTotp(challengeHeaders, "000000");
			expect(res.status).toBe(401);
			const json = (await res.json()) as { message: string };
			expect(json.message).toBe(TWO_FACTOR_ERROR_CODES.INVALID_CODE.message);
		}

		// Budget spent: even the correct code is locked out.
		const locked = await verifyTotp(challengeHeaders, await nextTotp());
		expect(locked.status).toBe(400);
		const lockedJson = (await locked.json()) as { message: string };
		expect(lockedJson.message).toBe(
			TWO_FACTOR_ERROR_CODES.TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE.message,
		);

		// Lockout cancels the challenge itself, so a further attempt is no longer
		// a code check but an invalid (consumed) cookie.
		const afterLockout = await verifyTotp(challengeHeaders, "000000");
		expect(afterLockout.status).toBe(401);
		const afterJson = (await afterLockout.json()) as { message: string };
		expect(afterJson.message).toBe(
			TWO_FACTOR_ERROR_CODES.INVALID_TWO_FACTOR_COOKIE.message,
		);
	});

	it("a concurrent burst cannot exceed the attempt budget", async () => {
		const challengeHeaders = await startChallenge();
		const burst = DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS * 4;

		const results = await Promise.all(
			Array.from({ length: burst }, () =>
				verifyTotp(challengeHeaders, "111111"),
			),
		);
		const bodies = await Promise.all(
			results.map((res) => res.json() as Promise<{ message?: string }>),
		);
		// No wrong code mints a session.
		expect(results.some((res) => res.status === 200)).toBe(false);
		// The atomic consume gate serializes the burst, so at most the budget is
		// actually spent on guesses; the rest lose the race and are rejected.
		const processed = bodies.filter(
			(body) => body.message === TWO_FACTOR_ERROR_CODES.INVALID_CODE.message,
		).length;
		expect(processed).toBeLessThanOrEqual(DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS);
	});

	it("a server error during verification does not spend an attempt slot", async () => {
		const challengeHeaders = await startChallenge();
		const row = await db.findOne<TwoFactorTable>({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
		});
		const validSecret = row!.secret;

		// Corrupt the stored secret so verification throws a server error mid-flight
		// (not a wrong-code result); the attempt must actually error.
		await db.update({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
			update: { secret: "not-a-valid-encrypted-secret" },
		});
		await expect(verifyTotp(challengeHeaders, "000000")).rejects.toThrow();

		// The slot was restored, so the same challenge still works once the
		// transient failure clears. Without the restore the consumed counter would
		// reject the correct code as an invalid two-factor cookie.
		await db.update({
			model: "twoFactor",
			where: [{ field: "userId", value: userId }],
			update: { secret: validSecret },
		});
		const ok = await verifyTotp(challengeHeaders, await nextTotp());
		expect(ok.status).toBe(200);
	});
});

describe("two-factor security: backup codes enforce a per-challenge attempt cap", async () => {
	const { auth, backupCodes, startChallenge } = await setupTwoFactorChallenge();
	const backupCode = backupCodes?.[0];
	if (!backupCode) {
		throw new Error("expected backup codes from enrollment");
	}

	function verifyBackup(challengeHeaders: Headers, code: string) {
		return auth.api.verifyBackupCode({
			body: { code },
			headers: challengeHeaders,
			asResponse: true,
		});
	}

	it("counts wrong backup codes up to the limit then locks out", async () => {
		const challengeHeaders = await startChallenge();

		for (let i = 0; i < DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS; i++) {
			const res = await verifyBackup(challengeHeaders, "0000-0000");
			expect(res.status).toBe(401);
			const json = (await res.json()) as { message: string };
			expect(json.message).toBe(
				TWO_FACTOR_ERROR_CODES.INVALID_BACKUP_CODE.message,
			);
		}

		// Budget spent: even a real backup code is locked out.
		const locked = await verifyBackup(challengeHeaders, backupCode);
		expect(locked.status).toBe(400);
		const lockedJson = (await locked.json()) as { message: string };
		expect(lockedJson.message).toBe(
			TWO_FACTOR_ERROR_CODES.TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE.message,
		);
	});
});

/**
 * @see https://cwe.mitre.org/data/definitions/362.html
 */
describe("two-factor security: backup-code verification restores attempt slot on non-failure exits", () => {
	it("restores the attempt slot after a concurrent 409 conflict so the losing challenge can retry", async () => {
		let waiting = 0;
		let releaseBarrier: (() => void) | null = null;
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});
		let barrierArmed = false;

		const { auth, userId, backupCodes, startChallenge } =
			await setupTwoFactorChallenge({
				backupCodeOptions: {
					storeBackupCodes: {
						encrypt: async (codes) => codes,
						decrypt: async (codes) => {
							if (barrierArmed) {
								waiting += 1;
								if (waiting === 2) {
									barrierArmed = false;
									releaseBarrier?.();
								} else {
									await barrier;
								}
							}
							return codes;
						},
					},
				},
			});

		const firstCode = backupCodes?.[0];
		const secondCode = backupCodes?.[1];
		if (!firstCode || !secondCode) {
			throw new Error("expected at least two backup codes from enrollment");
		}

		const [firstChallenge, secondChallenge] = await Promise.all([
			startChallenge(),
			startChallenge(),
		]);
		const attempts = [
			{ headers: firstChallenge, code: firstCode },
			{ headers: secondChallenge, code: secondCode },
		];

		barrierArmed = true;
		const responses = await Promise.all(
			attempts.map(({ headers, code }) =>
				auth.api.verifyBackupCode({
					body: { code },
					headers,
					asResponse: true,
				}),
			),
		);
		expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);

		const loserIndex = responses.findIndex((res) => res.status === 409);
		expect(loserIndex).not.toBe(-1);
		const loserBody = (await responses[loserIndex]!.json()) as {
			message?: string;
		};
		expect(loserBody.message).toBe(
			"Failed to verify backup code. Please try again.",
		);

		const loser = attempts[loserIndex]!;
		const retry = await auth.api.verifyBackupCode({
			body: { code: loser.code },
			headers: loser.headers,
			asResponse: true,
		});
		expect(retry.status).toBe(200);
		expect(retry.headers.get("set-cookie")).toContain(
			"better-auth.session_token=",
		);
		const retryBody = (await retry.json()) as {
			token?: string;
			user?: { id: string };
		};
		expect(retryBody.token).toBeTruthy();
		expect(retryBody.user?.id).toBe(userId);
	});

	it("restores the attempt slot when re-encoding backup codes throws during verification", async () => {
		let shouldFailEncrypt = false;

		const { auth, userId, backupCodes, startChallenge } =
			await setupTwoFactorChallenge({
				backupCodeOptions: {
					storeBackupCodes: {
						encrypt: async (codes) => {
							if (shouldFailEncrypt) {
								shouldFailEncrypt = false;
								throw new Error("backup code encrypt failure");
							}
							return codes;
						},
						decrypt: async (codes) => codes,
					},
				},
			});

		const backupCode = backupCodes?.[0];
		if (!backupCode) {
			throw new Error("expected backup codes from enrollment");
		}

		const challengeHeaders = await startChallenge();
		shouldFailEncrypt = true;

		await expect(
			auth.api.verifyBackupCode({
				body: { code: backupCode },
				headers: challengeHeaders,
				asResponse: true,
			}),
		).rejects.toThrow("backup code encrypt failure");

		const retry = await auth.api.verifyBackupCode({
			body: { code: backupCode },
			headers: challengeHeaders,
			asResponse: true,
		});
		expect(retry.status).toBe(200);
		expect(retry.headers.get("set-cookie")).toContain(
			"better-auth.session_token=",
		);
		const retryBody = (await retry.json()) as {
			token?: string;
			user?: { id: string };
		};
		expect(retryBody.token).toBeTruthy();
		expect(retryBody.user?.id).toBe(userId);
	});
});
