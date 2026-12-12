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
import { isSessionOutsideStore } from "../api/state/session-source";
import { readSignedCookie } from "../cookies";
import { setAccountCookie } from "../cookies/session-store";
import { symmetricDecrypt } from "../crypto";
import { deriveEncryptionKey } from "../crypto/purpose";
import { parseAdditionalUserInputFromProviderProfile } from "../db";
import { cleanupRecordWithoutTransaction } from "../db/cleanup";
import { runWithWriteFence } from "../db/write-fence";
import type { StateData } from "../state";
import type { Account, User } from "../types";
import { assertCredentialLinkAuthority } from "../utils/credential-link";
import { isAPIError } from "../utils/is-api-error";
import { assertValidUserInfo } from "../utils/validate-user-info";
import { OAUTH_CALLBACK_ERROR_CODES, redirectOnError } from "./errors";
import { setTokenUtil } from "./utils";

const ACCOUNT_CREATE_VETOED = Symbol("ACCOUNT_CREATE_VETOED");
const PERSISTENCE_FENCE_ABORTED = Symbol("PERSISTENCE_FENCE_ABORTED");

function isAccountCreateVetoed(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		ACCOUNT_CREATE_VETOED in error
	);
}

function isPersistenceFenceAborted(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		PERSISTENCE_FENCE_ABORTED in error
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

interface UserStateSnapshot {
	readonly id: string;
	readonly email: string | null;
	readonly emailVerified: boolean;
	readonly updatedAtMs: number | null;
}

interface InitiatingSessionState {
	readonly token: string;
	readonly userId: string;
	userSnapshot: UserStateSnapshot | null;
}

interface PersistenceFence {
	readonly initiatingSession: InitiatingSessionState | null;
	targetUserSnapshot: UserStateSnapshot | null;
}

function persistenceFenceFailure() {
	return {
		error: "unable to link account",
		data: null,
		isRegister: false,
	};
}

function normalizeEmail(value: unknown): string | null {
	return typeof value === "string" ? value.toLowerCase() : null;
}

function normalizeEmailVerified(value: unknown): boolean {
	return parseStringBoolean(value) ?? Boolean(value);
}

function normalizeTimestampMs(value: unknown): number | null {
	if (value == null) return null;
	if (value instanceof Date) {
		const ms = value.getTime();
		return Number.isFinite(ms) ? ms : Number.NaN;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : Number.NaN;
	}
	if (typeof value === "string") {
		const ms = new Date(value).getTime();
		return Number.isFinite(ms) ? ms : Number.NaN;
	}
	return Number.NaN;
}

function isFutureTimestamp(value: unknown): boolean {
	const ms = normalizeTimestampMs(value);
	return ms !== null && Number.isFinite(ms) && ms > Date.now();
}

function captureUserSnapshot(
	user: Pick<User, "id" | "emailVerified" | "updatedAt"> & {
		email?: string | null | undefined;
	},
): UserStateSnapshot {
	return {
		id: String(user.id),
		email: normalizeEmail(user.email),
		emailVerified: normalizeEmailVerified(user.emailVerified),
		updatedAtMs: normalizeTimestampMs(user.updatedAt),
	};
}

function matchesUserSnapshot(
	current: User | null | undefined,
	expected: UserStateSnapshot,
): boolean {
	if (!current) return false;
	if (String(current.id) !== expected.id) return false;
	if (normalizeEmail(current.email) !== expected.email) return false;
	if (
		normalizeEmailVerified(current.emailVerified) !== expected.emailVerified
	) {
		return false;
	}
	const currentUpdatedAtMs = normalizeTimestampMs(current.updatedAt);
	if (Number.isNaN(expected.updatedAtMs) || Number.isNaN(currentUpdatedAtMs)) {
		return false;
	}
	return currentUpdatedAtMs === expected.updatedAtMs;
}

async function readAuthoritativeUser(
	c: GenericEndpointContext,
	userId: string,
	fallbackUser?: User | null | undefined,
): Promise<User | null> {
	const dbUser = await c.context.internalAdapter.findUserById(userId);
	if (dbUser) return dbUser;
	if (!c.context.options.database && fallbackUser) {
		return fallbackUser;
	}
	return null;
}

async function readAuthoritativeSession(
	c: GenericEndpointContext,
	token: string,
	expectedUserId?: string,
) {
	if (await isSessionOutsideStore(token)) {
		return null;
	}
	const source = await c.context.internalAdapter.findSession(token);
	if (!source) return null;
	if (
		expectedUserId !== undefined &&
		String(source.session.userId) !== String(expectedUserId)
	) {
		return null;
	}
	if (!isFutureTimestamp(source.session.expiresAt)) {
		return null;
	}
	return source;
}

async function readRequestSessionToken(
	c: GenericEndpointContext,
): Promise<string | null> {
	const cookieName = c.context.authCookies?.sessionToken?.name;
	if (cookieName && typeof c.getSignedCookie === "function") {
		const signed = await readSignedCookie(c, cookieName).catch(() => null);
		if (signed && typeof signed === "object" && signed.value) {
			return signed.value;
		}
	}
	const contextToken = c.context.session?.session?.token;
	if (typeof contextToken === "string" && contextToken.length > 0) {
		return contextToken;
	}
	return null;
}

/**
 * Captures the initiating session (if any) and target user snapshot at entry
 * to an explicit account-link callback. Always reads directly from the server
 * store rather than cookie cache or request-memoized `c.context.session`.
 */
async function captureLinkPersistenceFence(
	c: GenericEndpointContext,
	link: LinkOAuthAccountOptions["link"],
): Promise<PersistenceFence | null> {
	let initiatingSession: InitiatingSessionState | null = null;
	let fallbackSessionUser: User | null = null;
	if (isStateful(c)) {
		if (link.encryptedSessionToken) {
			const sessionToken = await symmetricDecrypt({
				key: deriveEncryptionKey(
					c.context.secretConfig,
					"oauth-link-session-token",
				),
				data: link.encryptedSessionToken,
			}).catch(() => null);
			if (!sessionToken) return null;
			const source = await readAuthoritativeSession(
				c,
				sessionToken,
				link.userId,
			);
			if (!source) return null;
			fallbackSessionUser = source.user;
			initiatingSession = {
				token: sessionToken,
				userId: String(link.userId),
				userSnapshot: null,
			};
		} else {
			const reqSessionToken = await readRequestSessionToken(c);
			if (reqSessionToken) {
				const source = await readAuthoritativeSession(
					c,
					reqSessionToken,
					link.userId,
				);
				if (!source) return null;
				fallbackSessionUser = source.user;
				initiatingSession = {
					token: reqSessionToken,
					userId: String(link.userId),
					userSnapshot: null,
				};
			}
		}
	}

	const initialUser = await readAuthoritativeUser(
		c,
		link.userId,
		fallbackSessionUser,
	);
	if (!initialUser && c.context.options.database) {
		return null;
	}
	const targetUserSnapshot = initialUser
		? captureUserSnapshot(initialUser)
		: null;
	if (initiatingSession) {
		initiatingSession.userSnapshot = targetUserSnapshot;
	}
	return {
		initiatingSession,
		targetUserSnapshot,
	};
}

/**
 * Captures an active initiating session on an OAuth sign-in / implicit-link
 * request. A session that is already dead or expired at entry (including one
 * read from a stale cookie cache by an earlier hook) is treated as absent so
 * users whose prior session expired or was revoked remotely can still sign in.
 */
async function captureSignInPersistenceFence(
	c: GenericEndpointContext,
): Promise<PersistenceFence> {
	if (!isStateful(c)) {
		return { initiatingSession: null, targetUserSnapshot: null };
	}
	const reqSessionToken = await readRequestSessionToken(c);
	if (!reqSessionToken) {
		return { initiatingSession: null, targetUserSnapshot: null };
	}
	const source = await readAuthoritativeSession(c, reqSessionToken);
	if (!source) {
		return { initiatingSession: null, targetUserSnapshot: null };
	}
	const initiatingUser = await readAuthoritativeUser(
		c,
		source.session.userId,
		source.user,
	);
	if (!initiatingUser && c.context.options.database) {
		return { initiatingSession: null, targetUserSnapshot: null };
	}
	return {
		initiatingSession: {
			token: reqSessionToken,
			userId: String(source.session.userId),
			userSnapshot: initiatingUser ? captureUserSnapshot(initiatingUser) : null,
		},
		targetUserSnapshot: null,
	};
}

async function verifyPersistenceFence(
	c: GenericEndpointContext,
	fence: PersistenceFence,
): Promise<boolean> {
	let verifiedInitiatingUser: User | null = null;
	if (fence.initiatingSession && isStateful(c)) {
		const source = await readAuthoritativeSession(
			c,
			fence.initiatingSession.token,
			fence.initiatingSession.userId,
		);
		if (!source) return false;
		if (fence.initiatingSession.userSnapshot) {
			verifiedInitiatingUser = await readAuthoritativeUser(
				c,
				fence.initiatingSession.userId,
				source.user,
			);
			if (
				!matchesUserSnapshot(
					verifiedInitiatingUser,
					fence.initiatingSession.userSnapshot,
				)
			) {
				return false;
			}
		}
	}
	if (fence.targetUserSnapshot) {
		const currentTargetUser =
			verifiedInitiatingUser &&
			String(verifiedInitiatingUser.id) === fence.targetUserSnapshot.id
				? verifiedInitiatingUser
				: await readAuthoritativeUser(c, fence.targetUserSnapshot.id);
		if (!matchesUserSnapshot(currentTargetUser, fence.targetUserSnapshot)) {
			return false;
		}
	}
	return true;
}

async function runFencedWrite<T>(
	c: GenericEndpointContext,
	fence: PersistenceFence,
	model: "account" | "session",
	fn: () => Promise<T>,
	observeUserId?: string,
): Promise<{
	result: T;
	observedUserUpdate: User | undefined;
}> {
	const verify = async () => {
		if (!(await verifyPersistenceFence(c, fence))) {
			throw { [PERSISTENCE_FENCE_ABORTED]: true };
		}
	};
	await verify();
	const { result, observedUserUpdate } = await runWithWriteFence(
		{ model, verify, observeUserId },
		fn,
	);
	return {
		result,
		observedUserUpdate: observedUserUpdate as User | undefined,
	};
}

async function refreshUserSnapshotAfterOwnWrite(
	c: GenericEndpointContext,
	fence: PersistenceFence,
	userId: string,
	opts: {
		updatedUser?: User | null | undefined;
		trustUpdatedUserIdentity?: boolean | undefined;
		allowedEmails?: (string | null | undefined)[] | undefined;
		allowedEmailVerified?: boolean[] | undefined;
	} = {},
): Promise<boolean> {
	const prior = fence.targetUserSnapshot;
	const current = await readAuthoritativeUser(c, userId, opts.updatedUser);
	if (!current) {
		return !prior && !c.context.options.database;
	}
	if (String(current.id) !== String(userId)) {
		return false;
	}
	if (prior) {
		const allowedEmails = new Set<string | null>([prior.email]);
		for (const email of opts.allowedEmails ?? []) {
			if (email !== undefined) allowedEmails.add(normalizeEmail(email));
		}
		if (opts.trustUpdatedUserIdentity && opts.updatedUser) {
			allowedEmails.add(normalizeEmail(opts.updatedUser.email));
		}
		if (!allowedEmails.has(normalizeEmail(current.email))) {
			return false;
		}

		const allowedVerified = new Set<boolean>([prior.emailVerified]);
		for (const verified of opts.allowedEmailVerified ?? []) {
			allowedVerified.add(verified);
		}
		if (opts.trustUpdatedUserIdentity && opts.updatedUser) {
			allowedVerified.add(
				normalizeEmailVerified(opts.updatedUser.emailVerified),
			);
		}
		if (!allowedVerified.has(normalizeEmailVerified(current.emailVerified))) {
			return false;
		}
	}
	const nextSnapshot = captureUserSnapshot(current);
	fence.targetUserSnapshot = nextSnapshot;
	if (fence.initiatingSession?.userId === nextSnapshot.id) {
		fence.initiatingSession.userSnapshot = nextSnapshot;
	}
	return true;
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
	const fence = await captureLinkPersistenceFence(c, link);
	if (!fence) {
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

	let observedUserUpdate: User | undefined;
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
		try {
			const write = await runFencedWrite(
				c,
				fence,
				"account",
				() =>
					c.context.internalAdapter.updateAccount(
						existingAccount.id,
						updateData,
					),
				link.userId,
			);
			observedUserUpdate = write.observedUserUpdate;
		} catch (e) {
			if (isPersistenceFenceAborted(e)) {
				return linkOAuthAccountFailure(
					OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
				);
			}
			throw e;
		}
	} else {
		const accountPayload = {
			...accountFields,
			userId: link.userId,
			...account,
			accessToken: await setTokenUtil(account.accessToken, c.context),
			refreshToken: await setTokenUtil(account.refreshToken, c.context),
			idToken: await setTokenUtil(account.idToken, c.context),
			scope: scopes?.join(",") ?? account.scope,
		};
		let newAccount: Account | null;
		try {
			const write = await runFencedWrite(
				c,
				fence,
				"account",
				() => c.context.internalAdapter.createAccount(accountPayload),
				link.userId,
			);
			newAccount = write.result;
			observedUserUpdate = write.observedUserUpdate;
		} catch (e) {
			if (isPersistenceFenceAborted(e)) {
				return linkOAuthAccountFailure(
					OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
				);
			}
			throw e;
		}
		if (!newAccount) {
			return linkOAuthAccountFailure(
				OAUTH_CALLBACK_ERROR_CODES.UNABLE_TO_LINK_ACCOUNT,
			);
		}
	}

	if (
		c.context.options.account?.accountLinking?.updateUserInfoOnLink === true
	) {
		const snapshotOk = observedUserUpdate
			? await refreshUserSnapshotAfterOwnWrite(c, fence, link.userId, {
					updatedUser: observedUserUpdate,
				})
			: true;
		if (snapshotOk && (await verifyPersistenceFence(c, fence))) {
			await applyUpdateUserInfoOnLink(c, link.userId, userInfo);
		}
	}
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
	const fence = await captureSignInPersistenceFence(c);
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
		if (
			fence.initiatingSession?.userSnapshot &&
			fence.initiatingSession.userId === String(dbUser.user.id) &&
			!matchesUserSnapshot(dbUser.user, fence.initiatingSession.userSnapshot)
		) {
			return persistenceFenceFailure();
		}
		fence.targetUserSnapshot = captureUserSnapshot(dbUser.user);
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
			const isImplicitLinkingBlockedByConfig =
				accountLinking?.enabled === false ||
				accountLinking?.disableImplicitLinking === true;
			const isProviderUnverified =
				!isTrustedProvider && !userInfo.emailVerified;
			const isLocalEmailUnverifiedGate =
				requireLocalEmailVerified && !dbUser.user.emailVerified;

			if (
				!opts.selectedUser &&
				(isProviderUnverified ||
					isLocalEmailUnverifiedGate ||
					isImplicitLinkingBlockedByConfig)
			) {
				if (isDevelopment()) {
					if (
						isLocalEmailUnverifiedGate &&
						!isImplicitLinkingBlockedByConfig &&
						!isProviderUnverified
					) {
						c.context.logger.warn(
							`User already exists but the existing account is not verified (emailVerified: false). Implicit linking to ${account.providerId} was blocked to prevent pre-account takeover (GHSA-g38m-r43w-p2q7). To allow linking to unverified local users, set account.accountLinking.requireLocalEmailVerified: false, or verify the local user's email. See https://www.better-auth.com/docs/concepts/users-accounts#forced-linking`,
						);
					} else {
						c.context.logger.warn(
							`User already exist but account isn't linked to ${account.providerId}. To read more about how account linking works in Better Auth see https://www.better-auth.com/docs/concepts/users-accounts#account-linking.`,
						);
					}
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
				const linkPayload = {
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
				};
				const { result: createdAccount, observedUserUpdate } =
					await runFencedWrite(
						c,
						fence,
						"account",
						() => c.context.internalAdapter.linkAccount(linkPayload),
						dbUser.user.id,
					);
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
					pendingAccountCookie = createdAccount;
				}
				// Only refresh `updatedAt` when an in-flow `account.create.after` hook
				// actually updated this user; external concurrent updates remain caught.
				if (
					observedUserUpdate &&
					!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
						updatedUser: observedUserUpdate,
					}))
				) {
					return persistenceFenceFailure();
				}
			} catch (e) {
				if (isPersistenceFenceAborted(e)) {
					return persistenceFenceFailure();
				}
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
				if (!(await verifyPersistenceFence(c, fence))) {
					return persistenceFenceFailure();
				}
				const promotedUser = await c.context.internalAdapter.updateUser(
					dbUser.user.id,
					{
						emailVerified: true,
					},
				);
				if (
					!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
						updatedUser: promotedUser,
						trustUpdatedUserIdentity: true,
						allowedEmailVerified: [true],
					}))
				) {
					return persistenceFenceFailure();
				}
			}

			if (
				!opts.selectedUser &&
				c.context.options.account?.accountLinking?.updateUserInfoOnLink === true
			) {
				if (!(await verifyPersistenceFence(c, fence))) {
					return persistenceFenceFailure();
				}
				const updatedProfileUser = await applyUpdateUserInfoOnLink(
					c,
					dbUser.user.id,
					userInfo,
				);
				if (
					!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
						updatedUser: updatedProfileUser,
						trustUpdatedUserIdentity: true,
					}))
				) {
					return persistenceFenceFailure();
				}
				user = updatedProfileUser ?? user;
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

			if (Object.keys(freshAccount).length > 0) {
				let updatedAccount: Account | null;
				let observedUserUpdate: User | undefined;
				try {
					const write = await runFencedWrite(
						c,
						fence,
						"account",
						() =>
							c.context.internalAdapter.updateAccount(
								linkedAccount.id,
								freshAccount,
							),
						dbUser.user.id,
					);
					updatedAccount = write.result;
					observedUserUpdate = write.observedUserUpdate;
				} catch (e) {
					if (isPersistenceFenceAborted(e)) {
						return persistenceFenceFailure();
					}
					throw e;
				}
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
				if (c.context.options.account?.storeAccountCookie) {
					pendingAccountCookie = updatedAccount;
				}
				// Only refresh `updatedAt` when an in-flow `account.update.after` hook
				// actually updated this user; external concurrent updates remain caught.
				if (
					observedUserUpdate &&
					!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
						updatedUser: observedUserUpdate,
					}))
				) {
					return persistenceFenceFailure();
				}
			} else if (c.context.options.account?.storeAccountCookie) {
				pendingAccountCookie = {
					...linkedAccount,
					...freshAccount,
				};
			}

			if (
				!opts.selectedUser &&
				userInfo.emailVerified &&
				!dbUser.user.emailVerified &&
				userInfo.email.toLowerCase() === dbUser.user.email
			) {
				if (!(await verifyPersistenceFence(c, fence))) {
					return persistenceFenceFailure();
				}
				const promotedUser = await c.context.internalAdapter.updateUser(
					dbUser.user.id,
					{
						emailVerified: true,
					},
				);
				if (
					!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
						updatedUser: promotedUser,
						trustUpdatedUserIdentity: true,
						allowedEmailVerified: [true],
					}))
				) {
					return persistenceFenceFailure();
				}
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
			if (!(await verifyPersistenceFence(c, fence))) {
				return persistenceFenceFailure();
			}
			const nextEmail = userInfo.email.toLowerCase();
			const nextEmailVerified =
				nextEmail === dbUser.user.email
					? dbUser.user.emailVerified || userInfo.emailVerified
					: userInfo.emailVerified;
			// update user info from the provider if overrideUserInfo is true
			const updatedUser = await c.context.internalAdapter.updateUser(
				dbUser.user.id,
				{
					name,
					image,
					...additionalUserFields,
					email: nextEmail,
					emailVerified: nextEmailVerified,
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
			if (
				!(await refreshUserSnapshotAfterOwnWrite(c, fence, dbUser.user.id, {
					updatedUser,
					trustUpdatedUserIdentity: true,
					allowedEmails: [nextEmail],
					allowedEmailVerified: [nextEmailVerified],
				}))
			) {
				return persistenceFenceFailure();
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
			if (!(await verifyPersistenceFence(c, fence))) {
				return persistenceFenceFailure();
			}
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
				let createdAccount: Account | null;
				try {
					if (fence.initiatingSession) {
						const write = await runFencedWrite(c, fence, "account", () =>
							c.context.internalAdapter.createAccount({
								...accountData,
								userId: createdUser.id,
							}),
						);
						createdAccount = write.result;
					} else {
						createdAccount = await c.context.internalAdapter.createAccount({
							...accountData,
							userId: createdUser.id,
						});
					}
				} catch (e) {
					if (isPersistenceFenceAborted(e)) {
						await cleanupRecordWithoutTransaction(
							c.context.adapter,
							"user",
							createdUser.id,
						);
					}
					throw e;
				}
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
			// Re-read after `runWithTransaction` so post-commit `user.create.after`
			// and `account.create.after` hooks (e.g. billing customer setup) are
			// reflected in the snapshot before `dispatchVerificationEmail` and
			// `createSession`.
			const committedUser = await readAuthoritativeUser(
				c,
				createdUser.id,
				createdUser,
			);
			if (!committedUser && c.context.options.database) {
				return persistenceFenceFailure();
			}
			fence.targetUserSnapshot = committedUser
				? captureUserSnapshot(committedUser)
				: null;
			if (c.context.options.account?.storeAccountCookie) {
				pendingAccountCookie = createdAccount;
			}
		} catch (e) {
			if (isPersistenceFenceAborted(e)) {
				return persistenceFenceFailure();
			}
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

	let session: Awaited<
		ReturnType<typeof c.context.internalAdapter.createSession>
	>;
	try {
		const write = await runFencedWrite(c, fence, "session", () =>
			c.context.internalAdapter.createSession(
				user.id,
				undefined,
				undefined,
				undefined,
				{ deferSecondaryStorageWrites: opts.deferNonDatabaseWrites === true },
			),
		);
		session = write.result;
	} catch (e) {
		if (isPersistenceFenceAborted(e)) {
			return persistenceFenceFailure();
		}
		throw e;
	}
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

	if (pendingAccountCookie && !opts.deferNonDatabaseWrites) {
		await setAccountCookie(c, pendingAccountCookie);
		pendingAccountCookie = null;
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
