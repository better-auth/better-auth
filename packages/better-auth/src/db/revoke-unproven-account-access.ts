import type { GenericEndpointContext } from "@better-auth/core";
import type { User } from "../types";

const cleanupLockExpiresInMs = 5000;
const cleanupLockWaitMs = 2000;
const cleanupLockPollMs = 250;

const cleanupLockKey = (userId: string) =>
	`revoke-unproven-account-access:${userId}`;

async function waitForCleanupLock(
	ctx: GenericEndpointContext,
	key: string,
): Promise<void> {
	const deadline = Date.now() + cleanupLockWaitMs;
	while (Date.now() < deadline) {
		if (!(await ctx.context.internalAdapter.hasReservation(key))) return;
		await new Promise((resolve) => setTimeout(resolve, cleanupLockPollMs));
	}
}

/**
 * Strip every account link and session a pre-existing account accrued before
 * control of its email was proven.
 *
 * An `emailVerified: false` row carries no proof that linked access belongs
 * to the mailbox owner. When an email-primary proof (magic link, email OTP)
 * resolves to such a row, deleting accounts and revoking standing sessions
 * makes the verified owner inherit no password, OAuth link, or session that
 * predates the proof. This helper also flips `emailVerified` after cleanup and
 * returns the current user for the caller to use when minting the owner's
 * session.
 *
 * @param userId - The pre-existing, not-yet-verified user being promoted.
 */
export async function revokeUnprovenAccountAccess(
	ctx: GenericEndpointContext,
	userId: string,
): Promise<User | null> {
	const lockKey = cleanupLockKey(userId);
	const lockAcquired = await ctx.context.internalAdapter.acquireReservation({
		key: lockKey,
		expiresAt: new Date(Date.now() + cleanupLockExpiresInMs),
	});
	if (!lockAcquired) {
		await waitForCleanupLock(ctx, lockKey);
		return ctx.context.internalAdapter.findUserById(userId);
	}

	try {
		// Re-read so the strip sees current state, not the caller's earlier check.
		const user = await ctx.context.internalAdapter.findUserById(userId);
		if (!user || user.emailVerified) {
			return user;
		}
		const accounts = await ctx.context.internalAdapter.findAccounts(userId);
		for (const account of accounts) {
			await ctx.context.internalAdapter.deleteAccount(account.id);
		}
		await ctx.context.internalAdapter.deleteUserSessions(userId);
		const updatedUser = await ctx.context.internalAdapter.updateUser(userId, {
			emailVerified: true,
		});
		return updatedUser;
	} finally {
		await ctx.context.internalAdapter
			.releaseReservation(lockKey)
			.catch(() => {});
	}
}
