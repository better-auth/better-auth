import type { AuthContext } from "@better-auth/core";
import { isAPIError } from "../utils/is-api-error";

type SessionTokenContext = Pick<
	AuthContext,
	"options" | "session" | "newSession"
>;

type WithToJSON = { toJSON: (key: string) => unknown };

function hasToJSON(value: object): value is WithToJSON {
	return typeof (value as Partial<WithToJSON>).toJSON === "function";
}

function isObject(value: unknown): value is object {
	return (
		(typeof value === "object" && value !== null) || typeof value === "function"
	);
}

/**
 * A session record is recognized by its shape, so sessions other than the
 * request's own (such as the entries of `/list-sessions`) are covered too.
 */
function isSessionRecord(value: object) {
	return "userId" in value && "expiresAt" in value;
}

function isTokenRemoved(
	holder: object,
	key: string,
	item: unknown,
	sessionTokens: ReadonlySet<unknown>,
) {
	return (
		key === "token" && (isSessionRecord(holder) || sessionTokens.has(item))
	);
}

/**
 * Returns what `JSON.stringify` would serialize for `value`, without session
 * tokens. It follows the same rules: `toJSON` runs once, own enumerable keys
 * of any object are used, and functions are dropped. So class instances and
 * `toJSON` results cannot bring a token back after this step.
 *
 * `ancestors` maps each object on the current path to its copy, so a circular
 * reference points to the copy and the serializer still sees it as circular.
 */
function toJSONWithoutTokens(
	value: unknown,
	key: string,
	sessionTokens: ReadonlySet<unknown>,
	ancestors: ReadonlyMap<object, unknown>,
): unknown {
	if (!isObject(value)) return value;
	if (ancestors.has(value)) return ancestors.get(value);

	const json = hasToJSON(value) ? value.toJSON(key) : value;
	if (typeof json === "function") return undefined;
	if (!isObject(json)) return json;
	if (ancestors.has(json)) return ancestors.get(json);

	const path = new Map(ancestors);
	if (Array.isArray(json)) {
		const copy: unknown[] = [];
		path.set(value, copy).set(json, copy);
		json.forEach((item, index) => {
			copy.push(toJSONWithoutTokens(item, String(index), sessionTokens, path));
		});
		return copy;
	}

	const copy: Record<string, unknown> = {};
	path.set(value, copy).set(json, copy);
	for (const [name, item] of Object.entries(json)) {
		if (isTokenRemoved(json, name, item, sessionTokens)) continue;
		const result = toJSONWithoutTokens(item, name, sessionTokens, path);
		if (result !== undefined) copy[name] = result;
	}
	return copy;
}

/**
 * Mirrors the check `toResponse` from `better-call` uses to decide whether a
 * value becomes a JSON body. Other values (streams, buffers, form data) pass
 * through unchanged.
 */
function isSerializedAsJSON(value: object) {
	if (Array.isArray(value)) return true;
	if ((value as { buffer?: unknown }).buffer) return false;
	return value.constructor?.name === "Object" || hasToJSON(value);
}

function isJSONResponse(value: object): value is { body: unknown } {
	return "_flag" in value && value._flag === "json";
}

function isEnabled(context: SessionTokenContext) {
	return context.options.session?.exposeTokenInResponse === false;
}

/**
 * Collects the tokens of the session records in an endpoint's own return
 * value. After hooks (such as the `customSession` callback) can reshape that
 * value so a session no longer looks like a session record. These tokens let
 * {@link omitSessionTokens} still find and remove them.
 */
export function collectSessionTokens(
	value: unknown,
	context: SessionTokenContext,
): ReadonlySet<unknown> {
	const tokens = new Set<unknown>();
	if (!isEnabled(context)) return tokens;

	const seen = new WeakSet<object>();
	const visit = (item: unknown) => {
		if (!isObject(item) || seen.has(item)) return;
		seen.add(item);
		if (Array.isArray(item)) {
			item.forEach(visit);
			return;
		}
		if (isSessionRecord(item) && "token" in item && item.token) {
			tokens.add(item.token);
		}
		Object.values(item).forEach(visit);
	};
	visit(value);
	return tokens;
}

/**
 * Applies `session.exposeTokenInResponse: false` to a value that is about to be
 * serialized into an HTTP response.
 *
 * A `token` property is dropped when it belongs to a session record, or when it
 * holds a known session token: the token of the session this request used or
 * created, or one listed in `knownTokens`. Other tokens, such as a JWT or a
 * one-time token, share the property name and are kept.
 *
 * Returns a copy, because the original can still be referenced by the endpoint,
 * its hooks, or background tasks.
 */
export function omitSessionTokens(
	value: unknown,
	context: SessionTokenContext,
	knownTokens: Iterable<unknown> = [],
): unknown {
	if (!isEnabled(context) || !isObject(value)) return value;
	// `toResponse` returns a `Response` as it is and serializes only the body
	// of an `APIError`, which carries no session.
	if (value instanceof Response || isAPIError(value)) return value;

	const sessionTokens = new Set(knownTokens);
	for (const current of [context.session, context.newSession]) {
		if (current?.session.token) sessionTokens.add(current.session.token);
	}
	if (isJSONResponse(value)) {
		return {
			...value,
			body: toJSONWithoutTokens(value.body, "", sessionTokens, new Map()),
		};
	}
	if (!isSerializedAsJSON(value)) return value;
	return toJSONWithoutTokens(value, "", sessionTokens, new Map());
}
