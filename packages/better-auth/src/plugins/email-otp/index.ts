import type {
	BetterAuthOptions,
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import { getCurrentAuthContext } from "@better-auth/core/context";
import { PACKAGE_VERSION } from "../../version";
import { EMAIL_OTP_ERROR_CODES } from "./error-codes";
import { defaultOTPGenerator, issueOTP } from "./otp-token";
import {
	changeEmailEmailOTP,
	checkVerificationOTP,
	createVerificationOTP,
	forgetPasswordEmailOTP,
	getVerificationOTP,
	requestEmailChangeEmailOTP,
	requestPasswordResetEmailOTP,
	resetPasswordEmailOTP,
	sendEmailVerificationOTPForUser,
	sendVerificationOTP,
	signInEmailOTP,
	verifyEmailOTP,
} from "./routes";
import type { EmailOTPOptions } from "./types";
import { toOTPIdentifier } from "./utils";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"email-otp": {
			creator: typeof emailOTP;
		};
	}
}

export type { EmailOTPOptions } from "./types";

export const emailOTP = (options: EmailOTPOptions) => {
	const opts = {
		expiresIn: 5 * 60,
		generateOTP: () => defaultOTPGenerator(options),
		storeOTP: "plain",
		...options,
	} satisfies EmailOTPOptions;

	const sendVerificationOTPAction = sendVerificationOTP(opts);

	return {
		id: "email-otp",
		version: PACKAGE_VERSION,
		init(ctx) {
			const pluginOptions: Partial<BetterAuthOptions> = {};
			if (opts.overrideDefaultEmailVerification) {
				pluginOptions.emailVerification = {
					async sendVerificationEmail(data, request) {
						const activeCtx = await getCurrentAuthContext().catch(
							() => undefined,
						);
						const endpointCtx = (activeCtx ?? {
							context: ctx,
							request,
						}) as GenericEndpointContext;
						await sendEmailVerificationOTPForUser(
							endpointCtx,
							opts,
							data.user.email,
						);
					},
				};
			} else if (opts.sendVerificationOnSignUp) {
				pluginOptions.databaseHooks = {
					user: {
						create: {
							async after(user, hookCtx) {
								if (
									!hookCtx?.path?.startsWith("/sign-up") ||
									user.emailVerified
								) {
									return;
								}
								try {
									// Guard against non-transactional cleanup if account linking failed.
									const persisted =
										await hookCtx.context.internalAdapter.findUserById(user.id);
									if (!persisted) {
										return;
									}
									const otp = await issueOTP(
										hookCtx,
										opts,
										toOTPIdentifier("email-verification", user.email),
										{
											email: user.email,
											type: "email-verification",
										},
									);
									// Like a failed verification email in core sign-up, a vetoed code
									// is logged and sign-up still succeeds, so the user can request
									// a new code.
									if (otp === null) {
										hookCtx.context.logger.error(
											"Email OTP: a verification hook vetoed the sign-up verification code",
										);
										return;
									}
									await hookCtx.context.runInBackgroundOrAwait(
										options.sendVerificationOTP(
											{
												email: user.email,
												otp,
												type: "email-verification",
											},
											hookCtx,
										),
									);
								} catch (error) {
									hookCtx.context.logger.error(
										"Failed to send the sign-up verification OTP",
										error,
									);
								}
							},
						},
					},
				};
			}
			if (Object.keys(pluginOptions).length === 0) {
				return;
			}
			return {
				options: pluginOptions,
			};
		},
		endpoints: {
			sendVerificationOTP: sendVerificationOTPAction,
			createVerificationOTP: createVerificationOTP(opts),
			getVerificationOTP: getVerificationOTP(opts),
			checkVerificationOTP: checkVerificationOTP(opts),
			verifyEmailOTP: verifyEmailOTP(opts),
			signInEmailOTP: signInEmailOTP(opts),
			requestPasswordResetEmailOTP: requestPasswordResetEmailOTP(opts),
			forgetPasswordEmailOTP: forgetPasswordEmailOTP(opts),
			resetPasswordEmailOTP: resetPasswordEmailOTP(opts),
			requestEmailChangeEmailOTP: requestEmailChangeEmailOTP(opts),
			changeEmailEmailOTP: changeEmailEmailOTP(opts),
		},

		rateLimit: [
			{
				pathMatcher(path) {
					return path === "/email-otp/send-verification-otp";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/check-verification-otp";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/verify-email";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/sign-in/email-otp";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/request-password-reset";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/reset-password";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/forget-password/email-otp";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/request-email-change";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
			{
				pathMatcher(path) {
					return path === "/email-otp/change-email";
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 3,
			},
		],
		options,
		$ERROR_CODES: EMAIL_OTP_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};
