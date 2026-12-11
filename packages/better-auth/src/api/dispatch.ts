import type { AuthContext, HookEndpointContext } from "@better-auth/core";
import type { AuthMiddleware } from "@better-auth/core/api";
import { NO_STORE_HEADERS } from "@better-auth/core/api";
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

const credentialNormalizers = new WeakSet<AuthMiddleware>();

/**
 * Runs a plugin `before` hook ahead of `options.hooks.before` and every other
 * plugin `before` hook so transport credentials resolve once before any hook
 * or handler inspects the session, regardless of plugin registration order.
 *
 * @internal
 */
export function asCredentialNormalizer<H extends Hook>(hook: H): H {
	credentialNormalizers.add(hook.handler);
	return hook;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function mergePlainPropertiesInPlace(
	target: Record<string, unknown>,
	patch: Record<string, unknown>,
) {
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined || value === target[key]) {
			continue;
		}
		const existing = target[key];
		if (isPlainObject(existing) && isPlainObject(value)) {
			target[key] = defuReplaceArrays(value, existing);
		} else {
			target[key] = value;
		}
	}
}

function applyBeforeHookContext(
	target: InternalContext,
	patch: Partial<InternalContext>,
) {
	const { headers, ...rest } = patch;
	if (headers instanceof Headers && headers !== target.headers) {
		target.headers ??= new Headers();
		const requestHeaders = target.headers;
		headers.forEach((value, key) => {
			requestHeaders.set(key, value);
		});
	}
	const targetRecord = target as Record<string, unknown>;
	for (const [key, value] of Object.entries(rest)) {
		if (value === undefined || value === targetRecord[key]) {
			continue;
		}
		if (key === "context" && isPlainObject(value) && target.context) {
			mergePlainPropertiesInPlace(
				target.context as Record<string, unknown>,
				value,
			);
			continue;
		}
		const existing = targetRecord[key];
		if (isPlainObject(existing) && isPlainObject(value)) {
			targetRecord[key] = defuReplaceArrays(value, existing);
		} else {
			targetRecord[key] = value;
		}
	}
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

const premergedAPIErrorHeaders = new WeakSet<Headers>();

function attachAPIErrorHeaders(error: APIError, headers: Headers) {
	premergedAPIErrorHeaders.add(headers);
	Object.defineProperty(error, kAPIErrorHeaderSymbol, {
		enumerable: false,
		configurable: true,
		writable: false,
		value: headers,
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
 *
 * @internal
 */
export function mergeAPIErrorHeaders(error: APIError): Headers | null {
	const ctxHeaders = (
		error as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
	)[kAPIErrorHeaderSymbol];
	if (ctxHeaders && premergedAPIErrorHeaders.has(ctxHeaders)) {
		return ctxHeaders;
	}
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

type BeforeHooksResult =
	| { shortCircuited: false }
	| { shortCircuited: true; response: unknown };

async function runBeforeHooks(
	context: InternalContext,
	hooks: Hook[],
	endpoint: Endpoint,
	operationId: string,
): Promise<BeforeHooksResult> {
	const withSpan = createWithSpan(context.context.options);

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
			if (isAPIError(e)) {
				if (shouldPublishLog(context.context.logger.level, "debug")) {
					e.stack = e.errorStack;
				}
				mergeResponseHeaders(context.context, mergeAPIErrorHeaders(e));
			}
			throw e;
		})) as { response?: unknown; headers?: Headers | null } | undefined;

		const hookReturn = result?.response;
		if (isAPIError(hookReturn)) {
			// `ctx.redirect()` reuses `ctx.responseHeaders` as `error.headers`.
			// Avoid copying the same Headers instance twice so Set-Cookie is not duplicated.
			if (result?.headers && hookReturn.headers !== result.headers) {
				mergeResponseHeaders(context.context, result.headers);
			}
			mergeResponseHeaders(context.context, mergeAPIErrorHeaders(hookReturn));
			return { shortCircuited: true, response: hookReturn };
		}
		mergeResponseHeaders(context.context, result?.headers);

		if (hookReturn && typeof hookReturn === "object") {
			if ("context" in hookReturn) {
				if (
					hookReturn.context !== null &&
					typeof (hookReturn as { context?: unknown }).context === "object"
				) {
					applyBeforeHookContext(
						context,
						(hookReturn as { context: Partial<InternalContext> }).context,
					);
				}
				continue;
			}
			return { shortCircuited: true, response: hookReturn };
		}
	}
	return { shortCircuited: false };
}

type MergedAPIErrorHeaderState = {
	ctxHeaders: WeakSet<Headers>;
	explicitErrorHeaders: WeakSet<APIError>;
};

function mergeUnseenAPIErrorHeaders(
	target: InternalContext["context"],
	error: APIError,
	state: MergedAPIErrorHeaderState,
) {
	const ctxHeaders = (
		error as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
	)[kAPIErrorHeaderSymbol];
	if (ctxHeaders && !state.ctxHeaders.has(ctxHeaders)) {
		state.ctxHeaders.add(ctxHeaders);
		mergeResponseHeaders(target, ctxHeaders);
	}
	if (
		error.headers &&
		error.headers !== ctxHeaders &&
		!state.explicitErrorHeaders.has(error)
	) {
		state.explicitErrorHeaders.add(error);
		mergeResponseHeaders(target, new Headers(error.headers));
	}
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
				return {
					response: e,
					headers: null,
				};
			}
			throw e;
		})) as {
			response: unknown;
			headers?: Headers | null;
		};
		if (isAPIError(result.response)) {
			if (
				result.headers &&
				result.response.headers !== result.headers &&
				!mergedHeaderState.ctxHeaders.has(result.headers)
			) {
				mergedHeaderState.ctxHeaders.add(result.headers);
				mergeResponseHeaders(context.context, result.headers);
			}
			mergeUnseenAPIErrorHeaders(
				context.context,
				result.response,
				mergedHeaderState,
			);
			context.context.returned = result.response;
			continue;
		}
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
	const normalizerBeforeHooks: Hook[] = [];
	const beforeHooks: Hook[] = [];
	const afterHooks: Hook[] = [];
	const pluginBeforeHooks: Hook[] = [];
	for (const plugin of plugins) {
		for (const hook of plugin.hooks?.before ?? []) {
			hooksSourceWeakMap.set(hook.handler, `plugin:${plugin.id}`);
			if (credentialNormalizers.has(hook.handler)) {
				normalizerBeforeHooks.push(hook);
			} else {
				pluginBeforeHooks.push(hook);
			}
		}
	}
	if (normalizerBeforeHooks.length) {
		beforeHooks.push(...normalizerBeforeHooks);
	}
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
	const pluginAfterHooks = plugins.flatMap((plugin) =>
		(plugin.hooks?.after ?? []).map((h) => {
			hooksSourceWeakMap.set(h.handler, `plugin:${plugin.id}`);
			return h;
		}),
	);

	// Ordinary plugin hooks run after the user-configured hooks.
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

	const internalContext: InternalContext = {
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
				let beforeError: APIError | null = null;
				const before = await runBeforeHooks(
					internalContext,
					beforeHooks,
					endpoint,
					operationId,
				).catch((e: unknown): BeforeHooksResult => {
					if (isAPIError(e)) {
						beforeError = e;
						return { shortCircuited: false };
					}
					throw e;
				});
				if (before.shortCircuited) {
					// A before hook short-circuited. Serialize the response headers it
					// accumulated (`c.setHeader` / `c.setCookie`), not the request headers.
					let responseHeaders = internalContext.context.responseHeaders;
					if (
						(
							endpoint.options as
								| { metadata?: { noStore?: boolean } }
								| undefined
						)?.metadata?.noStore === true
					) {
						responseHeaders ??= new Headers();
						for (const [name, value] of Object.entries(NO_STORE_HEADERS)) {
							responseHeaders.set(name, value);
						}
					}
					return shouldReturnResponse
						? toResponse(before.response, { headers: responseHeaders })
						: input.returnHeaders
							? { headers: responseHeaders, response: before.response }
							: before.response;
				}

				internalContext.asResponse = false;
				internalContext.returnHeaders = true;
				internalContext.returnStatus = true;
				const mergedHeaderState: MergedAPIErrorHeaderState = {
					ctxHeaders: new WeakSet<Headers>(),
					explicitErrorHeaders: new WeakSet<APIError>(),
				};

				let result:
					| Response
					| { headers: Headers | null; response: unknown; status?: number };
				if (beforeError !== null) {
					const hookError: APIError = beforeError;
					const ctxHeaders = (
						hookError as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
					)[kAPIErrorHeaderSymbol];
					if (ctxHeaders) {
						mergedHeaderState.ctxHeaders.add(ctxHeaders);
					}
					if (hookError.headers && hookError.headers !== ctxHeaders) {
						mergedHeaderState.explicitErrorHeaders.add(hookError);
					}
					if (
						(
							endpoint.options as
								| { metadata?: { noStore?: boolean } }
								| undefined
						)?.metadata?.noStore === true
					) {
						internalContext.context.responseHeaders ??= new Headers();
						for (const [name, value] of Object.entries(NO_STORE_HEADERS)) {
							internalContext.context.responseHeaders.set(name, value);
						}
					}
					result = {
						response: hookError,
						status: hookError.statusCode,
						headers: internalContext.context.responseHeaders ?? null,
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
							const ctxHeaders = (
								e as APIError & { [kAPIErrorHeaderSymbol]?: Headers }
							)[kAPIErrorHeaderSymbol];
							if (ctxHeaders) {
								mergedHeaderState.ctxHeaders.add(ctxHeaders);
							}
							if (e.headers && e.headers !== ctxHeaders) {
								mergedHeaderState.explicitErrorHeaders.add(e);
							}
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

					// Merge onto what the before hooks set, so the handler wins on overlap.
					mergeResponseHeaders(internalContext.context, result.headers);
				}

				internalContext.context.returned = result.response;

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
				if (isAPIError(result.response)) {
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
					(!shouldReturnResponse || (beforeError !== null && isRouterDispatch))
				) {
					// Non-response path, or router dispatch for a before-hook error so
					// `onAPIError.onError` / `onAPIError.throw` still observe it:
					// re-throw the APIError with the merged headers attached.
					if (result.headers) {
						attachAPIErrorHeaders(result.response, result.headers);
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
