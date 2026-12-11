import type { GenericEndpointContext } from "@better-auth/core";
import { defineRequestState } from "@better-auth/core/context";
import type { GenerateKeyPairOptions } from "jose";
import { exportJWK, generateKeyPair } from "jose";
import { symmetricEncrypt } from "../../crypto";
import type { TimeString } from "../../utils/time";
import { sec } from "../../utils/time";
import { DEFAULT_JWK_ALG, getJwksAdapter } from "./adapter";
import type { JWKOptions, Jwk, JwtOptions } from "./types";

/**
 * Converts an expirationTime to ISO seconds expiration time (the format of JWT exp)
 *
 * See https://github.com/panva/jose/blob/main/src/lib/jwt_claims_set.ts#L245
 *
 * @param expirationTime - see options.jwt.expirationTime
 * @param iat - the iat time to consolidate on
 * @returns
 */
export function toExpJWT(
	expirationTime: number | Date | string,
	iat: number,
): number {
	if (typeof expirationTime === "number") {
		return expirationTime;
	} else if (expirationTime instanceof Date) {
		return Math.floor(expirationTime.getTime() / 1000);
	} else {
		return iat + sec(expirationTime as TimeString);
	}
}

export async function generateExportedKeyPair(
	options?: JwtOptions | undefined,
) {
	const keyPairConfig: JWKOptions & GenerateKeyPairOptions = options?.jwks
		?.keyPairConfig ?? { alg: DEFAULT_JWK_ALG, crv: "Ed25519" };
	const { alg, ...cfg } = keyPairConfig;
	const { publicKey, privateKey } = await generateKeyPair(alg, {
		...cfg,
		// 128-bit security. 2048-bit keys give 112.
		modulusLength: keyPairConfig.modulusLength ?? 3072,
		extractable: true,
	});

	const publicWebKey = await exportJWK(publicKey);
	const privateWebKey = await exportJWK(privateKey);

	return { publicWebKey, privateWebKey, alg, cfg };
}

const requestJwkMintLocks = defineRequestState<Map<string, Promise<void>>>(
	() => new Map(),
);

async function withPromiseLock<T>(
	locks: Map<string, Promise<void>>,
	key: string,
	fn: (waited: boolean) => Promise<T>,
): Promise<T> {
	const waited = locks.has(key);
	const previous = locks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const next = previous.catch(() => {}).then(() => current);
	locks.set(key, next);
	await previous.catch(() => {});
	try {
		return await fn(waited);
	} finally {
		release();
		if (locks.get(key) === next) {
			locks.delete(key);
		}
	}
}

/**
 * Serializes JWK minting within the current request (e.g. parallel access and
 * ID token issuance inside one `/oauth2/token` call) without ever awaiting a
 * promise started by another request.
 *
 * @internal
 */
export async function withJwkMintLock<T>(
	lockKey: string,
	fn: (waited: boolean) => Promise<T>,
): Promise<T> {
	const requestLocks = await requestJwkMintLocks.get().catch(() => null);
	if (requestLocks) {
		return await withPromiseLock(requestLocks, lockKey, fn);
	}
	return await fn(false);
}

/**
 * Generates and encrypts a JWK payload without persisting it.
 *
 * @internal
 */
export async function buildJwkPayload(
	ctx: GenericEndpointContext,
	options?: JwtOptions | undefined,
): Promise<Omit<Jwk, "id">> {
	const { publicWebKey, privateWebKey, alg, cfg } =
		await generateExportedKeyPair(options);

	// Resolve the curve for persistence. Two sources, in priority order:
	//   1. Explicit `keyPairConfig.crv` (e.g., Ed25519 for EdDSA).
	//   2. The curve jose derived from the algorithm at generation
	//      (e.g., P-256 for ES256, P-521 for ES512). Reading it off the
	//      exported JWK keeps `jwks.crv` populated for EC keys whose
	//      curve is implicit in the alg — without this, `crv` was null
	//      for everything except EdDSA, defeating the audience-pinning
	//      tripwire that depends on the column.
	const explicitCrv =
		cfg && "crv" in cfg ? (cfg as { crv: string }).crv : undefined;
	const derivedCrv =
		typeof (publicWebKey as { crv?: unknown }).crv === "string"
			? (publicWebKey as { crv: string }).crv
			: undefined;
	const crv = explicitCrv ?? derivedCrv;

	const stringifiedPrivateWebKey = JSON.stringify(privateWebKey);
	const privateKeyEncryptionEnabled =
		!options?.jwks?.disablePrivateKeyEncryption;
	const jwk: Omit<Jwk, "id"> = {
		alg,
		...(crv ? { crv: crv as (typeof jwk)["crv"] } : {}),
		publicKey: JSON.stringify(publicWebKey),
		privateKey: privateKeyEncryptionEnabled
			? JSON.stringify(
					await symmetricEncrypt({
						key: ctx.context.secretConfig,
						data: stringifiedPrivateWebKey,
					}),
				)
			: stringifiedPrivateWebKey,
		createdAt: new Date(),
		...(options?.jwks?.rotationInterval
			? {
					expiresAt: new Date(
						Date.now() + options.jwks.rotationInterval * 1000,
					),
				}
			: {}),
	};

	return jwk;
}

/**
 * Mints a new signing key only if no usable key was persisted concurrently.
 *
 * @internal
 */
export async function mintOrReuseJwk(
	ctx: GenericEndpointContext,
	options: JwtOptions | undefined,
	lockKey: string,
	findReusable: () => Promise<Jwk | undefined>,
): Promise<Jwk> {
	const canRecheck =
		!options?.adapter?.createJwk || Boolean(options?.adapter?.getJwks);
	return await withJwkMintLock(lockKey, async (waited) => {
		if (waited && canRecheck) {
			const existing = await findReusable();
			if (existing) {
				return existing;
			}
		}
		const payload = await buildJwkPayload(ctx, options);
		if (canRecheck) {
			const existing = await findReusable();
			if (existing) {
				return existing;
			}
		}
		const adapter = getJwksAdapter(ctx.context.adapter, options);
		return await adapter.createJwk(ctx, payload as Jwk);
	});
}

/**
 * Creates a Jwk on the database
 *
 * @param ctx
 * @param options
 * @returns
 */
export async function createJwk(
	ctx: GenericEndpointContext,
	options?: JwtOptions | undefined,
) {
	const jwk = await buildJwkPayload(ctx, options);
	const adapter = getJwksAdapter(ctx.context.adapter, options);
	const key = await adapter.createJwk(ctx, jwk as Jwk);

	return key;
}
