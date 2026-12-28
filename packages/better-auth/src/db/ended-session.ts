import type { GenericEndpointContext } from "@better-auth/core";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { createOrFindVerification } from "./verification";

async function getEndedSessionIdentifier(token: string) {
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(token),
	);
	return `ended-session:${base64Url.encode(new Uint8Array(digest), {
		padding: false,
	})}`;
}

/**
 * Records that the browser which holds `session` is about to end it, for
 * example on sign-out. Call this before the session is deleted.
 *
 * A `Set-Cookie` expiry names a cookie, not the token it held, so a response to
 * a late request that carries this token would expire the session cookies of
 * the session the browser holds by then. {@link isEndedSession} lets that
 * response leave them alone.
 *
 * The record is a verification row keyed by a hash of the token. It lives as
 * long as the session would have, and sits in the same store as every other
 * verification value, so it needs no schema change and every instance sees it.
 * Failing to write it only brings back the previous behavior, so it is logged
 * and not thrown.
 */
export async function recordEndedSession(
	ctx: GenericEndpointContext,
	session: { token: string; expiresAt: Date | string | number },
) {
	const expiresAt = new Date(session.expiresAt);
	if (!(expiresAt.getTime() > Date.now())) {
		return;
	}
	try {
		const record = await createOrFindVerification(ctx, {
			identifier: await getEndedSessionIdentifier(session.token),
			value: "ended",
			expiresAt,
		});
		if (!record) {
			ctx.context.logger.error("Failed to record the ended session");
		}
	} catch (error) {
		ctx.context.logger.error("Failed to record the ended session", error);
	}
}

/**
 * Whether `token` belongs to a session its own browser ended through
 * {@link recordEndedSession} and that record is still live. Sessions that end
 * in other ways, such as expiry, revocation or a ban, are never recorded.
 *
 * A failed lookup answers `false`, which keeps the previous behavior.
 */
export async function isEndedSession(
	ctx: GenericEndpointContext,
	token: string,
) {
	try {
		const record = await ctx.context.internalAdapter.findVerificationValue(
			await getEndedSessionIdentifier(token),
		);
		return !!record && new Date(record.expiresAt).getTime() > Date.now();
	} catch (error) {
		ctx.context.logger.error("Failed to look up the ended session", error);
		return false;
	}
}
