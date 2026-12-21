import type { GenericEndpointContext } from "@better-auth/core";
import type { Account } from "@better-auth/core/db";
import { BetterAuthError } from "@better-auth/core/error";
import type { OAuth2Tokens, OAuthProvider } from "@better-auth/core/oauth2";
import { createHash } from "@better-auth/utils/hash";
import { decryptOAuthToken, setTokenUtil } from "./utils";

const refreshLeaseExpiresInMs = 10_000;
const refreshLeaseWaitMs = 5_000;
const refreshLeasePollMs = 100;

async function refreshLeaseIdentifier(
	providerId: string,
	refreshToken: string,
) {
	const digest = await createHash("SHA-256", "hex").digest(
		`${providerId}\n${refreshToken}`,
	);
	return `oauth-refresh:${digest}`;
}

async function waitForRefreshLease(
	ctx: GenericEndpointContext,
	identifier: string,
): Promise<void> {
	const deadline = Date.now() + refreshLeaseWaitMs;
	while (Date.now() < deadline) {
		const lease =
			await ctx.context.internalAdapter.findVerificationValue(identifier);
		if (!lease) return;
		if (lease.expiresAt <= new Date()) {
			await ctx.context.internalAdapter.deleteVerificationByIdentifier(
				identifier,
			);
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, refreshLeasePollMs));
	}
}

/**
 * Spend an account's stored refresh token with the provider and persist the
 * result, at most once per stored refresh token across concurrent callers.
 *
 * Providers that rotate refresh tokens reject a second use of the same token,
 * so callers racing on one expired account share a short-lived lease in the
 * verification table. A caller that finds the stored access token changed
 * since its snapshot returns the stored tokens instead of calling the
 * provider.
 *
 * @param refreshToken - The account's stored, possibly encrypted, refresh token.
 * @returns Plaintext tokens now live for the account, and the account with
 * them applied in stored form for the caller's account cookie.
 */
export async function refreshAccountTokens(
	ctx: GenericEndpointContext,
	{
		account,
		refreshToken,
		refreshAccessToken,
	}: {
		account: Account;
		refreshToken: string;
		refreshAccessToken: NonNullable<OAuthProvider["refreshAccessToken"]>;
	},
): Promise<{
	tokens: OAuth2Tokens & { refreshToken: string };
	account: Account;
}> {
	const presentedRefreshToken = await decryptOAuthToken(
		refreshToken,
		ctx.context,
	);
	const leaseIdentifier = await refreshLeaseIdentifier(
		account.providerId,
		presentedRefreshToken,
	);
	const leaseAcquired = await ctx.context.internalAdapter
		.reserveVerificationValue({
			identifier: leaseIdentifier,
			value: account.userId,
			expiresAt: new Date(Date.now() + refreshLeaseExpiresInMs),
		})
		.catch((error) => {
			if (
				error instanceof BetterAuthError &&
				error.message.includes("requires database-backed verification storage")
			) {
				return true;
			}
			throw error;
		});
	if (!leaseAcquired) {
		await waitForRefreshLease(ctx, leaseIdentifier);
	}

	try {
		// Re-read under the lease: a caller whose snapshot predates another
		// caller's refresh must not spend the refresh token that one rotated away.
		const stored = (
			await ctx.context.internalAdapter.findAccounts(account.userId)
		).find((candidate) => candidate.id === account.id);
		if (stored && stored.accessToken !== account.accessToken) {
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
			tokens: {
				...tokens,
				refreshToken: tokens.refreshToken ?? presentedRefreshToken,
			},
			account: { ...account, ...(updatedAccount ?? updatedData) },
		};
	} finally {
		if (leaseAcquired) {
			await ctx.context.internalAdapter
				.deleteVerificationByIdentifier(leaseIdentifier)
				.catch(() => {});
		}
	}
}
