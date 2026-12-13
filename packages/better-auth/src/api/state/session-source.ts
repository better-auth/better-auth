import { defineRequestState } from "@better-auth/core/context";

/**
 * Where the request session was read from.
 *
 * - `store`: a database or secondary-storage row read during this request.
 * - `stateless-cookie`: the signed session cookie of a deployment with no
 *   server-side session store, where the cookie is the session record.
 * - `cookie-cache`: the signed cookie-cache snapshot of a stateful deployment.
 *   It can outlive a revocation until it expires.
 * - `plugin-synthetic`: a session a plugin built without a session-store row,
 *   such as one authenticated by an API key on every request.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export type SessionSource =
	| "store"
	| "stateless-cookie"
	| "cookie-cache"
	| "plugin-synthetic";

const { get: getSessionSources } = defineRequestState<
	Map<string, SessionSource>
>(() => new Map());

/**
 * Records where the request session with `token` was read from. Outside a
 * request nothing is recorded, so later checks treat the session as unknown.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export async function recordSessionSource(
	token: string,
	source: SessionSource,
) {
	const sources = await getSessionSources().catch(() => null);
	sources?.set(token, source);
}

/**
 * Where the request session with `token` was read from, or `null` when this
 * request did not record it.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export async function getSessionSource(
	token: string | undefined,
): Promise<SessionSource | null> {
	if (!token) {
		return null;
	}
	const sources = await getSessionSources().catch(() => null);
	return sources?.get(token) ?? null;
}

/**
 * Marks the request session with `token` as built without a session-store
 * row. Authoritative reads reject such sessions unless the route allows them.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export async function markSessionOutsideStore(token: string) {
	const sources = await getSessionSources();
	sources.set(token, "plugin-synthetic");
}

/**
 * Whether the request session with `token` was marked by
 * `markSessionOutsideStore`. Outside a request, nothing is marked.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export async function isSessionOutsideStore(token: string) {
	return (await getSessionSource(token)) === "plugin-synthetic";
}
