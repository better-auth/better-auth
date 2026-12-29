import { createOTP } from "@better-auth/utils/otp";
import { vi } from "vitest";

const PERIOD_MS = 30_000;

/**
 * A step stays acceptable until two periods after it starts, so a code is
 * only handed out while it has at least this long left in the window.
 */
const MIN_VALID_MS = 10_000;

/**
 * Returns codes for successive unused TOTP steps in the acceptance window,
 * since each step verifies only once.
 *
 * Steps closest to leaving the window are skipped while they have less than
 * `MIN_VALID_MS` left, and a step whose code repeats the previous code is
 * skipped because verifying that code spent both steps. When every unused
 * step in the window is taken, the mocked clock advances to the next step
 * instead of waiting in real time, so a slow request on CI cannot see its
 * code expire before the server checks it and the helper cannot outrun the
 * test timeout. Only `Date` is faked, and callers restore real timers after
 * each test.
 */
export function createTotpCodes(secret: string) {
	let lastStep = Number.NEGATIVE_INFINITY;
	let lastCode: string | undefined;
	return async () => {
		for (;;) {
			const now = Date.now();
			const current = Math.floor(now / PERIOD_MS);
			for (
				let step = Math.max(current - 1, lastStep + 1);
				step <= current + 1;
				step++
			) {
				if ((step + 2) * PERIOD_MS - now < MIN_VALID_MS) continue;
				const code = await createOTP(secret).hotp(step);
				lastStep = step;
				if (code === lastCode) continue;
				lastCode = code;
				return code;
			}
			const remaining = PERIOD_MS - (now % PERIOD_MS);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(now + remaining + 50);
		}
	};
}
