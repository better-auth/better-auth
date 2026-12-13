import type { GenericEndpointContext } from "@better-auth/core";
import { APIError, getAuthoritativeSessionFromCtx } from "better-auth/api";
import type { OAuthOptions, SchemaClient, Scope } from "../types";

export type ClientPrivilegeAction =
	| "create"
	| "read"
	| "update"
	| "delete"
	| "list"
	| "rotate"
	| "configure-client-credentials-scopes";

export type AuthoritativeSession = NonNullable<
	Awaited<ReturnType<typeof getAuthoritativeSessionFromCtx>>
>;

export interface ClientSessionAuthority {
	session: AuthoritativeSession;
	headers: Headers;
	getReferenceId: () => Promise<string | undefined>;
}

function isStatefulContext(ctx: GenericEndpointContext): boolean {
	return Boolean(ctx.context.options.database || ctx.context.secondaryStorage);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Removes cookie-cache entries from a cloned `Headers` on stateful deployments
 * so helper calls inside privilege hooks (such as `auth.api.getActiveMember({ headers })`)
 * resolve the same authoritative store session instead of a stale `session_data` cookie.
 */
export function stripSessionDataCookies(
	ctx: GenericEndpointContext,
	headers: Headers,
): Headers {
	if (!isStatefulContext(ctx)) return headers;
	const rawCookie = headers.get("cookie");
	if (!rawCookie) return headers;

	const configuredName = ctx.context.authCookies.sessionData.name;
	const baseName = configuredName.replace(/^__(?:Secure|Host)-/, "");
	const sessionDataPattern = new RegExp(
		`^(?:__(?:Secure|Host)-)?${escapeRegExp(baseName)}(?:\\.\\d+)?$`,
	);

	const kept: string[] = [];
	let removed = false;
	for (const part of rawCookie.split(";")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const eqIndex = trimmed.indexOf("=");
		const name = eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex).trim();
		if (sessionDataPattern.test(name)) {
			removed = true;
			continue;
		}
		kept.push(trimmed);
	}
	if (!removed) return headers;

	const cloned = new Headers(headers);
	if (kept.length > 0) {
		cloned.set("cookie", kept.join("; "));
	} else {
		cloned.delete("cookie");
	}
	return cloned;
}

function areValuesEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a instanceof Date && b instanceof Date) {
		return a.getTime() === b.getTime();
	}
	if (
		typeof a !== "object" ||
		a === null ||
		typeof b !== "object" ||
		b === null
	) {
		return false;
	}
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		return a.every((item, index) => areValuesEqual(item, b[index]));
	}
	if (a instanceof Date || b instanceof Date) return false;
	const keysA = Object.keys(a as Record<string, unknown>);
	const keysB = Object.keys(b as Record<string, unknown>);
	if (keysA.length !== keysB.length) return false;
	return keysA.every(
		(key) =>
			Object.hasOwn(b, key) &&
			areValuesEqual(
				(a as Record<string, unknown>)[key],
				(b as Record<string, unknown>)[key],
			),
	);
}

/**
 * Verifies that the authoritative session row has not been revoked, expired, or
 * mutated (ignoring sliding-window `expiresAt`/`updatedAt` refreshes) while an
 * async privilege callback ran.
 */
export async function assertSessionSnapshotUnchanged(
	ctx: GenericEndpointContext,
	snapshot: AuthoritativeSession,
): Promise<void> {
	if (!isStatefulContext(ctx)) return;
	const current = await ctx.context.internalAdapter.findSession(
		snapshot.session.token,
	);
	if (!current) {
		throw new APIError("UNAUTHORIZED");
	}
	const expiresAtMs = new Date(current.session.expiresAt).getTime();
	if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
		throw new APIError("UNAUTHORIZED");
	}
	if (
		current.user.id !== snapshot.user.id ||
		current.session.id !== snapshot.session.id
	) {
		throw new APIError("UNAUTHORIZED");
	}

	const snapshotRecord = snapshot.session as Record<string, unknown>;
	const currentRecord = current.session as Record<string, unknown>;
	const keys = new Set([
		...Object.keys(snapshotRecord),
		...Object.keys(currentRecord),
	]);
	for (const key of keys) {
		if (key === "expiresAt" || key === "updatedAt") continue;
		if (!areValuesEqual(snapshotRecord[key], currentRecord[key])) {
			throw new APIError("UNAUTHORIZED");
		}
	}
}

/**
 * Authorizes a client action against the configured `clientPrivileges` hook.
 *
 * This is the single authorization helper for every OAuth client mutation. The
 * create path enforces it at the shared creation chokepoint so that no
 * registration route can reach client persistence without it.
 *
 * @throws APIError UNAUTHORIZED when there is no session or the hook denies the action.
 * @throws APIError BAD_REQUEST when the request carries no headers.
 */
export async function assertClientPrivileges(
	ctx: GenericEndpointContext,
	session: Awaited<ReturnType<typeof getAuthoritativeSessionFromCtx>>,
	opts: OAuthOptions<Scope[]>,
	action: ClientPrivilegeAction,
	clientId?: string,
	resolvedHeaders?: Headers,
) {
	if (!session) throw new APIError("UNAUTHORIZED");
	const baseHeaders = resolvedHeaders ?? ctx.headers;
	if (!baseHeaders) throw new APIError("BAD_REQUEST");
	if (
		action === "configure-client-credentials-scopes" &&
		!opts.clientPrivileges
	) {
		throw new APIError("UNAUTHORIZED");
	}
	if (opts.clientPrivileges) {
		const headers =
			resolvedHeaders ?? stripSessionDataCookies(ctx, baseHeaders);
		const allowed = await opts.clientPrivileges({
			headers,
			action,
			session: session.session,
			user: session.user,
			clientId,
		});
		if (!allowed) {
			throw new APIError("UNAUTHORIZED");
		}
		await assertSessionSnapshotUnchanged(ctx, session);
	}
}

/**
 * Resolves one authoritative session snapshot per client-management request,
 * enforces `clientPrivileges` against cache-stripped headers, verifies the
 * session snapshot stayed stable, and lazily memoizes `clientReference` from
 * that identical `{ user, session }` snapshot.
 */
export async function resolveClientSessionAuthority(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	action: ClientPrivilegeAction,
	clientId?: string,
): Promise<ClientSessionAuthority> {
	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (!session) throw new APIError("UNAUTHORIZED");
	if (!ctx.headers) throw new APIError("BAD_REQUEST");

	const headers = stripSessionDataCookies(ctx, ctx.headers);
	await assertClientPrivileges(ctx, session, opts, action, clientId, headers);

	let pendingReferenceId: Promise<string | undefined> | undefined;
	return {
		session,
		headers,
		getReferenceId: () =>
			(pendingReferenceId ??= Promise.resolve(
				opts.clientReference?.({
					user: session.user,
					session: session.session,
				}),
			)),
	};
}

/**
 * Checks whether the resolved authority owns `client` using the single session
 * snapshot (keeping `clientReference` lazy for user-owned clients).
 */
export async function ownsClient(
	opts: OAuthOptions<Scope[]>,
	authority: ClientSessionAuthority,
	client: Pick<SchemaClient<Scope[]>, "userId" | "referenceId">,
): Promise<boolean> {
	if (client.userId) {
		return client.userId === authority.session.user.id;
	}
	if (client.referenceId && opts.clientReference) {
		return client.referenceId === (await authority.getReferenceId());
	}
	return false;
}
