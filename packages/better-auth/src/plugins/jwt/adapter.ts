import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import type { JWK } from "jose";
import type { JWSAlgorithms, Jwk, JwtOptions } from "./types";

/**
 * Algorithm of the key the plugin generates when `jwks.keyPairConfig` is unset.
 */
export const DEFAULT_JWK_ALG = "EdDSA";

/**
 * Maximum number of grace-period keys `/jwks` reads in its main page. Bounds
 * memory and payload size on the unauthenticated endpoint when historical keys
 * accumulate.
 */
const MAX_PUBLISHED_KEYS = 1000;

const LEGACY_NULL_ALG_LIMIT = 100;

const NEVER_EXPIRING_KEY_LIMIT = 100;

const GRACE_PERIOD_KEY_LIMIT = 100;

const PUBLISHABLE_KEY_FIELDS = [
	"id",
	"publicKey",
	"alg",
	"crv",
	"createdAt",
	"expiresAt",
] as const;

type PublishableJwk = Omit<Jwk, "privateKey">;

let warnedPublishedKeysCap = false;

/**
 * Algorithm for new keys.
 */
export function getDefaultKeyAlg(options?: JwtOptions | undefined) {
	return options?.jwks?.keyPairConfig?.alg ?? DEFAULT_JWK_ALG;
}

const ALG_BY_CURVE: Record<string, JWSAlgorithms> = {
	Ed25519: "EdDSA",
	"P-256": "ES256",
	"P-384": "ES384",
	"P-521": "ES512",
};

/**
 * Algorithm a stored key signs with. Rows saved before the `alg` column carry
 * it in the key itself, except RSA keys, which fit both RS256 and PS256: they
 * follow `keyPairConfig.alg` when it is one of those, and RS256 otherwise.
 */
export function getKeyAlg(
	key: Pick<Jwk, "alg" | "publicKey">,
	options?: JwtOptions | undefined,
) {
	if (key.alg) return key.alg;
	const jwk: JWK = JSON.parse(key.publicKey);
	if (
		jwk.kty === "AKP" &&
		(jwk.alg === "ML-DSA-44" ||
			jwk.alg === "ML-DSA-65" ||
			jwk.alg === "ML-DSA-87")
	) {
		return jwk.alg;
	}
	if (jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.alg === "Ed25519") {
		return jwk.alg;
	}
	const curveAlg = jwk.crv ? ALG_BY_CURVE[jwk.crv] : undefined;
	if (curveAlg) return curveAlg;
	const defaultAlg = getDefaultKeyAlg(options);
	if (jwk.kty === "RSA" && defaultAlg !== "RS256" && defaultAlg !== "PS256") {
		return "RS256";
	}
	return defaultAlg;
}

/**
 * Filter for keys that never expire or expire after `threshold`. Uses only
 * `OR` connectors so every adapter, including the memory adapter's
 * left-to-right folding, evaluates the disjunction consistently.
 */
function expiresAfterOrNeverWhere(threshold: Date): Where[] {
	return [
		{ field: "expiresAt", operator: "eq", value: null, connector: "OR" },
		{ field: "expiresAt", operator: "gt", value: threshold, connector: "OR" },
	];
}

function isLiveKey(key: Pick<Jwk, "expiresAt">, now: Date) {
	return !key.expiresAt || key.expiresAt > now;
}

function newestFirst(a: Pick<Jwk, "createdAt">, b: Pick<Jwk, "createdAt">) {
	return b.createdAt.getTime() - a.createdAt.getTime();
}

/**
 * Queries live rows matching `algClause` via two pure-AND queries (expiring
 * after `now` and never expiring). Combining AND and OR in one `where` is
 * unsafe across adapters because the memory adapter folds left to right while
 * other adapters group AND and OR clauses.
 */
async function findLiveByAlgClause<T extends PublishableJwk>(
	adapter: Pick<DBAdapter<BetterAuthOptions>, "findMany">,
	algClause: Where,
	now: Date,
	limit: number,
	select?: string[],
): Promise<T[]> {
	const selectOption = select ? { select } : {};
	const sortBy = { field: "createdAt", direction: "desc" as const };
	const [expiring, permanent] = await Promise.all([
		adapter.findMany<T>({
			model: "jwks",
			where: [algClause, { field: "expiresAt", operator: "gt", value: now }],
			sortBy,
			limit,
			...selectOption,
		}),
		adapter.findMany<T>({
			model: "jwks",
			where: [algClause, { field: "expiresAt", operator: "eq", value: null }],
			sortBy,
			limit,
			...selectOption,
		}),
	]);
	return [...expiring, ...permanent].sort(newestFirst);
}

async function findLatestLiveKeyByAlg<T extends PublishableJwk>(
	adapter: Pick<DBAdapter<BetterAuthOptions>, "findMany">,
	alg: NonNullable<Jwk["alg"]>,
	now: Date,
	options: JwtOptions | undefined,
	config?: {
		select?: string[];
		includeLegacy?: boolean;
	},
): Promise<T | undefined> {
	const selectOption = config?.select ? { select: config.select } : {};
	const [newest] = await adapter.findMany<T>({
		model: "jwks",
		where: expiresAfterOrNeverWhere(now),
		sortBy: { field: "createdAt", direction: "desc" },
		limit: 1,
		...selectOption,
	});
	if (!newest) {
		return undefined;
	}
	if (getKeyAlg(newest, options) === alg) {
		return newest;
	}

	const explicitMatches = await findLiveByAlgClause<T>(
		adapter,
		{ field: "alg", value: alg },
		now,
		1,
		config?.select,
	);
	if (explicitMatches[0]) {
		return explicitMatches[0];
	}

	if (!config?.includeLegacy) {
		return undefined;
	}

	const legacyCandidates = await findLiveByAlgClause<T>(
		adapter,
		{ field: "alg", operator: "eq", value: null },
		now,
		LEGACY_NULL_ALG_LIMIT,
		config?.select,
	);
	return legacyCandidates.find((row) => getKeyAlg(row, options) === alg);
}

async function findLatestGraceKeyByAlg<T extends PublishableJwk>(
	adapter: Pick<DBAdapter<BetterAuthOptions>, "findMany">,
	alg: NonNullable<Jwk["alg"]>,
	cutoff: Date,
	now: Date,
	options: JwtOptions | undefined,
	select?: string[],
): Promise<T | undefined> {
	const selectOption = select ? { select } : {};
	const graceWhere: Where[] = [
		{ field: "expiresAt", operator: "gt", value: cutoff },
		{ field: "expiresAt", operator: "lte", value: now },
	];
	const sortBy = { field: "expiresAt", direction: "desc" as const };
	const [explicit] = await adapter.findMany<T>({
		model: "jwks",
		where: [{ field: "alg", value: alg }, ...graceWhere],
		sortBy,
		limit: 1,
		...selectOption,
	});
	if (explicit) {
		return explicit;
	}
	const legacyCandidates = await adapter.findMany<T>({
		model: "jwks",
		where: [{ field: "alg", operator: "eq", value: null }, ...graceWhere],
		sortBy,
		limit: LEGACY_NULL_ALG_LIMIT,
		...selectOption,
	});
	return legacyCandidates.find((row) => getKeyAlg(row, options) === alg);
}

export const getJwksAdapter = (
	baseAdapter: DBAdapter<BetterAuthOptions>,
	options?: JwtOptions,
) => {
	return {
		getPublishableKeys: async (
			ctx: GenericEndpointContext,
			cutoff: Date,
		): Promise<PublishableJwk[] | null | undefined> => {
			if (options?.adapter?.getJwks) {
				return await options.adapter.getJwks(ctx);
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			const select = [...PUBLISHABLE_KEY_FIELDS];
			const keys = await adapter.findMany<PublishableJwk>({
				model: "jwks",
				where: expiresAfterOrNeverWhere(cutoff),
				sortBy: { field: "createdAt", direction: "desc" },
				limit: MAX_PUBLISHED_KEYS,
				select,
			});
			if (keys.length < MAX_PUBLISHED_KEYS) {
				return keys;
			}

			if (!warnedPublishedKeysCap) {
				warnedPublishedKeysCap = true;
				ctx.context.logger.warn(
					`/jwks has at least ${MAX_PUBLISHED_KEYS} keys inside the grace period and publishes only the newest ${MAX_PUBLISHED_KEYS}, each configured algorithm's signing key, active grace-period verification keys, and the oldest ${NEVER_EXPIRING_KEY_LIMIT} keys without an expiry. To publish every key again, delete keys older than your longest token lifetime, except the newest key per algorithm and keys pinned through oauthResource.signingKeyId.`,
				);
			}

			const now = new Date();
			const configuredAlgs = new Set<JWSAlgorithms>([
				getDefaultKeyAlg(options),
				...(options?.jwks?.keyPairConfigs?.map((c) => c.alg) ?? []),
			]);
			const liveAlgsInPage = new Set<JWSAlgorithms>();
			const graceAlgsInPage = new Set<JWSAlgorithms>();
			for (const key of keys) {
				const alg = getKeyAlg(key, options);
				if (isLiveKey(key, now)) {
					liveAlgsInPage.add(alg);
				} else if (key.expiresAt && key.expiresAt > cutoff) {
					graceAlgsInPage.add(alg);
				}
			}
			const missingAlgs = Array.from(configuredAlgs).filter(
				(alg) => !liveAlgsInPage.has(alg),
			);
			const graceWhere: Where[] = [
				{ field: "expiresAt", operator: "gt", value: cutoff },
				{ field: "expiresAt", operator: "lte", value: now },
			];
			const hasGraceWindow = cutoff.getTime() < now.getTime();
			const [algSigners, neverExpiring, recentGraceKeys] = await Promise.all([
				Promise.all(
					missingAlgs.map((alg) =>
						findLatestLiveKeyByAlg<PublishableJwk>(adapter, alg, now, options, {
							select,
							includeLegacy: true,
						}),
					),
				),
				// Keys without an expiry can stay pinned through
				// `oauthResource.signingKeyId` while newer keys fill the page.
				// Oldest first: keys minted by the per-signature bug after
				// `rotationInterval` was removed also lack an expiry, and they are
				// newer than keys provisioned before the incident.
				adapter.findMany<PublishableJwk>({
					model: "jwks",
					where: [{ field: "expiresAt", operator: "eq", value: null }],
					sortBy: { field: "createdAt", direction: "asc" },
					limit: NEVER_EXPIRING_KEY_LIMIT,
					select,
				}),
				// A rotation burst of live keys can fill the main newest-first page
				// and displace recently retired verification keys still inside the
				// grace period.
				hasGraceWindow
					? adapter.findMany<PublishableJwk>({
							model: "jwks",
							where: graceWhere,
							sortBy: { field: "expiresAt", direction: "desc" },
							limit: GRACE_PERIOD_KEY_LIMIT,
							select,
						})
					: Promise.resolve([] as PublishableJwk[]),
			]);
			let graceKeys = recentGraceKeys;
			if (hasGraceWindow && recentGraceKeys.length === GRACE_PERIOD_KEY_LIMIT) {
				for (const key of recentGraceKeys) {
					graceAlgsInPage.add(getKeyAlg(key, options));
				}
				const missingGraceAlgs = Array.from(configuredAlgs).filter(
					(alg) => !graceAlgsInPage.has(alg),
				);
				const [oldestGraceKeys, algGraceKeys] = await Promise.all([
					adapter.findMany<PublishableJwk>({
						model: "jwks",
						where: graceWhere,
						sortBy: { field: "expiresAt", direction: "asc" },
						limit: GRACE_PERIOD_KEY_LIMIT,
						select,
					}),
					Promise.all(
						missingGraceAlgs.map((alg) =>
							findLatestGraceKeyByAlg<PublishableJwk>(
								adapter,
								alg,
								cutoff,
								now,
								options,
								select,
							),
						),
					),
				]);
				graceKeys = [
					...recentGraceKeys,
					...oldestGraceKeys,
					...algGraceKeys.filter(
						(key): key is PublishableJwk => key !== undefined,
					),
				];
			}
			const extraKeys = [
				...algSigners.filter((key): key is PublishableJwk => key !== undefined),
				...neverExpiring,
				...graceKeys,
			];
			if (extraKeys.length === 0) {
				return keys;
			}

			const byId = new Map<string, PublishableJwk>();
			for (const key of keys) {
				byId.set(key.id, key);
			}
			for (const key of extraKeys) {
				if (!byId.has(key.id)) {
					byId.set(key.id, key);
				}
			}
			return Array.from(byId.values()).sort(newestFirst);
		},
		getLatestKey: async (ctx: GenericEndpointContext) => {
			// Filter expired keys BEFORE picking the latest. Otherwise an
			// expired-but-newer key can shadow a still-valid older one, and
			// callers see "no key" when there's actually a usable candidate.
			const now = new Date();
			const isLive = (k: Jwk) => isLiveKey(k, now);
			if (options?.adapter?.getJwks) {
				const keys = await options.adapter.getJwks(ctx);
				return keys?.filter(isLive).sort(newestFirst)[0];
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			const keys = await adapter.findMany<Jwk>({
				model: "jwks",
				where: expiresAfterOrNeverWhere(now),
				sortBy: { field: "createdAt", direction: "desc" },
				limit: 1,
			});
			return keys?.filter(isLive).sort(newestFirst)[0];
		},
		/**
		 * Look up a key by its `id` (matches the JWS `kid` header). Returns
		 * `undefined` when no key with that id exists.
		 *
		 * When `options.adapter.getJwks` is configured (custom keyring),
		 * filters in-memory after fetching the full set — the custom adapter
		 * isn't required to implement an id index.
		 */
		getKeyById: async (ctx: GenericEndpointContext, id: string) => {
			if (!id || typeof id !== "string") {
				return undefined;
			}
			if (options?.adapter?.getJwks) {
				const keys = await options.adapter.getJwks(ctx);
				return keys?.find((k) => k.id === id);
			}
			// Serial ids are coerced with `Number()` in the query, and `id` can be
			// an untrusted token `kid`.
			if (
				ctx.context.options.advanced?.database?.generateId === "serial" &&
				(!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)))
			) {
				return undefined;
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			return (
				(await adapter.findOne<Jwk>({
					model: "jwks",
					where: [{ field: "id", value: id }],
				})) ?? undefined
			);
		},
		/**
		 * Find the most recent key matching a specific algorithm. Used when
		 * a caller (e.g. an OAuth audience) specifies `signingAlgorithm` but
		 * not a specific `kid`. Returns `undefined` if no key with the alg
		 * exists — callers decide whether to mint one or reject.
		 *
		 * Legacy rows persisted before the `alg` column existed have
		 * `alg: null` and match the algorithm of their own key
		 * ({@link getKeyAlg}), so deployments that have only legacy rows can
		 * still satisfy an audience-pinned `signingAlgorithm`.
		 *
		 * Expired keys are filtered out here — see `getLatestKey` for
		 * rationale.
		 */
		getLatestKeyByAlg: async (
			ctx: GenericEndpointContext,
			alg: NonNullable<Jwk["alg"]>,
		) => {
			const now = new Date();
			if (options?.adapter?.getJwks) {
				const candidates = await options.adapter.getJwks(ctx);
				if (!candidates) return undefined;
				return candidates
					.filter((k) => isLiveKey(k, now))
					.filter((k) => getKeyAlg(k, options) === alg)
					.sort(newestFirst)[0];
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			return await findLatestLiveKeyByAlg<Jwk>(adapter, alg, now, options, {
				includeLegacy: true,
			});
		},
		createJwk: async (
			ctx: GenericEndpointContext,
			webKey: Omit<Jwk, "id" | "createdAt" | "expiresAt">,
		) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const createdAt = new Date();
			const interval = options?.jwks?.rotationInterval;
			const data = {
				...webKey,
				createdAt,
				...(interval
					? { expiresAt: new Date(createdAt.getTime() + interval * 1000) }
					: {}),
			};
			if (options?.adapter?.createJwk) {
				return options.adapter.createJwk(data, ctx);
			}
			return adapter.create<Omit<Jwk, "id">, Jwk>({ model: "jwks", data });
		},
		/**
		 * Stamps `expiresAt` on a built-in key that had no expiry when it was
		 * created. Guarded on `expiresAt === null` so concurrent signers only
		 * retire the key once.
		 */
		retireKey: async (id: string, at: Date) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			await adapter.update<Jwk>({
				model: "jwks",
				where: [
					{ field: "id", value: id },
					{ field: "expiresAt", operator: "eq", value: null },
				],
				update: {
					expiresAt: at,
				},
			});
		},
	};
};
