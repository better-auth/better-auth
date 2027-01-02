import type { GenericEndpointContext } from "@better-auth/core";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { createHash } from "@better-auth/utils/hash";

/**
 * Identifier of the records that mark when two-factor was last disabled for a
 * user. A trusted device whose trust record is older than this was trusted
 * under a factor that has since been removed, so it has to pass 2FA again.
 *
 * A marker is used instead of deleting every trust record of the user,
 * because trust records may live in secondary storage or have hashed
 * identifiers, where they can't be listed by user.
 */
export const trustRevokedIdentifier = async (userId: string) =>
	// Hash the user id so the identifier stays short for long custom ids.
	`trust-device-revoked-${await createHash("SHA-256", "base64urlnopad").digest(userId)}`;

/**
 * How long a revocation marker lives at least. Trust records keep the expiry
 * they were issued with, so after `trustDeviceMaxAge` is lowered, records from
 * the old setting can outlive a marker that uses only the new one.
 */
const TRUST_REVOCATION_MIN_AGE = 365 * 24 * 60 * 60;

/**
 * The live marker's cutoff, in milliseconds, or 0 when there is none. An
 * expired marker counts as none.
 */
async function readTrustRevocation(
	ctx: GenericEndpointContext,
	identifier: string,
) {
	const marker =
		await ctx.context.internalAdapter.findVerificationValue(identifier);
	if (!marker || !(new Date(marker.expiresAt) > new Date())) {
		return 0;
	}
	const cutoff = Number(marker.value);
	return Number.isFinite(cutoff) ? cutoff : 0;
}

/**
 * Revokes the trust of every device of a user that was trusted until now.
 *
 * Each call writes a new marker rather than updating the last one. An update
 * has to find the row it changes, which fails for a marker found under the
 * other identifier storage mode, or one that expired and was cleaned up while
 * it was read. A vetoed write leaves the earlier marker in place and throws,
 * so the caller can keep 2FA on.
 *
 * The cutoff never moves back: it is at least the current marker's, and it is
 * also the new row's `createdAt`, so the newest row a lookup returns holds the
 * latest cutoff when disables overlap.
 */
export async function revokeTrustedDevices(
	ctx: GenericEndpointContext,
	userId: string,
	trustDeviceMaxAge: number,
) {
	const identifier = await trustRevokedIdentifier(userId);
	const previous = await readTrustRevocation(ctx, identifier);
	const now = Date.now();
	const cutoff = Math.max(now, previous);
	const marker = await ctx.context.internalAdapter.createVerificationValue({
		identifier,
		value: String(cutoff),
		createdAt: new Date(cutoff),
		updatedAt: new Date(now),
		expiresAt: new Date(
			now + Math.max(trustDeviceMaxAge, TRUST_REVOCATION_MIN_AGE) * 1000,
		),
	});
	if (!marker) {
		throw APIError.from(
			"INTERNAL_SERVER_ERROR",
			BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
		);
	}
}

/**
 * Whether something created at `createdAt` (a trust record, or the 2FA
 * challenge that would create one) predates the user's latest revocation.
 */
export async function isTrustRevoked(
	ctx: GenericEndpointContext,
	userId: string,
	createdAt: Date | string | undefined,
) {
	if (createdAt === undefined) return false;
	const cutoff = await readTrustRevocation(
		ctx,
		await trustRevokedIdentifier(userId),
	);
	return cutoff > 0 && new Date(createdAt).getTime() <= cutoff;
}
