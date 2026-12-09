// cspell:ignore workerd
import type { BetterFetchOption } from "@better-fetch/fetch";
import { betterFetch } from "@better-fetch/fetch";
import { BetterAuthError } from "../error";

const httpRedirectStatuses = new Set([301, 302, 303, 307, 308]);

/**
 * Default wall-clock timeout (ms) for server-side OAuth requests (token
 * exchange, token refresh, userinfo, and provider key-set fetches).
 */
export const DEFAULT_OAUTH_FETCH_TIMEOUT_MS = 10_000;

/**
 * Whether a response from a `redirect: "manual"` fetch is a redirect.
 *
 * Node/undici exposes the real 3xx status. Spec-compliant runtimes (Cloudflare
 * Workers, Deno, browsers) return an opaque-redirect filtered response with
 * status 0 and type `"opaqueredirect"`, so the status alone is not enough.
 */
function isRedirectResponse(response: Response): boolean {
	return (
		response.type === "opaqueredirect" ||
		httpRedirectStatuses.has(response.status)
	);
}

function redirectRefused(endpoint: string): BetterAuthError {
	return new BetterAuthError(
		`The OAuth endpoint "${endpoint}" returned an HTTP redirect. Server-side OAuth fetches refuse redirects to prevent SSRF; configure the final endpoint URL.`,
	);
}

/**
 * betterFetch that refuses HTTP redirects on a server-side OAuth fetch.
 *
 * Returns the betterFetch result and throws if the endpoint redirected, on both
 * undici (real 3xx status) and spec-compliant runtimes (opaque redirect, where
 * the error status is 0). The redirect is never followed on any runtime.
 */
export async function fetchRefusingRedirects<T>(
	url: string,
	options?: BetterFetchOption,
) {
	let redirected = false;
	const onError = options?.onError;
	const timeout =
		options?.timeout ??
		(options?.signal ? undefined : DEFAULT_OAUTH_FETCH_TIMEOUT_MS);
	const result = await betterFetch<T>(url, {
		...options,
		...(timeout !== undefined ? { timeout } : {}),
		redirect: "manual",
		async onError(context) {
			if (isRedirectResponse(context.response)) redirected = true;
			await onError?.(context);
		},
	}).catch((error) => {
		if (redirected) throw redirectRefused(url);
		throw error;
	});
	if (redirected) throw redirectRefused(url);
	return result;
}
