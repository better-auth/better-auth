import type { SAMLConfig, SSOOptions } from "../types";
import { isSafeSAMLRedirectPath } from "../utils";

type IsTrustedOrigin = (
	url: string,
	settings?: { allowRelativePaths: boolean },
) => boolean;

function getSafeRedirectCandidate(
	url: string | undefined,
	callbackPathname: string,
	appOrigin: string,
	isTrustedOrigin: IsTrustedOrigin,
): string | undefined {
	if (!url) return;

	if (url.startsWith("/")) {
		if (!isSafeSAMLRedirectPath(url)) return;
		try {
			const absoluteUrl = new URL(url, appOrigin);
			if (
				absoluteUrl.origin !== appOrigin ||
				absoluteUrl.pathname === callbackPathname
			) {
				return;
			}
			return url;
		} catch {
			return;
		}
	}

	let absoluteUrl: URL;
	try {
		absoluteUrl = new URL(url);
	} catch {
		return;
	}

	if (
		absoluteUrl.origin !== appOrigin &&
		!isTrustedOrigin(url, { allowRelativePaths: false })
	) {
		return;
	}

	// A trusted frontend can share the ACS pathname. It only loops when the
	// destination uses the auth server's own origin and callback path.
	if (
		absoluteUrl.origin === appOrigin &&
		absoluteUrl.pathname === callbackPathname
	) {
		return;
	}

	return url;
}

/**
 * Returns the first safe redirect URL from an ordered list of candidates.
 * - Prevents open redirect attacks by validating against trusted origins
 * - Prevents redirect loops by checking if URL points to callback route
 * - Tries the next candidate when a URL is invalid or unsafe
 * - Falls back to appOrigin when no candidate is safe
 */
export function getSafeRedirectUrl(
	candidates: readonly (string | undefined)[],
	callbackPath: string,
	appOrigin: string,
	isTrustedOrigin: IsTrustedOrigin,
): string {
	const callbackPathname = new URL(callbackPath).pathname;
	for (const candidate of candidates) {
		const safeCandidate = getSafeRedirectCandidate(
			candidate,
			callbackPathname,
			appOrigin,
			isTrustedOrigin,
		);
		if (safeCandidate) return safeCandidate;
	}

	return appOrigin;
}

export function buildSAMLRedirectUrl(
	url: string,
	params: Record<string, string>,
): string {
	const searchParams = new URLSearchParams(params);
	try {
		const isRelativePath = url.startsWith("/") && !url.startsWith("//");
		const parsedUrl = new URL(url, "http://better-auth.local");
		for (const [key, value] of searchParams) {
			parsedUrl.searchParams.set(key, value);
		}
		if (isRelativePath) {
			return `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
		}
		return parsedUrl.toString();
	} catch {
		const hashIndex = url.indexOf("#");
		const urlWithoutFragment = hashIndex === -1 ? url : url.slice(0, hashIndex);
		const fragment = hashIndex === -1 ? "" : url.slice(hashIndex);
		const separator = urlWithoutFragment.includes("?") ? "&" : "?";
		return `${urlWithoutFragment}${separator}${searchParams.toString()}${fragment}`;
	}
}

export function getSAMLRedirectCandidates(
	relayStateCallbackUrl: string | undefined,
	samlConfig: SAMLConfig | undefined,
	samlOptions: SSOOptions["saml"] | undefined,
): readonly (string | undefined)[] {
	return [
		relayStateCallbackUrl,
		samlConfig?.idpInitiatedCallbackUrl,
		samlOptions?.idpInitiatedCallbackUrl,
		samlConfig?.callbackUrl,
	];
}
