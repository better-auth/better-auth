import type { InternalAdapter } from "@better-auth/core";

type LogoutRevocationHandler = (token: string) => Promise<boolean>;

const logoutRevocationHandlers = new WeakMap<
	InternalAdapter,
	LogoutRevocationHandler
>();

/**
 * Associates a logout revocation preparation handler with an `InternalAdapter`
 * instance without widening the public `InternalAdapter` contract or barrel
 * exports.
 *
 * @internal
 */
export function registerLogoutRevocationHandler(
	internalAdapter: InternalAdapter,
	handler: LogoutRevocationHandler,
): InternalAdapter {
	logoutRevocationHandlers.set(internalAdapter, handler);
	return internalAdapter;
}

/**
 * Determines whether a public logout route should call `deleteSession` for
 * `token` when no active session was resolved upfront, cleaning up any stale
 * (expired or already-revoked) cached session copy without allocating a new
 * revocation tombstone.
 *
 * Unregistered adapters default to `true` so mock or custom `InternalAdapter`
 * implementations keep existing logout cleanup behavior.
 *
 * @internal
 */
export async function prepareLogoutRevocation(
	internalAdapter: InternalAdapter,
	token: string,
): Promise<boolean> {
	const handler = logoutRevocationHandlers.get(internalAdapter);
	if (!handler) return true;
	return handler(token);
}
