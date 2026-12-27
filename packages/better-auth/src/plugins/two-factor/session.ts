import type { GenericEndpointContext } from "@better-auth/core";
import type { Session, User } from "@better-auth/core/db";
import { isSessionOutsideStore } from "../../api/state/session-source";
import { setSessionCookie } from "../../cookies";

export async function replaceSession(
	ctx: GenericEndpointContext,
	session: Session,
	user: User,
) {
	// No row to replace, and a stored session in its place would outlive the
	// credential that authenticated the request.
	if (await isSessionOutsideStore(session.token)) {
		return session;
	}
	const newSession = await ctx.context.internalAdapter.createSession(
		user.id,
		false,
		session,
	);
	await setSessionCookie(ctx, {
		session: newSession,
		user,
	});
	await ctx.context.internalAdapter.deleteSession(session.token);
	return newSession;
}
