import type { AuthContext } from "@better-auth/core";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * A session record is recognized by its shape, so sessions other than the
 * request's own (such as the entries of `/list-sessions`) are covered too.
 */
function isSessionRecord(value: Record<string, unknown>) {
	return "userId" in value && "expiresAt" in value;
}

function omitTokens(
	value: unknown,
	requestTokens: ReadonlySet<unknown>,
	ancestors: ReadonlySet<unknown>,
): unknown {
	// Leave circular references to the response serializer.
	if (ancestors.has(value)) return value;

	if (Array.isArray(value)) {
		const path = new Set(ancestors).add(value);
		return value.map((item) => omitTokens(item, requestTokens, path));
	}
	// Dates, streams, `Response`s, and `APIError`s pass through as they are.
	if (!isPlainObject(value)) return value;

	const path = new Set(ancestors).add(value);
	const isSession = isSessionRecord(value);
	return Object.fromEntries(
		Object.entries(value)
			.filter(
				([key, item]) =>
					key !== "token" || !(isSession || requestTokens.has(item)),
			)
			.map(([key, item]) => [key, omitTokens(item, requestTokens, path)]),
	);
}

/**
 * Applies `session.exposeTokenInResponse: false` to a value that is about to be
 * serialized into an HTTP response.
 *
 * A `token` property is dropped when it belongs to a session record, or when it
 * holds the token of the session this request used or created. Other tokens,
 * such as a JWT or a one-time token, share the property name and are kept.
 *
 * Returns a copy, because the original can still be referenced by the endpoint,
 * its hooks, or background tasks.
 */
export function omitSessionTokens(
	value: unknown,
	context: Pick<AuthContext, "options" | "session" | "newSession">,
): unknown {
	if (context.options.session?.exposeTokenInResponse !== false) return value;

	const requestTokens = new Set<unknown>();
	for (const current of [context.session, context.newSession]) {
		if (current?.session.token) requestTokens.add(current.session.token);
	}
	return omitTokens(value, requestTokens, new Set());
}
