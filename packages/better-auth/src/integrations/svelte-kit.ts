import { createAuthMiddleware } from "@better-auth/core/api";
import type { RequestEvent } from "@sveltejs/kit";
import { parseSetCookieHeader, toCookieOptions } from "../cookies";
import type { BetterAuthOptions, BetterAuthPlugin } from "../types";
import {
	getConfiguredBaseURL,
	isDynamicBaseURLConfig,
	resolveDynamicBaseURL,
	trimTrailingSlashes,
} from "../utils/url";
import { PACKAGE_VERSION } from "../version";
import { warnIfCookiePluginNotLast } from "./cookie-plugin-guard";

export const toSvelteKitHandler = (auth: {
	handler: (request: Request) => Response | Promise<Response>;
	options: BetterAuthOptions;
}) => {
	return (event: { request: Request }) => auth.handler(event.request);
};

export const svelteKitHandler = async ({
	auth,
	event,
	resolve,
	building,
}: {
	auth: {
		handler: (request: Request) => Response | Promise<Response>;
		options: BetterAuthOptions;
	};
	event: RequestEvent;
	resolve: (event: RequestEvent) => Response | Promise<Response>;
	building: boolean;
}) => {
	if (building) {
		return resolve(event);
	}
	const { request, url } = event;
	if (matchesAuthPath(url, auth.options, request)) {
		return auth.handler(request);
	}
	return resolve(event);
};

export function isAuthPath(url: string, options: BetterAuthOptions) {
	return matchesAuthPath(new URL(url), options);
}

function matchesAuthPath(
	requestURL: URL,
	options: BetterAuthOptions,
	request?: Request,
) {
	const { baseURL } = options;
	const basePath = options.basePath || "/api/auth";
	const configured = isDynamicBaseURLConfig(baseURL)
		? baseURL.fallback &&
			resolveDynamicBaseURL(
				baseURL,
				request ?? new Request(requestURL.origin),
				basePath,
				options.advanced?.trustedProxyHeaders,
			)
		: getConfiguredBaseURL(baseURL, basePath);
	const base = new URL(configured || requestURL.origin);
	if (
		typeof baseURL === "string" &&
		baseURL &&
		requestURL.origin !== base.origin
	)
		return false;
	if (!configured) base.pathname = basePath;
	return requestURL.pathname.startsWith(
		`${trimTrailingSlashes(base.pathname)}/`,
	);
}

export const sveltekitCookies = (
	getRequestEvent: () => RequestEvent<any, any>,
) => {
	let hasWarned = false;

	return {
		id: "sveltekit-cookies",
		version: PACKAGE_VERSION,
		hooks: {
			after: [
				{
					matcher() {
						return true;
					},
					handler: createAuthMiddleware(async (ctx) => {
						if (!hasWarned) {
							warnIfCookiePluginNotLast(ctx.context, "sveltekit-cookies");
							hasWarned = true;
						}
						const returned = ctx.context.responseHeaders;
						if ("_flag" in ctx && ctx._flag === "router") {
							return;
						}
						if (returned instanceof Headers) {
							const setCookies = returned?.get("set-cookie");
							if (!setCookies) return;
							const event = getRequestEvent();
							if (!event) return;
							const parsed = parseSetCookieHeader(setCookies);

							for (const [name, attributes] of parsed) {
								try {
									event.cookies.set(name, attributes.value, {
										...toCookieOptions(attributes),
										path: attributes.path || "/",
									});
								} catch {
									// this will avoid any issue related to already streamed response
								}
							}
						}
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
};
