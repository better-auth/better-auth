import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "@better-auth/core/error";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { consumeRateLimit } from "../api/rate-limiter";

export interface OTPSendRateLimit {
	/**
	 * Time window in seconds
	 */
	window: number;
	/**
	 * Codes that can be requested for one recipient within the window
	 */
	max: number;
}

/**
 * Counts one code request for a recipient, whatever IP it comes from, and
 * reports whether it is within the limit.
 */
export async function consumeOTPSend(
	ctx: GenericEndpointContext,
	{
		limit,
		plugin,
		recipient,
	}: {
		limit: OTPSendRateLimit | undefined;
		plugin: string;
		recipient: string;
	},
): Promise<{ allowed: boolean; retryAfter: number | null }> {
	if (!limit) return { allowed: true, retryAfter: null };
	// Hashed to keep addresses out of the store and the key at a fixed length.
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(recipient),
	);
	const hashed = base64Url.encode(new Uint8Array(digest), { padding: false });
	return consumeRateLimit(ctx.context, `otp-send|${plugin}|${hashed}`, limit);
}

/**
 * Throws when a recipient is over the limit. Call it before looking up the
 * account, so the response is the same whether or not the account exists.
 */
export async function assertOTPSendAllowed(
	ctx: GenericEndpointContext,
	{
		limit,
		plugin,
		recipient,
		error,
	}: {
		limit: OTPSendRateLimit | undefined;
		plugin: string;
		recipient: string;
		error: { code: string; message: string };
	},
) {
	const { allowed, retryAfter } = await consumeOTPSend(ctx, {
		limit,
		plugin,
		recipient,
	});
	if (allowed) return;
	throw new APIError(
		"TOO_MANY_REQUESTS",
		{ code: error.code, message: error.message },
		{ "X-Retry-After": String(retryAfter ?? limit?.window) },
	);
}

/**
 * Matches no request. It tells the database store about the window, so cleanup
 * does not delete a recipient's count before the window ends.
 */
export function otpSendWindowRule(limit: OTPSendRateLimit | undefined) {
	return limit ? [{ pathMatcher: () => false, ...limit }] : [];
}
