import type {
	AuthContext,
	BetterAuthOptions,
	GenericEndpointContext,
	InternalAdapter,
	UserProvisioningSource,
	ValidateUserInfoSource,
} from "@better-auth/core";
import {
	getCurrentAdapter,
	getCurrentAuthEndpointContext,
	queueAfterTransactionHook,
	runWithTransaction,
	tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import type { InternalLogger } from "@better-auth/core/env";
import { isWorkerd } from "@better-auth/core/env";
import {
	APIError,
	BASE_ERROR_CODES,
	BetterAuthError,
} from "@better-auth/core/error";
import { generateId } from "@better-auth/core/utils/id";
import { getIP } from "@better-auth/core/utils/ip";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { createHash } from "@better-auth/utils/hash";
import type { Account, Session, User, Verification } from "../types";
import { getDate } from "../utils/date";
import {
	assertValidUserInfo,
	assertValidUserInfoSource,
} from "../utils/validate-user-info";
import {
	getSessionDefaultFields,
	parseSessionOutput,
	parseUserOutput,
} from "./schema";
import {
	getStorageOption,
	processIdentifier,
} from "./verification-token-storage";
import type { DatabaseHooksEntry } from "./with-hooks";
import { getWithHooks } from "./with-hooks";

function getTTLSeconds(expiresAt: Date | number, now = Date.now()): number {
	const expiresMs =
		typeof expiresAt === "number" ? expiresAt : expiresAt.getTime();
	return Math.max(Math.floor((expiresMs - now) / 1000), 0);
}

type ActiveSessionReference = {
	readonly token: string;
	readonly expiresAt: number;
};

const VERIFICATION_CLEANUP_INTERVAL_MS = 60_000;
const RESERVATION_CLEANUP_INTERVAL_MS = 60_000;

export const createInternalAdapter = (
	adapter: DBAdapter<BetterAuthOptions>,
	ctx: {
		options: Omit<BetterAuthOptions, "logger">;
		logger: InternalLogger;
		hooks: DatabaseHooksEntry[];
		generateId: AuthContext["generateId"];
	},
): InternalAdapter => {
	const logger = ctx.logger;
	const options = ctx.options;
	const secondaryStorage = options.secondaryStorage;
	const verificationConsumeLocks = new Map<string, Promise<void>>();
	let nextVerificationCleanupAt = 0;
	let nextReservationCleanupAt = 0;
	const sessionExpiration = options.session?.expiresIn || 60 * 60 * 24 * 7; // 7 days
	// With secondary storage, the database is the authoritative session store
	// only when sessions are written to it and revoked rows are deleted.
	const databaseSessionFallbackEnabled =
		!!secondaryStorage &&
		options.session?.storeSessionInDatabase === true &&
		options.session?.preserveSessionInDatabase !== true;
	const {
		createWithHooks,
		updateWithHooks,
		updateManyWithHooks,
		deleteWithHooks,
		deleteManyWithHooks,
		consumeOneWithHooks,
	} = getWithHooks(adapter, ctx);

	/**
	 * Ends the live session rows matched by `where` without physically deleting
	 * them.
	 *
	 * Used for `secondaryStorage` + `preserveSessionInDatabase`, where the row is
	 * kept for audit. The session-delete hooks still run (so OAuth token
	 * revocation and back-channel logout fire on session end), and the preserved
	 * row's `expiresAt` is set to now so every liveness check that keys off the
	 * session row (introspection, `/userinfo`) treats it as ended.
	 *
	 * Matching is restricted to still-live rows. The preserved row outlives the
	 * session, so without this a later delete call (a repeated `deleteSession`,
	 * or `deleteUserSessions` sweeping a user's accumulated preserved rows) would
	 * re-match it and re-fire the hooks, re-dispatching back-channel logout.
	 */
	const endPreservedSessions = (
		where: Where[],
		afterEnd?: () => Promise<void>,
	) => {
		const liveSessions: Where[] = [
			...where,
			{ field: "expiresAt", value: new Date(), operator: "gt" },
		];
		return deleteManyWithHooks(liveSessions, "session", {
			fn: async () => {
				await (await getCurrentAdapter(adapter)).updateMany({
					model: "session",
					where: liveSessions,
					update: { expiresAt: new Date() },
				});
				await afterEnd?.();
			},
			executeMainFn: false,
		});
	};

	async function refreshUserSessions(user: User) {
		if (!secondaryStorage) return;

		const listRaw = await secondaryStorage.get(`active-sessions-${user.id}`);
		if (!listRaw) return;

		const now = Date.now();
		const list =
			safeJSONParse<{ token: string; expiresAt: number }[]>(listRaw) || [];
		const validSessions = list.filter((s) => s.expiresAt > now);

		await Promise.all(
			validSessions.map(async ({ token }) => {
				const cached = await secondaryStorage.get(token);
				if (!cached) return;
				const parsed = safeJSONParse<{ session: Session; user: User }>(cached);
				if (!parsed) return;

				const sessionTTL = getTTLSeconds(parsed.session.expiresAt, now);

				await secondaryStorage.set(
					token,
					JSON.stringify({
						session: parsed.session,
						user,
					}),
					Math.floor(sessionTTL),
				);
			}),
		);
	}

	async function getActiveSessionReferences(userId: string) {
		if (!secondaryStorage) return [];
		const activeSessions = await secondaryStorage.get(
			`active-sessions-${userId}`,
		);
		return activeSessions
			? safeJSONParse<ActiveSessionReference[]>(activeSessions) || []
			: [];
	}

	async function setActiveSessionReferences(
		userId: string,
		sessionReferences: readonly ActiveSessionReference[],
		now: number,
	) {
		if (!secondaryStorage) return;
		const sorted = [...sessionReferences].sort(
			(a, b) => a.expiresAt - b.expiresAt,
		);
		// Secondary storage reads a zero ttl as no expiry, so drop the list instead.
		const ttl = getTTLSeconds(sorted.at(-1)?.expiresAt ?? 0, now);
		if (ttl > 0) {
			await secondaryStorage.set(
				`active-sessions-${userId}`,
				JSON.stringify(sorted),
				ttl,
			);
			return;
		}
		await secondaryStorage.delete(`active-sessions-${userId}`);
	}

	// The session index is a read-modify-write list, so concurrent writers can
	// drop a token from it. Bulk revocation also records a cutoff, and sessions
	// created before it count as revoked even when the index missed them.
	const revokedBeforeKey = (userId: string) =>
		`revoked-sessions-before-${userId}`;
	// The cutoff must outlive every session created before it, including the
	// one-day sessions of `dontRememberMe` and admin impersonation sessions,
	// which can be longer than `session.expiresIn`.
	const revokedBeforeTTL = Math.max(
		sessionExpiration,
		60 * 60 * 24,
		Number(
			options.plugins?.find((plugin) => plugin.id === "admin")?.options
				?.impersonationSessionDuration,
		) || 0,
	);

	async function isRevokedSession(
		session: Pick<Session, "userId" | "createdAt">,
		revokedBeforeByUser?: Map<string, number>,
	) {
		if (!secondaryStorage) return false;
		const revokedBefore =
			revokedBeforeByUser?.get(session.userId) ??
			Number(await secondaryStorage.get(revokedBeforeKey(session.userId)));
		revokedBeforeByUser?.set(session.userId, revokedBefore);
		return new Date(session.createdAt).getTime() < revokedBefore;
	}

	async function deleteCachedUserSessions(
		userId: string,
		sessionReferences: readonly ActiveSessionReference[],
		revokedAt: number,
	) {
		if (!secondaryStorage) return;

		const previousRevokedBefore = Number(
			await secondaryStorage.get(revokedBeforeKey(userId)),
		);
		await secondaryStorage.set(
			revokedBeforeKey(userId),
			String(Math.max(revokedAt, previousRevokedBefore || 0)),
			revokedBeforeTTL,
		);

		const deletedTokens = new Set(
			sessionReferences.map((session) => session.token),
		);
		for (const token of deletedTokens) {
			await secondaryStorage.delete(token);
		}

		const currentSessionReferences = await getActiveSessionReferences(userId);
		const now = Date.now();
		const remainingSessionReferences = currentSessionReferences.filter(
			(session) => session.expiresAt > now && !deletedTokens.has(session.token),
		);
		await setActiveSessionReferences(userId, remainingSessionReferences, now);
	}

	async function queueCachedUserSessionDeletion(
		userId: string,
		sessionReferences?: readonly ActiveSessionReference[],
	) {
		if (!secondaryStorage) return;

		// Callers may capture the revocation set before destructive work because a
		// replacement session created by a later hook must remain active.
		const references =
			sessionReferences ?? (await getActiveSessionReferences(userId));
		const revokedAt = Date.now();
		await queueAfterTransactionHook(
			() => deleteCachedUserSessions(userId, references, revokedAt),
			{
				// Queued with onError so it runs after another hook fails, then rethrown.
				onError(error) {
					throw error;
				},
			},
		);
	}

	async function findUser(userId: string) {
		const currentAdapter = await getCurrentAdapter(adapter);
		return currentAdapter.findOne<User>({
			model: "user",
			where: [
				{
					field: "id",
					value: userId,
				},
			],
		});
	}

	async function revokeCachedUserSessions(
		userId: string,
		sessionReferences: readonly ActiveSessionReference[],
	) {
		const currentSessionReferences = await getActiveSessionReferences(userId);
		await queueCachedUserSessionDeletion(userId, [
			...sessionReferences,
			...currentSessionReferences,
		]);
	}

	// Revoke before the delete.after hooks, which can throw.
	async function deleteSessionRows(
		userId: string,
		onRowsDeleted: () => Promise<void>,
	) {
		await deleteManyWithHooks([{ field: "userId", value: userId }], "session", {
			fn: async (where) => {
				const currentAdapter = await getCurrentAdapter(adapter);
				const deleted = await currentAdapter.deleteMany({
					model: "session",
					where,
				});
				await onRowsDeleted();
				return deleted;
			},
			executeMainFn: false,
		});
	}

	async function withVerificationConsumeLock<T>(
		key: string,
		fn: () => Promise<T>,
	): Promise<T> {
		// Workers never settle I/O of a request that has ended, so a lock held
		// by that request would never be released. Callers race at the database
		// instead, so a `delete.before` hook can run for one that loses.
		if (isWorkerd()) return fn();
		const previous = verificationConsumeLocks.get(key) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const next = previous.catch(() => {}).then(() => current);
		verificationConsumeLocks.set(key, next);
		await previous.catch(() => {});
		try {
			return await fn();
		} finally {
			release();
			if (verificationConsumeLocks.get(key) === next) {
				verificationConsumeLocks.delete(key);
			}
		}
	}

	// Best-effort maintenance: a failed sweep must not fail the request it rides on.
	// Deferred past the caller's transaction so its rows' after-delete hooks run
	// here, inside the catch, not after the caller's commit. Readers either
	// check `expiresAt` or, like revocation markers, treat any row they find as
	// revoked, which fails closed. So the sweep only bounds table growth.
	async function deleteExpiredVerifications(found?: Verification | null) {
		if (options.verification?.disableCleanup) return;
		const now = Date.now();
		let where: Where[];
		if (now >= nextVerificationCleanupAt) {
			nextVerificationCleanupAt = now + VERIFICATION_CLEANUP_INTERVAL_MS;
			where = [{ field: "expiresAt", value: new Date(now), operator: "lt" }];
		} else if (found && new Date(found.expiresAt).getTime() < now) {
			// Not every reader checks `expiresAt`, so a lookup that finds an
			// expired row deletes every expired row of that identifier. The
			// delete runs after the caller's transaction commits, so only a
			// lookup inside that transaction can still see the row. The
			// throttled sweep only bounds table growth.
			where = [
				{ field: "identifier", value: found.identifier },
				{ field: "expiresAt", value: new Date(now), operator: "lt" },
			];
		} else {
			return;
		}
		await queueAfterTransactionHook(async () => {
			try {
				await deleteManyWithHooks(where, "verification", undefined);
			} catch (error) {
				logger.error("Failed to delete expired verification values", error);
			}
		});
	}

	const reservationStorage =
		secondaryStorage && !options.verification?.storeInDatabase
			? secondaryStorage
			: undefined;

	// A fixed-width digest fits every dialect's indexed string column, and hex
	// stays distinct under the case-insensitive collations MySQL and SQL Server
	// use by default.
	async function hashReservationKey(key: string): Promise<string> {
		return createHash("SHA-256", "hex").digest(key);
	}

	// Best-effort maintenance, like `deleteExpiredVerifications`. An expired row
	// never blocks a new reservation, so the sweep only bounds table growth.
	async function deleteExpiredReservations() {
		const now = Date.now();
		if (now < nextReservationCleanupAt) return;
		nextReservationCleanupAt = now + RESERVATION_CLEANUP_INTERVAL_MS;
		await queueAfterTransactionHook(async () => {
			try {
				await adapter.deleteMany({
					model: "reservation",
					where: [{ field: "expiresAt", operator: "lt", value: new Date(now) }],
				});
			} catch (error) {
				logger.error("Failed to delete expired reservations", error);
			}
		});
	}

	return {
		createOAuthUser: async (
			user: Omit<User, "id" | "createdAt" | "updatedAt">,
			account: Omit<Account, "userId" | "id" | "createdAt" | "updatedAt"> &
				Partial<Account>,
		) => {
			return runWithTransaction(adapter, async () => {
				const createdUser = await createWithHooks(
					{
						// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
						createdAt: new Date(),
						updatedAt: new Date(),
						...user,
						email: user.email?.toLowerCase(),
					},
					"user",
					undefined,
				);
				if (!createdUser) {
					throw new APIError("BAD_REQUEST", {
						message: "Failed to create user",
					});
				}
				const createdAccount = await createWithHooks(
					{
						...account,
						userId: createdUser.id,
						// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
						createdAt: new Date(),
						updatedAt: new Date(),
					},
					"account",
					undefined,
				);
				return {
					user: createdUser,
					account: createdAccount,
				};
			});
		},
		createUser: async <T>(
			user: Omit<User, "id" | "createdAt" | "updatedAt" | "emailVerified"> &
				Partial<User> &
				Record<string, any>,
			source: UserProvisioningSource,
		) => {
			const data = {
				// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
				createdAt: new Date(),
				updatedAt: new Date(),
				...user,
				email: user.email?.toLowerCase(),
			};

			if (options.user?.validateUserInfo) {
				const validationSource: ValidateUserInfoSource = {
					...source,
					action: "create-user",
				};
				assertValidUserInfoSource(validationSource);
				let endpointContext: GenericEndpointContext;
				try {
					endpointContext =
						getCurrentAuthEndpointContext() as GenericEndpointContext;
				} catch (error) {
					logger.error(
						"Unable to run validateUserInfo: missing endpoint context",
						error,
					);
					throw new APIError("FORBIDDEN", {
						code: "validation_context_missing",
						message: "User validation requires an endpoint context",
					});
				}
				await assertValidUserInfo(endpointContext, {
					user: data,
					source: validationSource,
				});
			}

			const createdUser = await createWithHooks(data, "user", undefined);

			return createdUser as T & User;
		},
		createAccount: async <T extends Record<string, any>>(
			account: Omit<Account, "id" | "createdAt" | "updatedAt"> &
				Partial<Account> &
				T,
		) => {
			const createdAccount = await createWithHooks(
				{
					// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
					createdAt: new Date(),
					updatedAt: new Date(),
					...account,
				},
				"account",
				undefined,
			);
			return createdAccount as T & Account;
		},
		listSessions: async (
			userId: string,
			options?: { onlyActiveSessions?: boolean | undefined } | undefined,
		) => {
			if (databaseSessionFallbackEnabled) {
				// The database holds every session, including ones whose cached copy
				// failed to write, so list from it. Expired rows are skipped, as the
				// cached list does.
				const sessions = await (
					await getCurrentAdapter(adapter)
				).findMany<Session>({
					model: "session",
					where: [
						{ field: "userId", value: userId },
						{ field: "expiresAt", value: new Date(), operator: "gt" },
					],
				});
				return sessions.map((session) =>
					parseSessionOutput(ctx.options, session),
				);
			}
			if (secondaryStorage) {
				const currentList = await secondaryStorage.get(
					`active-sessions-${userId}`,
				);
				if (!currentList) return [];

				const list: { token: string; expiresAt: number }[] =
					safeJSONParse(currentList) || [];
				const now = Date.now();

				const seenTokens = new Set<string>();
				const sessions: Session[] = [];
				const revokedBeforeByUser = new Map<string, number>();

				for (const { token, expiresAt } of list) {
					if (expiresAt <= now || seenTokens.has(token)) continue;
					seenTokens.add(token);

					const data = await secondaryStorage.get(token);
					if (!data) continue;

					try {
						const parsed = (
							typeof data === "string" ? JSON.parse(data) : data
						) as {
							session: Session;
							user: User;
						};
						if (
							!parsed?.session ||
							(await isRevokedSession(parsed.session, revokedBeforeByUser))
						)
							continue;

						sessions.push(
							parseSessionOutput(ctx.options, {
								...parsed.session,
								expiresAt: new Date(parsed.session.expiresAt),
							}),
						);
					} catch {
						continue;
					}
				}
				return sessions;
			}

			const sessions = await (
				await getCurrentAdapter(adapter)
			).findMany<Session>({
				model: "session",
				where: [
					{
						field: "userId",
						value: userId,
					},
					...(options?.onlyActiveSessions
						? [
								{
									field: "expiresAt",
									value: new Date(),
									operator: "gt",
								} satisfies Where,
							]
						: []),
				],
			});
			return sessions;
		},
		listUsers: async (
			limit?: number | undefined,
			offset?: number | undefined,
			sortBy?:
				| {
						field: string;
						direction: "asc" | "desc";
				  }
				| undefined,
			where?: Where[] | undefined,
		) => {
			const users = await (await getCurrentAdapter(adapter)).findMany<User>({
				model: "user",
				limit,
				offset,
				sortBy,
				where,
			});
			return users;
		},
		countTotalUsers: async (where?: Where[] | undefined) => {
			const total = await (await getCurrentAdapter(adapter)).count({
				model: "user",
				where,
			});
			if (typeof total === "string") {
				return parseInt(total);
			}
			return total;
		},
		deleteUser: async (userId: string) => {
			const sessionReferences = await getActiveSessionReferences(userId);
			const revokeCachedSessions = () =>
				revokeCachedUserSessions(userId, sessionReferences);
			// One transaction, so a failed delete keeps the sessions and accounts.
			await runWithTransaction(adapter, async () => {
				// Revoke before the delete.after hooks, which can throw.
				await deleteWithHooks([{ field: "id", value: userId }], "user", {
					fn: async (where) => {
						if (!secondaryStorage || options.session?.storeSessionInDatabase) {
							await deleteSessionRows(userId, revokeCachedSessions);
						}
						await deleteManyWithHooks(
							[
								{
									field: "userId",
									value: userId,
								},
							],
							"account",
							undefined,
						);
						const currentAdapter = await getCurrentAdapter(adapter);
						await currentAdapter.deleteMany({
							model: "user",
							where,
						});
						// A row-level policy or trigger can skip the delete without an error.
						if (await findUser(userId)) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.FAILED_TO_DELETE_USER,
							);
						}
						await revokeCachedSessions();
					},
					executeMainFn: false,
				});
			});
		},
		createSession: async (
			userId: string,
			dontRememberMe?: boolean | undefined,
			override?: (Partial<Session> & Record<string, any>) | undefined,
			overrideAll?: boolean | undefined,
			storageOptions?:
				| { deferSecondaryStorageWrites?: boolean | undefined }
				| undefined,
		) => {
			const headers: Headers | undefined = await (async () => {
				const ctx = tryGetCurrentAuthEndpointContext();
				return ctx?.headers || ctx?.request?.headers;
			})();
			const storeInDb = options.session?.storeSessionInDatabase;
			// Deferring is only safe when the database can serve the session. When
			// secondary storage is the session store, its write is the session
			// itself and must fail inside the caller's transaction.
			const deferMirror =
				storageOptions?.deferSecondaryStorageWrites === true &&
				databaseSessionFallbackEnabled;
			const {
				// always ignore override id - new sessions must have new ids
				id: _,
				...rest
			} = override || {};

			// When secondary storage is the only store, the database adapter
			// won't run, so we need to generate an id ourselves.
			let sessionId: string | undefined;
			if (secondaryStorage && !storeInDb) {
				const generatedId = ctx.generateId({ model: "session" });
				sessionId = generatedId !== false ? generatedId : generateId();
			}

			// we're parsing default values for session additional fields
			const defaultAdditionalFields = getSessionDefaultFields(options);
			const data = {
				...(sessionId ? { id: sessionId } : {}),
				ipAddress: headers ? getIP(headers, options) || "" : "",
				userAgent: headers?.get("user-agent") || "",
				...rest,
				/**
				 * If the user doesn't want to be remembered
				 * set the session to expire in 1 day.
				 * The cookie will be set to expire at the end of the session
				 */
				expiresAt: dontRememberMe
					? getDate(60 * 60 * 24, "sec") // 1 day
					: getDate(sessionExpiration, "sec"),
				userId,
				token: generateId(32),
				// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
				createdAt: rest.createdAt ?? new Date(),
				updatedAt: new Date(),
				...defaultAdditionalFields,
				...(overrideAll ? rest : {}),
			} satisfies Partial<Session>;
			const mirrorSessionToSecondaryStorage = async (sessionData: Session) => {
				if (!secondaryStorage) return sessionData;
				const currentList = await secondaryStorage.get(
					`active-sessions-${userId}`,
				);

				let list: { token: string; expiresAt: number }[] = [];
				const now = Date.now();
				if (currentList) {
					list = safeJSONParse(currentList) || [];
					list = list.filter(
						(session) =>
							session.expiresAt > now && session.token !== data.token,
					);
				}

				await setActiveSessionReferences(
					userId,
					[...list, { token: data.token, expiresAt: data.expiresAt.getTime() }],
					now,
				);

				const user = await (await getCurrentAdapter(adapter)).findOne<User>({
					model: "user",
					where: [{ field: "id", value: userId }],
				});
				const sessionTTL = getTTLSeconds(data.expiresAt, now);
				if (sessionTTL > 0) {
					await secondaryStorage.set(
						data.token,
						// Keep the millisecond creation time: a database column without
						// fractional seconds rounds it, and revocation cutoffs compare it.
						JSON.stringify({
							session: { ...sessionData, createdAt: data.createdAt },
							user,
						}),
						sessionTTL,
					);
				}
				return sessionData;
			};
			const res = await createWithHooks(
				data,
				"session",
				secondaryStorage
					? {
							fn: async (sessionData) => {
								if (!deferMirror) {
									return mirrorSessionToSecondaryStorage(
										sessionData as Session,
									);
								}
								// Queued here, before createWithHooks queues the session's
								// after hooks, so a hook that revokes the session runs after
								// the cached copy exists and removes it.
								await queueAfterTransactionHook(
									async () => {
										await mirrorSessionToSecondaryStorage(
											sessionData as Session,
										);
									},
									{
										onError(error: unknown) {
											logger.error(
												"Failed to mirror committed session to secondary storage",
												error,
											);
										},
									},
								);
								return sessionData;
							},
							executeMainFn: storeInDb,
						}
					: undefined,
			);
			return res as Session;
		},
		findSession: async (
			token: string,
		): Promise<{
			session: Session & Record<string, any>;
			user: User & Record<string, any>;
		} | null> => {
			if (secondaryStorage) {
				const sessionStringified = await secondaryStorage.get(token);
				// When preserveSessionInDatabase is enabled, revoked sessions
				// remain in the database for audit purposes. Skip the database
				// fallback to prevent those revoked sessions from being restored.
				if (
					!sessionStringified &&
					(!options.session?.storeSessionInDatabase ||
						ctx.options.session?.preserveSessionInDatabase)
				) {
					return null;
				}
				if (sessionStringified) {
					const s = safeJSONParse<{
						session: Session;
						user: User | null;
					}>(sessionStringified);
					if (!s || (await isRevokedSession(s.session))) return null;
					const user = s.user ?? (await findUser(s.session.userId));
					if (!user) return null;
					const parsedSession = parseSessionOutput(ctx.options, {
						...s.session,
						expiresAt: new Date(s.session.expiresAt),
						createdAt: new Date(s.session.createdAt),
						updatedAt: new Date(s.session.updatedAt),
					});
					const parsedUser = parseUserOutput(ctx.options, {
						...user,
						createdAt: new Date(user.createdAt),
						updatedAt: new Date(user.updatedAt),
					});
					return {
						session: parsedSession,
						user: parsedUser,
					};
				}
			}

			const currentAdapter = await getCurrentAdapter(adapter);
			const result = await currentAdapter.findOne<
				Session & { user: User | null }
			>({
				model: "session",
				where: [
					{
						value: token,
						field: "token",
					},
				],
				join: {
					user: true,
				},
			});
			if (!result) return null;

			const { user, ...session } = result;
			// Bulk revocation deletes database rows, so a row read here outlived
			// it. Its `createdAt` may be rounded, so the cutoff is not compared.
			if (!user) return null;
			const parsedSession = parseSessionOutput(ctx.options, session);
			const parsedUser = parseUserOutput(ctx.options, user);
			return {
				session: parsedSession,
				user: parsedUser,
			};
		},
		findSessions: async (
			sessionTokens: string[],
			options?:
				| {
						onlyActiveSessions?: boolean | undefined;
				  }
				| undefined,
		) => {
			const uniqueTokens = [...new Set(sessionTokens)];
			const sessionsByToken = new Map<
				string,
				{ session: Session; user: User }
			>();
			const missingTokens: string[] = [];
			const cachedSessions: {
				token: string;
				session: Session;
				user: User | null;
			}[] = [];
			const revokedBeforeByUser = new Map<string, number>();
			if (secondaryStorage) {
				for (const sessionToken of uniqueTokens) {
					const sessionStringified = await secondaryStorage.get(sessionToken);
					if (sessionStringified) {
						try {
							const s = (
								typeof sessionStringified === "string"
									? JSON.parse(sessionStringified)
									: sessionStringified
							) as {
								session: Session;
								user: User | null;
							};
							if (
								!s ||
								(await isRevokedSession(s.session, revokedBeforeByUser))
							)
								continue;
							const expiresAt = new Date(s.session.expiresAt);
							if (options?.onlyActiveSessions && expiresAt <= new Date()) {
								continue;
							}
							cachedSessions.push({
								token: sessionToken,
								session: { ...s.session, expiresAt },
								user: s.user,
							});
						} catch {
							// Skip invalid/corrupt session data
							continue;
						}
					} else {
						missingTokens.push(sessionToken);
					}
				}
			}
			// Outside the try, so a failed user read is not dropped as corrupt data.
			for (const cached of cachedSessions) {
				const user = cached.user ?? (await findUser(cached.session.userId));
				if (!user) continue;
				sessionsByToken.set(cached.token, {
					session: cached.session,
					user: {
						...user,
						createdAt: new Date(user.createdAt),
						updatedAt: new Date(user.updatedAt),
					},
				});
			}

			const databaseTokens = secondaryStorage ? missingTokens : uniqueTokens;
			if (
				databaseTokens.length > 0 &&
				(!secondaryStorage || databaseSessionFallbackEnabled)
			) {
				const databaseSessions = await (
					await getCurrentAdapter(adapter)
				).findMany<Session & { user: User | null }>({
					model: "session",
					limit: databaseTokens.length,
					where: [
						{
							field: "token",
							value: databaseTokens,
							operator: "in",
						},
						...(options?.onlyActiveSessions
							? [
									{
										field: "expiresAt",
										value: new Date(),
										operator: "gt",
									} satisfies Where,
								]
							: []),
					],
					join: {
						user: true,
					},
				});

				for (const { user, ...session } of databaseSessions) {
					if (user) {
						sessionsByToken.set(session.token, { session, user });
					}
				}
			}
			return uniqueTokens.flatMap((token) => {
				const session = sessionsByToken.get(token);
				return session ? [session] : [];
			});
		},
		updateSession: async (
			sessionToken: string,
			session: Partial<Session> & Record<string, any>,
		) => {
			const updatedSession = await updateWithHooks<Session>(
				session,
				[{ field: "token", value: sessionToken }],
				"session",
				secondaryStorage
					? {
							async fn(data) {
								const currentSession = await secondaryStorage.get(sessionToken);
								if (!currentSession) {
									return null;
								}

								const parsedSession = safeJSONParse<{
									session: Session;
									user: User;
								}>(currentSession);
								if (!parsedSession) return null;

								const mergedSession = {
									...parsedSession.session,
									...data,
									expiresAt: new Date(
										data.expiresAt ?? parsedSession.session.expiresAt,
									),
									createdAt: new Date(parsedSession.session.createdAt),
									updatedAt: new Date(
										data.updatedAt ?? parsedSession.session.updatedAt,
									),
								};

								const updatedSession = parseSessionOutput(
									ctx.options,
									mergedSession,
								);

								const now = Date.now();
								const expiresMs = new Date(updatedSession.expiresAt).getTime();
								const sessionTTL = getTTLSeconds(expiresMs, now);

								if (sessionTTL > 0) {
									await secondaryStorage.set(
										sessionToken,
										JSON.stringify({
											session: updatedSession,
											user: parsedSession.user,
										}),
										sessionTTL,
									);

									const listKey = `active-sessions-${updatedSession.userId}`;
									const listRaw = await secondaryStorage.get(listKey);
									const list: { token: string; expiresAt: number }[] = listRaw
										? safeJSONParse(listRaw) || []
										: [];

									const filtered = list
										.filter(
											(s) => s.token !== sessionToken && s.expiresAt > now,
										)
										.concat([{ token: sessionToken, expiresAt: expiresMs }]);

									await setActiveSessionReferences(
										updatedSession.userId,
										filtered,
										now,
									);
								}

								return updatedSession;
							},
							executeMainFn: options.session?.storeSessionInDatabase,
						}
					: undefined,
			);
			return updatedSession;
		},
		deleteSession: async (token: string) => {
			if (secondaryStorage) {
				// remove the session from the active sessions list
				const data = await secondaryStorage.get(token);
				if (data) {
					const { session } =
						safeJSONParse<{
							session: Session;
							user: User;
						}>(data) ?? {};
					if (!session) {
						logger.error("Session not found in secondary storage");
						return;
					}
					const userId = session.userId;

					const currentList = await secondaryStorage.get(
						`active-sessions-${userId}`,
					);
					if (currentList) {
						const list: { token: string; expiresAt: number }[] =
							safeJSONParse(currentList) || [];
						const now = Date.now();

						const filtered = list.filter(
							(session) => session.expiresAt > now && session.token !== token,
						);
						await setActiveSessionReferences(userId, filtered, now);
					} else {
						logger.error("Active sessions list not found in secondary storage");
					}
				}

				await secondaryStorage.delete(token);

				if (!options.session?.storeSessionInDatabase) {
					return;
				}
				if (ctx.options.session?.preserveSessionInDatabase) {
					await endPreservedSessions([{ field: "token", value: token }]);
					return;
				}
			}

			await deleteWithHooks(
				[{ field: "token", value: token }],
				"session",
				undefined,
			);
		},
		deleteAccounts: async (userId: string) => {
			await deleteManyWithHooks(
				[
					{
						field: "userId",
						value: userId,
					},
				],
				"account",
				undefined,
			);
		},
		/**
		 * Delete an account by its primary key.
		 *
		 * @param id - The account row's primary key, not its accountId.
		 */
		deleteAccount: async (id: string) => {
			await deleteWithHooks(
				[
					{
						field: "id",
						value: id,
					},
				],
				"account",
				undefined,
			);
		},
		deleteUserSessions: async (userId: string) => {
			const sessionReferences = await getActiveSessionReferences(userId);
			if (!secondaryStorage) {
				await deleteManyWithHooks(
					[{ field: "userId", value: userId }],
					"session",
					undefined,
				);
				return;
			}
			if (!options.session?.storeSessionInDatabase) {
				await queueCachedUserSessionDeletion(userId, sessionReferences);
				return;
			}
			// Revoke the cached copies as soon as the rows end, before delete.after
			// hooks are queued, so replacement sessions those hooks create stay
			// active. The session index is read again at that point: a session
			// created while delete.before hooks ran is missing from the first read,
			// and its creation time can equal the cutoff.
			const revokeCachedSessions = () =>
				revokeCachedUserSessions(userId, sessionReferences);
			if (ctx.options.session?.preserveSessionInDatabase) {
				await endPreservedSessions(
					[{ field: "userId", value: userId }],
					revokeCachedSessions,
				);
				return;
			}
			await deleteSessionRows(userId, revokeCachedSessions);
		},
		deleteSessions: async (sessionTokens: string[]) => {
			if (secondaryStorage) {
				await Promise.all(
					sessionTokens.map((token) => secondaryStorage.delete(token)),
				);

				if (!options.session?.storeSessionInDatabase) {
					return;
				}
				if (ctx.options.session?.preserveSessionInDatabase) {
					await endPreservedSessions([
						{ field: "token", value: sessionTokens, operator: "in" },
					]);
					return;
				}
			}
			await deleteManyWithHooks(
				[
					{
						field: "token",
						value: sessionTokens,
						operator: "in",
					},
				],
				"session",
				undefined,
			);
		},
		findAccountOwnerByKey: async ({ providerId, accountId }) => {
			const accountsWithUsers = await (
				await getCurrentAdapter(adapter)
			).findMany<Account & { user: User | null }>({
				model: "account",
				where: [
					{
						field: "providerId",
						value: providerId,
					},
					{
						field: "accountId",
						value: accountId,
					},
				],
				limit: 2,
				join: {
					user: true,
				},
			});
			if (accountsWithUsers.length > 1) {
				throw new BetterAuthError(
					`Multiple accounts match the same accountId for provider ${JSON.stringify(providerId)}. Resolve duplicate account identities before continuing.`,
				);
			}
			const accountWithUser = accountsWithUsers[0];
			if (!accountWithUser) return null;
			const { user, ...account } = accountWithUser;
			return user
				? { kind: "owned" as const, user, account }
				: { kind: "orphaned" as const, account };
		},
		findUserByEmail: async (
			email: string,
			options?: { includeAccounts: boolean } | undefined,
		) => {
			const currentAdapter = await getCurrentAdapter(adapter);
			const result = await currentAdapter.findOne<
				User & { account: Account[] | undefined }
			>({
				model: "user",
				where: [
					{
						value: email.toLowerCase(),
						field: "email",
					},
				],
				join: {
					...(options?.includeAccounts ? { account: true } : {}),
				},
			});
			if (!result) return null;
			// The database's equality may be looser than ours: accent-insensitive
			// collations match look-alike addresses to this row. Only hand back a
			// row whose stored address is the one that was asked for.
			const normalize = (value: string) => value.normalize("NFC").toLowerCase();
			if (normalize(result.email) !== normalize(email)) {
				return null;
			}
			const { account: accounts, ...user } = result;
			return {
				user,
				accounts: accounts ?? [],
			};
		},
		findUserById: async (userId: string) => {
			if (!userId) return null;
			return findUser(userId);
		},
		linkAccount: async (
			account: Omit<Account, "id" | "createdAt" | "updatedAt"> &
				Partial<Account>,
		) => {
			const _account = await createWithHooks(
				{
					// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
					createdAt: new Date(),
					updatedAt: new Date(),
					...account,
				},
				"account",
				undefined,
			);
			return _account;
		},
		updateUser: async (
			userId: string,
			data: Partial<User> & Record<string, any>,
		) => {
			const user = await updateWithHooks<User>(
				{
					...data,
					...(data.email ? { email: data.email.toLowerCase() } : {}),
				},
				[
					{
						field: "id",
						value: userId,
					},
				],
				"user",
				undefined,
			);
			await queueAfterTransactionHook(() => refreshUserSessions(user), {
				onError(error) {
					logger.error(
						"Failed to refresh committed user sessions in secondary storage",
						error,
					);
				},
			});
			return user;
		},
		updateUserByEmail: async (
			email: string,
			data: Partial<User & Record<string, any>>,
		) => {
			const user = await updateWithHooks<User>(
				{
					...data,
					...(data.email ? { email: data.email.toLowerCase() } : {}),
				},
				[
					{
						field: "email",
						value: email.toLowerCase(),
					},
				],
				"user",
				undefined,
			);
			await queueAfterTransactionHook(() => refreshUserSessions(user), {
				onError(error) {
					logger.error(
						"Failed to refresh committed user sessions in secondary storage",
						error,
					);
				},
			});
			return user;
		},
		updatePassword: async (userId: string, password: string) => {
			await updateManyWithHooks(
				{
					password,
				},
				[
					{
						field: "userId",
						value: userId,
					},
					{
						field: "providerId",
						value: "credential",
					},
					{
						field: "accountId",
						value: userId,
					},
				],
				"account",
				undefined,
			);
		},
		findAccounts: async (userId: string) => {
			const accounts = await (
				await getCurrentAdapter(adapter)
			).findMany<Account>({
				model: "account",
				where: [
					{
						field: "userId",
						value: userId,
					},
				],
			});
			return accounts;
		},
		findCredentialAccount: async (userId: string) => {
			return (await getCurrentAdapter(adapter)).findOne<Account>({
				model: "account",
				where: [
					{ field: "userId", value: userId },
					{ field: "providerId", value: "credential" },
					{ field: "accountId", value: userId },
				],
			});
		},
		findAccountByKey: async ({ providerId, accountId }) => {
			const accounts = await (
				await getCurrentAdapter(adapter)
			).findMany<Account>({
				model: "account",
				limit: 2,
				where: [
					{
						field: "providerId",
						value: providerId,
					},
					{
						field: "accountId",
						value: accountId,
					},
				],
			});
			if (accounts.length > 1) {
				throw new BetterAuthError(
					`Multiple accounts match the same accountId for provider ${JSON.stringify(providerId)}. Resolve duplicate account identities before continuing.`,
				);
			}
			return accounts[0] ?? null;
		},
		findAccountByUserId: async (userId: string) => {
			const account = await (
				await getCurrentAdapter(adapter)
			).findMany<Account>({
				model: "account",
				where: [
					{
						field: "userId",
						value: userId,
					},
				],
			});
			return account;
		},
		updateAccount: async (id: string, data: Partial<Account>) => {
			const account = await updateWithHooks<Account>(
				data,
				[{ field: "id", value: id }],
				"account",
				undefined,
			);
			return account;
		},
		createVerificationValue: async (
			data: Omit<Verification, "createdAt" | "id" | "updatedAt"> &
				Partial<Verification>,
		) => {
			const storageOption = getStorageOption(
				data.identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				data.identifier,
				storageOption,
			);

			const verification = await createWithHooks(
				{
					// todo: we should remove auto setting createdAt and updatedAt in the next major release, since the db generators already handle that
					createdAt: new Date(),
					updatedAt: new Date(),
					...data,
					identifier: storedIdentifier,
				},
				"verification",
				secondaryStorage
					? {
							async fn(verificationData) {
								const ttl = getTTLSeconds(verificationData.expiresAt);
								if (ttl > 0) {
									await secondaryStorage.set(
										`verification:${storedIdentifier}`,
										JSON.stringify(verificationData),
										ttl,
									);
								}
								return verificationData;
							},
							executeMainFn: options.verification?.storeInDatabase,
						}
					: undefined,
			);
			return verification as Verification | null;
		},
		findVerificationValue: async (identifier: string) => {
			const storageOption = getStorageOption(
				identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				identifier,
				storageOption,
			);

			if (secondaryStorage) {
				const cached = await secondaryStorage.get(
					`verification:${storedIdentifier}`,
				);
				if (cached) {
					const parsed = safeJSONParse<Verification>(cached);
					if (parsed) {
						return parsed;
					}
				}
				if (storageOption && storageOption !== "plain") {
					const plainCached = await secondaryStorage.get(
						`verification:${identifier}`,
					);
					if (plainCached) {
						const parsed = safeJSONParse<Verification>(plainCached);
						if (parsed) {
							return parsed;
						}
					}
				}
				if (!options.verification?.storeInDatabase) {
					return null;
				}
			}

			const currentAdapter = await getCurrentAdapter(adapter);

			async function findByIdentifier(id: string) {
				return currentAdapter.findMany<Verification>({
					model: "verification",
					where: [{ field: "identifier", value: id }],
					sortBy: { field: "createdAt", direction: "desc" },
					limit: 1,
				});
			}

			let verification = await findByIdentifier(storedIdentifier);

			if (!verification.length && storageOption && storageOption !== "plain") {
				verification = await findByIdentifier(identifier);
			}

			const found = (verification[0] as Verification | undefined) ?? null;
			await deleteExpiredVerifications(found);

			return found;
		},
		deleteVerificationByIdentifier: async (identifier: string) => {
			const storageOption = getStorageOption(
				identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				identifier,
				storageOption,
			);

			if (secondaryStorage) {
				await secondaryStorage.delete(`verification:${storedIdentifier}`);
			}

			if (!secondaryStorage || options.verification?.storeInDatabase) {
				await deleteWithHooks(
					[{ field: "identifier", value: storedIdentifier }],
					"verification",
					undefined,
				);
			}
		},
		/**
		 * Atomically consume a single-use verification row by `identifier` and
		 * return it. The first concurrent caller receives the latest row for the
		 * identifier; every other caller racing against it receives `null`.
		 *
		 * Race-safe replacement for the `findVerificationValue` then
		 * `deleteVerificationByIdentifier` pair. Callers MUST gate any state
		 * change (issue session, mint token, change password) on a non-null
		 * return value, because consuming one row invalidates the whole
		 * identifier and stale rows cannot be replayed.
		 *
		 * Rows past their `expiresAt` are treated as already invalid: the row
		 * is still deleted (so it cannot be replayed later) but `null` is
		 * returned. Callers do not need their own `expiresAt` gate.
		 *
		 * The secondary-storage-only path (`storeInDatabase: false`) consumes
		 * through `getAndDelete`, which is required on `SecondaryStorage` so
		 * single-use values are not read and deleted as separate operations.
		 */
		consumeVerificationValue: async (
			identifier: string,
		): Promise<Verification | null> => {
			const storageOption = getStorageOption(
				identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				identifier,
				storageOption,
			);
			const identifiersToTry =
				storageOption && storageOption !== "plain"
					? [storedIdentifier, identifier]
					: [storedIdentifier];

			// After a JSON round-trip `expiresAt` arrives as a string, so coerce
			// it back to a valid `Date` to match what the DB adapter returns.
			const hydrateCachedVerification = (raw: unknown): Verification | null => {
				if (!raw) return null;
				const candidate =
					typeof raw === "string"
						? safeJSONParse<Verification>(raw)
						: typeof raw === "object"
							? (raw as Verification)
							: null;
				if (!candidate) return null;
				const expiresAt = new Date(candidate.expiresAt);
				if (!Number.isFinite(expiresAt.getTime())) return null;
				return { ...candidate, expiresAt };
			};

			let consumed: Verification | null = null;

			if (secondaryStorage && !options.verification?.storeInDatabase) {
				const consumeCacheKey = async (key: string) => {
					return hydrateCachedVerification(
						await secondaryStorage.getAndDelete(key),
					);
				};

				for (const stored of identifiersToTry) {
					const cacheKey = `verification:${stored}`;
					const cached = await consumeCacheKey(cacheKey);
					if (!cached) continue;
					await Promise.all(
						identifiersToTry
							.filter((candidate) => candidate !== stored)
							.map((candidate) =>
								secondaryStorage.delete(`verification:${candidate}`),
							),
					);
					consumed = cached;
					break;
				}
			} else {
				const consumeByIdentifier = async (
					id: string,
				): Promise<Verification | null> =>
					withVerificationConsumeLock(`verification:${id}`, () =>
						runWithTransaction(adapter, async () => {
							const txAdapter = await getCurrentAdapter(adapter);
							const where = [{ field: "identifier", value: id }];
							const rows = await txAdapter.findMany<Verification>({
								model: "verification",
								where,
								sortBy: { field: "createdAt", direction: "desc" },
								limit: 1,
							});
							const latest = rows[0] ?? null;
							if (!latest) return null;

							// FIXME(consume-identifier-atomic): add an adapter primitive that
							// deletes all rows for an identifier and returns the latest row in
							// one operation. Until then, invalidate stale rows first and consume
							// the latest row as the race gate, so no stale row is left to consume
							// when neither a transaction nor the local lock orders the callers.
							return consumeOneWithHooks<Verification>(
								"verification",
								[{ field: "id", value: latest.id }],
								async () => {
									await txAdapter.deleteMany({
										model: "verification",
										where: [
											...where,
											{ field: "id", operator: "ne", value: latest.id },
											// A row created after this read is not stale.
											{
												field: "createdAt",
												operator: "lte",
												value: latest.createdAt,
											},
										],
									});
									return txAdapter.consumeOne<Verification>({
										model: "verification",
										where: [{ field: "id", value: latest.id }],
									});
								},
								latest,
							);
						}),
					);

				for (const stored of identifiersToTry) {
					consumed = await consumeByIdentifier(stored);
					if (consumed) break;
				}

				if (consumed && secondaryStorage) {
					await Promise.all(
						identifiersToTry.map((stored) =>
							secondaryStorage.delete(`verification:${stored}`),
						),
					);
				}
				// Consume-only flows never call findVerificationValue, so sweep here too.
				if (consumed) await deleteExpiredVerifications();
			}

			// Single expiry gate. A row past its `expiresAt` is treated as already
			// invalid, so callers can rely on a non-null return meaning "valid".
			if (!consumed || consumed.expiresAt < new Date()) return null;
			return consumed;
		},
		acquireReservation: async (data: {
			key: string;
			expiresAt: Date;
		}): Promise<boolean> => {
			const key = await hashReservationKey(data.key);
			if (reservationStorage) {
				// `increment` is atomic, so exactly one caller sees the first count.
				const ttl = Math.max(
					1,
					Math.ceil((data.expiresAt.getTime() - Date.now()) / 1000),
				);
				return (
					(await reservationStorage.increment(`reservation:${key}`, ttl)) === 1
				);
			}

			const insert = () =>
				adapter.create({
					model: "reservation",
					data: { key, expiresAt: data.expiresAt },
				});
			// Only a live row is a holder. An expired row that a failed reclaim
			// left behind leads to another attempt, then to the storage error.
			// A failed lookup resolves to null, so the caller sees the insert
			// error that started the check instead of the lookup error.
			const isReserved = () =>
				adapter
					.findOne<{ expiresAt: Date }>({
						model: "reservation",
						where: [{ field: "key", value: key }],
					})
					.then(
						(holder) =>
							!!holder && new Date(holder.expiresAt).getTime() > Date.now(),
						() => null,
					);
			// The unique index on `key` picks the winner. A failed insert means the
			// index rejected it or the statement failed for another reason, such as
			// a MySQL deadlock between concurrent reclaims of one expired row, which
			// aborts one statement per deadlock. Error codes differ across adapters,
			// so a conflict is confirmed by reading the row instead.
			const maxAttempts = 3;
			for (let attempt = 1; ; attempt++) {
				let insertError: unknown;
				try {
					await insert();
					break;
				} catch (error) {
					insertError = error;
				}
				if (attempt === maxAttempts) {
					if (await isReserved()) return false;
					throw insertError;
				}
				// An expired holder gives way. The delete only matches an expired row,
				// so it never removes a live reservation. A deadlocked delete counts
				// as reclaiming nothing.
				const reclaimed = await adapter
					.deleteMany({
						model: "reservation",
						where: [
							{ field: "key", value: key },
							{ field: "expiresAt", operator: "lte", value: new Date() },
						],
					})
					.catch(() => 0);
				// A live holder wins. Otherwise another caller may be mid-reclaim,
				// so try again. A lookup that also fails points to a storage fault
				// rather than a conflict, and retrying would not help.
				if (reclaimed === 0) {
					const reserved = await isReserved();
					if (reserved) return false;
					if (reserved === null) throw insertError;
				}
			}
			await deleteExpiredReservations();
			return true;
		},
		releaseReservation: async (key: string): Promise<void> => {
			const hashedKey = await hashReservationKey(key);
			if (reservationStorage) {
				await reservationStorage.delete(`reservation:${hashedKey}`);
				return;
			}
			await adapter.deleteMany({
				model: "reservation",
				where: [{ field: "key", value: hashedKey }],
			});
		},
		hasReservation: async (key: string): Promise<boolean> => {
			const hashedKey = await hashReservationKey(key);
			if (reservationStorage) {
				return (
					(await reservationStorage.get(`reservation:${hashedKey}`)) != null
				);
			}
			const reservation = await adapter.findOne<{ expiresAt: Date }>({
				model: "reservation",
				where: [{ field: "key", value: hashedKey }],
			});
			return (
				!!reservation && new Date(reservation.expiresAt).getTime() > Date.now()
			);
		},
		updateVerificationByIdentifier: async (
			identifier: string,
			data: Partial<Verification>,
		) => {
			const storageOption = getStorageOption(
				identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				identifier,
				storageOption,
			);

			const cacheKey = `verification:${storedIdentifier}`;
			const writeCache = async (update: Partial<Verification>) => {
				const cached = secondaryStorage
					? await secondaryStorage.get(cacheKey)
					: null;
				const parsed = cached ? safeJSONParse<Verification>(cached) : null;
				if (!secondaryStorage || !parsed) return null;
				const updated = { ...parsed, ...update };
				const expiresAt = updated.expiresAt ?? parsed.expiresAt;
				const ttl = getTTLSeconds(
					expiresAt instanceof Date ? expiresAt : new Date(expiresAt),
				);
				if (ttl > 0) {
					await secondaryStorage.set(cacheKey, JSON.stringify(updated), ttl);
				}
				return updated;
			};

			if (secondaryStorage && !options.verification?.storeInDatabase) {
				return updateWithHooks<Verification>(
					data,
					[{ field: "identifier", value: storedIdentifier }],
					"verification",
					{ fn: writeCache },
				);
			}
			// The database decides whether the update happened, so the cached copy
			// changes only after it does, and before after hooks read it.
			return updateWithHooks<Verification>(
				data,
				[{ field: "identifier", value: storedIdentifier }],
				"verification",
				secondaryStorage
					? {
							executeMainFn: true,
							async onUpdated(updated) {
								await writeCache(updated);
							},
						}
					: undefined,
			);
		},
		refreshUserSessions,
	};
};
