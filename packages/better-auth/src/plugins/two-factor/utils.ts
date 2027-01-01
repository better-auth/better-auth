import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import type { TwoFactorTable } from "./types";

export function hasVerifiedTOTP(enrollment: TwoFactorTable | null) {
	// Rows from before the verified field was introduced represent enrolled users.
	return enrollment !== null && enrollment.verified !== false;
}

export const defaultKeyHasher = async (token: string) => {
	const hash = await createHash("SHA-256").digest(
		new TextEncoder().encode(token),
	);
	const hashed = base64Url.encode(new Uint8Array(hash), {
		padding: false,
	});
	return hashed;
};
