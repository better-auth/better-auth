import type { GenericEndpointContext } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import type { createOTP } from "@better-auth/utils/otp";
import { constantTimeEqual } from "../../../crypto/buffer";

/**
 * Time steps accepted on each side of the current one, matching the default
 * window of `createOTP(...).verify`.
 */
const TOTP_WINDOW = 1;

/**
 * Returns every time step in the window whose code equals `code`, so an
 * empty array means the code is wrong.
 *
 * Every candidate is computed and compared so the response time does not
 * reveal which step matched. Two adjacent steps rarely produce the same code;
 * returning both lets the caller spend both, so the code cannot verify again
 * under the other step once the window moves.
 */
export async function findTOTPSteps(
	otp: ReturnType<typeof createOTP>,
	code: string,
	period: number,
): Promise<number[]> {
	const current = Math.floor(Date.now() / (period * 1000));
	const matched: number[] = [];
	for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset++) {
		const step = current + offset;
		const candidate = await otp.hotp(step);
		if (constantTimeEqual(code, candidate)) {
			matched.push(step);
		}
	}
	return matched;
}

/**
 * Records that a TOTP time step was used and returns `false` when it was
 * already recorded, so each code verifies at most once (RFC 6238, section 5.2).
 *
 * Secondary-only verification storage records the step with its atomic
 * `increment`. Database-backed storage reserves a verification row keyed by
 * the step: with the default or `"uuid"` id strategy the derived primary key
 * rejects a concurrent duplicate. Other id strategies store ids in columns
 * whose type is unknown here, so the step is written as an ordinary
 * verification row and only a later request finds it.
 */
export async function claimTOTPStep(
	ctx: GenericEndpointContext,
	data: { twoFactorId: string; userId: string; step: number; period: number },
): Promise<boolean> {
	const { options, internalAdapter, secondaryStorage } = ctx.context;
	const identifier = `totp-used:${data.twoFactorId}:${data.step}`;
	// One period past the end of the acceptance window covers servers whose
	// clocks run slightly behind.
	const expiresAt = new Date(
		(data.step + TOTP_WINDOW + 2) * data.period * 1000,
	);

	if (secondaryStorage && !options.verification?.storeInDatabase) {
		const ttl = Math.max(
			1,
			Math.ceil((expiresAt.getTime() - Date.now()) / 1000),
		);
		return (await secondaryStorage.increment(identifier, ttl)) === 1;
	}

	// Also catches a sequential reuse on adapters that do not reject a
	// duplicate primary key, such as the memory adapter.
	const existing = await internalAdapter.findVerificationValue(identifier);
	if (existing && new Date(existing.expiresAt).getTime() > Date.now()) {
		return false;
	}

	const generateId = options.advanced?.database?.generateId;
	if (generateId === undefined || generateId === "uuid") {
		return internalAdapter.reserveVerificationValue({
			identifier,
			value: data.userId,
			expiresAt,
		});
	}
	const created = await internalAdapter.createVerificationValue({
		identifier,
		value: data.userId,
		expiresAt,
	});
	if (!created) {
		throw new BetterAuthError(
			"A verification create hook cancelled the record of a used TOTP code, so the code cannot be accepted.",
		);
	}
	return true;
}
