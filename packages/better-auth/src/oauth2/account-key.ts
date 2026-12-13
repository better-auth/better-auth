import type { AccountKey } from "@better-auth/core/db";
import { logger } from "@better-auth/core/env";
import {
	APIError,
	BASE_ERROR_CODES,
	BetterAuthError,
} from "@better-auth/core/error";
import type { OAuth2Tokens, OAuthProvider } from "@better-auth/core/oauth2";

const UNSAFE_NUMERIC_SUBJECT_REASON =
	"OAuth provider returned an invalid numeric account subject. Numeric subjects must be safe integers (not NaN, Infinity, fractional, or outside Number.isSafeInteger, where large JSON numbers round and can collide across accounts); configure `accountSubject` to return a string subject field instead.";

function safeLogError(message: string, meta: Record<string, unknown>) {
	try {
		logger.error(message, meta);
	} catch {
		// Logging failures must not mask account subject rejection.
	}
}

export function isLoggedAccountSubjectError(error: unknown): boolean {
	return (
		error instanceof BetterAuthError &&
		error.cause === UNSAFE_NUMERIC_SUBJECT_REASON
	);
}

/**
 * Exposes a provider-declared profile as the raw claim record used by
 * provisioning hooks. Provider profile interfaces are object-shaped but do
 * not need an index signature solely to satisfy this erased boundary.
 */
export function toOAuthProfileRecord(profile: object): Record<string, unknown> {
	return profile as Record<string, unknown>;
}

/**
 * Resolves the stable account key established by an OAuth provider response.
 */
export async function resolveOAuthAccountKey<Profile extends object>(
	provider: OAuthProvider<Profile>,
	tokens: OAuth2Tokens,
	profile: Profile,
): Promise<AccountKey> {
	const accountKeyContext = { tokens, profile };
	const accountSubject = provider.accountSubject;
	const resolvedSubject: unknown = await accountSubject(accountKeyContext);
	if (typeof resolvedSubject === "number") {
		if (!Number.isSafeInteger(resolvedSubject)) {
			safeLogError(UNSAFE_NUMERIC_SUBJECT_REASON, { providerId: provider.id });
			throw new BetterAuthError("OAUTH_ACCOUNT_SUBJECT_INVALID", {
				cause: UNSAFE_NUMERIC_SUBJECT_REASON,
			});
		}
		return { providerId: provider.id, accountId: String(resolvedSubject) };
	}
	if (typeof resolvedSubject !== "string") {
		throw new BetterAuthError("OAUTH_ACCOUNT_SUBJECT_INVALID", {
			cause: `OAuth provider "${provider.id}" returned an unsupported account subject type (${typeof resolvedSubject}); return a non-empty string or safe integer.`,
		});
	}
	if (
		resolvedSubject.trim().length === 0 ||
		resolvedSubject === "undefined" ||
		resolvedSubject === "null"
	) {
		throw new BetterAuthError("OAUTH_ACCOUNT_SUBJECT_INVALID");
	}

	return { providerId: provider.id, accountId: resolvedSubject };
}

/**
 * Resolves an OAuth account key at a direct HTTP authentication boundary.
 *
 * Provider resolvers are application code and can reject or return malformed
 * values. Direct sign-in and linking expose all such failures as one stable
 * authentication error instead of leaking implementation details or a 500.
 */
export async function resolveOAuthAccountKeyForAPI<Profile extends object>(
	provider: OAuthProvider<Profile>,
	tokens: OAuth2Tokens,
	profile: Profile,
): Promise<AccountKey> {
	try {
		return await resolveOAuthAccountKey(provider, tokens, profile);
	} catch (error) {
		if (!isLoggedAccountSubjectError(error)) {
			safeLogError("Unable to derive provider account identity", {
				providerId: provider.id,
				error,
			});
		}
		throw APIError.from(
			"UNAUTHORIZED",
			BASE_ERROR_CODES.FAILED_TO_GET_USER_INFO,
		);
	}
}
