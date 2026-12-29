import { base64Url } from "@better-auth/utils/base64";
import type { OAuth2Tokens } from "./oauth-provider";

/**
 * Parse a provider's `scope` token-response field into a string array.
 *
 * RFC 6749 Section 3.3 defines `scope` as a space-delimited string, but
 * providers vary: some return an already-split array. Accept both forms and
 * drop empty or non-string entries.
 *
 * @see https://github.com/better-auth/better-auth/issues/9076
 */
export function parseScopeField(scope: unknown): string[] {
	if (Array.isArray(scope)) {
		return scope
			.map((s) => (typeof s === "string" ? s.trim() : ""))
			.filter(Boolean);
	}
	if (typeof scope === "string") {
		return scope.trim().split(/\s+/).filter(Boolean);
	}
	return [];
}

/**
 * Convert a token lifetime in seconds into an absolute expiry.
 *
 * `0` is a real lifetime: the token is already expired. A missing value stays
 * `undefined` so callers can tell the provider omitted `expires_in`.
 */
export function tokenExpiresAt(seconds: unknown): Date | undefined {
	if (typeof seconds === "number") {
		if (!Number.isFinite(seconds)) {
			return undefined;
		}
		return new Date(Date.now() + seconds * 1000);
	}
	if (typeof seconds === "string" && seconds !== "") {
		const value = Number(seconds);
		if (!Number.isFinite(value)) {
			return undefined;
		}
		return new Date(Date.now() + value * 1000);
	}
	return undefined;
}

export function getOAuth2Tokens(data: Record<string, any>): OAuth2Tokens {
	return {
		tokenType: data.token_type,
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		accessTokenExpiresAt: tokenExpiresAt(data.expires_in),
		refreshTokenExpiresAt: tokenExpiresAt(data.refresh_token_expires_in),
		scopes: parseScopeField(data.scope),
		idToken: data.id_token,
		// Preserve the raw token response for provider-specific fields
		raw: data,
	};
}

/**
 * Fill in `accessTokenExpiresAt` from the provider's configured
 * `accessTokenExpiresIn` when the token response omitted `expires_in`. Without a
 * known expiry, `getAccessToken` cannot tell the token is expired and never
 * refreshes it. No-op when the provider already supplied an expiry or no
 * fallback is configured.
 */
export function applyDefaultAccessTokenExpiry(
	tokens: OAuth2Tokens,
	accessTokenExpiresIn: number | undefined,
): OAuth2Tokens {
	if (!tokens.accessTokenExpiresAt && accessTokenExpiresIn) {
		tokens.accessTokenExpiresAt = new Date(
			Date.now() + accessTokenExpiresIn * 1000,
		);
	}
	return tokens;
}

/**
 * Compute the union of stored and incoming OAuth scopes, preserving
 * stored insertion order and dropping duplicates.
 */
export function mergeScopes(
	stored: string | null | undefined,
	incoming: string[] | undefined,
): string {
	const existing = stored
		? stored
				.split(",")
				.map((scope) => scope.trim())
				.filter(Boolean)
		: [];
	const next = (incoming ?? []).map((scope) => scope.trim()).filter(Boolean);
	return [...new Set([...existing, ...next])].join(",");
}

/**
 * Reads a boolean that some providers send as a string.
 *
 * Accepts `true`, `false` and their exact string forms. Any other value
 * returns `undefined`, so the caller decides how to treat it.
 */
export function parseStringBoolean(value: unknown): boolean | undefined {
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	return undefined;
}

/**
 * Return the provider's primary Client ID: the single string, or the entry at
 * array index 0 for the cross-platform form used by ID token audience
 * verification. Index 0 is the designated primary and pairs with
 * `clientSecret` for the authorization code flow; later array entries are
 * only used as additional accepted audiences. Returns `undefined` when the
 * primary value is missing or an empty string.
 */
export function getPrimaryClientId(clientId: unknown): string | undefined {
	const value = Array.isArray(clientId) ? clientId[0] : clientId;
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export async function generateCodeChallenge(codeVerifier: string) {
	const encoder = new TextEncoder();
	const data = encoder.encode(codeVerifier);
	const hash = await crypto.subtle.digest("SHA-256", data);
	return base64Url.encode(new Uint8Array(hash), {
		padding: false,
	});
}
