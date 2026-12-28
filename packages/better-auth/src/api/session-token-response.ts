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
		// Index every slot, so a hole still serializes as `null` in its place.
		for (let index = 0; index < json.length; index++) {
			copy.push(
				toJSONWithoutTokens(json[index], String(index), sessionTokens, path),
			);
		}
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

	// Reads data properties only, so no getter runs before the serializer
	// reads the value.
	const seen = new WeakSet<object>();
	const visit = (item: unknown) => {
		if (!isObject(item) || seen.has(item)) return;
		seen.add(item);
		const values = Object.values(Object.getOwnPropertyDescriptors(item))
			.filter((descriptor) => descriptor.enumerable && "value" in descriptor)
			.map((descriptor): unknown => descriptor.value);
		if (!Array.isArray(item) && isSessionRecord(item)) {
			const token = Object.getOwnPropertyDescriptor(item, "token");
			if (token && "value" in token && token.value) tokens.add(token.value);
		}
		values.forEach(visit);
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
	// `toResponse` returns a `Response` as it is.
	if (value instanceof Response) return value;

	const sessionTokens = new Set(knownTokens);
	for (const current of [context.session, context.newSession]) {
		if (current?.session.token) sessionTokens.add(current.session.token);
	}
	// `toResponse` serializes the body of an `APIError`. Clean it on a copy, so
	// the error object that hooks or logs may hold keeps its body.
	if (isAPIError(value)) {
		// Replace the `body` descriptor instead of assigning to it, because the
		// error can be frozen or have a read-only body.
		return Object.create(Object.getPrototypeOf(value), {
			...Object.getOwnPropertyDescriptors(value),
			body: {
				value: toJSONWithoutTokens(value.body, "", sessionTokens, new Map()),
				writable: true,
				enumerable: true,
				configurable: true,
			},
		});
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
