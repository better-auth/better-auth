import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import type { JWK } from "jose";
import { findAllRows } from "../../db/find-all";
import type { JWSAlgorithms, Jwk, JwtOptions } from "./types";

/**
 * Algorithm of the key the plugin generates when `jwks.keyPairConfig` is unset.
 */
export const DEFAULT_JWK_ALG = "EdDSA";

/**
 * Algorithm for new keys.
 */
export function getDefaultKeyAlg(options?: JwtOptions | undefined) {
	return options?.jwks?.keyPairConfig?.alg ?? DEFAULT_JWK_ALG;
}

const LATEST_KEY_PAGE_SIZE = 100;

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
export function getKeyAlg(key: Jwk, options?: JwtOptions | undefined) {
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

export const getJwksAdapter = (
	baseAdapter: DBAdapter<BetterAuthOptions>,
	options?: JwtOptions,
) => {
	return {
		getPublishableKeys: async (ctx: GenericEndpointContext, cutoff: Date) => {
			if (options?.adapter?.getJwks) {
				return await options.adapter.getJwks(ctx);
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			return await findAllRows<Jwk>(adapter, {
				model: "jwks",
				where: expiresAfterOrNeverWhere(cutoff),
				sortBy: { field: "createdAt", direction: "desc" },
			});
		},
		getLatestKey: async (ctx: GenericEndpointContext) => {
			// Filter expired keys BEFORE picking the latest. Otherwise an
			// expired-but-newer key can shadow a still-valid older one, and
			// callers see "no key" when there's actually a usable candidate.
			const now = new Date();
			const isLive = (k: Jwk) => !k.expiresAt || k.expiresAt > now;
			if (options?.adapter?.getJwks) {
				const keys = await options.adapter.getJwks(ctx);
				return keys
					?.filter(isLive)
					.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			const keys = await adapter.findMany<Jwk>({
				model: "jwks",
				where: expiresAfterOrNeverWhere(now),
				sortBy: { field: "createdAt", direction: "desc" },
				limit: 1,
			});
			return keys
				?.filter(isLive)
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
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
					.filter((k) => !k.expiresAt || k.expiresAt > now)
					.filter((k) => getKeyAlg(k, options) === alg)
					.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			const query = {
				model: "jwks",
				where: expiresAfterOrNeverWhere(now),
				sortBy: { field: "createdAt", direction: "desc" as const },
			};
			const matchesAlg = (k: Jwk) => getKeyAlg(k, options) === alg;
			// Signing usually finds its key among the newest live keys; read the
			// whole live set only when that page is full and has no match.
			const newest = await adapter.findMany<Jwk>({
				...query,
				limit: LATEST_KEY_PAGE_SIZE,
			});
			const match = newest.find(matchesAlg);
			if (match || newest.length < LATEST_KEY_PAGE_SIZE) return match;
			return (await findAllRows<Jwk>(adapter, query)).find(matchesAlg);
		},
		createJwk: async (ctx: GenericEndpointContext, webKey: Omit<Jwk, "id">) => {
			if (options?.adapter?.createJwk) {
				return await options.adapter.createJwk(webKey, ctx);
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			const jwk = await adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					...webKey,
					createdAt: new Date(),
				},
			});

			return jwk;
		},
		/**
		 * Stamps `expiresAt` on a built-in key that had no expiry when it was
		 * created. Guarded on `expiresAt === null` so concurrent signers only
		 * retire the key once.
		 */
		retireKey: async (_ctx: GenericEndpointContext, id: string, at: Date) => {
			if (options?.adapter?.getJwks || options?.adapter?.createJwk) {
				return;
			}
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
