import type { BetterAuthPlugin } from "@better-auth/core";
import { getIP } from "@better-auth/core/utils/ip";
import { middlewareResponse } from "../../utils/middleware-response";
import { trimTrailingSlashes } from "../../utils/url";
import { wildcardMatch } from "../../utils/wildcard";
import { PACKAGE_VERSION } from "../../version";
import { defaultEndpoints, Providers, siteVerifyMap } from "./constants";
import { EXTERNAL_ERROR_CODES, INTERNAL_ERROR_CODES } from "./error-codes";
import type { CaptchaOptions } from "./types";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		captcha: {
			creator: typeof captcha;
		};
	}
}

import * as verifyHandlers from "./verify-handlers";

export type * from "./types";

const normalizeEndpointPath = (pathname: string) =>
	trimTrailingSlashes(pathname.replace(/\/{2,}/g, "/")) || "/";

export const captcha = (options: CaptchaOptions) =>
	({
		id: "captcha",
		version: PACKAGE_VERSION,
		$ERROR_CODES: EXTERNAL_ERROR_CODES,
		onRequest: async (request, ctx) => {
			try {
				const { pathname } = new URL(request.url);
				const basePath = trimTrailingSlashes(new URL(ctx.baseURL).pathname);
				if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
					return undefined;
				}

				const paths = [normalizeEndpointPath(pathname.slice(basePath.length))];
				const endpoints = options.endpoints?.length
					? options.endpoints
					: defaultEndpoints;
				if (options.endpoints?.length && basePath) {
					paths.push(normalizeEndpointPath(pathname));
				}

				const match = endpoints.some((endpoint) =>
					endpoint.includes("*")
						? paths.some(wildcardMatch(endpoint))
						: paths.includes(endpoint),
				);

				if (!match) {
					return undefined;
				}

				if (options.provider === Providers.VERCEL_BOTID) {
					return await verifyHandlers.vercelBotId({
						request,
						checkBotId: options.checkBotId,
						validateRequest: options.validateRequest,
					});
				}

				if (!options.secretKey) {
					throw new Error(INTERNAL_ERROR_CODES.MISSING_SECRET_KEY.message);
				}

				const captchaResponse = request.headers.get("x-captcha-response");
				const remoteUserIP = getIP(request, ctx.options) ?? undefined;

				if (!captchaResponse) {
					return middlewareResponse({
						message: EXTERNAL_ERROR_CODES.MISSING_RESPONSE.message,
						code: EXTERNAL_ERROR_CODES.MISSING_RESPONSE.code,
						status: 400,
					});
				}

				const siteVerifyURL =
					options.siteVerifyURLOverride || siteVerifyMap[options.provider];

				const handlerParams = {
					siteVerifyURL,
					captchaResponse,
					secretKey: options.secretKey,
					remoteIP: remoteUserIP,
				};

				if (options.provider === Providers.CLOUDFLARE_TURNSTILE) {
					return await verifyHandlers.cloudflareTurnstile({
						...handlerParams,
						logger: ctx.logger,
						expectedAction: options.expectedAction,
						allowedHostnames: options.allowedHostnames,
					});
				}

				if (options.provider === Providers.GOOGLE_RECAPTCHA) {
					return await verifyHandlers.googleRecaptcha({
						...handlerParams,
						minScore: options.minScore,
						expectedAction: options.expectedAction,
						allowedHostnames: options.allowedHostnames,
					});
				}

				if (options.provider === Providers.HCAPTCHA) {
					return await verifyHandlers.hCaptcha({
						...handlerParams,
						siteKey: options.siteKey,
					});
				}

				if (options.provider === Providers.CAPTCHAFOX) {
					return await verifyHandlers.captchaFox({
						...handlerParams,
						siteKey: options.siteKey,
					});
				}
			} catch (_error) {
				const errorMessage =
					_error instanceof Error ? _error.message : undefined;

				ctx.logger.error(errorMessage ?? "Unknown error", {
					endpoint: request.url,
					message: _error,
				});

				return middlewareResponse({
					message: EXTERNAL_ERROR_CODES.UNKNOWN_ERROR.message,
					code: EXTERNAL_ERROR_CODES.UNKNOWN_ERROR.code,
					status: 500,
				});
			}
		},
		options,
	}) satisfies BetterAuthPlugin;
