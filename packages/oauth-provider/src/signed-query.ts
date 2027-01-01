export const signedQueryIssuedAtParam = "ba_iat";
export const postLoginClearedParam = "ba_pl";
const signedQueryParameterNameParam = "ba_param";

/**
 * Parses a single query parameter value that a router (such as TanStack Router's
 * default `stringifySearch`) folded from repeated keys into a JSON string array.
 */
function parseFoldedStringArray(
	value: string,
	minLength: number,
): string[] | undefined {
	if (!value.startsWith("[") || !value.endsWith("]")) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			!Array.isArray(parsed) ||
			parsed.length < minLength ||
			!parsed.every(
				(item): item is string => typeof item === "string" && item.length > 0,
			)
		) {
			return undefined;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Restores repeated `ba_param` (and repeated RFC 8707 `resource`) query entries
 * when a router canonicalized repeated search keys into a single JSON string
 * array (e.g. `ba_param=["ba_iat","ba_param","client_id",...]`).
 *
 * Custom authorization parameters are left untouched because they may
 * legitimately hold a literal JSON array string.
 */
export function unfoldSignedOAuthQueryParams(params: URLSearchParams) {
	const rawParameterNames = params.getAll(signedQueryParameterNameParam);
	const foldedParameterNames =
		rawParameterNames.length === 1
			? parseFoldedStringArray(rawParameterNames[0]!, 1)
			: undefined;

	const rawResources = params.getAll("resource");
	const foldedResources =
		rawResources.length === 1
			? parseFoldedStringArray(rawResources[0]!, 2)
			: undefined;

	if (!foldedParameterNames && !foldedResources) {
		return params;
	}

	const unfolded = new URLSearchParams();
	for (const [key, value] of params.entries()) {
		if (key === signedQueryParameterNameParam && foldedParameterNames) {
			for (const parameterName of foldedParameterNames) {
				unfolded.append(signedQueryParameterNameParam, parameterName);
			}
			continue;
		}
		if (key === "resource" && foldedResources) {
			for (const resource of foldedResources) {
				unfolded.append("resource", resource);
			}
			continue;
		}
		unfolded.append(key, value);
	}
	return unfolded;
}

/**
 * Rewrites a standard base64 string into the base64url alphabet.
 *
 * The verifier compares signatures in this form, so a `sig` matches whether it
 * is written in the standard or the base64url alphabet.
 */
export function toBase64Url(value: string) {
	let end = value.length;
	// A loop, not a trailing `=+$` pattern, so a long run of `=` in an untrusted
	// `sig` cannot make the match quadratic.
	while (end > 0 && value.charCodeAt(end - 1) === 61) end--;
	return value.slice(0, end).replace(/\+/g, "-").replace(/\//g, "_");
}

export function canonicalizeOAuthQueryParams(params: URLSearchParams) {
	const canonicalParams = new URLSearchParams();
	const normalizedParams = unfoldSignedOAuthQueryParams(params);
	const entries = [...normalizedParams.entries()].sort(
		([keyA, valueA], [keyB, valueB]) => {
			if (keyA < keyB) return -1;
			if (keyA > keyB) return 1;
			if (valueA < valueB) return -1;
			if (valueA > valueB) return 1;
			return 0;
		},
	);
	for (const [key, value] of entries) {
		canonicalParams.append(key, value);
	}
	return canonicalParams;
}

export function setSignedOAuthQueryParameterNames(params: URLSearchParams) {
	params.delete(signedQueryParameterNameParam);
	const signedParameterNames = [
		...new Set([...params.keys(), signedQueryParameterNameParam]),
	].sort();

	for (const parameterName of signedParameterNames) {
		params.append(signedQueryParameterNameParam, parameterName);
	}
}

function getSignedOAuthQueryParameterNames(params: URLSearchParams) {
	const signedParameterNames = params.getAll(signedQueryParameterNameParam);
	if (!signedParameterNames.length) {
		return undefined;
	}
	return new Set(signedParameterNames);
}

export function buildSignedOAuthQuery(search: string) {
	const params = unfoldSignedOAuthQueryParams(new URLSearchParams(search));
	if (!params.has("sig")) {
		return undefined;
	}

	const signedParameterNames = getSignedOAuthQueryParameterNames(params);
	if (!signedParameterNames) {
		return undefined;
	}

	const signedParams = new URLSearchParams();
	for (const [key, value] of params.entries()) {
		if (
			key === "sig" ||
			key === signedQueryParameterNameParam ||
			signedParameterNames.has(key)
		) {
			signedParams.append(key, value);
		}
	}
	return signedParams.toString();
}

export function getSignedQueryIssuedAt(oauthQuery: string): Date | null {
	const raw = new URLSearchParams(oauthQuery).get(signedQueryIssuedAtParam);
	if (!raw) return null;
	const issuedAt = Number(raw);
	if (!Number.isFinite(issuedAt) || issuedAt <= 0) return null;
	return new Date(issuedAt);
}
