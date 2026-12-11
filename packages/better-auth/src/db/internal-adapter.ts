import type {
	AuthContext,
	BetterAuthOptions,
	GenericEndpointContext,
	InternalAdapter,
	UserProvisioningSource,
	UserWriteOptions,
	ValidateUserInfoSource,
} from "@better-auth/core";
import {
	getCurrentAdapter,
	getCurrentAuthEndpointContext,
	getCurrentDBAdapterAsyncLocalStorage,
	queueAfterTransactionHook,
	runWithTransaction,
	tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import {
	encodeDeterministicIdCandidates,
	findAllPages,
	isUniqueViolation,
	isValueTooLong,
} from "@better-auth/core/db/internal";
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
import { cleanupRecordWithoutTransaction } from "./cleanup";
import { findExactAccountByKey, rowMatchesExactly } from "./exact-match";
import {
	getSessionDefaultFields,
	parseSessionOutput,
	parseUserOutput,
} from "./schema";
import { registerLogoutRevocationHandler } from "./session-logout";
import {
	hydrateVerification,
	verifyVerificationAttempt,
} from "./verification-attempt";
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

function getSessionTTLSeconds(
	expiresAt: Date | number,
	now = Date.now(),
): number {
	const expiresMs =
		typeof expiresAt === "number" ? expiresAt : expiresAt.getTime();
	return Number.isFinite(expiresMs) && expiresMs > now
		? Math.ceil((expiresMs - now) / 1000)
		: 0;
}

type ActiveSessionReference = {
	readonly token: string;
	readonly expiresAt: number;
};

type CachedSession = {
	session: Session;
	user: User | null;
	revocation?: RevocationGeneration | null;
};

type RevocationGeneration = { epoch: string; seq: number };
type StoredRevocationGeneration = RevocationGeneration & { expiresAt: number };

type PendingRevocation = {
	references: ActiveSessionReference[];
	revokedAt: number;
	revision: number;
	generation?: RevocationGeneration;
};

type TrackedSessionToken = {
	pendingUpdates: number;
	userId: string;
	expiresAt: number;
	createdAt: number;
	revocation: RevocationGeneration | null | undefined;
};

const VERIFICATION_CLEANUP_INTERVAL_MS = 60_000;
const REVOCATION_GENERATION_MAX_ATTEMPTS = 10;
const MAX_TRACKED_SESSION_TOKENS = 10_000;

const RESERVED_SESSION_STORAGE_PREFIXES = [
	"active-sessions-",
	"revoked-sessions-before-",
	"revoked-sessions-gen-",
	"revoked-session-",
	"pending-session-",
	"verification:",
	"verification-attempts:",
	"verification-attempts-returned:",
	"totp-used:",
	"dpop-proof:",
	"api-key:",
] as const;

function isReservedSessionStorageKey(token: string): boolean {
	if (!token || token.includes("|")) return true;
	return RESERVED_SESSION_STORAGE_PREFIXES.some((prefix) =>
		token.startsWith(prefix),
	);
}

function isCachedSessionForToken(
	value: unknown,
	expectedToken: string,
): value is CachedSession {
	if (!value || typeof value !== "object") return false;
	const { session } = value as Partial<CachedSession>;
	return (
		session !== null &&
		typeof session === "object" &&
		session.token === expectedToken &&
		typeof session.userId === "string" &&
		(typeof session.expiresAt === "string" ||
			typeof session.expiresAt === "number" ||
			session.expiresAt instanceof Date) &&
		Number.isFinite(new Date(session.expiresAt).getTime())
	);
}

export const createInternalAdapter = (
	adapter: DBAdapter<BetterAuthOptions>,
	ctx: {
		options: Omit<BetterAuthOptions, "logger">;
		logger: InternalLogger;
		hooks: DatabaseHooksEntry[];
		generateId: AuthContext["generateId"];
	},
): InternalAdapter => {
	const findAccountsByUserId = async (userId: string) =>
		findAllPages<Account>(
			await getCurrentAdapter(adapter),
			{
				model: "account",
				where: [{ field: "userId", value: userId }],
			},
			{
				defaultPageSize: ctx.options.advanced?.database?.defaultFindManyLimit,
			},
		);

	const logger = ctx.logger;
	const options = ctx.options;
	const secondaryStorage = options.secondaryStorage;
	const verificationConsumeLocks = new Map<string, Promise<void>>();
	const revocationGenerationLocks = new Map<string, Promise<void>>();
	const pendingRevocations = new WeakMap<
		object,
		Map<string, PendingRevocation>
	>();
	const trackedSessionTokens = new Map<string, TrackedSessionToken>();
	let nextVerificationCleanupAt = 0;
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
	const endPreservedSessions = async (
		where: Where[],
		afterEnd?: () => Promise<void>,
	) => {
		const liveSessions: Where[] = [
			...where,
			{ field: "expiresAt", value: new Date(), operator: "gt" },
		];
		const canRollback =
			Boolean(await getActiveTransaction()) &&
			adapter.options?.adapterConfig.transaction !== false;
		let evicted = false;
		const runAfterEnd = afterEnd
			? async () => {
					if (evicted) return;
					evicted = true;
					await afterEnd();
				}
			: undefined;
		try {
			return await deleteManyWithHooks(liveSessions, "session", {
				fn: async () => {
					await (await getCurrentAdapter(adapter)).updateMany({
						model: "session",
						where: liveSessions,
						update: { expiresAt: new Date() },
					});
				},
				executeMainFn: false,
				onDeleted: runAfterEnd,
			});
		} catch (error) {
			// Outside a rollback-capable transaction, secondary storage is
			// authoritative when database rows are kept for audit. Still evict
			// the cached session even if the audit-row update fails, then
			// rethrow the DB error.
			if (!canRollback && runAfterEnd) {
				await runAfterEnd();
			}
			throw error;
		}
	};

	async function refreshUserSessions({ id: userId }: User) {
		if (!secondaryStorage) return;
		const references = await getActiveSessionReferences(userId);
		if (!references.length) return;
		const user = await findUser(userId);
		if (!user) return;
		const now = Date.now();
		await Promise.all(
			references.map(async ({ token, expiresAt }) => {
				if (expiresAt <= now) return;
				const cached = await getCachedSession(token);
				if (cached) {
					trackSessionToken(
						cached.session.token,
						cached.session.userId,
						cached.session.expiresAt,
						cached.session.createdAt,
						cached.revocation,
					);
					await writeCachedSession({ ...cached, user });
				}
			}),
		);
	}

	function trackSessionToken(
		token: string,
		userId: string,
		expiresAt: Date | number | string,
		createdAt: Date | number | string,
		revocation: RevocationGeneration | null | undefined,
	) {
		if (!secondaryStorage || isReservedSessionStorageKey(token)) return;
		const expiresAtMs =
			typeof expiresAt === "number" ? expiresAt : new Date(expiresAt).getTime();
		const createdAtMs =
			typeof createdAt === "number" ? createdAt : new Date(createdAt).getTime();
		const now = Date.now();
		if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return;
		const tracked = Object.assign(
			trackedSessionTokens.get(token) ?? { pendingUpdates: 0 },
			{
				userId,
				expiresAt: expiresAtMs,
				createdAt: Number.isFinite(createdAtMs) ? createdAtMs : now,
				revocation,
			},
		);
		trackedSessionTokens.delete(token);
		trackedSessionTokens.set(token, tracked);
		if (trackedSessionTokens.size > MAX_TRACKED_SESSION_TOKENS) {
			const oldestKey = trackedSessionTokens.keys().next().value;
			if (oldestKey !== undefined) {
				trackedSessionTokens.delete(oldestKey);
			}
		}
		return tracked;
	}

	function getTrackedSessionToken(token: string) {
		const entry = trackedSessionTokens.get(token);
		if (!entry) return null;
		if (entry.pendingUpdates === 0 && entry.expiresAt <= Date.now()) {
			trackedSessionTokens.delete(token);
			return null;
		}
		return entry;
	}

	async function readCachedSession(key: string, expectedToken = key) {
		const cached = safeJSONParse<unknown>(await secondaryStorage?.get(key));
		return isCachedSessionForToken(cached, expectedToken) ? cached : null;
	}

	async function getCachedSession(token: string) {
		if (isReservedSessionStorageKey(token)) return null;
		return readCachedSession(token);
	}

	async function writeCachedSession(cached: CachedSession, index = false) {
		if (!secondaryStorage) return false;
		const { session } = cached;
		if (isReservedSessionStorageKey(session.token)) return false;
		if (await isRevokedSession(cached)) {
			trackedSessionTokens.delete(session.token);
			return false;
		}
		const now = Date.now();
		const expiresAt = new Date(session.expiresAt).getTime();
		const ttl = getSessionTTLSeconds(expiresAt, now);
		if (!ttl) return false;

		await secondaryStorage.set(session.token, JSON.stringify(cached), ttl);
		if (index) {
			const references = await getActiveSessionReferences(session.userId);
			await setActiveSessionReferences(
				session.userId,
				[
					...references.filter(
						(reference) =>
							reference.expiresAt > now && reference.token !== session.token,
					),
					{ token: session.token, expiresAt },
				],
				now,
			);
		}
		if (await isRevokedSession(cached)) {
			trackedSessionTokens.delete(session.token);
			await secondaryStorage.delete(session.token);
			if (index) {
				await removeActiveSessionReferences(
					session.userId,
					new Set([session.token]),
				);
			}
			return false;
		}
		trackSessionToken(
			session.token,
			session.userId,
			expiresAt,
			session.createdAt,
			cached.revocation,
		);
		return true;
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
		const ttl = getSessionTTLSeconds(sorted.at(-1)?.expiresAt ?? 0, now);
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

	async function removeActiveSessionReferences(
		userId: string,
		removed: ReadonlySet<string>,
	) {
		const references = await getActiveSessionReferences(userId);
		const now = Date.now();
		await setActiveSessionReferences(
			userId,
			references.filter(
				({ token, expiresAt }) => expiresAt > now && !removed.has(token),
			),
			now,
		);
	}

	// The index can omit tokens after concurrent writes. The generation also
	// covers those sessions, and the cutoff covers legacy cache entries.
	const revokedBeforeKey = (userId: string) =>
		`revoked-sessions-before-${userId}`;
	const revocationGenerationKey = (userId: string) =>
		`revoked-sessions-gen-${userId}`;
	const tombstoneKey = (token: string) => `revoked-session-${token}`;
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

	function parseRevocationGeneration(raw: unknown) {
		if (raw == null) return null;
		const generation = safeJSONParse<StoredRevocationGeneration>(raw);
		if (
			typeof generation?.epoch !== "string" ||
			!generation.epoch ||
			!Number.isSafeInteger(generation.seq) ||
			generation.seq < 1 ||
			!Number.isFinite(generation.expiresAt)
		) {
			throw new BetterAuthError(
				"Invalid secondary storage revocation generation",
			);
		}
		return generation;
	}

	async function getRevocationGeneration(userId: string) {
		return parseRevocationGeneration(
			await secondaryStorage?.get(revocationGenerationKey(userId)),
		);
	}

	async function getActiveTransaction() {
		const storage = await getCurrentDBAdapterAsyncLocalStorage().catch(
			() => null,
		);
		const transaction = storage?.getStore();
		return transaction?.isTransactionActive ? transaction : undefined;
	}

	async function getPendingRevocations(create = false) {
		const transaction = await getActiveTransaction();
		if (!transaction) return;
		let pending = pendingRevocations.get(transaction);
		if (create && !pending) {
			pending = new Map();
			pendingRevocations.set(transaction, pending);
		}
		return pending;
	}

	function nextRevocationGeneration(
		current: StoredRevocationGeneration | null,
		ttl: number,
		freshEpoch = false,
	) {
		const now = Date.now();
		const next: StoredRevocationGeneration = {
			epoch: freshEpoch ? generateId() : (current?.epoch ?? generateId()),
			seq: (current?.seq ?? 0) + 1,
			// The lifetime is stored in the value so an advance never shortens it.
			expiresAt: Math.max(current?.expiresAt ?? 0, now + ttl * 1000),
		};
		return {
			generation: { epoch: next.epoch, seq: next.seq },
			value: JSON.stringify(next),
			ttl: getSessionTTLSeconds(next.expiresAt, now),
		};
	}

	async function advanceRevocationGeneration(
		userId: string,
		ttl: number,
	): Promise<RevocationGeneration | undefined> {
		if (!secondaryStorage) return;
		const key = revocationGenerationKey(userId);
		if (secondaryStorage.compareAndSet) {
			for (
				let attempt = 0;
				attempt < REVOCATION_GENERATION_MAX_ATTEMPTS;
				attempt++
			) {
				const raw = await secondaryStorage.get(key);
				// A store whose `get` parses JSON returns an object. Serializing it
				// restores the string core stored, which `compareAndSet` compares.
				const expected =
					raw == null
						? null
						: typeof raw === "string"
							? raw
							: JSON.stringify(raw);
				const next = nextRevocationGeneration(
					parseRevocationGeneration(raw),
					ttl,
				);
				if (
					await secondaryStorage.compareAndSet(
						key,
						expected,
						next.value,
						next.ttl,
					)
				) {
					return next.generation;
				}
			}
			throw new BetterAuthError(
				"Secondary storage revocation generation changed on every attempt",
			);
		}
		// Without compareAndSet, updates are serialized only in this instance.
		// Across instances the read and write are still separate, so mint a fresh
		// epoch on every advance; a delayed write from another instance cannot
		// match an earlier session's epoch and reactivate it.
		return withStorageLock(revocationGenerationLocks, userId, async () => {
			const next = nextRevocationGeneration(
				await getRevocationGeneration(userId),
				ttl,
				true,
			);
			await secondaryStorage.set(key, next.value, next.ttl);
			return next.generation;
		});
	}

	async function isRevokedSessionState(
		token: string,
		userId: string,
		createdAt: Date | number | string,
		revocation: RevocationGeneration | null | undefined,
	) {
		if (!secondaryStorage) return false;
		if (isReservedSessionStorageKey(token)) return true;
		if (await secondaryStorage.get(tombstoneKey(token))) return true;
		if (revocation === undefined) {
			const cutoff = Number(
				await secondaryStorage.get(revokedBeforeKey(userId)),
			);
			return new Date(createdAt).getTime() < cutoff;
		}
		const current = await getRevocationGeneration(userId);
		return (
			current !== null &&
			(revocation?.epoch !== current.epoch || revocation.seq < current.seq)
		);
	}

	async function isRevokedSession({ session, revocation }: CachedSession) {
		return isRevokedSessionState(
			session.token,
			session.userId,
			session.createdAt,
			revocation,
		);
	}

	async function deleteCachedSessions(tokens: string[]) {
		if (!secondaryStorage) return;
		const byUser = new Map<string, Set<string>>();
		for (const token of new Set(tokens)) {
			if (isReservedSessionStorageKey(token)) continue;
			trackedSessionTokens.delete(token);
			const cached = await getCachedSession(token);
			const staged =
				cached || databaseSessionFallbackEnabled
					? null
					: await readCachedSession(`pending-session-${token}`, token);
			const known = cached ?? staged;
			const ttl = known
				? getSessionTTLSeconds(new Date(known.session.expiresAt))
				: 0;
			await secondaryStorage.set(
				tombstoneKey(token),
				"1",
				Math.max(revokedBeforeTTL, ttl),
			);
			if (cached) {
				await secondaryStorage.delete(token);
				const { userId } = cached.session;
				const removed = byUser.get(userId) ?? new Set<string>();
				removed.add(token);
				byUser.set(userId, removed);
			} else if (staged) {
				await secondaryStorage.delete(`pending-session-${token}`);
			}
		}
		for (const [userId, removed] of byUser) {
			await removeActiveSessionReferences(userId, removed);
		}
	}

	async function prepareLogoutRevocationHandler(
		token: string,
	): Promise<boolean> {
		if (!secondaryStorage) return true;
		if (isReservedSessionStorageKey(token)) return false;

		let cached: CachedSession | null;
		try {
			cached = await getCachedSession(token);
			if (
				cached &&
				getSessionTTLSeconds(new Date(cached.session.expiresAt)) > 0 &&
				!(await isRevokedSession(cached))
			) {
				return true;
			}
			const tracked = getTrackedSessionToken(token);
			if (tracked && (!cached || tracked.pendingUpdates > 0)) {
				if (
					await isRevokedSessionState(
						token,
						tracked.userId,
						tracked.createdAt,
						tracked.revocation,
					)
				) {
					trackedSessionTokens.delete(token);
				} else {
					return true;
				}
			}
			if (!cached && !databaseSessionFallbackEnabled) {
				const staged = await readCachedSession(
					`pending-session-${token}`,
					token,
				);
				if (
					staged &&
					getSessionTTLSeconds(new Date(staged.session.expiresAt)) > 0
				) {
					return true;
				}
			}
		} catch (error) {
			if (!options.session?.storeSessionInDatabase) throw error;
			logger.error(
				"Failed to read secondary storage for session revocation",
				error,
			);
			cached = null;
		}

		if (options.session?.storeSessionInDatabase) {
			// A revoked cache entry can still mask a live row after a rollback.
			// Keep it in place until the database can confirm the row has ended.
			const liveRow = await (await getCurrentAdapter(adapter)).findOne<Session>(
				{
					model: "session",
					where: [
						{ field: "token", value: token },
						{ field: "expiresAt", value: new Date(), operator: "gt" },
					],
				},
			);
			if (liveRow) return true;
		}
		if (cached) {
			trackedSessionTokens.delete(token);
			await secondaryStorage.delete(token);
			await removeActiveSessionReferences(
				cached.session.userId,
				new Set([token]),
			);
		}
		return false;
	}

	async function queueCachedSessionDeletion(tokens: string[]) {
		await queueAfterTransactionHook(() => deleteCachedSessions(tokens), {
			onError(error) {
				throw error;
			},
		});
	}

	async function deleteCachedUserSessions(
		userId: string,
		pending: PendingRevocation,
	) {
		if (!secondaryStorage) return;
		const { references, revokedAt } = pending;
		const now = Date.now();
		const ttl = references.reduce(
			(max, { expiresAt }) =>
				Math.max(max, getSessionTTLSeconds(expiresAt, now)),
			revokedBeforeTTL,
		);

		const previousRevokedBefore = Number(
			await secondaryStorage.get(revokedBeforeKey(userId)),
		);
		await secondaryStorage.set(
			revokedBeforeKey(userId),
			String(Math.max(revokedAt, previousRevokedBefore || 0)),
			ttl,
		);
		pending.generation = await advanceRevocationGeneration(userId, ttl + 300);

		const deletedTokens = new Set(
			references
				.map((session) => session.token)
				.filter((token) => !isReservedSessionStorageKey(token)),
		);
		for (const token of deletedTokens) {
			trackedSessionTokens.delete(token);
			await secondaryStorage.delete(token);
		}
		for (const [token, entry] of trackedSessionTokens) {
			if (
				entry.userId === userId &&
				(!pending.generation ||
					entry.revocation?.epoch !== pending.generation.epoch ||
					entry.revocation.seq < pending.generation.seq)
			) {
				trackedSessionTokens.delete(token);
			}
		}

		await removeActiveSessionReferences(userId, deletedTokens);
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
		const pending = await getPendingRevocations(true);
		const queued = pending?.get(userId);
		if (queued) {
			queued.references.push(...references);
			queued.revokedAt = Math.max(queued.revokedAt, revokedAt);
			queued.revision++;
			return;
		}

		const revocation = { references: [...references], revokedAt, revision: 0 };
		pending?.set(userId, revocation);
		await queueAfterTransactionHook(
			() => deleteCachedUserSessions(userId, revocation),
			{
				// Queued with onError so it runs after another hook fails, then rethrown.
				onError(error) {
					throw error;
				},
				async onRollback() {
					pending?.delete(userId);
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

	async function withStorageLock<T>(
		locks: Map<string, Promise<void>>,
		key: string,
		fn: () => Promise<T>,
	): Promise<T> {
		// Workers never settle I/O of a request that has ended, so a lock held
		// by that request would never be released. Callers race at the database
		// instead. Storage integrations can provide atomic operations.
		if (isWorkerd()) return fn();
		const previous = locks.get(key) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const next = previous.catch(() => {}).then(() => current);
		locks.set(key, next);
		await previous.catch(() => {});
		try {
			return await fn();
		} finally {
			release();
			if (locks.get(key) === next) {
				locks.delete(key);
			}
		}
	}

	const internalAdapter: InternalAdapter = {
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
				if (!createdAccount) {
					await cleanupRecordWithoutTransaction(
						adapter,
						"user",
						createdUser.id,
					);
					throw new APIError("BAD_REQUEST", {
						message: "Failed to create account",
					});
				}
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
			writeOptions?: UserWriteOptions | undefined,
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

			const createdUser = await createWithHooks(
				data,
				"user",
				undefined,
				writeOptions?.validateWrite,
			);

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
				const now = new Date();
				const sessions = await findAllPages<Session>(
					await getCurrentAdapter(adapter),
					{
						model: "session",
						where: [
							{ field: "userId", value: userId },
							{ field: "expiresAt", value: now, operator: "gt" },
						],
					},
					{
						defaultPageSize:
							ctx.options.advanced?.database?.defaultFindManyLimit,
					},
				);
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

				for (const { token, expiresAt } of list) {
					if (
						expiresAt <= now ||
						seenTokens.has(token) ||
						isReservedSessionStorageKey(token)
					)
						continue;
					seenTokens.add(token);

					const data = await secondaryStorage.get(token);
					if (!data) continue;

					const cached = safeJSONParse<unknown>(data);
					if (
						!isCachedSessionForToken(cached, token) ||
						!getSessionTTLSeconds(new Date(cached.session.expiresAt), now) ||
						(await isRevokedSession(cached))
					) {
						continue;
					}
					sessions.push(
						parseSessionOutput(ctx.options, {
							...cached.session,
							expiresAt: new Date(cached.session.expiresAt),
						}),
					);
				}
				return sessions;
			}

			const now = new Date();
			const sessions = await findAllPages<Session>(
				await getCurrentAdapter(adapter),
				{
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
										value: now,
										operator: "gt",
									} satisfies Where,
								]
							: []),
					],
				},
				{
					defaultPageSize: ctx.options.advanced?.database?.defaultFindManyLimit,
				},
			);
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
			const inTransaction = secondaryStorage
				? !!(await getActiveTransaction())
				: false;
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
			const definedOverride = Object.fromEntries(
				Object.entries(rest).filter(([, value]) => value !== undefined),
			) as typeof rest;

			// When secondary storage is the only store, the database adapter
			// won't run, so we need to generate an id ourselves.
			let sessionId: string | undefined;
			if (secondaryStorage && !storeInDb) {
				const generatedId = ctx.generateId({ model: "session" });
				sessionId = generatedId !== false ? generatedId : generateId();
			}

			// we're parsing default values for session additional fields
			const defaultAdditionalFields = getSessionDefaultFields(
				options,
				definedOverride,
			);
			const data = {
				...defaultAdditionalFields,
				...(sessionId ? { id: sessionId } : {}),
				ipAddress: headers ? getIP(headers, options) || "" : "",
				userAgent: headers?.get("user-agent") || "",
				...definedOverride,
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
				...(overrideAll ? definedOverride : {}),
			} satisfies Partial<Session>;
			if (secondaryStorage && isReservedSessionStorageKey(data.token)) {
				throw new BetterAuthError(
					"Session token uses a reserved secondary-storage key format.",
				);
			}
			const generation = secondaryStorage
				? await getRevocationGeneration(data.userId)
				: null;
			const revocation = generation
				? { epoch: generation.epoch, seq: generation.seq }
				: null;
			const pending = secondaryStorage
				? (await getPendingRevocations())?.get(data.userId)
				: undefined;
			const pendingRevision = pending?.revision;
			let trackedToken: string | undefined;
			if (secondaryStorage) {
				trackSessionToken(
					data.token,
					data.userId,
					data.expiresAt,
					data.createdAt,
					revocation,
				);
				trackedToken = data.token;
			}
			let res: unknown;
			try {
				res = await createWithHooks(
					data,
					"session",
					secondaryStorage
						? {
								async fn(sessionRecord) {
									const sessionData = sessionRecord as Session;
									if (isReservedSessionStorageKey(sessionData.token)) {
										throw new BetterAuthError(
											"Session token uses a reserved secondary-storage key format.",
										);
									}
									const session = { ...sessionData, createdAt: data.createdAt };
									if (trackedToken && trackedToken !== session.token) {
										trackedSessionTokens.delete(trackedToken);
									}
									trackSessionToken(
										session.token,
										session.userId,
										session.expiresAt,
										session.createdAt,
										revocation,
									);
									trackedToken = session.token;
									const user = await findUser(session.userId);
									if (!inTransaction && !deferMirror) {
										await writeCachedSession(
											{ session, user, revocation },
											true,
										);
										return sessionData;
									}

									// A rollback must not leave a readable session, so it is
									// published only after commit. When secondary storage is the
									// session store, stage it now so a storage failure still rolls
									// back the transaction.
									const stageKey = `pending-session-${session.token}`;
									const ttl = getSessionTTLSeconds(new Date(session.expiresAt));
									const stage = !databaseSessionFallbackEnabled && ttl > 0;
									const cleanup = async () => {
										if (stage) await secondaryStorage.delete(stageKey);
									};
									await queueAfterTransactionHook(
										async () => {
											try {
												if (
													pending &&
													(!pending.generation ||
														pending.revision !== pendingRevision)
												)
													return;
												const cached = stage
													? await readCachedSession(stageKey, session.token)
													: { session, user };
												if (!cached) return;
												await writeCachedSession(
													{
														...cached,
														revocation: pending?.generation ?? revocation,
													},
													true,
												);
											} finally {
												await cleanup();
											}
										},
										{
											onError(error) {
												if (!databaseSessionFallbackEnabled) throw error;
												logger.error(
													"Failed to mirror committed session to secondary storage",
													error,
												);
											},
											async onRollback() {
												trackedSessionTokens.delete(session.token);
												await cleanup();
											},
										},
									);
									if (stage) {
										await secondaryStorage.set(
											stageKey,
											JSON.stringify({ session, user }),
											ttl,
										);
									}
									return sessionData;
								},
								executeMainFn: storeInDb,
							}
						: undefined,
				);
			} catch (error) {
				if (trackedToken) {
					trackedSessionTokens.delete(trackedToken);
				}
				throw error;
			}
			if (!res && trackedToken) {
				trackedSessionTokens.delete(trackedToken);
			}
			return res as Session;
		},
		findSession: async (
			token: string,
		): Promise<{
			session: Session & Record<string, any>;
			user: User & Record<string, any>;
		} | null> => {
			if (secondaryStorage) {
				if (isReservedSessionStorageKey(token)) return null;
				const sessionStringified = await secondaryStorage.get(token);
				// When preserveSessionInDatabase is enabled, revoked sessions
				// remain in the database for audit purposes. Skip the database
				// fallback to prevent those revoked sessions from being restored.
				if (
					!sessionStringified &&
					(!databaseSessionFallbackEnabled ||
						(await secondaryStorage.get(tombstoneKey(token))))
				) {
					return null;
				}
				if (sessionStringified) {
					const s = safeJSONParse<unknown>(sessionStringified);
					if (!isCachedSessionForToken(s, token)) return null;
					const expiresAt = new Date(s.session.expiresAt);
					const active = getSessionTTLSeconds(expiresAt) > 0;
					if (
						(!active && !databaseSessionFallbackEnabled) ||
						(await isRevokedSession(s))
					) {
						return null;
					}
					if (active) {
						const user = s.user ?? (await findUser(s.session.userId));
						if (!user) return null;
						const parsedSession = parseSessionOutput(ctx.options, {
							...s.session,
							expiresAt,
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
			if (
				!user ||
				(secondaryStorage && !getSessionTTLSeconds(new Date(session.expiresAt)))
			)
				return null;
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
			if (secondaryStorage) {
				for (const token of uniqueTokens) {
					if (isReservedSessionStorageKey(token)) continue;
					const raw = await secondaryStorage.get(token);
					if (!raw) {
						if (
							databaseSessionFallbackEnabled &&
							!(await secondaryStorage.get(tombstoneKey(token)))
						) {
							missingTokens.push(token);
						}
						continue;
					}
					const cached = safeJSONParse<unknown>(raw);
					if (!isCachedSessionForToken(cached, token)) continue;
					const expiresAt = new Date(cached.session.expiresAt);
					const active = getSessionTTLSeconds(expiresAt) > 0;
					if (
						(!active && !databaseSessionFallbackEnabled) ||
						(await isRevokedSession(cached))
					) {
						continue;
					}
					if (!active) {
						missingTokens.push(token);
						continue;
					}
					cachedSessions.push({
						token,
						session: {
							...cached.session,
							expiresAt,
						},
						user: cached.user,
					});
				}
			}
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
			session: Partial<Session> & Record<string, unknown>,
		) => {
			const where: Where[] = [{ field: "token", value: sessionToken }];
			if (!secondaryStorage)
				return updateWithHooks<Session>(session, where, "session");
			if (isReservedSessionStorageKey(sessionToken)) return null;

			const cached = await getCachedSession(sessionToken);
			if (
				(await secondaryStorage.get(tombstoneKey(sessionToken))) ||
				(cached && (await isRevokedSession(cached)))
			)
				return null;
			const tracked =
				cached &&
				trackSessionToken(
					cached.session.token,
					cached.session.userId,
					cached.session.expiresAt,
					cached.session.createdAt,
					cached.revocation,
				);

			if (!options.session?.storeSessionInDatabase) {
				if (!cached || !tracked) return null;
				// An update hook can extend the session past the cached expiry.
				tracked.pendingUpdates++;
				try {
					return await updateWithHooks<Session>(session, where, "session", {
						async fn(data) {
							const updated = parseSessionOutput(ctx.options, {
								...cached.session,
								...data,
								createdAt: new Date(data.createdAt ?? cached.session.createdAt),
								updatedAt: new Date(data.updatedAt ?? cached.session.updatedAt),
								expiresAt: new Date(data.expiresAt ?? cached.session.expiresAt),
							});
							if (
								!(await writeCachedSession(
									{ ...cached, session: updated },
									true,
								))
							)
								return null;
							return updated;
						},
					});
				} finally {
					tracked.pendingUpdates--;
				}
			}

			if (options.session?.preserveSessionInDatabase) {
				if (!cached) return null;
				where.push({ field: "expiresAt", value: new Date(), operator: "gt" });
			}
			let mirrored = true;
			const updated = await updateWithHooks<Session>(
				session,
				where,
				"session",
				{
					executeMainFn: true,
					async onUpdated(updated) {
						if (await secondaryStorage.get(tombstoneKey(sessionToken))) {
							mirrored = false;
							return;
						}
						if (!cached) return;
						await queueAfterTransactionHook(
							async () => {
								mirrored = await writeCachedSession(
									{
										...cached,
										session: {
											...updated,
											createdAt: cached.session.createdAt,
										},
									},
									true,
								);
							},
							{
								onError(error) {
									throw error;
								},
							},
						);
					},
				},
			);
			return mirrored ? updated : null;
		},
		deleteSession: async (token: string) => {
			if (secondaryStorage && isReservedSessionStorageKey(token)) return;
			const where: Where[] = [{ field: "token", value: token }];
			if (!secondaryStorage) {
				await deleteWithHooks(where, "session");
			} else if (!options.session?.storeSessionInDatabase) {
				await deleteCachedSessions([token]);
			} else {
				const onDeleted = () => queueCachedSessionDeletion([token]);
				if (options.session?.preserveSessionInDatabase) {
					await endPreservedSessions(where, onDeleted);
				} else {
					await deleteWithHooks(where, "session", {
						executeMainFn: true,
						onDeleted,
					});
				}
			}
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
			const tokens = secondaryStorage
				? sessionTokens.filter((token) => !isReservedSessionStorageKey(token))
				: sessionTokens;
			if (!tokens.length) return;
			const where: Where[] = [
				{ field: "token", value: tokens, operator: "in" },
			];
			if (!secondaryStorage) {
				await deleteManyWithHooks(where, "session");
			} else if (!options.session?.storeSessionInDatabase) {
				await deleteCachedSessions(tokens);
			} else {
				const onDeleted = () => queueCachedSessionDeletion(tokens);
				if (options.session?.preserveSessionInDatabase) {
					await endPreservedSessions(where, onDeleted);
				} else {
					await deleteManyWithHooks(where, "session", {
						executeMainFn: true,
						onDeleted,
					});
				}
			}
		},
		findAccountOwnerByKey: async ({ providerId, accountId }) => {
			const account = await findExactAccountByKey(
				await getCurrentAdapter(adapter),
				{ providerId, accountId },
				{ logger },
			);
			if (!account) return null;
			const user = await findUser(account.userId);
			return user && rowMatchesExactly(user, { id: account.userId })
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
			writeOptions?: UserWriteOptions | undefined,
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
				writeOptions?.validateWrite,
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
		findAccounts: findAccountsByUserId,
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
			return findExactAccountByKey(
				await getCurrentAdapter(adapter),
				{ providerId, accountId },
				{ logger },
			);
		},
		findAccountByUserId: findAccountsByUserId,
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
			const now = Date.now();
			if (options.verification?.disableCleanup) {
				return found;
			}
			if (now >= nextVerificationCleanupAt) {
				nextVerificationCleanupAt = now + VERIFICATION_CLEANUP_INTERVAL_MS;
				await deleteManyWithHooks(
					[
						{
							field: "expiresAt",
							value: new Date(now),
							operator: "lt",
						},
					],
					"verification",
					undefined,
				);
			} else if (found && new Date(found.expiresAt).getTime() < now) {
				// Not every reader checks `expiresAt`, so when a lookup finds an
				// expired row, it deletes every expired row of that identifier
				// and no later lookup returns one. The throttled sweep above only
				// bounds table growth.
				await deleteManyWithHooks(
					[
						{ field: "identifier", value: found.identifier },
						{ field: "expiresAt", value: new Date(now), operator: "lt" },
					],
					"verification",
					undefined,
				);
			}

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
			let consumed: Verification | null = null;

			if (secondaryStorage && !options.verification?.storeInDatabase) {
				const consumeCacheKey = async (key: string) => {
					return hydrateVerification(await secondaryStorage.getAndDelete(key));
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
					withStorageLock(verificationConsumeLocks, `verification:${id}`, () =>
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
			}

			// Single expiry gate. A row past its `expiresAt` is treated as already
			// invalid, so callers can rely on a non-null return meaning "valid".
			if (!consumed || consumed.expiresAt < new Date()) return null;
			return consumed;
		},
		verifyVerificationValue: async (identifier, verifyOptions) => {
			const storageOption = getStorageOption(
				identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				identifier,
				storageOption,
			);
			return verifyVerificationAttempt(
				{
					adapter,
					hooks: { consumeOneWithHooks, updateWithHooks },
					secondaryStorage,
					storeInDatabase: options.verification?.storeInDatabase,
				},
				storageOption && storageOption !== "plain"
					? [storedIdentifier, identifier]
					: [storedIdentifier],
				verifyOptions,
			);
		},
		/**
		 * First-writer-wins create keyed by a deterministic primary key derived
		 * from `identifier`. Returns `true` when this caller created the row and
		 * `false` when a row for the same identifier already existed.
		 *
		 * The dual of `consumeVerificationValue`: where consume races to delete a
		 * marker exactly once, reserve races to create a marker exactly once. Use
		 * it for replay tombstones (a SAML assertion id, a JWT `jti`) where the
		 * first caller wins and every later caller must observe that the marker is
		 * already taken.
		 *
		 * The `verification.identifier` column is non-unique, so uniqueness comes
		 * from a deterministic primary key (`SHA-256` of `reserve:<identifier>`,
		 * encoded by `encodeDeterministicId` so the configured id strategy keeps
		 * it; see its note on `generateId: "serial"`).
		 * The database path is atomic: the primary key turns the INSERT into the
		 * first-writer-wins gate. A failed insert reports a duplicate only when
		 * re-reading finds the row. When a key conflict leaves no row, because
		 * its holder already released it, the insert is retried up to three times.
		 * The full id is tried first so markers keep colliding with releases that
		 * store it. The 36-character id is checked before and inserted only when
		 * the id column rejects the full id as too long, as a CLI-generated
		 * `varchar(36)` column does on MySQL and SQL Server.
		 * Secondary-storage-only verification cannot enforce the deterministic
		 * primary-key gate, so this operation fails closed unless verification is
		 * backed by the database.
		 *
		 * The atomic guarantee requires the configured adapter to reject a
		 * duplicate primary key on insert, which every real database enforces. The
		 * in-memory adapter does not enforce primary-key uniqueness, so reservation
		 * is best-effort there (it is intended for development and tests).
		 *
		 * The marker is written through the base adapter, outside any transaction
		 * opened with `runWithTransaction`, so it commits on its own and survives
		 * a rollback of the caller's work. Reserve before opening a transaction:
		 * on a store with a single connection, a reservation inside a transaction
		 * waits for the connection that transaction holds.
		 */
		reserveVerificationValue: async (data: {
			identifier: string;
			value: string;
			expiresAt: Date;
		}): Promise<boolean> => {
			if (secondaryStorage && !options.verification?.storeInDatabase) {
				throw new BetterAuthError(
					"reserveVerificationValue requires database-backed verification storage. Set verification.storeInDatabase to true for flows that reserve verification values.",
				);
			}

			const [fullId, shortId] = encodeDeterministicIdCandidates(
				new Uint8Array(
					await createHash("SHA-256").digest(
						new TextEncoder().encode("reserve:" + data.identifier),
					),
				),
				options,
				{ adapter, model: "verification" },
			);
			const storageOption = getStorageOption(
				data.identifier,
				options.verification?.storeIdentifier,
			);
			const storedIdentifier = await processIdentifier(
				data.identifier,
				storageOption,
			);
			const findMarker = (id: string) =>
				adapter.findOne<Verification>({
					model: "verification",
					where: [{ field: "id", value: id }],
				});

			const createMarker = (id: string) =>
				adapter.create({
					model: "verification",
					data: {
						id,
						identifier: storedIdentifier,
						value: data.value,
						expiresAt: data.expiresAt,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
					forceAllowId: true,
				});

			// A column widened while short-id markers are still valid would
			// otherwise accept the full id beside them.
			if (shortId && (await findMarker(shortId))) return false;

			let reservationId = fullId;
			const recordCreated = (
				created: Awaited<ReturnType<typeof createMarker>> | null,
			) => {
				if (created) {
					reservationId = created.id;
				} else if (shortId) {
					// MySQL without strict mode stores the full id truncated to the
					// short id, so its read-back by the full id finds no row.
					reservationId = shortId;
				}
			};
			// A create error is ambiguous across adapters: report "lost" only when
			// one of `markerIds` exists. Holders may delete their markers between
			// a key conflict and the lookup, so a unique violation with no marker
			// left inserts again. The bound keeps a conflict on another unique
			// index, which no lookup can explain, surfacing the original error.
			const createAfterFailure = async (
				id: string,
				error: unknown,
				markerIds: string[],
			) => {
				const isTaken = async () => {
					for (const markerId of markerIds) {
						if (await findMarker(markerId).catch(() => null)) return true;
					}
					return false;
				};
				let lastError = error;
				for (let attempt = 0; attempt < 3; attempt++) {
					if (await isTaken()) return false;
					if (!isUniqueViolation(lastError)) throw error;
					try {
						recordCreated(await createMarker(id));
						return true;
					} catch (retryError) {
						lastError = retryError;
					}
				}
				if (await isTaken()) return false;
				throw error;
			};
			try {
				recordCreated(await createMarker(fullId));
			} catch (error) {
				// Only a column too narrow for the full id moves to the short id.
				// No copy can have stored the full id there. After any other
				// failure, such as a busy database, a concurrent copy may hold the
				// full id, so reserving the short id could let both copies win.
				if (shortId && isValueTooLong(error)) {
					reservationId = shortId;
					try {
						await createMarker(shortId);
					} catch (shortError) {
						if (!(await createAfterFailure(shortId, shortError, [shortId]))) {
							return false;
						}
					}
				} else if (
					// MySQL without strict mode collides on the truncated short id.
					!(await createAfterFailure(
						fullId,
						error,
						shortId ? [fullId, shortId] : [fullId],
					))
				) {
					return false;
				}
			}

			if (secondaryStorage) {
				const ttl = getTTLSeconds(data.expiresAt);
				if (ttl > 0) {
					await secondaryStorage.set(
						`verification:${storedIdentifier}`,
						JSON.stringify({
							id: reservationId,
							identifier: storedIdentifier,
							value: data.value,
							expiresAt: data.expiresAt,
						}),
						ttl,
					);
				}
			}

			return true;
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
	return registerLogoutRevocationHandler(
		internalAdapter,
		prepareLogoutRevocationHandler,
	);
};
