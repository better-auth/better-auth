import { shake256 } from "@noble/hashes/sha3.js";
import { base64url } from "jose";

/**
 * Digest for an ID Token hash claim (`at_hash`, `c_hash`, `s_hash`, and any
 * other claim built the same way). SHAKE256 is an extendable-output function,
 * so its row also fixes how many bytes to produce before taking the left half.
 *
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
export type TokenHashDigest =
	| { name: "SHA-256" | "SHA-384" | "SHA-512" }
	| { name: "SHAKE256"; outputBytes: number };

/**
 * The key that signs the ID Token. `curve` is the key's EdDSA parameter set
 * (`Ed25519` or `Ed448`); it is required to resolve `EdDSA`, whose hash
 * depends on the key and not on `alg` alone.
 */
export interface TokenHashSigner {
	alg: string;
	curve?: string | undefined;
}

const SHA_256 = { name: "SHA-256" } as const;
const SHA_384 = { name: "SHA-384" } as const;
const SHA_512 = { name: "SHA-512" } as const;
const SHAKE256_114 = { name: "SHAKE256", outputBytes: 114 } as const;
const SHAKE256_64 = { name: "SHAKE256", outputBytes: 64 } as const;

const DIGEST_BY_ALGORITHM: Record<string, TokenHashDigest> = {
	HS256: SHA_256,
	RS256: SHA_256,
	PS256: SHA_256,
	ES256: SHA_256,
	ES256K: SHA_256,
	HS384: SHA_384,
	RS384: SHA_384,
	PS384: SHA_384,
	ES384: SHA_384,
	HS512: SHA_512,
	RS512: SHA_512,
	PS512: SHA_512,
	ES512: SHA_512,
	Ed25519: SHA_512,
	Ed448: SHAKE256_114,
	"ML-DSA-44": SHAKE256_64,
	"ML-DSA-65": SHAKE256_64,
	"ML-DSA-87": SHAKE256_64,
	// The draft marks both SLH-DSA rows as provisional recommendations.
	"SLH-DSA-SHA2-128s": SHA_256,
	"SLH-DSA-SHAKE-128s": SHAKE256_64,
};

const EDDSA_DIGEST_BY_CURVE: Record<string, TokenHashDigest> = {
	Ed25519: SHA_512,
	Ed448: SHAKE256_114,
};

/**
 * Resolves the hash-claim digest for a signing key from Table 1 of OpenID
 * Connect Token Hash Algorithms 1.0. Returns `undefined` when the table has
 * no row for the key, including `EdDSA` without a known curve.
 *
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
export function resolveTokenHashDigest(
	signer: TokenHashSigner,
): TokenHashDigest | undefined {
	if (signer.alg === "EdDSA") {
		return signer.curve !== undefined &&
			Object.hasOwn(EDDSA_DIGEST_BY_CURVE, signer.curve)
			? EDDSA_DIGEST_BY_CURVE[signer.curve]
			: undefined;
	}
	return Object.hasOwn(DIGEST_BY_ALGORITHM, signer.alg)
		? DIGEST_BY_ALGORITHM[signer.alg]
		: undefined;
}

/**
 * Computes an ID Token hash claim value: the digest of the value's ASCII
 * octets, left half, base64url-encoded without padding.
 *
 * @see https://openid.net/specs/openid-connect-core-1_0.html#CodeIDToken
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
export async function computeTokenHash(
	value: string,
	digest: TokenHashDigest,
): Promise<string> {
	const octets = new TextEncoder().encode(value);
	const output =
		digest.name === "SHAKE256"
			? shake256(octets, { dkLen: digest.outputBytes })
			: new Uint8Array(await crypto.subtle.digest(digest.name, octets));
	return base64url.encode(output.subarray(0, output.length / 2));
}
