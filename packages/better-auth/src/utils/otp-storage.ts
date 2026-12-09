import type { GenericEndpointContext } from "@better-auth/core";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import {
	constantTimeEqual,
	symmetricDecrypt,
	symmetricEncrypt,
} from "../crypto";

/**
 * How a plugin writes a one-time code into the verification table. The code
 * sent to the user is the same in every mode.
 */
export type StoreOTPOption =
	| "plain"
	| "hashed"
	| "encrypted"
	| { hash: (otp: string) => Promise<string> }
	| {
			encrypt: (otp: string) => Promise<string>;
			decrypt: (otp: string) => Promise<string>;
	  };

/** Unsalted SHA-256, encoded as base64url without padding. */
async function hashOTP(otp: string) {
	const hash = await createHash("SHA-256").digest(
		new TextEncoder().encode(otp),
	);
	return base64Url.encode(new Uint8Array(hash), { padding: false });
}

/**
 * Splits a stored `<code>:<attempts>` value at its last colon, so an encoded
 * code that contains colons stays whole.
 */
export function splitAtLastColon(input: string): [string, string] {
	const idx = input.lastIndexOf(":");
	if (idx === -1) {
		return [input, ""];
	}
	return [input.slice(0, idx), input.slice(idx + 1)];
}

/** Encodes a code in the form `option` stores. */
export async function encodeOTP(
	ctx: GenericEndpointContext,
	option: StoreOTPOption | undefined,
	otp: string,
): Promise<string> {
	if (option === "encrypted") {
		return await symmetricEncrypt({
			key: ctx.context.secretConfig,
			data: otp,
		});
	}
	if (option === "hashed") {
		return await hashOTP(otp);
	}
	if (typeof option === "object" && "hash" in option) {
		return await option.hash(otp);
	}
	if (typeof option === "object" && "encrypt" in option) {
		return await option.encrypt(otp);
	}
	return otp;
}

/** Compares a submitted code with a stored one in constant time. */
export async function matchesStoredOTP(
	ctx: GenericEndpointContext,
	option: StoreOTPOption | undefined,
	storedOtp: string,
	otp: string,
): Promise<boolean> {
	if (option === "hashed") {
		return constantTimeEqual(await hashOTP(otp), storedOtp);
	}
	if (typeof option === "object" && "hash" in option) {
		return constantTimeEqual(await option.hash(otp), storedOtp);
	}
	const revealed = await revealStoredOTP(ctx, option, storedOtp);
	return revealed !== null && constantTimeEqual(revealed, otp);
}

/**
 * Recovers the code from a stored value so it can be sent again. Returns
 * `null` when the mode is one-way.
 */
export async function revealStoredOTP(
	ctx: GenericEndpointContext,
	option: StoreOTPOption | undefined,
	storedOtp: string,
): Promise<string | null> {
	if (option === undefined || option === "plain") {
		return storedOtp;
	}
	// A value that does not decrypt, such as a code stored before the switch to
	// encryption or under a retired key, is not a valid code.
	if (option === "encrypted") {
		return await symmetricDecrypt({
			key: ctx.context.secretConfig,
			data: storedOtp,
		}).catch(() => null);
	}
	if (typeof option === "object" && "decrypt" in option) {
		return await Promise.resolve()
			.then(() => option.decrypt(storedOtp))
			.catch(() => null);
	}
	return null;
}
