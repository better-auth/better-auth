import { createOTP } from "@better-auth/utils/otp";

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
 * `MIN_VALID_MS` left, and when every unused step in the window is taken it
 * waits for the next step instead of failing. A slow request on CI therefore
 * cannot see its code expire before the server checks it.
 */
export function createTotpCodes(secret: string) {
	let lastStep = Number.NEGATIVE_INFINITY;
	return async () => {
		for (;;) {
			const now = Date.now();
			const current = Math.floor(now / PERIOD_MS);
			for (
				let step = Math.max(current - 1, lastStep + 1);
				step <= current + 1;
				step++
			) {
				if ((step + 2) * PERIOD_MS - now >= MIN_VALID_MS) {
					lastStep = step;
					return createOTP(secret).hotp(step);
				}
			}
			const remaining = PERIOD_MS - (now % PERIOD_MS);
			await new Promise((resolve) => setTimeout(resolve, remaining + 50));
		}
	};
}
