import type { Providers } from "./constants";

export type Provider = (typeof Providers)[keyof typeof Providers];

export interface BaseCaptchaOptions {
	secretKey: string;
	/**
	 * Paths where captcha verification is enforced. Paths match exactly unless
	 * they include wildcards, such as `/sign-in/*` or `/sign-in/**`.
	 */
	endpoints?: string[] | undefined;
	siteVerifyURLOverride?: string | undefined;
}

export type GoogleRecaptchaEndpoint =
	| string
	| {
			path: string;
			expectedAction?: string | undefined;
			minScore?: number | undefined;
	  };

export type CloudflareTurnstileEndpoint =
	| string
	| {
			path: string;
			expectedAction?: string | undefined;
	  };

export interface GoogleRecaptchaOptions
	extends Omit<BaseCaptchaOptions, "endpoints"> {
	provider: typeof Providers.GOOGLE_RECAPTCHA;
	/**
	 * Paths where captcha verification is enforced, relative to the auth base
	 * path. Entries may be path strings (including wildcards like `/sign-in/*`
	 * or `/sign-in/**`) or objects overriding `expectedAction` / `minScore` for
	 * that path.
	 */
	endpoints?: GoogleRecaptchaEndpoint[] | undefined;
	minScore?: number | undefined;
	/**
	 * Expected reCAPTCHA v3 `action`. When set, a verification whose action does
	 * not match is rejected, preventing a token minted for another action on the
	 * same site key from being replayed against this endpoint.
	 */
	expectedAction?: string | undefined;
	/**
	 * Allow-list of hostnames the token must have been issued for. When set, a
	 * verification reporting a different hostname is rejected.
	 */
	allowedHostnames?: string[] | undefined;
}

export interface CloudflareTurnstileOptions
	extends Omit<BaseCaptchaOptions, "endpoints"> {
	provider: typeof Providers.CLOUDFLARE_TURNSTILE;
	/**
	 * Paths where captcha verification is enforced, relative to the auth base
	 * path. Entries may be path strings (including wildcards like `/sign-in/*`
	 * or `/sign-in/**`) or objects overriding `expectedAction` for that path.
	 */
	endpoints?: CloudflareTurnstileEndpoint[] | undefined;
	/**
	 * Expected Turnstile `action`. When set, a verification whose action does
	 * not match is rejected, preventing cross-context token reuse.
	 */
	expectedAction?: string | undefined;
	/**
	 * Allow-list of hostnames the token must have been issued for. When set, a
	 * verification reporting a different or missing hostname is rejected.
	 */
	allowedHostnames?: string[] | undefined;
}

export interface HCaptchaOptions extends BaseCaptchaOptions {
	provider: typeof Providers.HCAPTCHA;
	siteKey?: string | undefined;
}

export interface CaptchaFoxOptions extends BaseCaptchaOptions {
	provider: typeof Providers.CAPTCHAFOX;
	siteKey?: string | undefined;
}

/**
 * BotID verdict fields available to custom request validation.
 *
 * @see https://vercel.com/docs/botid/verified-bots
 */
export type BotIdVerification = {
	isBot: boolean;
	isVerifiedBot?: boolean | undefined;
	verifiedBotName?: string | undefined;
	verifiedBotCategory?: string | undefined;
};

export type ValidateRequestContext = {
	request: Request;
	verification: BotIdVerification;
};

/**
 * Protect auth requests with Vercel BotID. The browser must also protect the
 * same request paths and methods with BotID's client SDK.
 *
 * @see https://vercel.com/docs/botid/get-started
 */
export interface VercelBotIdOptions {
	provider: typeof Providers.VERCEL_BOTID;
	/**
	 * Auth paths to verify, without the Better Auth base path.
	 *
	 * @default ["/sign-up/email", "/sign-in/email", "/request-password-reset"]
	 */
	endpoints?: string[] | undefined;
	/**
	 * Vercel's server-side check for the current request. Pass `checkBotId` from
	 * `botid/server`, or wrap it to supply SDK options.
	 */
	checkBotId: () => Promise<BotIdVerification>;

	/**
	 * Override the default `isBot === false` decision. Return `true` to allow
	 * the request, including a verified bot you trust.
	 *
	 * @see https://vercel.com/docs/botid/verified-bots
	 */
	validateRequest?: (ctx: ValidateRequestContext) => boolean | Promise<boolean>;
}

export type CaptchaOptions =
	| GoogleRecaptchaOptions
	| CloudflareTurnstileOptions
	| HCaptchaOptions
	| CaptchaFoxOptions
	| VercelBotIdOptions;
