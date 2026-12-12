import type {
	BetterAuthOptions,
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import type { Session, User } from "@better-auth/core/db";
import { getSession } from "../../api";
import {
	parseSetCookieHeader,
	splitSetCookieHeader,
	toCookieOptions,
} from "../../cookies/cookie-utils";
import { getSessionQuerySchema } from "../../cookies/session-store";
import { getEndpointResponse } from "../../utils/plugin-helper";
import { PACKAGE_VERSION } from "../../version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"custom-session": {
			creator: typeof customSession;
		};
	}
}

export type CustomSessionPluginOptions = {
	/**
	 * This option is used to determine if the list-device-sessions endpoint should be mutated to the custom session data.
	 * @default false
	 */
	shouldMutateListDeviceSessionsEndpoint?: boolean | undefined;
};

export const customSession = <
	Returns extends Record<string, any>,
	O extends BetterAuthOptions = BetterAuthOptions,
>(
	fn: (
		session: {
			user: User<O["user"], O["plugins"]>;
			session: Session<O["session"], O["plugins"]>;
		},
		ctx: GenericEndpointContext,
	) => Promise<Returns | null>,
	options?: O | undefined,
	pluginOptions?: CustomSessionPluginOptions | undefined,
) => {
	return {
		id: "custom-session",
		version: PACKAGE_VERSION,
		hooks: {
			after: [
				{
					matcher: (ctx) =>
						ctx.path === "/multi-session/list-device-sessions" &&
						(pluginOptions?.shouldMutateListDeviceSessionsEndpoint ?? false),
					handler: createAuthMiddleware(async (ctx) => {
						const response = await getEndpointResponse<[]>(ctx);
						if (!response) return;
						const newResponse = (
							await Promise.all(response.map(async (v) => await fn(v, ctx)))
						).filter((v): v is Awaited<Returns> => v !== null);
						return ctx.json(newResponse);
					}),
				},
			],
		},
		endpoints: {
			getSession: createAuthEndpoint(
				"/get-session",
				{
					method: "GET",
					query: getSessionQuerySchema,
					metadata: {
						noStore: true,
						CUSTOM_SESSION: true,
						openapi: {
							description: "Get custom session data",
							responses: {
								"200": {
									description: "Success",
									content: {
										"application/json": {
											schema: {
												type: "array",
												nullable: true,
												items: {
													$ref: "#/components/schemas/Session",
												},
											},
										},
									},
								},
							},
						},
					},
					requireHeaders: true,
				},
				async (ctx): Promise<Returns | null> => {
					const { headers, response } = await getSession<O>()({
						...ctx,
						method: "GET",
						asResponse: false,
						headers: ctx.headers,
						returnHeaders: true,
					});

					const sessionPayload = response ? await fn(response, ctx) : null;

					const callbackCookies = new Set<string>();
					const scoped = ctx as GenericEndpointContext & {
						responseHeaders?: Headers;
						context?: GenericEndpointContext["context"] & {
							responseHeaders?: Headers;
						};
					};
					const responseTargets = new Set<Headers>();
					if (scoped.responseHeaders) {
						responseTargets.add(scoped.responseHeaders);
					}
					if (scoped.context?.responseHeaders) {
						responseTargets.add(scoped.context.responseHeaders);
					}
					for (const target of responseTargets) {
						const rawCookies =
							typeof target.getSetCookie === "function"
								? target.getSetCookie()
								: splitSetCookieHeader(target.get("set-cookie") || "");
						for (const cookie of rawCookies) {
							for (const [name] of parseSetCookieHeader(cookie)) {
								callbackCookies.add(name);
							}
						}
					}

					const isOverriddenCookie = (name: string): boolean => {
						if (callbackCookies.has(name)) return true;
						for (const cbName of callbackCookies) {
							if (
								name.startsWith(`${cbName}.`) &&
								/^\d+$/.test(name.slice(cbName.length + 1))
							) {
								return true;
							}
						}
						return false;
					};

					for (const cookie of headers.getSetCookie()) {
						for (const [name, attributes] of parseSetCookieHeader(cookie)) {
							if (isOverriddenCookie(name)) continue;
							ctx.setCookie(
								name,
								attributes.value,
								toCookieOptions(attributes),
							);
						}
					}
					headers.delete("set-cookie");

					headers.forEach((value, name) => ctx.setHeader(name, value));

					return ctx.json(sessionPayload);
				},
			),
		},
		$Infer: {
			Session: {} as Returns,
		},
		options: pluginOptions,
	} satisfies BetterAuthPlugin;
};
