import type { GenericEndpointContext } from "@better-auth/core";
import type { Session, User } from "../types";

type StoredSession = {
	session: Session & Record<string, unknown>;
	user: User & Record<string, unknown>;
};

/**
 * What a session token resolves to for the current request.
 *
 * - `accepted`: the session exists, has not expired, and every plugin's
 *   `validateSession` accepts it for this request.
 * - `rejected`: the session exists and has not expired, but a plugin rejects
 *   it for this request, for example because the request lacks a cookie that
 *   the plugin binds the session to. The session itself stays valid.
 * - `expired`: the session exists but has expired. It carries the stored
 *   session and user. Plugins do not check an expired session.
 * - `missing`: no session exists for the token.
 */
export type SessionForRequest =
	| ({ status: "accepted" } & StoredSession)
	| { status: "rejected" }
	| ({ status: "expired" } & StoredSession)
	| { status: "missing" };

/**
 * Classifies a session already read from storage for the current request.
 * A plugin check that throws propagates.
 */
export async function checkSessionForRequest(
	ctx: GenericEndpointContext,
	stored: StoredSession | null,
): Promise<SessionForRequest> {
	if (!stored) {
		return { status: "missing" };
	}
	// An unreadable expiry counts as expired.
	if (!(new Date(stored.session.expiresAt).getTime() >= Date.now())) {
		return { status: "expired", session: stored.session, user: stored.user };
	}
	for (const plugin of ctx.context.options.plugins ?? []) {
		if (
			plugin.validateSession &&
			(await plugin.validateSession(stored, ctx)) !== true
		) {
			return { status: "rejected" };
		}
	}
	return { status: "accepted", session: stored.session, user: stored.user };
}
