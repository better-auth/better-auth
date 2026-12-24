import type { AuthContext } from "@better-auth/core";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { Account } from "@better-auth/core/db";
import type { Where } from "@better-auth/core/db/adapter";
import type { OAuthTokenTypeHint } from "@better-auth/core/oauth2";
import { getAwaitableValue } from "../context/helpers";
import { decryptOAuthToken } from "./utils";

/** The user waits for each revocation, so a slow provider must not hold up the request. */
const REVOCATION_TIMEOUT_MS = 5_000;

/** Bounds how often accounts are read again when they keep changing. */
const MAX_PASSES = 3;

/** Accounts read, and revoked in parallel, at a time. */
const PAGE_SIZE = 100;

/** Hex length of the shortest value `symmetricEncrypt` returns: nonce, one byte, and tag. */
const MIN_CIPHERTEXT_LENGTH = (24 + 1 + 16) * 2;

/** Error names that are safe to log. Provider code can put anything in a custom one. */
const LOGGABLE_ERROR_NAMES = new Set([
	"AbortError",
	"Error",
	"SyntaxError",
	"TimeoutError",
	"TypeError",
]);

/**
 * Describes a failure without its message, body, or custom name, which can
 * contain the token.
 */
function getFailureReason(error: unknown): string {
	const { status, name } = (error ?? {}) as {
		status?: unknown;
		name?: unknown;
	};
	if (typeof status === "number") return `status ${status}`;
	return typeof name === "string" && LOGGABLE_ERROR_NAMES.has(name)
		? name
		: "unknown";
}

/**
 * Reads a stored token, which can be plaintext if it was saved before
 * `encryptOAuthTokens` was enabled.
 *
 * Some providers issue hex tokens, which look like ciphertext without the
 * `$ba$` prefix. Decryption is authenticated, so it succeeds only for real
 * ciphertext. Anything else without the prefix is used as stored.
 */
async function readStoredToken(
	storedToken: string,
	ctx: AuthContext,
	details: { providerId: string; tokenType: OAuthTokenTypeHint },
): Promise<string> {
	try {
		return await decryptOAuthToken(storedToken, ctx);
	} catch (error) {
		if (storedToken.startsWith("$ba$")) throw error;
		// Long enough to be ciphertext from a secret that is no longer configured.
		if (storedToken.length >= MIN_CIPHERTEXT_LENGTH) {
			ctx.logger.warn(
				"Could not decrypt a stored OAuth token, revoking it as plaintext",
				details,
			);
		}
		return storedToken;
	}
}

async function runWithDeadline(run: (signal: AbortSignal) => Promise<void>) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	// Race the call too, because a custom `revokeToken` can ignore the signal.
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const error = new DOMException(
				"Token revocation timed out",
				"TimeoutError",
			);
			reject(error);
			controller.abort(error);
		}, REVOCATION_TIMEOUT_MS);
	});
	try {
		await Promise.race([run(controller.signal), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Revokes one stored token. Logs a failure instead of throwing. */
async function revokeStoredToken(
	ctx: AuthContext,
	providerId: string,
	tokenType: OAuthTokenTypeHint,
	storedToken: string,
): Promise<void> {
	try {
		// The deadline covers user code that resolves the provider, too.
		await runWithDeadline(async (signal) => {
			const provider = await getAwaitableValue(ctx.socialProviders, {
				value: providerId,
			});
			if (!provider?.revokeToken) return;
			const token = await readStoredToken(storedToken, ctx, {
				providerId,
				tokenType,
			});
			// Do not start a request that was already reported as timed out.
			signal.throwIfAborted();
			await provider.revokeToken(token, { tokenTypeHint: tokenType, signal });
		});
	} catch (error) {
		ctx.logger.warn("Failed to revoke OAuth token", {
			providerId,
			tokenType,
			reason: getFailureReason(error),
		});
	}
}

/** Yields every account that matches, however many there are. */
async function* readAccountPages(
	ctx: AuthContext,
	where: Where[],
): AsyncGenerator<Account[]> {
	const adapter = await getCurrentAdapter(ctx.adapter);
	for (let offset = 0; ; offset += PAGE_SIZE) {
		const accounts = await adapter.findMany<Account>({
			model: "account",
			where,
			limit: PAGE_SIZE,
			offset,
			// Without an order, a database can repeat or skip rows between pages.
			sortBy: { field: "id", direction: "asc" },
		});
		yield accounts;
		if (accounts.length < PAGE_SIZE) return;
	}
}

/**
 * Revokes the provider tokens stored on a user's accounts, or on one of them,
 * when `account.revokeTokensOnUnlink` is enabled. Call it right before deleting
 * the rows, once nothing else can refuse the deletion.
 *
 * Best effort: failures are logged and never thrown, so they cannot block the
 * deletion. Revoking takes time, so the accounts are read again afterwards to
 * catch tokens that a concurrent link or refresh stored meanwhile. A token
 * stored between the last read and the deletion is not revoked.
 */
export async function revokeUserAccountTokens(
	ctx: AuthContext,
	userId: string,
	accountId?: string | undefined,
): Promise<void> {
	if (!ctx.options.account?.revokeTokensOnUnlink) return;

	const where: Where[] = [{ field: "userId", value: userId }];
	if (accountId !== undefined) where.push({ field: "id", value: accountId });

	const attempted = new Set<string>();
	const revokeAccount = async (account: Account) => {
		const { id, providerId } = account;
		if (providerId === "credential") return;
		// Refresh token first, so the access token cannot be renewed in between.
		const tokens: [OAuthTokenTypeHint, string | null | undefined][] = [
			["refresh_token", account.refreshToken],
			["access_token", account.accessToken],
		];
		for (const [tokenType, storedToken] of tokens) {
			if (!storedToken) continue;
			const key = `${id}:${tokenType}:${storedToken}`;
			if (attempted.has(key)) continue;
			attempted.add(key);
			await revokeStoredToken(ctx, providerId, tokenType, storedToken);
		}
	};

	try {
		for (let pass = 0; pass < MAX_PASSES; pass++) {
			const sizeBefore = attempted.size;
			for await (const accounts of readAccountPages(ctx, where)) {
				await Promise.all(accounts.map(revokeAccount));
			}
			if (attempted.size === sizeBefore) return;
		}
	} catch (error) {
		ctx.logger.warn("Failed to load accounts to revoke OAuth tokens", {
			reason: getFailureReason(error),
		});
	}
}
