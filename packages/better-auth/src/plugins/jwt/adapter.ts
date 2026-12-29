import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { JWK } from "jose";
import type { JWSAlgorithms, Jwk, JwtOptions } from "./types";

/**
 * Algorithm of the key the plugin generates when `jwks.keyPairConfig` is unset.
 */
export const DEFAULT_JWK_ALG = "EdDSA";

/**
 * Default grace period in seconds that rotated JWKS keys remain valid for verification.
 */
export const DEFAULT_JWKS_GRACE_PERIOD = 60 * 60 * 24 * 30;

/**
 * Returns whether a JWKS key is still valid for verification within `jwks.gracePeriod`.
 * Keys without an `expiresAt` timestamp do not expire.
 */
export function isKeyWithinGracePeriod(
	key: Pick<Jwk, "expiresAt">,
	options?: JwtOptions | undefined,
	now = Date.now(),
): boolean {
	if (key.expiresAt === undefined || key.expiresAt === null) {
		return true;
	}
	const expiresAtMs =
		key.expiresAt instanceof Date
			? key.expiresAt.getTime()
			: new Date(key.expiresAt).getTime();
	if (Number.isNaN(expiresAtMs)) {
		return false;
	}
	const gracePeriodMs =
		(options?.jwks?.gracePeriod ?? DEFAULT_JWKS_GRACE_PERIOD) * 1000;
	return expiresAtMs + gracePeriodMs > now;
}

/**
 * Algorithm for new keys.
 */
export function getDefaultKeyAlg(options?: JwtOptions | undefined) {
	return options?.jwks?.keyPairConfig?.alg ?? DEFAULT_JWK_ALG;
}

const ALG_BY_CURVE: Record<string, JWSAlgorithms> = {
	Ed25519: "EdDSA",
	"P-256": "ES256",
	"P-521": "ES512",
};

const RSA_ALGS: JWSAlgorithms[] = ["RS256", "PS256"];

/**
 * Algorithm a stored key signs with. Rows saved before the `alg` column carry
 * it in the key itself, except RSA keys, which fit both RS256 and PS256: they
 * follow `keyPairConfig.alg` when it is one of those, and RS256 otherwise.
 */
export function getKeyAlg(key: Jwk, options?: JwtOptions | undefined) {
	if (key.alg) return key.alg;
	const jwk: JWK = JSON.parse(key.publicKey);
	if (jwk.kty === "RSA") {
		const defaultAlg = getDefaultKeyAlg(options);
		return RSA_ALGS.includes(defaultAlg) ? defaultAlg : "RS256";
	}
	const curveAlg = jwk.crv ? ALG_BY_CURVE[jwk.crv] : undefined;
	return curveAlg ?? getDefaultKeyAlg(options);
}

export const getJwksAdapter = (
	baseAdapter: DBAdapter<BetterAuthOptions>,
	options?: JwtOptions,
) => {
	return {
		getAllKeys: async (ctx: GenericEndpointContext) => {
			if (options?.adapter?.getJwks) {
				return await options.adapter.getJwks(ctx);
			}
			const adapter = await getCurrentAdapter(baseAdapter);
			return await adapter.findMany<Jwk>({
				model: "jwks",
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
			if (options?.adapter?.getJwks) {
				const keys = await options.adapter.getJwks(ctx);
				return keys?.find((k) => k.id === id);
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
			const candidates = options?.adapter?.getJwks
				? await options.adapter.getJwks(ctx)
				: await (await getCurrentAdapter(baseAdapter)).findMany<Jwk>({
						model: "jwks",
					});
			if (!candidates) return undefined;
			const now = new Date();
			return candidates
				.filter((k) => !k.expiresAt || k.expiresAt > now)
				.filter((k) => getKeyAlg(k, options) === alg)
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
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
	};
};
