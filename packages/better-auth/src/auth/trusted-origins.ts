import {
	getHost,
	getOrigin,
	getProtocol,
	matchesWildcardAuthority,
} from "../utils/url";
import { wildcardMatch } from "../utils/wildcard";

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const RELATIVE_URL_PARSER_ORIGIN = "https://better-auth.invalid";
const ENCODED_PATH_SEPARATOR_PATTERN = /%2[fF]|%5[cC]/;

const isWellFormedURIString = (value: string): boolean => {
	try {
		encodeURIComponent(value);
		return true;
	} catch {
		return false;
	}
};

/**
 * Resolves `.` and `..` segments in a path after percent-decoding so a
 * path-pinned pattern cannot be bypassed with traversal: e.g.
 * `myapp://host/cb/../evil` must not satisfy pattern `myapp://host/cb`.
 * Returns "" for an empty or root path.
 */
const normalizePath = (path: string): string => {
	let decoded = path;
	try {
		decoded = decodeURIComponent(path);
	} catch {
		// Not valid percent-encoding; fall back to the raw path.
	}
	const segments: string[] = [];
	for (const segment of decoded.split("/")) {
		if (segment === "..") {
			segments.pop();
		} else if (segment !== "." && segment !== "") {
			segments.push(segment);
		}
	}
	return segments.length > 0 ? `/${segments.join("/")}` : "";
};

/**
 * Splits a custom-scheme origin into its scheme, authority and path using
 * plain string operations.
 *
 * `new URL()` is deliberately avoided here: its parsing of non-special schemes
 * (e.g. `myapp://`, `exp://`) is not consistent across the runtimes Better Auth
 * targets (Node, Bun, Deno, Cloudflare Workers), and the result of an origin
 * check must not depend on which engine extracts the authority.
 *
 * Scheme and authority are lower-cased (matching how a URL canonicalizes its
 * host); the path is percent-decoded and resolved so traversal cannot bypass
 * a path-pinned pattern.
 */
const parseCustomSchemeOrigin = (
	value: string,
	wildcardPattern = false,
	includePath = true,
) => {
	if (CONTROL_CHARACTER_PATTERN.test(value)) {
		return null;
	}

	const schemeEnd = value.indexOf(":");
	if (schemeEnd <= 0) {
		return null;
	}
	const scheme = value.slice(0, schemeEnd).toLowerCase();
	let rest = value.slice(schemeEnd + 1);
	let authority = "";
	if (rest.startsWith("//")) {
		rest = rest.slice(2);
		// In a pattern, "?" is a wildcard rather than a query delimiter.
		const authorityEnd = rest.search(wildcardPattern ? /[/#]/ : /[/?#]/);
		if (authorityEnd === -1) {
			authority = rest;
			rest = "";
		} else {
			authority = rest.slice(0, authorityEnd);
			rest = rest.slice(authorityEnd);
		}
	}
	let path = "";
	if (includePath) {
		const pathEnd = rest.search(wildcardPattern ? /#/ : /[?#]/);
		path = normalizePath(pathEnd === -1 ? rest : rest.slice(0, pathEnd));
	}
	return { scheme, authority: authority.toLowerCase(), path };
};
/**
 * Validates root-relative redirects against ambiguous browser and router parsing.
 *
 * @see https://www.rfc-editor.org/rfc/rfc3986.html#section-4.2
 * @see https://url.spec.whatwg.org/#concept-basic-url-parser
 */
const isSafeRelativeURL = (value: string): boolean => {
	if (
		!value.startsWith("/") ||
		value.startsWith("//") ||
		value.includes("\\") ||
		CONTROL_CHARACTER_PATTERN.test(value)
	) {
		return false;
	}

	const pathEnd = value.search(/[?#]/);
	const path = pathEnd === -1 ? value : value.slice(0, pathEnd);
	if (ENCODED_PATH_SEPARATOR_PATTERN.test(path)) {
		return false;
	}

	try {
		// Recheck authority after web-platform URL normalization.
		return (
			new URL(value, RELATIVE_URL_PARSER_ORIGIN).origin ===
			RELATIVE_URL_PARSER_ORIGIN
		);
	} catch {
		return false;
	}
};

/**
 * Matches the given url against an origin or origin pattern
 * See "options.trustedOrigins" for details of supported patterns
 *
 * @param url The url to test
 * @param pattern The origin pattern
 * @param [settings] Specify supported pattern matching settings
 * @returns {boolean} true if the URL matches the origin pattern, false otherwise.
 */
export const matchesOriginPattern = (
	url: string,
	pattern: string,
	settings?: { allowRelativePaths: boolean },
): boolean => {
	if (!isWellFormedURIString(url)) {
		return false;
	}
	if (url.startsWith("/")) {
		return settings?.allowRelativePaths === true && isSafeRelativeURL(url);
	}

	// Check if pattern contains wildcard characters (*, **, or ?)
	const hasWildcard = pattern.includes("*") || pattern.includes("?");
	const isHostOnlyWildcard = hasWildcard && !pattern.includes("://");
	const protocol = getProtocol(url);
	const isHTTPOrigin =
		protocol === "http:" || protocol === "https:" || !protocol;
	// Userinfo is never part of an app origin, and no pattern, including a
	// host-only wildcard, may reach past it to match the real host.
	const parsed = isHTTPOrigin
		? null
		: parseCustomSchemeOrigin(url, false, !isHostOnlyWildcard);
	if (!isHTTPOrigin && (!parsed || parsed.authority.includes("@"))) {
		return false;
	}

	if (isHostOnlyWildcard) {
		const host = getHost(url);
		if (!host) {
			return false;
		}
		// For host-only wildcards, match just the host
		return matchesWildcardAuthority(host, pattern.split("/")[0]!);
	}
	if (isHTTPOrigin) {
		if (!hasWildcard) {
			return pattern === getOrigin(url);
		}
		// An HTTP(S) origin is its scheme and authority, so a path in the
		// pattern is ignored rather than matched against the origin. A URL
		// without an origin never matches.
		const origin = getOrigin(url);
		if (origin === null) {
			return false;
		}
		const patternSchemeEnd = pattern.indexOf("://");
		const patternAuthority = pattern.slice(patternSchemeEnd + 3).split("/")[0]!;
		const originSchemeEnd = origin.indexOf("://");
		return (
			wildcardMatch(pattern.slice(0, patternSchemeEnd))(
				origin.slice(0, originSchemeEnd),
			) &&
			matchesWildcardAuthority(
				origin.slice(originSchemeEnd + 3),
				patternAuthority,
			)
		);
	}
	// Custom schemes (e.g. myapp://, exp://). A pattern matches by scheme and,
	// when it pins a host or a path, by authority, so "myapp://callback" is not
	// satisfied by "myapp://callback.attacker.tld" and "myapp:/cb" is not
	// satisfied by "myapp://other.test/cb". A pattern with neither ("myapp://",
	// "exp://", "myapp:/") trusts every host of the scheme, since for custom
	// schemes the OS-registered scheme is the trust boundary.
	const parsedPattern = parseCustomSchemeOrigin(pattern, hasWildcard);
	if (!parsed || !parsedPattern || parsed.scheme !== parsedPattern.scheme) {
		return false;
	}
	if (hasWildcard) {
		if (parsedPattern.authority) {
			if (
				!matchesWildcardAuthority(parsed.authority, parsedPattern.authority)
			) {
				return false;
			}
		} else if (parsedPattern.path && parsed.authority) {
			return false;
		}
		if (!parsedPattern.path) {
			return true;
		}
		return wildcardMatch(parsedPattern.path)(parsed.path || "/");
	}
	if (
		(parsedPattern.authority || parsedPattern.path) &&
		parsed.authority !== parsedPattern.authority
	) {
		return false;
	}
	// A pattern without a path trusts every path; otherwise the url path must
	// equal the pattern path or be nested beneath it.
	if (!parsedPattern.path) {
		return true;
	}
	return (
		parsed.path === parsedPattern.path ||
		parsed.path.startsWith(`${parsedPattern.path}/`)
	);
};
