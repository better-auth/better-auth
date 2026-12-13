import { describe, expect, it } from "vitest";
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
const SHAKE256_64_AT_HASH = "sB_U72jyb0WgtX8TsVoqJnm6CD295W9gfSDRxkilB3I";

describe("ID Token hash claims", () => {
	/**
	 * @see https://openid.net/specs/openid-connect-token-hash-algorithms-1_0.html#section-2
	 */
	it.each([
		["HS256", SHA_256_AT_HASH],
		["RS256", SHA_256_AT_HASH],
		["PS256", SHA_256_AT_HASH],
		["ES256", SHA_256_AT_HASH],
		["ES384", SHA_384_AT_HASH],
		["ES512", SHA_512_AT_HASH],
		["EdDSA", SHA_512_AT_HASH],
		["Ed25519", SHA_512_AT_HASH],
		["ML-DSA-44", SHAKE256_64_AT_HASH],
		["ML-DSA-65", SHAKE256_64_AT_HASH],
		["ML-DSA-87", SHAKE256_64_AT_HASH],
	])("hashes %s with the Table 1 digest", async (alg, expected) => {
		expect(
			await computeTokenHash(ACCESS_TOKEN, resolveTokenHashDigest(alg)),
		).toBe(expected);
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#CodeIDToken
	 */
	it.each([
		["RS384", SHA_384_AT_HASH],
		["PS512", SHA_512_AT_HASH],
		["constructor", SHA_256_AT_HASH],
	])(
		"hashes %s, which has no row, with the hash its name gives",
		async (alg, expected) => {
			expect(
				await computeTokenHash(ACCESS_TOKEN, resolveTokenHashDigest(alg)),
			).toBe(expected);
		},
	);
});
