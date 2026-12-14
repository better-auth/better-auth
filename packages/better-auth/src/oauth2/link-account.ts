import type {
	GenericEndpointContext,
	UserProvisioningSource,
} from "@better-auth/core";
import {
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import { isDevelopment } from "@better-auth/core/env";
import { APIError } from "@better-auth/core/error";
import { mergeScopes, parseStringBoolean } from "@better-auth/core/oauth2";
import { createEmailVerificationToken } from "../api";
import { isStateful } from "../api/routes/session";
import { setAccountCookie } from "../cookies/session-store";
import { symmetricDecrypt } from "../crypto";
import { deriveEncryptionKey } from "../crypto/purpose";
import { parseAdditionalUserInputFromProviderProfile } from "../db";
import { cleanupRecordWithoutTransaction } from "../db/cleanup";
import type { StateData } from "../state";
import type { Account, User } from "../types";
import { assertCredentialLinkAuthority } from "../utils/credential-link";
import { isAPIError } from "../utils/is-api-error";
import { assertValidUserInfo } from "../utils/validate-user-info";
import { OAUTH_CALLBACK_ERROR_CODES, redirectOnError } from "./errors";
import { setTokenUtil } from "./utils";

const ACCOUNT_CREATE_VETOED = Symbol("ACCOUNT_CREATE_VETOED");

function isAccountCreateVetoed(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		ACCOUNT_CREATE_VETOED in error
	);
}

type OAuthAccountData = Omit<
	Account,
	"id" | "userId" | "createdAt" | "updatedAt"
>;

/**
 * Provider profile a freshly linked account may copy onto the local user.
 * `email` and `emailVerified` are identity anchors and are stripped before
 * the remaining fields are written. Provider identity is resolved separately
 * from the raw profile through the provider's account-key contract.
 */
type LinkedProviderProfile = {
	name?: string | undefined;
	email?: string | null | undefined;
	emailVerified?: boolean | undefined;
	image?: string | null | undefined;
};

interface LinkOAuthAccountOptions {
	link: NonNullable<StateData["link"]>;
	userInfo: LinkedProviderProfile;
	account: OAuthAccountData;
	profile: Record<string, unknown>;
	scopes?: string[] | undefined;
	/**
	 * Values from the provider's `getAccountFields` hook, already limited to
	 * declared account fields by `resolveOAuthAccountFields`. Better Auth's own
	 * account columns always take precedence over them.
	 */
	accountFields?: Record<string, unknown> | undefined;
}

interface LinkOAuthAccountFailure {
	linked: false;
	error: {
		code: string;
		message?: string | undefined;
	};
}

type LinkOAuthAccountResult = { linked: true } | LinkOAuthAccountFailure;

function linkOAuthAccountFailure(
	code: string,
	message?: string,
): LinkOAuthAccountFailure {
	return { linked: false, error: { code, message } };
}

/**
 * Whether the session that started a link is still live when the provider
 * returns. Links whose state carries no session token (started before the
 * token was recorded, or built by a direct caller) are not checked.
 */
async function isLinkSessionLive(
	c: GenericEndpointContext,
	link: LinkOAuthAccountOptions["link"],
) {
	if (!link.encryptedSessionToken || !isStateful(c)) return true;
	const sessionToken = await symmetricDecrypt({
		key: deriveEncryptionKey(
			c.context.secretConfig,
			"oauth-link-session-token",
		),
		data: link.encryptedSessionToken,
	}).catch(() => null);
	if (!sessionToken) return false;
	const source = await c.context.internalAdapter.findSession(sessionToken);
	if (!source) return false;
	return (
		source.session.userId === link.userId &&
		source.session.expiresAt > new Date()
	);
}

export async function linkOAuthAccount(
	c: GenericEndpointContext,
	opts: LinkOAuthAccountOptions,
): Promise<LinkOAuthAccountResult> {
	const { link, account, profile, scopes, accountFields } = opts;
	const userInfo = {
		...opts.userInfo,
		emailVerified: parseStringBoolean(opts.userInfo.emailVerified) ?? false,
	};
	if (!(await isLinkSessionLive(c, link))) {
		return linkOAuthAccountFailure(
			OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
		);
	}
	try {
		await assertValidUserInfo(c, {
			user: {
				...userInfo,
				id: link.userId,
				email: userInfo.email ?? undefined,
			},
			source: {
				action: "link-account",
				method: "oauth",
				oauth: {
					providerId: account.providerId,
					profile,
				},
			},
		});
	} catch (error) {
		if (!isAPIError(error) || !error.body?.code) throw error;
		return linkOAuthAccountFailure(error.body.code, error.body.message);
	}

	const isTrustedProvider = c.context.trustedProviders.includes(
		account.providerId,
	);
	if (
		(!isTrustedProvider && !userInfo.emailVerified) ||
		c.context.options.account?.accountLinking?.enabled === false
	) {
		c.context.logger.error("Unable to link account - untrusted provider");
		return linkOAuthAccountFailure(
			OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
		);
	}

	if (
		userInfo.email?.toLowerCase() !== link.email.toLowerCase() &&
		c.context.options.account?.accountLinking?.allowDifferentEmails !== true
	) {
		return linkOAuthAccountFailure(
			OAUTH_CALLBACK_ERROR_CODES.EMAIL_DOES_NOT_MATCH,
		);
	}

	const existingAccount =
		await c.context.internalAdapter.findAccountByKey(account);

	if (existingAccount) {
		if (existingAccount.userId.toString() !== link.userId.toString()) {
			return linkOAuthAccountFailure(
				OAUTH_CALLBACK_ERROR_CODES.ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER,
			);
		}
		const mergedScope = mergeScopes(existingAccount.scope, scopes);
		const updateData = Object.fromEntries(
			Object.entries({
				...accountFields,
				providerId: account.providerId,
				accessToken: await setTokenUtil(account.accessToken, c.context),
				refreshToken: await setTokenUtil(account.refreshToken, c.context),
				idToken: await setTokenUtil(account.idToken, c.context),
				accessTokenExpiresAt: account.accessTokenExpiresAt,
				refreshTokenExpiresAt: account.refreshTokenExpiresAt,
				scope: mergedScope || undefined,
			}).filter(([_, value]) => value !== undefined),
		);
		await c.context.internalAdapter.updateAccount(
			existingAccount.id,
			updateData,
		);
	} else {
		const newAccount = await c.context.internalAdapter.createAccount({
			...accountFields,
			userId: link.userId,
			...account,
			accessToken: await setTokenUtil(account.accessToken, c.context),
			refreshToken: await setTokenUtil(account.refreshToken, c.context),
			idToken: await setTokenUtil(account.idToken, c.context),
			scope: scopes?.join(",") ?? account.scope,
		});
		if (!newAccount) {
			return linkOAuthAccountFailure(
				OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
			);
		}
	}

	await applyUpdateUserInfoOnLink(c, link.userId, userInfo);
	return { linked: true };
}

// TODO(#9124): v2 widens `User.email` to nullable; every `userInfo.email.toLowerCase()`
// call below needs null-safety before account recognition can be fully
// independent from email-based implicit linking.
export async function handleOAuthUserInfo(
	c: GenericEndpointContext,
	opts: {
		userInfo: Omit<User, "createdAt" | "updatedAt">;
		account: OAuthAccountData;
		callbackURL?: string | undefined;
		disableSignUp?: boolean | undefined;
		overrideUserInfo?: boolean | undefined;
		isTrustedProvider?: boolean | undefined;
		trustProviderByName?: boolean | undefined;
		source?: UserProvisioningSource | undefined;
		selectedUser?:
			| {
					userId: string;
					profile: "preserve" | "update";
			  }
			| undefined;
		deferNonDatabaseWrites?: boolean | undefined;
		requireExactAccountBinding?: boolean | undefined;
		/**
		 * Values from the provider's `getAccountFields` hook, already limited to
		 * declared account fields by `resolveOAuthAccountFields`. Better Auth's
		 * own account columns always take precedence over them.
		 */
		accountFields?: Record<string, unknown> | undefined;
	},
) {
	const {
		account,
		callbackURL,
		disableSignUp,
		overrideUserInfo,
		accountFields,
	} = opts;
	const userInfo = {
		...opts.userInfo,
		emailVerified: parseStringBoolean(opts.userInfo.emailVerified) ?? false,
	};
	const source = opts.source ?? {
		method: "oauth",
		oauth: { providerId: account.providerId },
	};
	const requireExactAccountBinding =
		!!opts.selectedUser || opts.requireExactAccountBinding === true;
	let pendingAccountCookie: Account | null = null;
	const accountOwner = await c.context.internalAdapter
		.findAccountOwnerByKey({
			providerId: account.providerId,
			accountId: account.accountId,
		})
		.catch((e) => {
			c.context.logger.error(
				"Better auth was unable to query your database.\nError: ",
				e,
			);
			const errorURL =
				c.context.options.onAPIError?.errorURL || `${c.context.baseURL}/error`;
			redirectOnError(c, errorURL, "internal_server_error");
		});
	if (accountOwner?.kind === "orphaned") {
		c.context.logger.error(
			"OAuth account references a missing user. Repair the account before retrying authentication.",
		);
		return {
			error: "unable to link account",
			data: null,
			isRegister: false,
		};
	}
	const dbUser = await (async () => {
		if (accountOwner?.kind === "owned") {
			if (
				opts.selectedUser &&
				accountOwner.user.id !== opts.selectedUser.userId
			) {
				throw new APIError("CONFLICT", {
					code: "account_ownership_conflict",
					message: "Account is already linked to another user",
				});
			}
			return {
				user: accountOwner.user,
				linkedAccount: accountOwner.account,
				accounts: [accountOwner.account],
			};
		}
		if (opts.selectedUser) {
			const selectedUser = await c.context.internalAdapter.findUserById(
				opts.selectedUser.userId,
			);
			if (!selectedUser) {
				throw new APIError("NOT_FOUND", {
					code: "user_not_found",
					message: "User not found",
				});
			}
			return {
				user: selectedUser,
				linkedAccount: null,
				accounts: [],
			};
		}

		const emailMatch = await c.context.internalAdapter.findUserByEmail(
			userInfo.email.toLowerCase(),
			{ includeAccounts: true },
		);
		if (!emailMatch) return null;
		return {
			user: emailMatch.user,
			linkedAccount: null,
			accounts: emailMatch.accounts,
		};
	})().catch((e) => {
		if (isAPIError(e)) throw e;
		c.context.logger.error(
			"Better auth was unable to query your database.\nError: ",
			e,
		);
		const errorURL =
			c.context.options.onAPIError?.errorURL || `${c.context.baseURL}/error`;
		redirectOnError(c, errorURL, "internal_server_error");
	});
	let user = dbUser?.user;
	const isRegister = !user;

	if (dbUser) {
		const linkedAccount =
			dbUser.linkedAccount ??
			dbUser.accounts.find(
				(acc) =>
					acc.providerId === account.providerId &&
					acc.accountId === account.accountId,
			);
		if (!linkedAccount) {
			const accountLinking = c.context.options.account?.accountLinking;
			const isTrustedProvider =
				opts.isTrustedProvider ||
				(opts.trustProviderByName !== false &&
					c.context.trustedProviders.includes(account.providerId));
			// FIXME(next-minor): drop `requireLocalEmailVerified` option and make
			// the gate unconditional.
			const requireLocalEmailVerified =
				accountLinking?.requireLocalEmailVerified ?? true;
			if (
				!opts.selectedUser &&
				((!isTrustedProvider && !userInfo.emailVerified) ||
					(requireLocalEmailVerified && !dbUser.user.emailVerified) ||
					accountLinking?.enabled === false ||
					accountLinking?.disableImplicitLinking === true)
			) {
				if (isDevelopment()) {
					c.context.logger.warn(
						`User already exist but account isn't linked to ${account.providerId}. To read more about how account linking works in Better Auth see https://www.better-auth.com/docs/concepts/users-accounts#account-linking.`,
					);
				}
				return {
					error: "account not linked",
					data: null,
				};
			}
			try {
				const { id: _accountId, ...providerUserInfo } = userInfo;
				await assertValidUserInfo(c, {
					user: {
						...providerUserInfo,
						id: dbUser.user.id,
						email: userInfo.email.toLowerCase(),
					},
					source: { ...source, action: "link-account" },
				});
				const createdAccount = await c.context.internalAdapter.linkAccount({
					...accountFields,
					providerId: account.providerId,
					accountId: account.accountId,
					userId: dbUser.user.id,
					accessToken: await setTokenUtil(account.accessToken, c.context),
					refreshToken: await setTokenUtil(account.refreshToken, c.context),
					idToken: await setTokenUtil(account.idToken, c.context),
					accessTokenExpiresAt: account.accessTokenExpiresAt,
					refreshTokenExpiresAt: account.refreshTokenExpiresAt,
					scope: account.scope,
				});
				if (!createdAccount) {
					return {
						error: "unable to link account",
						data: null,
					};
				}
				if (
					requireExactAccountBinding &&
					(createdAccount.accountId !== account.accountId ||
						createdAccount.providerId !== account.providerId ||
						createdAccount.userId !== dbUser.user.id)
				) {
					throw new APIError("CONFLICT", {
						code: "account_hook_binding_conflict",
						message: "Account hook changed the selected authentication binding",
					});
				}
				if (c.context.options.account?.storeAccountCookie) {
					if (opts.deferNonDatabaseWrites)
						pendingAccountCookie = createdAccount;
					else await setAccountCookie(c, createdAccount);
				}
			} catch (e) {
				if (isAPIError(e)) {
					throw e;
				}
				c.context.logger.error("Unable to link account", e);
				return {
					error: "unable to link account",
					data: null,
				};
			}

			// Reachable only when `requireLocalEmailVerified: false` lets the link
			// proceed for an unverified local row. The IdP's verified email is
			// promoted to the local row so subsequent flows treat it as verified.
			// FIXME(next-minor): unreachable once the gate becomes unconditional.
			if (
				!opts.selectedUser &&
				userInfo.emailVerified &&
				!dbUser.user.emailVerified &&
				userInfo.email.toLowerCase() === dbUser.user.email
			) {
				await c.context.internalAdapter.updateUser(dbUser.user.id, {
					emailVerified: true,
				});
			}

			if (!opts.selectedUser) {
				user =
					(await applyUpdateUserInfoOnLink(c, dbUser.user.id, userInfo)) ??
					user;
			}
		} else {
			const { id: _accountId, ...providerUserInfo } = userInfo;
			await assertValidUserInfo(c, {
				user: {
					...providerUserInfo,
					id: dbUser.user.id,
					email: userInfo.email.toLowerCase(),
				},
				source: { ...source, action: "sign-in" },
			});

			/**
			 * `scope` intentionally omitted. Updated only via linkSocial.
			 *
			 * @see {@link Account.scope}
			 */
			const updateAccountOnSignIn =
				c.context.options.account?.updateAccountOnSignIn !== false;
			const freshTokens = updateAccountOnSignIn
				? Object.fromEntries(
						Object.entries({
							providerId: account.providerId,
							idToken: await setTokenUtil(account.idToken, c.context),
							accessToken: await setTokenUtil(account.accessToken, c.context),
							refreshToken: await setTokenUtil(account.refreshToken, c.context),
							accessTokenExpiresAt: account.accessTokenExpiresAt,
							refreshTokenExpiresAt: account.refreshTokenExpiresAt,
						}).filter(([_, value]) => value !== undefined),
					)
				: {};
			const freshAccount = updateAccountOnSignIn
				? { ...accountFields, ...freshTokens }
				: freshTokens;

			if (c.context.options.account?.storeAccountCookie) {
				const accountCookie = {
					...linkedAccount,
					...freshAccount,
				};
				if (opts.deferNonDatabaseWrites) pendingAccountCookie = accountCookie;
				else await setAccountCookie(c, accountCookie);
			}

			if (Object.keys(freshAccount).length > 0) {
				const updatedAccount = await c.context.internalAdapter.updateAccount(
					linkedAccount.id,
					freshAccount,
				);
				if (!updatedAccount) {
					return {
						error: "unable to update account",
						data: null,
					};
				}
				if (
					requireExactAccountBinding &&
					(updatedAccount.accountId !== account.accountId ||
						updatedAccount.providerId !== account.providerId ||
						updatedAccount.userId !== dbUser.user.id)
				) {
					throw new APIError("CONFLICT", {
						code: "account_hook_binding_conflict",
						message: "Account hook changed the selected authentication binding",
					});
				}
				if (opts.deferNonDatabaseWrites && pendingAccountCookie) {
					pendingAccountCookie = updatedAccount;
				}
			}

			if (
				!opts.selectedUser &&
				userInfo.emailVerified &&
				!dbUser.user.emailVerified &&
				userInfo.email.toLowerCase() === dbUser.user.email
			) {
				await c.context.internalAdapter.updateUser(dbUser.user.id, {
					emailVerified: true,
				});
			}
		}
		if (
			opts.selectedUser
				? opts.selectedUser.profile === "update"
				: overrideUserInfo
		) {
			const {
				id: _id,
				email: _email,
				emailVerified: _emailVerified,
				name,
				image,
				...providerProfile
			} = userInfo;
			const additionalUserFields = parseAdditionalUserInputFromProviderProfile(
				c.context.options,
				providerProfile,
				"update",
			);
			// update user info from the provider if overrideUserInfo is true
			const updatedUser = await c.context.internalAdapter.updateUser(
				dbUser.user.id,
				{
					name,
					image,
					...additionalUserFields,
					email: userInfo.email.toLowerCase(),
					emailVerified:
						userInfo.email.toLowerCase() === dbUser.user.email
							? dbUser.user.emailVerified || userInfo.emailVerified
							: userInfo.emailVerified,
				},
			);
			if (updatedUser == null) {
				c.context.logger.warn(
					"Could not update user info during OAuth sign in; preserving existing user for session.",
				);
			}
			if (
				opts.selectedUser &&
				updatedUser &&
				updatedUser.id !== opts.selectedUser.userId
			) {
				throw new APIError("CONFLICT", {
					code: "user_hook_selection_conflict",
					message: "User hook changed the selected user",
				});
			}
			user = updatedUser ?? user;
		}
	} else {
		if (disableSignUp) {
			return {
				error: "signup disabled",
				data: null,
				isRegister: false,
			};
		}
		try {
			const {
				id: _id,
				email: _email,
				emailVerified: _emailVerified,
				name,
				image,
				...providerProfile
			} = userInfo;
			const additionalUserFields = parseAdditionalUserInputFromProviderProfile(
				c.context.options,
				providerProfile,
				"create",
			);
			const accountData = {
				...accountFields,
				accessToken: await setTokenUtil(account.accessToken, c.context),
				refreshToken: await setTokenUtil(account.refreshToken, c.context),
				idToken: await setTokenUtil(account.idToken, c.context),
				accessTokenExpiresAt: account.accessTokenExpiresAt,
				refreshTokenExpiresAt: account.refreshTokenExpiresAt,
				scope: account.scope,
				providerId: account.providerId,
				accountId: account.accountId,
			};
			const created = await runWithTransaction(c.context.adapter, async () => {
				const createdUser = await c.context.internalAdapter.createUser(
					{
						name,
						image,
						...additionalUserFields,
						email: userInfo.email.toLowerCase(),
						emailVerified: userInfo.emailVerified,
					},
					source,
				);
				// A `user.create.before` hook returning false aborts with null.
				if (!createdUser) return null;
				const createdAccount = await c.context.internalAdapter.createAccount({
					...accountData,
					userId: createdUser.id,
				});
				if (!createdAccount) {
					await cleanupRecordWithoutTransaction(
						c.context.adapter,
						"user",
						createdUser.id,
					);
					throw { [ACCOUNT_CREATE_VETOED]: true };
				}
				return { createdUser, createdAccount };
			});
			if (!created) {
				return {
					error: "unable to create user",
					data: null,
					isRegister: false,
				};
			}
			const { createdUser, createdAccount } = created;
			if (
				requireExactAccountBinding &&
				(createdAccount.accountId !== account.accountId ||
					createdAccount.providerId !== account.providerId ||
					createdAccount.userId !== createdUser.id)
			) {
				throw new APIError("CONFLICT", {
					code: "account_hook_binding_conflict",
					message: "Account hook changed the selected authentication binding",
				});
			}
			user = createdUser;
			if (c.context.options.account?.storeAccountCookie) {
				if (opts.deferNonDatabaseWrites) pendingAccountCookie = createdAccount;
				else await setAccountCookie(c, createdAccount);
			}
		} catch (e) {
			if (isAccountCreateVetoed(e)) {
				return {
					error: "unable to create user",
					data: null,
					isRegister: false,
				};
			}
			if (isAPIError(e)) {
				throw e;
			}
			c.context.logger.error("Unable to create OAuth user", e);
			return {
				error: "unable to create user",
				data: null,
				isRegister: false,
			};
		}
	}
	if (!user) {
		return {
			error: "unable to create user",
			data: null,
			isRegister: false,
		};
	}

	const requireEmailVerification = c.context.socialProviders.find(
		(p) => p.id === account.providerId,
	)?.options?.requireEmailVerification;

	if (
		isRegister &&
		!user.emailVerified &&
		(c.context.options.emailVerification?.sendOnSignUp ??
			requireEmailVerification)
	) {
		await dispatchVerificationEmail(
			c,
			user,
			callbackURL,
			opts.deferNonDatabaseWrites,
		);
	}

	if (requireEmailVerification && !user.emailVerified) {
		if (!isRegister && c.context.options.emailVerification?.sendOnSignIn) {
			await dispatchVerificationEmail(
				c,
				user,
				callbackURL,
				opts.deferNonDatabaseWrites,
			);
		}
		return {
			error: OAUTH_CALLBACK_ERROR_CODES.EMAIL_NOT_VERIFIED,
			data: null,
			isRegister,
		};
	}

	const session = await c.context.internalAdapter.createSession(
		user.id,
		undefined,
		undefined,
		undefined,
		{ deferSecondaryStorageWrites: opts.deferNonDatabaseWrites === true },
	);
	if (!session) {
		return {
			error: "unable to create session",
			data: null,
			isRegister: false,
		};
	}
	if (
		requireExactAccountBinding &&
		session.userId !== (opts.selectedUser?.userId ?? user.id)
	) {
		throw new APIError("CONFLICT", {
			code: "session_hook_user_conflict",
			message: "Session hook changed the selected user",
		});
	}

	return {
		data: {
			session,
			user,
		},
		error: null,
		isRegister,
		accountCookie: pendingAccountCookie,
	};
}

async function dispatchVerificationEmail(
	c: GenericEndpointContext,
	user: User,
	callbackURL: string | undefined,
	deferUntilAfterTransaction?: boolean | undefined,
) {
	const sendVerificationEmail =
		c.context.options.emailVerification?.sendVerificationEmail;
	if (!sendVerificationEmail) {
		return;
	}
	const send = async () => {
		try {
			assertCredentialLinkAuthority(c.context);
			const token = await createEmailVerificationToken(
				c.context.secret,
				user.email,
				undefined,
				c.context.options.emailVerification?.expiresIn,
				{ userId: user.id },
			);
			const url = `${c.context.baseURL}/verify-email?token=${token}&callbackURL=${encodeURIComponent(
				callbackURL || "/",
			)}`;
			await c.context.runInBackgroundOrAwait(
				sendVerificationEmail(
					{
						user,
						url,
						token,
					},
					c.request,
				),
			);
		} catch (e) {
			c.context.logger.error("Failed to send OAuth verification email", e);
		}
	};
	if (deferUntilAfterTransaction) {
		await queueAfterTransactionHook(send);
	} else {
		await send();
	}
}

/**
 * Apply the `account.accountLinking.updateUserInfoOnLink` policy: when enabled,
 * copy the freshly linked provider's profile onto the local user, matching the
 * field set persisted on sign-up. The local `email` and `emailVerified` are
 * never changed, so a link can't rebind the account's identity, and
 * `updateUser` drops `undefined` fields, so a provider that omits one leaves
 * the existing column intact.
 *
 * Returns the updated user so a caller that issues a session can seed the
 * cookie cache with the fresh row. Returns `undefined` when the policy is
 * disabled or the update fails: a failed profile sync must not abort the link.
 */
export async function applyUpdateUserInfoOnLink(
	c: GenericEndpointContext,
	userId: string,
	userInfo: LinkedProviderProfile,
): Promise<User | undefined> {
	if (
		c.context.options.account?.accountLinking?.updateUserInfoOnLink !== true
	) {
		return undefined;
	}
	try {
		const {
			email: _email,
			emailVerified: _emailVerified,
			name,
			image,
			...providerProfile
		} = userInfo;
		const additionalUserFields = parseAdditionalUserInputFromProviderProfile(
			c.context.options,
			providerProfile,
			"update",
		);
		return await c.context.internalAdapter.updateUser(userId, {
			name,
			image,
			...additionalUserFields,
		});
	} catch (e) {
		c.context.logger.warn("Could not update user info on account link", e);
		return undefined;
	}
}
