import type {
	AuthContext,
	Awaitable,
	BetterAuthOptions,
	BetterAuthPlugin,
} from "@better-auth/core";
import type { RequestStateWeakMap } from "@better-auth/core/context";
import {
	hasRequestState,
	runWithRequestState,
} from "@better-auth/core/context";
import type { InternalLogger } from "@better-auth/core/env";
import { logger } from "@better-auth/core/env";
import {
	ATTR_CONTEXT,
	ATTR_HOOK_TYPE,
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_HTTP_ROUTE,
	ATTR_OPERATION_ID,
	createWithSpan,
} from "@better-auth/core/instrumentation";
import { normalizePathname } from "@better-auth/core/utils/url";
import type { Endpoint, Middleware } from "better-call";
import { createRouter } from "better-call";
import type { OverrideMerge, UnionToIntersection } from "../types";
import { isAPIError } from "../utils/is-api-error";
import { getOperationId } from "./dispatch";
import { originCheckMiddleware } from "./middlewares";
import { onRequestRateLimit } from "./rate-limiter";
import {
	accountInfo,
	callbackOAuth,
	changeEmail,
	changePassword,
	deleteUser,
	deleteUserCallback,
	error,
	getAccessToken,
	getSession,
	linkSocialAccount,
	listSessions,
	listUserAccounts,
	ok,
	refreshToken,
	requestPasswordReset,
	requestPasswordResetCallback,
	resetPassword,
	revokeOtherSessions,
	revokeSession,
	revokeSessions,
	sendVerificationEmail,
	setPassword,
	signInEmail,
	signInSocial,
	signOut,
	signUpEmail,
	unlinkAccount,
	updateSession,
	updateUser,
	verifyEmail,
	verifyPassword,
} from "./routes";
import {
	setActiveHttpSpan,
	setRouterDispatchActive,
	updateActiveHttpRequest,
} from "./state/http-span";
import { toAuthEndpoints } from "./to-auth-endpoints";

function isRoutable(endpoint: Endpoint) {
	return !!endpoint.path && !endpoint.options?.metadata?.SERVER_ONLY;
}

function httpRoute(endpoint: Endpoint) {
	if (!isRoutable(endpoint)) return;
	const methods = [...new Set([endpoint.options?.method].flat())].sort();
	return `${methods} ${endpoint.path}`;
}

function resolvePluginEndpoints(plugins: BetterAuthOptions["plugins"]) {
	const endpoints = new Map<string, { pluginId: string; endpoint: Endpoint }>();
	const overrides: {
		key: string;
		pluginId: string;
		previousPluginId: string;
	}[] = [];

	for (const plugin of plugins ?? []) {
		for (const [key, endpoint] of Object.entries(plugin.endpoints ?? {})) {
			const previous = endpoints.get(key);
			// Re-defining a key on the same route is how plugins replace a handler.
			if (previous && httpRoute(previous.endpoint) !== httpRoute(endpoint)) {
				overrides.push({
					key,
					pluginId: plugin.id,
					previousPluginId: previous.pluginId,
				});
			}
			endpoints.set(key, {
				pluginId: plugin.id,
				endpoint,
			});
		}
	}

	return { endpoints, overrides };
}

export function checkEndpointConflicts(
	options: BetterAuthOptions,
	logger: InternalLogger,
) {
	const endpointRegistry = new Map<
		string,
		{ pluginId: string; endpointKey: string; methods: string[] }[]
	>();

	const { endpoints, overrides } = resolvePluginEndpoints(options.plugins);
	for (const { key, pluginId, previousPluginId } of overrides) {
		logger.warn(
			`Plugin "${pluginId}" replaces endpoint "${key}" from plugin "${previousPluginId}" with a different route.`,
		);
	}

	for (const [key, { pluginId, endpoint }] of endpoints) {
		if (isRoutable(endpoint)) {
			const path = endpoint.path;
			let methods: string[] = [];
			if (endpoint.options && "method" in endpoint.options) {
				if (Array.isArray(endpoint.options.method)) {
					methods = endpoint.options.method;
				} else if (typeof endpoint.options.method === "string") {
					methods = [endpoint.options.method];
				}
			}
			if (methods.length === 0) {
				methods = ["*"];
			}

			if (!endpointRegistry.has(path)) {
				endpointRegistry.set(path, []);
			}
			endpointRegistry.get(path)!.push({
				pluginId,
				endpointKey: key,
				methods,
			});
		}
	}

	const conflicts: {
		path: string;
		plugins: string[];
		conflictingMethods: string[];
	}[] = [];
	for (const [path, entries] of endpointRegistry.entries()) {
		if (entries.length > 1) {
			const methodMap = new Map<string, string[]>();
			let hasConflict = false;

			for (const entry of entries) {
				for (const method of entry.methods) {
					if (!methodMap.has(method)) {
						methodMap.set(method, []);
					}
					methodMap.get(method)!.push(entry.pluginId);

					if (methodMap.get(method)!.length > 1) {
						hasConflict = true;
					}

					if (method === "*" && entries.length > 1) {
						hasConflict = true;
					} else if (method !== "*" && methodMap.has("*")) {
						hasConflict = true;
					}
				}
			}

			if (hasConflict) {
				const conflictingPlugins = new Set<string>();
				const conflictingMethods: string[] = [];

				for (const [method, plugins] of methodMap.entries()) {
					if (
						plugins.length > 1 ||
						(method === "*" && entries.length > 1) ||
						(method !== "*" && methodMap.has("*"))
					) {
						conflictingMethods.push(method);
						for (const pluginId of plugins) {
							conflictingPlugins.add(pluginId);
						}
					}
				}

				conflicts.push({
					path,
					plugins: [...conflictingPlugins],
					conflictingMethods,
				});
			}
		}
	}

	if (conflicts.length > 0) {
		const conflictMessages = conflicts
			.map(
				(conflict) =>
					`  - "${conflict.path}" [${conflict.conflictingMethods.join(", ")}] used by plugins: ${conflict.plugins.join(", ")}`,
			)
			.join("\n");
		logger.error(
			`Endpoint path conflicts detected! Multiple plugins are trying to use the same endpoint paths with conflicting HTTP methods:
${conflictMessages}

To resolve this, you can:
	1. Use only one of the conflicting plugins
	2. Configure the plugins to use different paths (if supported)
	3. Ensure plugins use different HTTP methods for the same path
`,
		);
	}
}

export function getEndpoints<Option extends BetterAuthOptions>(
	ctx: Awaitable<AuthContext>,
	options: Option,
) {
	const withSpan = createWithSpan(options);
	const pluginEndpoints = Object.fromEntries(
		Array.from(
			resolvePluginEndpoints(options.plugins).endpoints,
			([key, { endpoint }]) => [key, endpoint],
		),
	);

	type PluginEndpoint = UnionToIntersection<
		Option["plugins"] extends Array<infer T>
			? T extends BetterAuthPlugin
				? T extends {
						endpoints: infer E;
					}
					? E
					: {}
				: {}
			: {}
	>;

	const middlewares =
		options.plugins
			?.map((plugin) =>
				plugin.middlewares?.map((m) => {
					const middleware = (async (context: any) => {
						const authContext = await ctx;
						return withSpan(
							`middleware ${m.path} ${plugin.id}`,
							{
								[ATTR_HOOK_TYPE]: "middleware",
								[ATTR_HTTP_ROUTE]: m.path,
								[ATTR_CONTEXT]: `plugin:${plugin.id}`,
							},
							() =>
								m.middleware({
									...context,
									context: {
										...authContext,
										...context.context,
									},
								}),
						);
					}) as Middleware;
					middleware.options = m.middleware.options;
					return {
						path: m.path,
						middleware,
					};
				}),
			)
			.filter((plugin) => plugin !== undefined)
			.flat() || [];

	const baseEndpoints = {
		signInSocial: signInSocial<Option>(),
		callbackOAuth,
		getSession: getSession<Option>(),
		signOut,
		signUpEmail: signUpEmail<Option>(),
		signInEmail: signInEmail<Option>(),
		resetPassword,
		verifyPassword,
		verifyEmail,
		sendVerificationEmail,
		changeEmail,
		changePassword,
		setPassword,
		updateSession: updateSession<Option>(),
		updateUser: updateUser<Option>(),
		deleteUser,
		requestPasswordReset,
		requestPasswordResetCallback,
		listSessions: listSessions<Option>(),
		revokeSession,
		revokeSessions,
		revokeOtherSessions,
		linkSocialAccount,
		listUserAccounts,
		deleteUserCallback,
		unlinkAccount,
		refreshToken,
		getAccessToken,
		accountInfo,
	};
	const endpoints = {
		...baseEndpoints,
		...pluginEndpoints,
		ok,
		error,
	} as const;
	const api = toAuthEndpoints(endpoints, ctx);
	return {
		api: api as unknown as OverrideMerge<typeof endpoints, PluginEndpoint>,
		middlewares,
	};
}
function extractRoutePath(rawUrl: string, basePath: string): string | null {
	let pathname: string;
	try {
		pathname = new URL(rawUrl).pathname;
	} catch {
		return null;
	}
	const normalizedBasePath =
		basePath && basePath !== "/" ? basePath.replace(/\/+$/, "") : "";
	let path: string;
	if (normalizedBasePath) {
		if (!pathname.startsWith(`${normalizedBasePath}/`)) {
			return null;
		}
		path = pathname.slice(normalizedBasePath.length);
	} else {
		path = pathname;
	}
	if (path.length === 0 || /\/{2,}/.test(path)) {
		return null;
	}
	return path;
}

function splitRouteSegments(path: string): string[] {
	return path === "/" ? [] : path.slice(1).split("/");
}

function matchSingleSegment(
	patternPart: string,
	pathPart: string,
): "literal" | "dynamic" | null {
	if (patternPart === pathPart) return "literal";
	if (patternPart.startsWith(":") || patternPart === "*") {
		return pathPart.length > 0 ? "dynamic" : null;
	}
	return null;
}

function matchEndpointRoute(
	endpoints: Record<string, Endpoint>,
	method: string,
	routePath: string | null,
	skipTrailingSlashes: boolean,
): { route: string; operationId: string } | null {
	if (!routePath) return null;
	const cleanPath =
		routePath.length > 1 && routePath.endsWith("/")
			? routePath.slice(0, -1)
			: routePath;
	const pathParts = splitRouteSegments(cleanPath);
	const upperMethod = method.toUpperCase();
	let bestMatch: {
		route: string;
		operationId: string;
		tier: number;
		literals: number;
	} | null = null;

	for (const [key, endpoint] of Object.entries(endpoints)) {
		if (!isRoutable(endpoint)) continue;
		const endpointMethod = endpoint.options?.method;
		if (endpointMethod) {
			const methods = Array.isArray(endpointMethod)
				? endpointMethod
				: [endpointMethod];
			const matchesMethod = methods.some(
				(m) => m === "*" || m.toUpperCase() === upperMethod,
			);
			if (!matchesMethod) continue;
		}
		if (
			!skipTrailingSlashes &&
			routePath.endsWith("/") !== endpoint.path.endsWith("/")
		) {
			continue;
		}
		const cleanPattern =
			endpoint.path.length > 1 && endpoint.path.endsWith("/")
				? endpoint.path.slice(0, -1)
				: endpoint.path;
		if (
			cleanPattern === cleanPath &&
			!cleanPattern.includes(":") &&
			!cleanPattern.includes("*")
		) {
			return {
				route: endpoint.path,
				operationId: getOperationId(endpoint, key),
			};
		}
		if (!cleanPattern.includes(":") && !cleanPattern.includes("*")) {
			continue;
		}
		const patternParts = splitRouteSegments(cleanPattern);
		const catchAllIndex = patternParts.findIndex(
			(part) => part === "**" || part.startsWith("**"),
		);
		let tier = 0;
		let literals = 0;
		if (catchAllIndex !== -1) {
			const prefix = patternParts.slice(0, catchAllIndex);
			const suffix = patternParts.slice(catchAllIndex + 1);
			if (pathParts.length < prefix.length + suffix.length) continue;
			let matched = true;
			for (let i = 0; i < prefix.length; i++) {
				const kind = matchSingleSegment(prefix[i]!, pathParts[i]!);
				if (!kind) {
					matched = false;
					break;
				}
				if (kind === "literal") literals++;
			}
			if (!matched) continue;
			const suffixOffset = pathParts.length - suffix.length;
			for (let i = 0; i < suffix.length; i++) {
				const kind = matchSingleSegment(
					suffix[i]!,
					pathParts[suffixOffset + i]!,
				);
				if (!kind) {
					matched = false;
					break;
				}
				if (kind === "literal") literals++;
			}
			if (!matched) continue;
			tier = 1;
		} else if (patternParts.length === pathParts.length) {
			let matched = true;
			for (let i = 0; i < patternParts.length; i++) {
				const kind = matchSingleSegment(patternParts[i]!, pathParts[i]!);
				if (!kind) {
					matched = false;
					break;
				}
				if (kind === "literal") literals++;
			}
			if (!matched) continue;
			tier = 2;
		} else {
			continue;
		}
		if (
			!bestMatch ||
			tier > bestMatch.tier ||
			(tier === bestMatch.tier && literals > bestMatch.literals)
		) {
			bestMatch = {
				route: endpoint.path,
				operationId: getOperationId(endpoint, key),
				tier,
				literals,
			};
		}
	}
	return bestMatch
		? { route: bestMatch.route, operationId: bestMatch.operationId }
		: null;
}

export const router = <Option extends BetterAuthOptions>(
	ctx: AuthContext,
	options: Option,
) => {
	const withSpan = createWithSpan(options);
	const { api, middlewares } = getEndpoints(ctx, options);
	const basePath = new URL(ctx.baseURL).pathname;
	const skipTrailingSlashes = options.advanced?.skipTrailingSlashes ?? false;

	const routerEndpoints: Record<string, Endpoint> = {};
	for (const [key, endpoint] of Object.entries(
		api as Record<string, Endpoint>,
	)) {
		const wrapped = (async (context: Parameters<Endpoint>[0]) => {
			await setRouterDispatchActive(true);
			try {
				return await endpoint(context);
			} finally {
				await setRouterDispatchActive(false);
			}
		}) as Endpoint;
		wrapped.path = endpoint.path;
		wrapped.options = endpoint.options;
		routerEndpoints[key] = wrapped;
	}

	const createdRouter = createRouter(routerEndpoints, {
		routerContext: ctx,
		openapi: {
			disabled: true,
		},
		basePath,
		routerMiddleware: [
			{
				path: "/**",
				middleware: originCheckMiddleware,
			},
			...middlewares,
		],
		allowedMediaTypes: ["application/json"],
		skipTrailingSlashes,
		async onRequest(req) {
			//handle disabled paths
			const disabledPaths = ctx.options.disabledPaths || [];
			const normalizedPath = normalizePathname(req.url, basePath);
			if (disabledPaths.includes(normalizedPath)) {
				return new Response("Not Found", { status: 404 });
			}

			const pendingSchemaCheck = ctx.checkSchema?.();
			if (pendingSchemaCheck) await pendingSchemaCheck;

			let currentRequest = req;

			const rateLimitResponse = await onRequestRateLimit(currentRequest, ctx);
			if (rateLimitResponse) {
				return rateLimitResponse;
			}

			for (const plugin of ctx.options.plugins || []) {
				if (plugin.onRequest) {
					const response = await withSpan(
						`onRequest ${plugin.id}`,
						{
							[ATTR_HOOK_TYPE]: "onRequest",
							[ATTR_CONTEXT]: `plugin:${plugin.id}`,
						},
						() => plugin.onRequest!(currentRequest, ctx),
					);
					if (response && "response" in response) {
						return response.response;
					}
					if (response && "request" in response) {
						currentRequest = response.request;
						await updateActiveHttpRequest(currentRequest);
					}
				}
			}

			return currentRequest;
		},
		async onResponse(res, req) {
			for (const plugin of ctx.options.plugins || []) {
				if (plugin.onResponse) {
					const response = await withSpan(
						`onResponse ${plugin.id}`,
						{
							[ATTR_HOOK_TYPE]: "onResponse",
							[ATTR_CONTEXT]: `plugin:${plugin.id}`,
							[ATTR_HTTP_RESPONSE_STATUS_CODE]: res.status,
						},
						() => plugin.onResponse!(res, ctx),
					);
					if (response) {
						return response.response;
					}
				}
			}
			return res;
		},
		async onError(e) {
			if (isAPIError(e) && e.status === "FOUND") {
				return;
			}
			if (options.onAPIError?.throw) {
				throw e;
			}
			if (options.onAPIError?.onError) {
				try {
					await options.onAPIError.onError(e, ctx);
				} catch (hookError) {
					ctx.logger.error("onAPIError.onError threw", hookError);
				}
				return;
			}

			const optLogLevel = options.logger?.level;
			const log =
				optLogLevel === "error" ||
				optLogLevel === "warn" ||
				optLogLevel === "debug"
					? logger
					: undefined;
			if (options.logger?.disabled !== true) {
				if (
					e &&
					typeof e === "object" &&
					"message" in e &&
					typeof e.message === "string"
				) {
					if (
						e.message.includes("no column") ||
						e.message.includes("column") ||
						e.message.includes("relation") ||
						e.message.includes("table") ||
						e.message.includes("does not exist")
					) {
						ctx.logger?.error(e.message);
						return;
					}
				}

				if (isAPIError(e)) {
					if (e.status === "INTERNAL_SERVER_ERROR") {
						ctx.logger.error(e.status, e);
					}
					log?.error(e.message);
				} else {
					ctx.logger?.error(
						e && typeof e === "object" && "name" in e ? (e.name as string) : "",
						e,
					);
				}
			}
		},
	});

	const handler = async (req: Request): Promise<Response> => {
		const routePath = extractRoutePath(req.url, basePath);
		const method = req.method.toUpperCase();
		const matched = matchEndpointRoute(
			api as Record<string, Endpoint>,
			method,
			routePath,
			skipTrailingSlashes,
		);
		const spanName = matched ? `${method} ${matched.route}` : method;
		const initialAttributes: Record<string, string | number | boolean> = matched
			? {
					[ATTR_HTTP_ROUTE]: matched.route,
					[ATTR_OPERATION_ID]: matched.operationId,
				}
			: {};

		const execute = () =>
			withSpan(spanName, initialAttributes, async (span) => {
				await setActiveHttpSpan(span, req);
				try {
					const response = await createdRouter.handler(req);
					span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, response.status);
					return response;
				} finally {
					await setActiveHttpSpan(null, null);
				}
			});

		if (await hasRequestState()) {
			return execute();
		}
		const store: RequestStateWeakMap = new WeakMap();
		return runWithRequestState(store, execute);
	};

	return {
		...createdRouter,
		endpoints: api,
		handler,
	};
};

export {
	type AuthEndpoint,
	type AuthMiddleware,
	createAuthEndpoint,
	createAuthMiddleware,
	NO_STORE_HEADERS,
	optionsMiddleware,
} from "@better-auth/core/api";
export { APIError } from "@better-auth/core/error";
export { getIP } from "@better-auth/core/utils/ip";
export { generateGenericState, parseGenericState } from "../state";
export { isAPIError } from "../utils/is-api-error";
export { type DispatchContext, dispatchAuthEndpoint } from "./dispatch";
export * from "./middlewares";
export * from "./routes";
export { addOAuthServerContext, getOAuthState } from "./state/oauth";
export { markSessionOutsideStore } from "./state/session-source";
export {
	getShouldSkipSessionRefresh,
	setShouldSkipSessionRefresh,
} from "./state/should-session-refresh";
