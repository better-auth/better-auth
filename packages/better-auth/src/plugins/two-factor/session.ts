import type { GenericEndpointContext } from "@better-auth/core";
import { runWithTransaction } from "@better-auth/core/context";
import type { Session, User } from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { isSessionOutsideStore } from "../../api/state/session-source";
import { setSessionCookie } from "../../cookies";

/**
 * Applies a two-factor state change and swaps the current session for one
 * that carries it, as a single unit.
 *
 * `write` runs in the same transaction as the session swap, so a failed write
 * rolls back the whole step: the user keeps their previous two-factor state
 * and their current session. Secondary storage is updated and the new
 * session cookie is set only after the transaction commits.
 *
 * @param write - The two-factor writes of this step. Returns the updated user.
 */
export async function replaceSession(
	ctx: GenericEndpointContext,
	session: Session,
	write: () => Promise<User>,
) {
	// No row to replace, and a stored session in its place would outlive the
	// credential that authenticated the request.
	if (await isSessionOutsideStore(session.token)) {
		const user = await runWithTransaction(ctx.context.adapter, write);
		return { session, user };
	}
	const { user, newSession } = await runWithTransaction(
		ctx.context.adapter,
		async () => {
			const user = await write();
			const newSession = await ctx.context.internalAdapter.createSession(
				user.id,
				false,
				session,
				undefined,
				{ deferSecondaryStorageWrites: true },
			);
			// A `session.create.before` hook can cancel the session. Roll back
			// instead of deleting the current one and leaving the user signed out.
			if (!newSession) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
				);
			}
			// Last, so nothing after it can fail inside the transaction.
			await ctx.context.internalAdapter.deleteSession(session.token, {
				deferSecondaryStorageWrites: true,
			});
			return { user, newSession };
		},
		{
			// The step has committed and the previous session is gone, so a
			// failing after hook must not keep the new session cookie from being set.
			onAfterCommitHookError(error) {
				ctx.context.logger.error(
					"Two-factor state change committed but an after hook failed",
					error,
				);
			},
		},
	);
	await setSessionCookie(ctx, {
		session: newSession,
		user,
	});
	return { session: newSession, user };
}
