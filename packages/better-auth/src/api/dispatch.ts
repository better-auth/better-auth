import type { AuthContext, HookEndpointContext } from "@better-auth/core";
import type { AuthMiddleware } from "@better-auth/core/api";
import { runWithEndpointContext } from "@better-auth/core/context";
import { shouldPublishLog } from "@better-auth/core/env";
import { APIError } from "@better-auth/core/error";
import {
	ATTR_CONTEXT,
	ATTR_HOOK_TYPE,
	ATTR_HTTP_ROUTE,
	ATTR_OPERATION_ID,
	createWithSpan,
} from "@better-auth/core/instrumentation";
import type { Endpoint, EndpointContext, InputContext } from "better-call";
import { kAPIErrorHeaderSymbol, toResponse } from "better-call";
import { createDefu } from "defu";
import { isAPIError } from "../utils/is-api-error";
import { isRequestLike } from "../utils/url";

/**
 * Input accepted by {@link dispatchAuthEndpoint}. `context` must already be a
 * resolved `AuthContext`; the caller owns `baseURL` resolution. A fresh
 * dispatch carries no `session` (the shared context has none), while a resumed
 * dispatch carries the in-flight request's `session` through.
 */
export type DispatchContext = Partial<
	InputContext<string, any> & EndpointContext<string, any>
> & {
	context: AuthContext & {
		returned?: unknown | undefined;
		responseHeaders?: Headers | undefined;
	};
	operationId?: string | undefined;
};

/**
 * The working context a dispatch runs against: the input plus the resolved
 * `path` and the `asResponse` decision.
 */
type InternalContext = DispatchContext & {
	path?: string | undefined;
	asResponse?: boolean | undefined;
};

const defuReplaceArrays = createDefu((obj, key, value) => {
	if (Array.isArray(obj[key]) && Array.isArray(value)) {
		obj[key] = value;
		return true;
	}
});

type Hook = {
	matcher: (context: HookEndpointContext) => boolean;
	handler: AuthMiddleware;
};

const hooksSourceWeakMap = new WeakMap<
	AuthMiddleware,
	`user` | `plugin:${string}`
>();

const completedHandlerContexts = new WeakSet<object>();

/**
 * Header sets a dispatch attached to an `APIError` it re-threw. They are the
 * final merged response headers, `e.headers` included.
 */
const premergedAPIErrorHeaders = new WeakSet<Headers>();

/**
 * Returns the merged response headers a dispatch attached to an `APIError`
 * it re-threw from an HTTP request (a before hook refused it), so the router
 * can answer with the same headers a direct `asResponse: true` call returns.
 *
 * @internal
 */
export function getRethrownAPIErrorHeaders(error: APIError): Headers | null {
	const headers = (error as APIError & { [kAPIErrorHeaderSymbol]?: Headers })[
		kAPIErrorHeaderSymbol
	];
	return headers && premergedAPIErrorHeaders.has(headers) ? headers : null;
}

/**
 * Reports whether the endpoint handler completed without throwing an
 * `APIError` for the current dispatch context. Used by built-in after hooks
 * that perform cleanup only when the handler ran, even if another after hook
 * later replaces `ctx.context.returned`.
 *
 * @internal
 */
export function didEndpointHandlerComplete(context: object): boolean {
	return completedHandlerContexts.has(context);
}

/**
 * Resolves the operation id used for spans, preferring an explicit
 * `operationId`, then the OpenAPI one, then the caller's `fallback` (the
 * `auth.api.*` map key), and finally the route path.
 */
export function getOperationId(endpoint: Endpoint, fallback?: string): string {
	const opts = endpoint.options as
		| {
				operationId?: string;
				metadata?: { openapi?: { operationId?: string } };
		  }
		| undefined;
	return (
		opts?.operationId ??
		opts?.metadata?.openapi?.operationId ??
		fallback ??
		endpoint.path ??
		"/:virtual"
	);
}

/**
 * Write one header onto `target`: `set-cookie` is appended (multiple cookies
 * are legal), `access-control-expose-headers` gains the names it lacks (the
 * value is a list, so a later source must not drop names an earlier one
 * exposed), and every other header is replaced.
 */
function mergeHeader(target: Headers, key: string, value: string) {
	const name = key.toLowerCase();
	if (name === "set-cookie") {
		target.append(key, value);
		return;
	}
	if (name === "access-control-expose-headers") {
		const exposed = (target.get(key) ?? "")
			.split(",")
			.map((header) => header.trim())
			.filter(Boolean);
		for (const header of value.split(",").map((part) => part.trim())) {
			if (
				header &&
				!exposed.some((item) => item.toLowerCase() === header.toLowerCase())
			) {
				exposed.push(header);
			}
		}
		target.set(key, exposed.join(", "));
		return;
	}
	target.set(key, value);
}

/**
 * Merge a set of response headers onto the dispatch's accumulator with
 * {@link mergeHeader}.
 */
function mergeResponseHeaders(
	context: InternalContext["context"],
	headers: Headers | null | undefined,
) {
	if (!headers) return;
	headers.forEach((value, key) => {
		context.responseHeaders ??= new Headers();
		mergeHeader(context.responseHeaders, key, value);
	});
}

/**
 * Combine the two header sources an `APIError` can carry into one set:
 * - `kAPIErrorHeaderSymbol`: `ctx.responseHeaders` accumulated via
 *   `c.setCookie` / `c.setHeader` before the throw.
 * - `e.headers`: explicit headers on the error (e.g. `location` from
 *   `c.redirect`).
 *
 * `c.redirect()` reuses `ctx.responseHeaders` as `e.headers`, so when both
 * point at the same object iterating each would duplicate every `set-cookie`;
 * the identity check skips that copy. Explicit error headers override
 * accumulated ones, while cookies and exposed header names from both
 * accumulate.
 */
function mergeAPIErrorHeaders(error: APIError): Headers | null {
	const ctxHeaders = (
		error as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
	)[kAPIErrorHeaderSymbol];
	const errHeaders =
		error.headers && error.headers !== ctxHeaders
			? new Headers(error.headers)
			: null;
	if (!ctxHeaders && !errHeaders) return null;
	const headers = new Headers();
	ctxHeaders?.forEach((value, key) => {
		headers.append(key, value);
	});
	errHeaders?.forEach((value, key) => {
		mergeHeader(headers, key, value);
	});
	return headers;
}

/**
 * Tracks, for each header object an `APIError` carried during a dispatch, what
 * was already merged onto the response: its `Set-Cookie` values and its other
 * header values. After hooks that rethrow `returned` or construct a
 * replacement error reusing `returned.headers` (including `c.redirect()`, where
 * `headers === ctxHeaders`) then add only what changed on that object: cookies
 * they appended and headers they changed (such as a redirect's `location`),
 * without duplicating cookies or undoing headers an earlier after hook set.
 */
type MergedAPIErrorHeaderState = WeakMap<
	object,
	{ cookies: Set<string>; values: Map<string, string> }
>;

function snapshotHeaders(headers: Headers) {
	const values = new Map<string, string>();
	headers.forEach((value, key) => {
		if (key.toLowerCase() !== "set-cookie") {
			values.set(key.toLowerCase(), value);
		}
	});
	return { cookies: new Set(headers.getSetCookie()), values };
}

/**
 * The header objects an `APIError` carries, each paired with a `Headers` view:
 * `ctx.responseHeaders` (`kAPIErrorHeaderSymbol`) first, then the explicit
 * `e.headers` unless they are the same object.
 */
function getAPIErrorHeaderSources(error: APIError): [object, Headers][] {
	const ctxHeaders = (
		error as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
	)[kAPIErrorHeaderSymbol];
	const sources: [object, Headers][] = [];
	if (ctxHeaders) {
		sources.push([ctxHeaders, ctxHeaders]);
	}
	if (error.headers && error.headers !== ctxHeaders) {
		sources.push([
			error.headers,
			error.headers instanceof Headers
				? error.headers
				: new Headers(error.headers),
		]);
	}
	return sources;
}

function recordMergedAPIErrorHeaders(
	error: APIError,
	state: MergedAPIErrorHeaderState,
) {
	for (const [source, headers] of getAPIErrorHeaderSources(error)) {
		state.set(source, snapshotHeaders(headers));
	}
}

function mergeUnseenAPIErrorHeaders(
	target: InternalContext["context"],
	error: APIError,
	state: MergedAPIErrorHeaderState,
) {
	for (const [source, headers] of getAPIErrorHeaderSources(error)) {
		const merged = state.get(source);
		if (!merged) {
			state.set(source, snapshotHeaders(headers));
			mergeResponseHeaders(target, headers);
			continue;
		}
		const responseHeaders = (target.responseHeaders ??= new Headers());
		headers.forEach((value, key) => {
			const name = key.toLowerCase();
			if (name !== "set-cookie" && merged.values.get(name) !== value) {
				merged.values.set(name, value);
				mergeHeader(responseHeaders, key, value);
			}
		});
		for (const cookie of headers.getSetCookie()) {
			if (!merged.cookies.has(cookie)) {
				merged.cookies.add(cookie);
				responseHeaders.append("set-cookie", cookie);
			}
		}
	}
}

async function runBeforeHooks(
	context: InternalContext,
	hooks: Hook[],
	endpoint: Endpoint,
	operationId: string,
) {
	const withSpan = createWithSpan(context.context.options);
	let modifiedContext: Partial<InternalContext> = {};

	for (const hook of hooks) {
		let matched = false;
		try {
			matched = hook.matcher(context as HookEndpointContext);
		} catch (error) {
			// Surface which plugin's matcher failed in the logs without leaking
			// internal details to the caller.
			const hookSource = hooksSourceWeakMap.get(hook.handler) ?? "unknown";
			context.context.logger.error(
				`An error occurred during ${hookSource} hook matcher execution:`,
				error,
			);
			throw new APIError("INTERNAL_SERVER_ERROR", {
				message:
					"An error occurred during hook matcher execution. Check the logs for more details.",
			});
		}
		if (!matched) continue;

		const hookSource = hooksSourceWeakMap.get(hook.handler) ?? "unknown";
		const route = endpoint.path ?? "/:virtual";
		// `returnHeaders: true` so headers the hook sets via `c.setHeader` /
		// `c.setCookie` come back to us instead of being discarded; the hook's
		// own return value arrives as `result.response`.
		const result = (await withSpan(
			`hook before ${route} ${hookSource}`,
			{
				[ATTR_HOOK_TYPE]: "before",
				[ATTR_HTTP_ROUTE]: route,
				[ATTR_CONTEXT]: hookSource,
				[ATTR_OPERATION_ID]: operationId,
			},
			() =>
				hook.handler({
					...context,
					returnHeaders: true,
				}),
		).catch((e: unknown) => {
			if (
				isAPIError(e) &&
				shouldPublishLog(context.context.logger.level, "debug")
			) {
				e.stack = e.errorStack;
			}
			throw e;
		})) as { response?: unknown; headers?: Headers | null } | undefined;

		mergeResponseHeaders(context.context, result?.headers);

		const hookReturn = result?.response;
		if (hookReturn && typeof hookReturn === "object") {
			if (
				"context" in hookReturn &&
				typeof (hookReturn as { context?: unknown }).context === "object"
			) {
				const { headers, ...rest } = (
					hookReturn as { context: Partial<InternalContext> }
				).context;
				if (headers instanceof Headers) {
					if (modifiedContext.headers) {
						headers.forEach((value, key) => {
							modifiedContext.headers?.set(key, value);
						});
					} else {
						modifiedContext.headers = headers;
					}
				}
				modifiedContext = defuReplaceArrays(rest, modifiedContext);
				continue;
			}
			return hookReturn;
		}
	}
	return { context: modifiedContext };
}

async function runAfterHooks(
	context: InternalContext,
	hooks: Hook[],
	endpoint: Endpoint,
	operationId: string,
	mergedHeaderState: MergedAPIErrorHeaderState,
) {
	const withSpan = createWithSpan(context.context.options);
	for (const hook of hooks) {
		if (!hook.matcher(context as HookEndpointContext)) continue;

		const hookSource = hooksSourceWeakMap.get(hook.handler) ?? "unknown";
		const route = endpoint.path ?? "/:virtual";
		const result = (await withSpan(
			`hook after ${route} ${hookSource}`,
			{
				[ATTR_HOOK_TYPE]: "after",
				[ATTR_HTTP_ROUTE]: route,
				[ATTR_CONTEXT]: hookSource,
				[ATTR_OPERATION_ID]: operationId,
			},
			() => hook.handler(context),
		).catch((e) => {
			if (isAPIError(e)) {
				if (shouldPublishLog(context.context.logger.level, "debug")) {
					e.stack = e.errorStack;
				}
				mergeUnseenAPIErrorHeaders(context.context, e, mergedHeaderState);
				return {
					response: e,
				};
			}
			throw e;
		})) as {
			response: unknown;
			headers?: Headers | null;
		};
		mergeResponseHeaders(context.context, result.headers);
		if (result.response !== undefined) {
			context.context.returned = result.response;
		}
	}
	return {
		response: context.context.returned,
		headers: context.context.responseHeaders,
	};
}

function getHooks(authContext: AuthContext) {
	const plugins = authContext.options.plugins || [];
	const beforeHooks: Hook[] = [];
	const afterHooks: Hook[] = [];
	const beforeHookHandler = authContext.options.hooks?.before;
	if (beforeHookHandler) {
		hooksSourceWeakMap.set(beforeHookHandler, "user");
		beforeHooks.push({
			matcher: () => true,
			handler: beforeHookHandler,
		});
	}
	const afterHookHandler = authContext.options.hooks?.after;
	if (afterHookHandler) {
		hooksSourceWeakMap.set(afterHookHandler, "user");
		afterHooks.push({
			matcher: () => true,
			handler: afterHookHandler,
		});
	}
	const pluginBeforeHooks = plugins.flatMap((plugin) =>
		(plugin.hooks?.before ?? []).map((h) => {
			hooksSourceWeakMap.set(h.handler, `plugin:${plugin.id}`);
			return h;
		}),
	);
	const pluginAfterHooks = plugins.flatMap((plugin) =>
		(plugin.hooks?.after ?? []).map((h) => {
			hooksSourceWeakMap.set(h.handler, `plugin:${plugin.id}`);
			return h;
		}),
	);

	// Plugin hooks run after the user-configured hooks.
	if (pluginBeforeHooks.length) beforeHooks.push(...pluginBeforeHooks);
	if (pluginAfterHooks.length) afterHooks.push(...pluginAfterHooks);

	return { beforeHooks, afterHooks };
}

/**
 * Run a single endpoint through the configured `hooks.before` / `hooks.after`
 * pipeline, normalizing the response, headers, and `APIError`s the same way a
 * router or `auth.api.*` dispatch does.
 *
 * This is the canonical hook runner. The HTTP router and `auth.api.*` reach it
 * through {@link toAuthEndpoints}. Plugins call it directly when they need to
 * re-enter the pipeline on purpose, such as resuming `/oauth2/authorize` after
 * a fresh sign-in. Calling an endpoint as a plain function deliberately skips
 * hooks; `dispatchAuthEndpoint` is the supported way to opt back in.
 *
 * @param endpoint The endpoint to dispatch.
 * @param input Input context whose `context` is an already-resolved `AuthContext`.
 */
export async function dispatchAuthEndpoint(
	endpoint: Endpoint,
	input: DispatchContext,
): Promise<unknown> {
	const withSpan = createWithSpan(input.context.options);
	const operationId = input.operationId ?? getOperationId(endpoint);
	const route = endpoint.path ?? "/:virtual";
	const endpointMethod = endpoint.options?.method;
	const defaultMethod = Array.isArray(endpointMethod)
		? endpointMethod[0]
		: endpointMethod;
	const methodName =
		input.method ?? input.request?.method ?? defaultMethod ?? "?";
	const shouldReturnResponse = input.asResponse ?? isRequestLike(input.request);

	let internalContext: InternalContext = {
		...input,
		context: {
			...input.context,
			returned: undefined,
			responseHeaders: undefined,
			// A fresh dispatch (shared context) has no session; a resumed dispatch
			// carries the in-flight request's session through.
			session: input.context.session ?? null,
		},
		path: endpoint.path,
		headers: input.headers ? new Headers(input.headers) : undefined,
	};

	return withSpan(
		`${methodName} ${route}`,
		{
			[ATTR_HTTP_ROUTE]: route,
			[ATTR_OPERATION_ID]: operationId,
		},
		async () =>
			runWithEndpointContext(internalContext, async () => {
				const { beforeHooks, afterHooks } = getHooks(internalContext.context);
				let beforeError: APIError | undefined;
				let before: Awaited<ReturnType<typeof runBeforeHooks>> | undefined;
				try {
					before = await runBeforeHooks(
						internalContext,
						beforeHooks,
						endpoint,
						operationId,
					);
				} catch (e: unknown) {
					if (isAPIError(e)) {
						beforeError = e;
					} else {
						throw e;
					}
				}
				if (!beforeError && before) {
					if (
						"context" in before &&
						before.context &&
						typeof before.context === "object"
					) {
						const { headers, ...rest } = before.context as { headers: Headers };
						// Request-header overrides from the hook merge into the request
						// headers; response headers are already accumulated separately.
						if (headers) {
							if (!internalContext.headers) {
								internalContext.headers = new Headers();
							}
							const requestHeaders = internalContext.headers;
							headers.forEach((value, key) => {
								requestHeaders.set(key, value);
							});
						}
						internalContext = defuReplaceArrays(rest, internalContext);
					} else {
						// A before hook short-circuited. Serialize the response headers it
						// accumulated (`c.setHeader` / `c.setCookie`), not the request headers.
						const responseHeaders = internalContext.context.responseHeaders;
						return shouldReturnResponse
							? toResponse(before, { headers: responseHeaders })
							: input.returnHeaders
								? { headers: responseHeaders, response: before }
								: before;
					}
				}

				internalContext.asResponse = false;
				internalContext.returnHeaders = true;
				internalContext.returnStatus = true;
				const mergedHeaderState: MergedAPIErrorHeaderState = new WeakMap();

				let result:
					| Response
					| { headers: Headers | null; response: unknown; status?: number };
				if (beforeError) {
					recordMergedAPIErrorHeaders(beforeError, mergedHeaderState);
					result = {
						response: beforeError,
						status: beforeError.statusCode,
						headers: mergeAPIErrorHeaders(beforeError),
					};
				} else {
					result = (await runWithEndpointContext(internalContext, () =>
						withSpan(
							`handler ${route}`,
							{
								[ATTR_HTTP_ROUTE]: route,
								[ATTR_OPERATION_ID]: operationId,
							},
							() => (endpoint as any)(internalContext as any),
						),
					).catch((e: unknown) => {
						if (isAPIError(e)) {
							recordMergedAPIErrorHeaders(e, mergedHeaderState);
							return {
								response: e,
								status: e.statusCode,
								headers: mergeAPIErrorHeaders(e),
							};
						}
						throw e;
					})) as
						| Response
						| { headers: Headers | null; response: unknown; status?: number };

					// A raw Response skips after hooks and post-processing.
					if (result instanceof Response) {
						return result;
					}

					if (!isAPIError(result.response)) {
						completedHandlerContexts.add(internalContext.context);
					}
				}

				internalContext.context.returned = result.response;
				// Merge onto what the before hooks set, so the handler wins on overlap.
				mergeResponseHeaders(internalContext.context, result.headers);

				const after = await runAfterHooks(
					internalContext,
					afterHooks,
					endpoint,
					operationId,
					mergedHeaderState,
				);
				if (after.response !== undefined) {
					result.response = after.response;
				}
				result.headers = after.headers ?? result.headers;
				if (beforeError && isAPIError(result.response)) {
					// An after hook may replace a before-hook error with another one. A
					// non-error value keeps the error's status, as for handler errors.
					result.status = result.response.statusCode;
				}

				if (
					isAPIError(result.response) &&
					shouldPublishLog(internalContext.context.logger.level, "debug")
				) {
					result.response.stack = result.response.errorStack;
				}

				const isRouterDispatch =
					"_flag" in input && (input as { _flag?: unknown })._flag === "router";
				if (
					isAPIError(result.response) &&
					(!shouldReturnResponse || (beforeError && isRouterDispatch))
				) {
					// Non-response path, or an HTTP request a before hook refused (so the
					// router's error handling and `onAPIError` still see it): re-throw
					// the raw APIError, attaching the merged headers so an outer
					// pipeline sees the same set we would have written on a response.
					if (result.headers) {
						premergedAPIErrorHeaders.add(result.headers);
						Object.defineProperty(result.response, kAPIErrorHeaderSymbol, {
							enumerable: false,
							configurable: true,
							writable: false,
							value: result.headers,
						});
					}
					throw result.response;
				}

				return shouldReturnResponse
					? toResponse(result.response, {
							headers: result.headers ?? undefined,
							status: result.status,
						})
					: input.returnHeaders
						? input.returnStatus
							? {
									headers: result.headers,
									response: result.response,
									status: result.status,
								}
							: {
									headers: result.headers,
									response: result.response,
								}
						: input.returnStatus
							? { response: result.response, status: result.status }
							: result.response;
			}),
	);
}
