import type { GenericEndpointContext } from "@better-auth/core";
import type { Account } from "@better-auth/core/db";
import { BetterAuthError } from "@better-auth/core/error";
import type { OAuth2Tokens, OAuthProvider } from "@better-auth/core/oauth2";
import { createHash } from "@better-auth/utils/hash";
import { generateRandomString } from "../crypto";
import { decryptOAuthToken, setTokenUtil } from "./utils";

const refreshLeaseExpiresInMs = 10_000;
const refreshLeaseRenewMs = 2_500;
const refreshLeaseWaitMs = 5_000;
const refreshLeasePollMs = 100;

type RefreshedAccountTokens = {
	tokens: OAuth2Tokens & { refreshToken: string };
	account: Account;
};

type RefreshInput = {
	account: Account;
	refreshToken: string;
	refreshAccessToken: NonNullable<OAuthProvider["refreshAccessToken"]>;
};

/**
 * Whether an account's access token is expired or expires within five
 * seconds, so it should be refreshed before use.
 */
export function isAccessTokenExpiring(
	account: Pick<Account, "accessTokenExpiresAt">,
): boolean {
	return (
		!!account.accessTokenExpiresAt &&
		new Date(account.accessTokenExpiresAt).getTime() - Date.now() < 5_000
	);
}

async function refreshLeaseIdentifier(
	providerId: string,
	refreshToken: string,
) {
	const digest = await createHash("SHA-256", "hex").digest(
		`${providerId}\n${refreshToken}`,
	);
	return `oauth-refresh:${digest}`;
}

async function acquireRefreshLease(
	ctx: GenericEndpointContext,
	identifier: string,
	owner: string,
): Promise<boolean> {
	const deadline = Date.now() + refreshLeaseWaitMs;
	while (true) {
		const reserved = await ctx.context.internalAdapter
			.reserveVerificationValue({
				identifier,
				value: owner,
				expiresAt: new Date(Date.now() + refreshLeaseExpiresInMs),
			})
			.catch((error) => {
				if (
					error instanceof BetterAuthError &&
					error.message.includes(
						"requires database-backed verification storage",
					)
				) {
					return true;
				}
				throw error;
			});
		if (reserved) return true;
		if (Date.now() >= deadline) return false;
		const lease =
			await ctx.context.internalAdapter.findVerificationValue(identifier);
		if (lease && lease.expiresAt <= new Date()) {
			await ctx.context.internalAdapter.deleteVerificationByIdentifier(
				identifier,
			);
			continue;
		}
		if (lease) {
			await new Promise((resolve) => setTimeout(resolve, refreshLeasePollMs));
		}
	}
}

/**
 * Keep a held lease from expiring while its provider call is still running,
 * so a later caller cannot take the lease over and spend the same refresh
 * token concurrently. Renewal stops when the lease is gone or another caller
 * owns it, which is also the secondary-storage-only case where no lease row
 * was stored. Returns a function that stops renewal and waits for any
 * renewal already in flight.
 */
function renewRefreshLease(
	ctx: GenericEndpointContext,
	identifier: string,
	owner: string,
): () => Promise<void> {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let inFlight: Promise<void> | null = null;

	const renew = async () => {
		try {
			const lease =
				await ctx.context.internalAdapter.findVerificationValue(identifier);
			if (!lease || lease.value !== owner) {
				stopped = true;
				return;
			}
			await ctx.context.internalAdapter.updateVerificationByIdentifier(
				identifier,
				{ expiresAt: new Date(Date.now() + refreshLeaseExpiresInMs) },
			);
		} catch {
			// A failed renewal leaves the lease its remaining lifetime; the
			// next scheduled renewal tries again before it expires.
		}
	};
	const schedule = () => {
		timer = setTimeout(() => {
			inFlight = renew().finally(() => {
				inFlight = null;
				if (!stopped) schedule();
			});
		}, refreshLeaseRenewMs);
	};
	schedule();

	return async () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		await inFlight;
	};
}

async function releaseRefreshLease(
	ctx: GenericEndpointContext,
	identifier: string,
	owner: string,
): Promise<void> {
	const lease = await ctx.context.internalAdapter
		.findVerificationValue(identifier)
		.catch(() => null);
	// Only delete the lease this caller still owns. If it expired and another
	// caller took it over, deleting it would let a third caller in.
	if (lease?.value === owner) {
		await ctx.context.internalAdapter
			.deleteVerificationByIdentifier(identifier)
			.catch(() => {});
	}
}

async function storedAccountTokens(
	ctx: GenericEndpointContext,
	stored: Account,
): Promise<RefreshedAccountTokens> {
	return {
		tokens: {
			accessToken: await decryptOAuthToken(
				stored.accessToken ?? "",
				ctx.context,
			),
			refreshToken: await decryptOAuthToken(
				stored.refreshToken ?? "",
				ctx.context,
			),
			accessTokenExpiresAt: stored.accessTokenExpiresAt ?? undefined,
			refreshTokenExpiresAt: stored.refreshTokenExpiresAt ?? undefined,
			idToken: stored.idToken ?? undefined,
		},
		account: stored,
	};
}

async function refreshUnderLease(
	ctx: GenericEndpointContext,
	{ account, refreshToken, refreshAccessToken }: RefreshInput,
): Promise<
	| { refreshed: RefreshedAccountTokens }
	| { storedTokenExpiring: Account & { refreshToken: string } }
> {
	const presentedRefreshToken = await decryptOAuthToken(
		refreshToken,
		ctx.context,
	);
	const leaseIdentifier = await refreshLeaseIdentifier(
		account.providerId,
		presentedRefreshToken,
	);
	const leaseOwner = generateRandomString(32);
	const leaseAcquired = await acquireRefreshLease(
		ctx,
		leaseIdentifier,
		leaseOwner,
	);
	const stopRenewingLease = leaseAcquired
		? renewRefreshLease(ctx, leaseIdentifier, leaseOwner)
		: null;

	try {
		// Re-read under the lease: a caller whose snapshot predates another
		// caller's refresh must not spend the refresh token that one rotated away.
		const stored = (
			await ctx.context.internalAdapter.findAccounts(account.userId)
		).find((candidate) => candidate.id === account.id);
		if (
			stored &&
			(stored.accessToken !== account.accessToken ||
				stored.refreshToken !== account.refreshToken)
		) {
			if (stored.refreshToken && isAccessTokenExpiring(stored)) {
				return {
					storedTokenExpiring: { ...stored, refreshToken: stored.refreshToken },
				};
			}
			return { refreshed: await storedAccountTokens(ctx, stored) };
		}
		if (!leaseAcquired) {
			throw new BetterAuthError(
				"Timed out waiting for a concurrent provider token refresh",
			);
		}

		const tokens = await refreshAccessToken(presentedRefreshToken, ctx);
		const updatedData: Partial<Account> = {
			accessToken: await setTokenUtil(tokens.accessToken, ctx.context),
			accessTokenExpiresAt: tokens.accessTokenExpiresAt,
			refreshToken: tokens.refreshToken
				? await setTokenUtil(tokens.refreshToken, ctx.context)
				: refreshToken,
			refreshTokenExpiresAt:
				tokens.refreshTokenExpiresAt ?? account.refreshTokenExpiresAt,
			idToken: tokens.idToken || account.idToken,
		};
		/**
		 * `scope` intentionally omitted. Refresh response may be narrower.
		 *
		 * @see {@link Account.scope}
		 */
		const updatedAccount = account.id
			? await ctx.context.internalAdapter.updateAccount(account.id, updatedData)
			: null;
		return {
			refreshed: {
				tokens: {
					...tokens,
					refreshToken: tokens.refreshToken ?? presentedRefreshToken,
				},
				account: { ...account, ...(updatedAccount ?? updatedData) },
			},
		};
	} finally {
		if (stopRenewingLease) {
			await stopRenewingLease();
			await releaseRefreshLease(ctx, leaseIdentifier, leaseOwner);
		}
	}
}

/**
 * Spend an account's stored refresh token with the provider and persist the
 * result, at most once per stored refresh token across concurrent callers.
 *
 * Providers that rotate refresh tokens reject a second use of the same token,
 * so callers racing on one account share a short-lived lease in the
 * verification table and only the lease holder calls the provider. The holder
 * renews the lease while it works, so a provider call slower than the lease
 * lifetime cannot be overtaken by a later caller. A caller
 * that finds the stored tokens changed since its snapshot returns them instead
 * of calling the provider, or refreshes from them once if they have expired.
 *
 * @param refreshToken - The account's stored, possibly encrypted, refresh token.
 * @returns Plaintext tokens now live for the account, and the account with
 * them applied in stored form for the caller's account cookie.
 */
export async function refreshAccountTokens(
	ctx: GenericEndpointContext,
	input: RefreshInput,
): Promise<RefreshedAccountTokens> {
	const first = await refreshUnderLease(ctx, input);
	if ("refreshed" in first) return first.refreshed;
	const stored = first.storedTokenExpiring;
	const second = await refreshUnderLease(ctx, {
		...input,
		account: stored,
		refreshToken: stored.refreshToken,
	});
	if ("refreshed" in second) return second.refreshed;
	return storedAccountTokens(ctx, second.storedTokenExpiring);
}
