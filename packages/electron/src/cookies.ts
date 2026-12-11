import { cookieNameRegex, parseSetCookieHeader } from "better-auth/cookies";

export interface StoredCookie {
	value: string;
	expires: string | null;
}

export type StoredCookieMap = Record<string, StoredCookie>;

function isCookieExpired(cookie: StoredCookie, now: number): boolean {
	if (cookie.expires === null) {
		return false;
	}
	const time = new Date(cookie.expires).getTime();
	return Number.isNaN(time) || time <= now;
}

export function parseStoredCookies(
	raw: string | null | undefined,
): StoredCookieMap {
	if (!raw) {
		return {};
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		const result: StoredCookieMap = {};
		for (const [key, entry] of Object.entries(parsed)) {
			if (
				entry &&
				typeof entry === "object" &&
				typeof (entry as StoredCookie).value === "string" &&
				((entry as StoredCookie).expires === null ||
					typeof (entry as StoredCookie).expires === "string")
			) {
				result[key] = {
					value: (entry as StoredCookie).value,
					expires: (entry as StoredCookie).expires,
				};
			}
		}
		return result;
	} catch {
		return {};
	}
}

export function splitStoredCookies(
	cookies: StoredCookieMap,
	now = Date.now(),
): {
	persistent: StoredCookieMap;
	session: StoredCookieMap;
} {
	const persistent: StoredCookieMap = {};
	const session: StoredCookieMap = {};
	for (const [key, entry] of Object.entries(cookies)) {
		if (entry.expires === null) {
			session[key] = entry;
		} else if (!isCookieExpired(entry, now)) {
			persistent[key] = entry;
		}
	}
	return { persistent, session };
}

export function getSetCookie(header: string, prevCookie?: string | undefined) {
	const now = Date.now();
	const parsed = parseSetCookieHeader(header);
	const toSetCookie: StoredCookieMap = {};
	for (const [key, entry] of Object.entries(parseStoredCookies(prevCookie))) {
		if (!isCookieExpired(entry, now)) {
			toSetCookie[key] = entry;
		}
	}
	parsed.forEach((cookie, key) => {
		const maxAge = cookie["max-age"];
		if (maxAge !== undefined) {
			const maxAgeNum = Number(maxAge);
			if (!Number.isNaN(maxAgeNum)) {
				if (maxAgeNum <= 0) {
					delete toSetCookie[key];
					return;
				}
				toSetCookie[key] = {
					value: cookie["value"],
					expires: new Date(now + maxAgeNum * 1000).toISOString(),
				};
				return;
			}
		}
		const expiresAt = cookie["expires"];
		if (expiresAt !== undefined) {
			const expiresDate = new Date(String(expiresAt));
			if (!Number.isNaN(expiresDate.getTime())) {
				if (expiresDate.getTime() <= now) {
					delete toSetCookie[key];
					return;
				}
				toSetCookie[key] = {
					value: cookie["value"],
					expires: expiresDate.toISOString(),
				};
				return;
			}
		}
		toSetCookie[key] = {
			value: cookie["value"],
			expires: null,
		};
	});
	return JSON.stringify(toSetCookie);
}

export function getCookie(cookie: string) {
	const now = Date.now();
	const parsed = parseStoredCookies(cookie);
	const pairs: string[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		if (isCookieExpired(value, now)) continue;
		if (!cookieNameRegex.test(key)) continue;
		pairs.push(`${key}=${encodeURIComponent(value.value)}`);
	}
	return pairs.join("; ");
}

/**
 * Compare if session cookies have actually changed by comparing their values.
 * Ignores expiry timestamps that naturally change on each request.
 *
 * @param prevCookie - Previous cookie JSON string
 * @param newCookie - New cookie JSON string
 * @returns true if session cookies have changed, false otherwise
 */
export function hasSessionCookieChanged(
	prevCookie: string | null,
	newCookie: string,
): boolean {
	if (!prevCookie) return true;

	try {
		const now = Date.now();
		const prev = JSON.parse(prevCookie) as Record<string, StoredCookie>;
		const next = JSON.parse(newCookie) as Record<string, StoredCookie>;

		// Get all session-related cookie keys (session_token, session_data)
		const sessionKeys = new Set<string>();
		Object.keys(prev).forEach((key) => {
			if (key.includes("session_token") || key.includes("session_data")) {
				sessionKeys.add(key);
			}
		});
		Object.keys(next).forEach((key) => {
			if (key.includes("session_token") || key.includes("session_data")) {
				sessionKeys.add(key);
			}
		});

		// Compare the active values of session cookies (ignore expires timestamps)
		for (const key of sessionKeys) {
			const prevEntry = prev[key];
			const nextEntry = next[key];
			const prevValue =
				prevEntry && !isCookieExpired(prevEntry, now)
					? prevEntry.value
					: undefined;
			const nextValue =
				nextEntry && !isCookieExpired(nextEntry, now)
					? nextEntry.value
					: undefined;
			if (prevValue !== nextValue) {
				return true;
			}
		}

		return false;
	} catch {
		// If parsing fails, assume cookie changed
		return true;
	}
}

const DUMMY_ORIGIN = "http://electron.local";
const ABSOLUTE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//;
const METHOD_MODIFIER_RE = /^@(?:get|post|put|patch|delete|head|options)\//i;

export function isAuthEndpointPath(
	rawUrl: string | URL,
	baseURL: string | undefined,
	endpointPath: `/${string}`,
): boolean {
	let parsedBase: URL | null = null;
	let hasBaseOrigin = false;
	if (baseURL) {
		try {
			hasBaseOrigin = ABSOLUTE_URL_SCHEME_RE.test(baseURL);
			parsedBase = new URL(baseURL, DUMMY_ORIGIN);
		} catch {
			parsedBase = null;
		}
	}
	const basePath = parsedBase ? parsedBase.pathname.replace(/\/+$/, "") : "";

	const normalizedInput =
		rawUrl instanceof URL
			? rawUrl.toString()
			: rawUrl.replace(METHOD_MODIFIER_RE, "/");
	const isProtocolRelative =
		!(rawUrl instanceof URL) && normalizedInput.startsWith("//");
	const isAbsoluteInput =
		rawUrl instanceof URL ||
		isProtocolRelative ||
		ABSOLUTE_URL_SCHEME_RE.test(normalizedInput);

	let parsedUrl: URL;
	try {
		if (rawUrl instanceof URL) {
			parsedUrl = rawUrl;
		} else if (isProtocolRelative) {
			parsedUrl = new URL(
				normalizedInput,
				hasBaseOrigin && parsedBase ? parsedBase.origin : DUMMY_ORIGIN,
			);
		} else if (ABSOLUTE_URL_SCHEME_RE.test(normalizedInput)) {
			parsedUrl = new URL(normalizedInput);
		} else {
			parsedUrl = new URL(
				normalizedInput.startsWith("/")
					? normalizedInput
					: `/${normalizedInput}`,
				DUMMY_ORIGIN,
			);
		}
	} catch {
		return false;
	}

	if (isProtocolRelative) {
		if (
			!hasBaseOrigin ||
			!parsedBase ||
			parsedUrl.origin !== parsedBase.origin
		) {
			return false;
		}
	} else if (
		isAbsoluteInput &&
		hasBaseOrigin &&
		parsedBase &&
		parsedUrl.origin !== parsedBase.origin
	) {
		return false;
	}

	const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";
	if (basePath) {
		if (pathname.startsWith(`${basePath}/`)) {
			return pathname.slice(basePath.length) === endpointPath;
		}
		if (!isAbsoluteInput) {
			return pathname === endpointPath;
		}
		return false;
	}

	return pathname === endpointPath;
}

/**
 * Check if the Set-Cookie header contains better-auth cookies.
 * This prevents infinite refetching when non-better-auth cookies (like third-party cookies) change.
 *
 * Supports multiple cookie naming patterns:
 * - Default: "better-auth.session_token", "better-auth-passkey", "__Secure-better-auth.session_token"
 * - Custom prefix: "myapp.session_token", "myapp-passkey", "__Secure-myapp.session_token"
 * - Custom full names: "my_custom_session_token", "custom_session_data"
 * - No prefix (cookiePrefix=""): matches any cookie with known suffixes
 * - Multiple prefixes: ["better-auth", "my-app"] matches cookies starting with any of the prefixes
 *
 * @param setCookieHeader - The Set-Cookie header value
 * @param cookiePrefix - The cookie prefix(es) to check for. Can be a string, array of strings, or empty string.
 * @returns true if the header contains better-auth cookies, false otherwise
 */
export function hasBetterAuthCookies(
	setCookieHeader: string,
	cookiePrefix: string | string[],
): boolean {
	const cookies = parseSetCookieHeader(setCookieHeader);
	const cookieSuffixes = ["session_token", "session_data"];
	const prefixes = Array.isArray(cookiePrefix) ? cookiePrefix : [cookiePrefix];

	// Check if any cookie is a better-auth cookie
	for (const name of cookies.keys()) {
		// Remove __Secure- prefix if present for comparison
		const nameWithoutSecure = name.startsWith("__Secure-")
			? name.slice(9)
			: name;

		// Check against all provided prefixes
		for (const prefix of prefixes) {
			if (prefix) {
				// When prefix is provided, check if cookie starts with the prefix
				// This matches all better-auth cookies including session cookies, passkey cookies, etc.
				if (nameWithoutSecure.startsWith(prefix)) {
					return true;
				}
			} else {
				// When prefix is empty, check for common better-auth cookie patterns
				for (const suffix of cookieSuffixes) {
					if (nameWithoutSecure.endsWith(suffix)) {
						return true;
					}
				}
			}
		}
	}
	return false;
}
