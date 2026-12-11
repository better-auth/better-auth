import { createAuthMiddleware } from "@better-auth/core/api";
import type { RequestEvent } from "@sveltejs/kit";
import { parseSetCookieHeader, toCookieOptions } from "../cookies";
import type { BetterAuthOptions, BetterAuthPlugin } from "../types";
import {
	getConfiguredBaseURL,
	isDynamicBaseURLConfig,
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
	if (isAuthPath(url.toString(), auth.options)) {
		return auth.handler(request);
	}
	return resolve(event);
};

export function isAuthPath(url: string, options: BetterAuthOptions) {
	const requestURL = new URL(url);
	const staticBaseURL =
		typeof options.baseURL === "string" ? options.baseURL : undefined;
	const configured = getConfiguredBaseURL(
		staticBaseURL,
		options.basePath,
		!isDynamicBaseURLConfig(options.baseURL),
	);
	const base = new URL(configured || requestURL.origin);
	if (staticBaseURL && requestURL.origin !== base.origin) return false;
	if (!configured) base.pathname = options.basePath || "/api/auth";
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
