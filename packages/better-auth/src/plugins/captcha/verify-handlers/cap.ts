import { betterFetch } from "@better-fetch/fetch";
import { middlewareResponse } from "../../../utils/middleware-response";
import { CAPTCHA_VERIFY_TIMEOUT_MS } from "../constants";
import { EXTERNAL_ERROR_CODES, INTERNAL_ERROR_CODES } from "../error-codes";

type Params = {
	siteVerifyURL: string;
	secretKey: string;
	captchaResponse: string;
};

type SiteVerifyResponse = {
	success: boolean;
	error?: string;
};

// Cap also uses 403 and 404 for configuration errors and has no error codes.
// Only these documented status/message pairs identify rejected tokens.
const tokenErrors: Record<number, string> = {
	400: "Missing required parameters",
	403: "Token expired",
	404: "Token not found",
};

// Cap also answers 404 "Invalid site key or secret" when the token's site-key
// prefix differs from the site key in the URL. Anyone can send such a token,
// so treat it as a rejection rather than a configuration error.
const isForeignSiteKey = (url: URL, token: string) => {
	const [siteKey, endpoint] = url.pathname.split("/").slice(-2);
	return (
		endpoint === "siteverify" && !!siteKey && token.split(":")[0] !== siteKey
	);
};

export const cap = async ({
	siteVerifyURL,
	secretKey,
	captchaResponse,
}: Params) => {
	if (typeof secretKey !== "string" || !secretKey.trim()) {
		throw new Error(INTERNAL_ERROR_CODES.MISSING_SECRET_KEY.message);
	}

	const url =
		typeof siteVerifyURL === "string" && URL.canParse(siteVerifyURL)
			? new URL(siteVerifyURL)
			: null;
	if (
		!url ||
		!/^https?:\/\/[^/\\\s]/i.test(siteVerifyURL) ||
		url.username ||
		url.password ||
		url.hash
	) {
		throw new Error("Invalid Cap verification URL");
	}

	const { data, error } = await betterFetch<
		SiteVerifyResponse,
		SiteVerifyResponse
	>(url.href, {
		method: "POST",
		// Cloudflare Workers does not support `redirect: "error"`.
		redirect: "manual",
		// Keep the deadline active while reading the response body.
		signal: AbortSignal.timeout(CAPTCHA_VERIFY_TIMEOUT_MS),
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ secret: secretKey, response: captchaResponse }),
		// betterFetch re-encodes path segments, which breaks encoded URLs.
		onRequest: (context) => ({ ...context, url: url.href }),
		onResponse: ({ response }) => {
			const contentType = response.headers
				.get("content-type")
				?.split(";", 1)[0];
			if (
				// Reject redirects and any success status other than 200.
				(response.status !== 200 && response.status < 400) ||
				contentType?.trim().toLowerCase() !== "application/json"
			) {
				throw new Error(INTERNAL_ERROR_CODES.SERVICE_UNAVAILABLE.message);
			}
		},
	}).catch(() => {
		// Network errors can include request details that the middleware logs.
		throw new Error(INTERNAL_ERROR_CODES.SERVICE_UNAVAILABLE.message);
	});

	if (data?.success === true) return undefined;

	if (
		data?.success === false ||
		(error?.success === false &&
			typeof error.error === "string" &&
			(error.error === tokenErrors[error.status] ||
				(error.status === 404 &&
					error.error === "Invalid site key or secret" &&
					isForeignSiteKey(url, captchaResponse))))
	) {
		return middlewareResponse({
			message: EXTERNAL_ERROR_CODES.VERIFICATION_FAILED.message,
			code: EXTERNAL_ERROR_CODES.VERIFICATION_FAILED.code,
			status: 403,
		});
	}

	throw new Error(INTERNAL_ERROR_CODES.SERVICE_UNAVAILABLE.message);
};
