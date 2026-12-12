import type { GenericEndpointContext } from "@better-auth/core";
import { generateRandomString } from "../../crypto";
import { createOrFindVerification } from "../../db/verification";
import { countVerificationAttempts } from "../../db/verification-attempt";
import { getDate } from "../../utils/date";
import {
	encodeOTP,
	matchesStoredOTP,
	revealStoredOTP,
	splitAtLastColon,
} from "../../utils/otp-storage";
import type { EmailOTPOptions, RequiredEmailOTPOptions } from "./types";

const DUMMY_OTP_PREFIX = "$dummy$:";
const ESCAPED_REAL_OTP_PREFIX = "$real$:";

function canRevealStoredOTP(storeOTP: EmailOTPOptions["storeOTP"]): boolean {
	if (!storeOTP || storeOTP === "plain" || storeOTP === "encrypted") {
		return true;
	}
	return typeof storeOTP === "object" && "decrypt" in storeOTP;
}

export function isDummyStoredOTP(storedOtp: string): boolean {
	return storedOtp.startsWith(DUMMY_OTP_PREFIX);
}

export function unwrapRealStoredOTP(storedOtp: string): string {
	return storedOtp.startsWith(ESCAPED_REAL_OTP_PREFIX)
		? storedOtp.slice(ESCAPED_REAL_OTP_PREFIX.length)
		: storedOtp;
}

function wrapRealStoredOTP(encodedOtp: string): string {
	return encodedOtp.startsWith(DUMMY_OTP_PREFIX) ||
		encodedOtp.startsWith(ESCAPED_REAL_OTP_PREFIX)
		? `${ESCAPED_REAL_OTP_PREFIX}${encodedOtp}`
		: encodedOtp;
}

export async function verifyStoredOTP(
	ctx: GenericEndpointContext,
	opts: EmailOTPOptions,
	storedOtp: string,
	otp: string,
): Promise<boolean> {
	if (isDummyStoredOTP(storedOtp)) {
		// Execute the same storage comparison path for timing parity, then reject.
		await matchesStoredOTP(
			ctx,
			opts.storeOTP,
			storedOtp.slice(DUMMY_OTP_PREFIX.length),
			otp,
		);
		return false;
	}
	return matchesStoredOTP(
		ctx,
		opts.storeOTP,
		unwrapRealStoredOTP(storedOtp),
		otp,
	);
}

/**
 * Tries to reuse an existing unexpired OTP.
 * Returns the plain-text OTP if reusable, `null` otherwise.
 */
export async function tryReuseOTP(
	ctx: GenericEndpointContext,
	opts: RequiredEmailOTPOptions,
	identifier: string,
): Promise<string | null> {
	if (!canRevealStoredOTP(opts.storeOTP)) return null;
	const existing =
		await ctx.context.internalAdapter.findVerificationValue(identifier);
	if (!existing || existing.expiresAt < new Date()) return null;

	const [storedOtpValue] = splitAtLastColon(existing.value);
	if (isDummyStoredOTP(storedOtpValue)) return null;
	const allowedAttempts = opts.allowedAttempts || 3;
	if ((await countVerificationAttempts(ctx, existing)) >= allowedAttempts) {
		return null;
	}

	const plainOtp = await revealStoredOTP(
		ctx,
		opts.storeOTP,
		unwrapRealStoredOTP(storedOtpValue),
	);
	if (!plainOtp) return null;

	// Secondary storage has no conditional update, so rewriting the record
	// could revive a code that a concurrent verification just consumed.
	if (
		ctx.context.secondaryStorage &&
		!ctx.context.options.verification?.storeInDatabase
	) {
		return plainOtp;
	}

	const extended =
		await ctx.context.internalAdapter.updateVerificationByIdentifier(
			identifier,
			{ expiresAt: getDate(opts.expiresIn, "sec") },
		);
	// The code may have been consumed since the read, or the extension vetoed.
	if (!extended) return null;
	// Another send may have replaced the code since the read.
	const [extendedOtpValue] = splitAtLastColon(extended.value);
	return extendedOtpValue === storedOtpValue ? plainOtp : null;
}

export const defaultOTPGenerator = (options: EmailOTPOptions) =>
	generateRandomString(options.otpLength ?? 6, "0-9");

export async function issueOTP(
	ctx: GenericEndpointContext,
	opts: RequiredEmailOTPOptions,
	identifier: string,
	data: Parameters<RequiredEmailOTPOptions["generateOTP"]>[0],
): Promise<string | null> {
	const otp = opts.generateOTP(data, ctx) || defaultOTPGenerator(opts);
	const encodedOtp = wrapRealStoredOTP(
		await encodeOTP(ctx, opts.storeOTP, otp),
	);
	const verification = {
		value: `${encodedOtp}:0`,
		identifier,
		expiresAt: getDate(opts.expiresIn, "sec"),
	};
	await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
	const stored = await createOrFindVerification(ctx, verification);
	// A verification.create.before hook can veto the create by returning false.
	if (!stored) return null;
	if (stored.value === verification.value) return otp;

	const reused = await tryReuseOTP(ctx, opts, identifier);
	if (reused) return reused;
	const replaced =
		await ctx.context.internalAdapter.updateVerificationByIdentifier(
			identifier,
			{
				value: verification.value,
				expiresAt: verification.expiresAt,
				createdAt: new Date(),
			},
		);
	// A verification.update.before hook can veto the replacement by returning false.
	return replaced ? otp : null;
}

/**
 * Stores an unmatchable placeholder verification record for non-send branches
 * so pre-proof verification attempts follow the same attempt budget and error
 * codes (`INVALID_OTP` -> `TOO_MANY_ATTEMPTS`) regardless of account existence.
 */
export async function issueDummyOTP(
	ctx: GenericEndpointContext,
	opts: RequiredEmailOTPOptions,
	identifier: string,
): Promise<void> {
	if (opts.resendStrategy === "reuse" && canRevealStoredOTP(opts.storeOTP)) {
		const existing =
			await ctx.context.internalAdapter.findVerificationValue(identifier);
		if (existing && existing.expiresAt >= new Date()) {
			const [storedOtpValue] = splitAtLastColon(existing.value);
			const allowedAttempts = opts.allowedAttempts || 3;
			if (
				isDummyStoredOTP(storedOtpValue) &&
				(await countVerificationAttempts(ctx, existing)) < allowedAttempts
			) {
				if (
					ctx.context.secondaryStorage &&
					!ctx.context.options.verification?.storeInDatabase
				) {
					return;
				}
				const extended =
					await ctx.context.internalAdapter.updateVerificationByIdentifier(
						identifier,
						{ expiresAt: getDate(opts.expiresIn, "sec") },
					);
				if (extended) return;
			}
		}
	}

	const dummyPlain = defaultOTPGenerator(opts);
	const encodedDummy = await encodeOTP(ctx, opts.storeOTP, dummyPlain);
	const verification = {
		value: `${DUMMY_OTP_PREFIX}${encodedDummy}:0`,
		identifier,
		expiresAt: getDate(opts.expiresIn, "sec"),
	};
	await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
	const stored = await createOrFindVerification(ctx, verification);
	if (!stored || stored.value === verification.value) return;
	const [storedOtpValue] = splitAtLastColon(stored.value);
	if (!isDummyStoredOTP(storedOtpValue)) return;
	await ctx.context.internalAdapter.updateVerificationByIdentifier(identifier, {
		value: verification.value,
		expiresAt: verification.expiresAt,
		createdAt: new Date(),
	});
}
