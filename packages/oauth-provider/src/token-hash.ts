import { shake256 } from "@noble/hashes/sha3.js";
import type { JWSAlgorithms } from "better-auth/plugins";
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

const SHA_256 = { name: "SHA-256" } as const;
const SHA_384 = { name: "SHA-384" } as const;
const SHA_512 = { name: "SHA-512" } as const;
const SHAKE256_64 = { name: "SHAKE256", outputBytes: 64 } as const;

// One row per algorithm ID Tokens are signed with, so a new JWT plugin
// algorithm fails the typecheck until it has a row.
const DIGEST_BY_ALGORITHM = new Map<string, TokenHashDigest>(
	Object.entries({
		HS256: SHA_256,
		RS256: SHA_256,
		PS256: SHA_256,
		ES256: SHA_256,
		ES384: SHA_384,
		ES512: SHA_512,
		// The JWT plugin creates EdDSA keys only on Ed25519.
		EdDSA: SHA_512,
		Ed25519: SHA_512,
		"ML-DSA-44": SHAKE256_64,
		"ML-DSA-65": SHAKE256_64,
		"ML-DSA-87": SHAKE256_64,
	} satisfies Record<JWSAlgorithms | "HS256", TokenHashDigest>),
);

/**
 * Resolves the hash-claim digest for a signing algorithm from Table 1 of
 * OpenID Connect Token Hash Algorithms 1.0. Other algorithms use the hash
 * their identifier names, as OpenID Connect Core defines.
 *
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
export function resolveTokenHashDigest(alg: string): TokenHashDigest {
	const digest = DIGEST_BY_ALGORITHM.get(alg);
	if (digest) {
		return digest;
	}
	if (alg.endsWith("384")) {
		return SHA_384;
	}
	if (alg.endsWith("512")) {
		return SHA_512;
	}
	return SHA_256;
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
