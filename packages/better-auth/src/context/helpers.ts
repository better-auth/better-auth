import type {
	AuthContext,
	AwaitableFunction,
	BetterAuthOptions,
	BetterAuthPlugin,
} from "@better-auth/core";
import { redactSecondaryStorageErrors } from "@better-auth/core/db/internal";
import { env } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import type { EndpointContext, InputContext } from "better-call";
import { defu } from "defu";
import {
	createCookieGetter,
	getCookies,
	resolvePerRequestSecureCookies,
} from "../cookies";
import { createInternalAdapter } from "../db";
import { isPromise } from "../utils/is-promise";
import {
	getConfiguredBaseURL,
	getOrigin,
	isDynamicBaseURLConfig,
	isRequestLike,
	resolveBaseURL,
} from "../utils/url";

type TrustedOriginsResolver = Exclude<
	NonNullable<BetterAuthOptions["trustedOrigins"]>,
	string[]
>;
const staticOriginsByResolver = new WeakMap<TrustedOriginsResolver, string[]>();

export async function runPluginInit(context: AuthContext) {
	let options = context.options;
	const plugins = options.plugins || [];
	const pluginTrustedOrigins: NonNullable<
		BetterAuthOptions["trustedOrigins"]
	>[] = [];
	const dbHooks: {
		source: string;
		hooks: Exclude<BetterAuthOptions["databaseHooks"], undefined>;
	}[] = [];
	for (const plugin of plugins) {
		if (plugin.init) {
			const initPromise = plugin.init(context);
			let result: ReturnType<Required<BetterAuthPlugin>["init"]>;
			if (isPromise(initPromise)) {
				result = await initPromise;
			} else {
				result = initPromise;
			}
			if (typeof result === "object") {
				if (result.options) {
					const { databaseHooks, trustedOrigins, ...restOpts } = result.options;
					if (databaseHooks) {
						dbHooks.push({
							source: `plugin:${plugin.id}`,
							hooks: databaseHooks,
						});
					}
					if (trustedOrigins) {
						pluginTrustedOrigins.push(trustedOrigins);
					}
					options = defu(options, restOpts);
				}
				if (result.context) {
					// Use Object.assign to keep the reference to the original context
					Object.assign(context, result.context);
				}
			}
		}
	}
	if (pluginTrustedOrigins.length > 0) {
		const allSources = [
			...(options.trustedOrigins ? [options.trustedOrigins] : []),
			...pluginTrustedOrigins,
		];
		const staticOrigins = allSources.filter(Array.isArray).flat();
		const dynamicOrigins = allSources.filter(
			(s): s is Exclude<typeof s, string[]> => typeof s === "function",
		);
		if (dynamicOrigins.length > 0) {
			const resolveTrustedOrigins: TrustedOriginsResolver = async (request) => {
				const resolved = await Promise.all(
					dynamicOrigins.map((fn) => fn(request)),
				);
				return [...staticOrigins, ...resolved.flat()].filter(
					(v): v is string => typeof v === "string" && v !== "",
				);
			};
			staticOriginsByResolver.set(resolveTrustedOrigins, staticOrigins);
			options.trustedOrigins = resolveTrustedOrigins;
		} else {
			options.trustedOrigins = staticOrigins;
		}
	}

	// Add the global database hooks last
	if (options.databaseHooks) {
		dbHooks.push({ source: "user", hooks: options.databaseHooks });
	}

	// A plugin can supply the storage through `init`, after the context wrapped
	// the configured one.
	if (options.secondaryStorage) {
		options.secondaryStorage = redactSecondaryStorageErrors(
			options.secondaryStorage,
		);
	}
	if (context.secondaryStorage) {
		context.secondaryStorage = redactSecondaryStorageErrors(
			context.secondaryStorage,
		);
	}

	context.internalAdapter = createInternalAdapter(context.adapter, {
		options,
		logger: context.logger,
		hooks: dbHooks,
		generateId: context.generateId,
	});
	context.options = options;
}

export function getInternalPlugins(options: BetterAuthOptions) {
	const plugins: BetterAuthPlugin[] = [];
	if (options.advanced?.crossSubDomainCookies?.enabled) {
		// TODO: add internal plugin
	}
	return plugins;
}

export async function getTrustedOrigins(
	options: BetterAuthOptions,
	request?: Request,
) {
	const staticOrigins: string[] = [];

	if (isDynamicBaseURLConfig(options.baseURL)) {
		const allowedHosts = options.baseURL.allowedHosts;
		const proto = options.baseURL.protocol;
		for (const host of allowedHosts) {
			if (!host.includes("://")) {
				if (!proto || proto === "https" || proto === "auto") {
					staticOrigins.push(`https://${host}`);
				}
				if (proto === "http" || proto === "auto" || isLoopbackHost(host)) {
					staticOrigins.push(`http://${host}`);
				}
			} else {
				staticOrigins.push(host);
			}
		}

		if (options.baseURL.fallback) {
			try {
				staticOrigins.push(new URL(options.baseURL.fallback).origin);
			} catch {}
		}
	} else {
		const baseURL = getConfiguredBaseURL(
			typeof options.baseURL === "string" ? options.baseURL : undefined,
			options.basePath,
		);
		if (baseURL) {
			staticOrigins.push(new URL(baseURL).origin);
		}
	}

	if (Array.isArray(options.trustedOrigins)) {
		staticOrigins.push(...options.trustedOrigins);
	}
	const requestOrigins =
		typeof options.trustedOrigins === "function"
			? await options.trustedOrigins(request)
			: [];
	const envOrigins = env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",") ?? [];
	const mergedStaticOrigins =
		typeof options.trustedOrigins === "function"
			? (staticOriginsByResolver.get(options.trustedOrigins) ?? [])
			: [];

	return {
		trustedOrigins: [...staticOrigins, ...requestOrigins, ...envOrigins].filter(
			(origin): origin is string => Boolean(origin),
		),
		configuredTrustedOrigins: [
			...staticOrigins,
			...mergedStaticOrigins,
			...envOrigins,
		]
			.filter(
				(origin) => origin && !origin.includes("*") && !origin.includes("?"),
			)
			.map(getOrigin)
			.filter((origin): origin is string => origin !== null),
	};
}

/**
 * Input shape accepted by every `auth.api.*` endpoint invocation.
 */
type EndpointInput = Partial<
	InputContext<string, any> & EndpointContext<string, any>
>;

/**
 * Picks a `Request`-like or `Headers` value from a direct `auth.api` call.
 * Headers are only accepted when they carry a host: without one, host
 * resolution would fall back to `null` and the caller should use `fallback`
 * or pass a `Request` instead.
 */
export function pickSource(
	input: EndpointInput | undefined,
): Request | Headers | undefined {
	if (isRequestLike(input?.request)) return input.request;
	if (!input?.headers) return undefined;

	const headers =
		input.headers instanceof Headers
			? input.headers
			: new Headers(input.headers);
	if (!headers.has("host") && !headers.has("x-forwarded-host")) {
		return undefined;
	}
	return headers;
}

/**
 * Returns the effective `trustedProxyHeaders` value for dynamic `baseURL`
 * resolution. Proxy headers (`x-forwarded-host` / `x-forwarded-proto`) are
 * ignored unless the user opts in with `advanced.trustedProxyHeaders: true`,
 * matching the static-config path. Deployments behind a reverse proxy that
 * only exposes the public host via `x-forwarded-host` must set the flag.
 */
export function resolveDynamicTrustedProxyHeaders(
	options: BetterAuthOptions,
): boolean {
	return options.advanced?.trustedProxyHeaders ?? false;
}

/**
 * Per-request clone with `baseURL`, `trustedOrigins`, `trustedProviders`
 * and cookies rehydrated for the resolved host. Throws `BetterAuthError`
 * when the URL cannot be resolved; callers on the direct-API path convert
 * this to `APIError`.
 */
export async function resolveRequestContext(
	ctx: AuthContext,
	source?: Request | Headers,
	trustedProxyHeaders?: boolean,
): Promise<AuthContext> {
	const dynamicBaseURLConfig = ctx.options.baseURL;
	const basePath = ctx.options.basePath || "/api/auth";
	const baseURL = resolveBaseURL(
		dynamicBaseURLConfig,
		basePath,
		source,
		undefined,
		trustedProxyHeaders,
	);
	if (!baseURL) {
		throw new BetterAuthError(
			"Could not resolve base URL from request. Check your allowedHosts config.",
		);
	}

	const resolved = Object.create(
		Object.getPrototypeOf(ctx),
		Object.getOwnPropertyDescriptors(ctx),
	) as AuthContext;
	resolved.baseURL = baseURL;
	resolved.options = {
		...ctx.options,
		baseURL: getOrigin(baseURL) || undefined,
	};

	// Pass the dynamic config so getTrustedOrigins can expand `allowedHosts`.
	const trustedOriginOptions: BetterAuthOptions = {
		...resolved.options,
		baseURL: dynamicBaseURLConfig,
	};
	// Only synthesize a Request for the user-facing callbacks that need one.
	const needsRequest =
		typeof ctx.options.trustedOrigins === "function" ||
		typeof ctx.options.account?.accountLinking?.trustedProviders === "function";
	let callbackRequest: Request | undefined;
	if (needsRequest) {
		if (isRequestLike(source)) {
			callbackRequest = source;
		} else if (source) {
			callbackRequest = new Request(baseURL, { headers: source });
		} else {
			callbackRequest = undefined;
		}
	} else {
		callbackRequest = undefined;
	}
	const { trustedOrigins, configuredTrustedOrigins } = await getTrustedOrigins(
		trustedOriginOptions,
		callbackRequest,
	);
	resolved.trustedOrigins = trustedOrigins;
	resolved.configuredTrustedOrigins = configuredTrustedOrigins;
	resolved.trustedProviders = await getTrustedProviders(
		resolved.options,
		callbackRequest,
	);

	if (ctx.options.advanced?.crossSubDomainCookies?.enabled) {
		resolved.authCookies = getCookies(resolved.options);
		resolved.createAuthCookie = createCookieGetter(resolved.options);
	}

	return applyPerRequestSecureCookies(resolved, source);
}

/**
 * Per-call clone whose cookies follow the call's own request or headers.
 *
 * Both entry points that carry a request go through this: the HTTP handler and
 * a direct `auth.api` call. Without it, an `http` sign-in made through
 * `auth.api` would write the plain cookie while a later `getSession` over
 * `https` looked for `__Secure-` and missed the session.
 *
 * The decision is resolved once and handed to the cookie builders as a
 * boolean, so a function form runs exactly once per call rather than once per
 * cookie built.
 */
export function applyPerRequestSecureCookies(
	ctx: AuthContext,
	source: Request | Headers | undefined,
): AuthContext {
	const secure = resolvePerRequestSecureCookies(ctx.options, source);
	if (secure === undefined) {
		return ctx;
	}
	const options: BetterAuthOptions = {
		...ctx.options,
		advanced: { ...ctx.options.advanced, useSecureCookies: secure },
	};
	const next = Object.create(
		Object.getPrototypeOf(ctx),
		Object.getOwnPropertyDescriptors(ctx),
	) as AuthContext;
	next.options = options;
	next.authCookies = getCookies(options);
	next.createAuthCookie = createCookieGetter(options);
	return next;
}

export async function getAwaitableValue<T extends Record<string, any>>(
	arr: AwaitableFunction<T>[] | undefined,
	item: { field?: string; value: string },
): Promise<T | undefined> {
	if (!arr) return undefined;
	for (const val of arr) {
		const value = typeof val === "function" ? await val() : val;
		if (value[item.field ?? "id"] === item.value) {
			return value;
		}
	}
	return undefined;
}

export async function getTrustedProviders(
	options: BetterAuthOptions,
	request?: Request,
): Promise<string[]> {
	const trustedProviders = options.account?.accountLinking?.trustedProviders;
	if (!trustedProviders) {
		return [];
	}
	if (Array.isArray(trustedProviders)) {
		return trustedProviders.filter((v): v is string => Boolean(v));
	}
	const resolved = await trustedProviders(request);
	return (resolved ?? []).filter((v): v is string => Boolean(v));
}
