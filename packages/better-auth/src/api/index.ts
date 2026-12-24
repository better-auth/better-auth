import type {
	AuthContext,
	Awaitable,
	BetterAuthOptions,
	BetterAuthPlugin,
} from "@better-auth/core";
import type { InternalLogger } from "@better-auth/core/env";
import { logger } from "@better-auth/core/env";
import {
	ATTR_CONTEXT,
	ATTR_HOOK_TYPE,
	ATTR_HTTP_RESPONSE_STATUS_CODE,
	ATTR_HTTP_ROUTE,
	createWithSpan,
} from "@better-auth/core/instrumentation";
import { normalizePathname } from "@better-auth/core/utils/url";
import type { Endpoint, Middleware } from "better-call";
import { createRouter } from "better-call";
import type { OverrideMerge, UnionToIntersection } from "../types";
import { isAPIError } from "../utils/is-api-error";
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
	ctx: Awaitable<AuthContext> | (() => Awaitable<AuthContext>),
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
						const authContext = await (typeof ctx === "function" ? ctx() : ctx);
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
/**
 * Builds the router that serves `basePath`. Its routes depend only on
 * `options` and `basePath`. The hooks and endpoints call `getContext` each time
 * they run, so one router can serve every request on `basePath`, each request
 * with its own context.
 */
export const createAuthRouter = <Option extends BetterAuthOptions>(
	getContext: () => AuthContext,
	basePath: string,
	options: Option,
) => {
	const withSpan = createWithSpan(options);
	const { api, middlewares } = getEndpoints(getContext, options);

	return createRouter(api, {
		// better-call reads this once per request.
		get routerContext() {
			return getContext();
		},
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
		skipTrailingSlashes: options.advanced?.skipTrailingSlashes ?? false,
		async onRequest(req) {
			const ctx = getContext();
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
					}
				}
			}

			return currentRequest;
		},
		async onResponse(res, req) {
			const ctx = getContext();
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
			const ctx = getContext();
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
};

export const router = <Option extends BetterAuthOptions>(
	ctx: AuthContext,
	options: Option,
) => createAuthRouter(() => ctx, new URL(ctx.baseURL).pathname, options);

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
