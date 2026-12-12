import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TokenHashSigner } from "./token-hash";
import { computeTokenHash, resolveTokenHashDigest } from "./token-hash";

/**
 * Example access token and `at_hash` values from Table 2.
 *
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-3
 */
const ACCESS_TOKEN =
	"YmJiZTAwYmYtMzgyOC00NzhkLTkyOTItNjJjNDM3MGYzOWIy9sFhvH8K_x8UIHj1osisS57f5DduL";
const SHA_256_AT_HASH = "xsZZrUssMXjL3FBlzoSh2g";
const SHA_384_AT_HASH = "adt46pcdiB-l6eTNifgoVM-5AIJAxq84";
const SHA_512_AT_HASH = "p2LHG4H-8pYDc0hyVOo3iIHvZJUqe9tbj3jESOuXbkY";
const SHAKE256_114_AT_HASH =
	"sB_U72jyb0WgtX8TsVoqJnm6CD295W9gfSDRxkilB3LAL7REi9JYutRW_s1yE4lD8cOfMZf83gi4";
const SHAKE256_64_AT_HASH = "sB_U72jyb0WgtX8TsVoqJnm6CD295W9gfSDRxkilB3I";

function nodeLeftHalfHash(
	value: string,
	algorithm: string,
	outputLength?: number,
) {
	const digest = createHash(
		algorithm,
		outputLength ? { outputLength } : undefined,
	)
		.update(value, "ascii")
		.digest();
	return digest.subarray(0, digest.length / 2).toString("base64url");
}

/**
 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
 */
describe("ID Token hash claims", () => {
	it.each<{
		signer: TokenHashSigner;
		expected: string;
		node: [string, number?];
	}>([
		...["PS256", "RS256", "ES256", "ES256K", "HS256"].map((alg) => ({
			signer: { alg },
			expected: SHA_256_AT_HASH,
			node: ["sha256"] as [string],
		})),
		...["PS384", "RS384", "ES384", "HS384"].map((alg) => ({
			signer: { alg },
			expected: SHA_384_AT_HASH,
			node: ["sha384"] as [string],
		})),
		...["PS512", "RS512", "ES512", "HS512"].map((alg) => ({
			signer: { alg },
			expected: SHA_512_AT_HASH,
			node: ["sha512"] as [string],
		})),
		{
			signer: { alg: "EdDSA", curve: "Ed25519" },
			expected: SHA_512_AT_HASH,
			node: ["sha512"],
		},
		{ signer: { alg: "Ed25519" }, expected: SHA_512_AT_HASH, node: ["sha512"] },
		{
			signer: { alg: "EdDSA", curve: "Ed448" },
			expected: SHAKE256_114_AT_HASH,
			node: ["shake256", 114],
		},
		{
			signer: { alg: "Ed448" },
			expected: SHAKE256_114_AT_HASH,
			node: ["shake256", 114],
		},
		{
			signer: { alg: "SLH-DSA-SHA2-128s" },
			expected: SHA_256_AT_HASH,
			node: ["sha256"],
		},
		...["ML-DSA-44", "ML-DSA-65", "ML-DSA-87", "SLH-DSA-SHAKE-128s"].map(
			(alg) => ({
				signer: { alg },
				expected: SHAKE256_64_AT_HASH,
				node: ["shake256", 64] as [string, number],
			}),
		),
	])(
		"hashes $signer.alg $signer.curve with the Table 1 digest",
		async ({ signer, expected, node }) => {
			const digest = resolveTokenHashDigest(signer);
			expect(digest).toBeDefined();
			const atHash = await computeTokenHash(ACCESS_TOKEN, digest!);

			expect(atHash).toBe(expected);
			expect(atHash).toBe(nodeLeftHalfHash(ACCESS_TOKEN, ...node));
		},
	);

	it("does not resolve EdDSA from the algorithm alone", () => {
		expect(resolveTokenHashDigest({ alg: "EdDSA" })).toBeUndefined();
		expect(
			resolveTokenHashDigest({ alg: "EdDSA", curve: "X25519" }),
		).toBeUndefined();
	});

	it.each(["none", "constructor", "toString"])(
		"has no digest for %s",
		(alg) => {
			expect(resolveTokenHashDigest({ alg })).toBeUndefined();
		},
	);
});
