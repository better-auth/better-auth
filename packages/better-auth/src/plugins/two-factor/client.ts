import type { BetterAuthClientPlugin } from "@better-auth/core";
import { isSafeUrlScheme } from "@better-auth/core/utils/url";
import { PACKAGE_VERSION } from "../../version";
import type { twoFactor as twoFa } from ".";
import { TWO_FACTOR_ERROR_CODES } from "./error-code";

export * from "./error-code";

export const twoFactorClient = (
	options?:
		| {
				/**
				 * the page to redirect if a user needs to verify
				 * their two factor
				 *
				 * @warning This causes a full page reload when used.
				 */
				twoFactorPage?: string;
				/**
				 * a redirect function to call if a user needs to verify
				 * their two factor
				 *
				 * @param context.twoFactorMethods - The list of
				 * enabled two factor providers (e.g. ["totp", "otp"]).
				 * Use this to determine which 2FA UI to show.
				 */
				onTwoFactorRedirect?: (context: {
					/**
					 * The list of enabled two factor providers
					 * for the user (e.g. ["totp", "otp"]).
					 */
					twoFactorMethods?: string[];
					/**
					 * Token that identifies this sign-in when cookies aren't
					 * available. Only set when the server enables
					 * `returnChallengeToken`.
					 */
					challengeToken?: string;
				}) => void | Promise<void>;
		  }
		| undefined,
) => {
	return {
		id: "two-factor",
		version: PACKAGE_VERSION,
		$InferServerPlugin: {} as ReturnType<typeof twoFa>,
		atomListeners: [
			{
				matcher: (path) => path.startsWith("/two-factor/"),
				signal: "$sessionSignal",
			},
		],
		pathMethods: {
			"/two-factor/disable": "POST",
			"/two-factor/enable": "POST",
			"/two-factor/send-otp": "POST",
			"/two-factor/generate-backup-codes": "POST",
			"/two-factor/get-totp-uri": "POST",
			"/two-factor/verify-totp": "POST",
			"/two-factor/verify-otp": "POST",
			"/two-factor/verify-backup-code": "POST",
		},
		fetchPlugins: [
			{
				id: "two-factor",
				name: "two-factor",
				hooks: {
					async onSuccess(context) {
						if (context.data?.twoFactorRedirect) {
							if (options?.onTwoFactorRedirect) {
								const { twoFactorMethods, challengeToken } = context.data;
								await options.onTwoFactorRedirect({
									twoFactorMethods,
									...(challengeToken !== undefined && { challengeToken }),
								});
								return;
							}

							// fallback for when `onTwoFactorRedirect` is not used and only `twoFactorPage` is provided
							if (
								options?.twoFactorPage &&
								typeof window !== "undefined" &&
								isSafeUrlScheme(options.twoFactorPage)
							) {
								window.location.href = options.twoFactorPage;
							}
						}
					},
				},
			},
		],
		$ERROR_CODES: TWO_FACTOR_ERROR_CODES,
	} satisfies BetterAuthClientPlugin;
};

export type * from "./backup-codes";
export type * from "./otp";
export type * from "./totp";
export type * from "./types";
