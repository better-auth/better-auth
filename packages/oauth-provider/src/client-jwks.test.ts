import { PRIVATE_KEY_JWT_SIGNING_ALGORITHMS } from "@better-auth/core/oauth2";
import { describe, expect, it } from "vitest";
import {
	MAX_CLIENT_JWKS_BYTES,
	MAX_CLIENT_JWKS_KEYS,
	validatePublicClientJwks,
} from "./client-jwks";
import { clientJwksSchema } from "./types/zod";

describe("validatePublicClientJwks", () => {
	it.each([
		{
			kty: "RSA",
			n: "public-modulus",
			e: "AQAB",
		},
		{
			kty: "EC",
			crv: "P-256",
			x: "public-x",
			y: "public-y",
		},
		{
			kty: "EC",
			crv: "P-384",
			x: "public-x",
			y: "public-y",
		},
		{
			kty: "EC",
			crv: "P-521",
			x: "public-x",
			y: "public-y",
		},
		{
			kty: "OKP",
			crv: "Ed25519",
			x: "public-x",
		},
	])("accepts a supported public $kty key", (key) => {
		expect(validatePublicClientJwks({ keys: [key] })).toMatchObject({
			valid: true,
			jwks: { keys: [key] },
		});
	});

	it.each([
		{
			kty: "RSA",
			n: "public-modulus",
			e: "AQAB",
			alg: "RS256",
		},
		{
			kty: "RSA",
			n: "public-modulus",
			e: "AQAB",
			alg: "PS512",
		},
		{
			kty: "EC",
			crv: "P-256",
			x: "public-x",
			y: "public-y",
			alg: "ES256",
		},
		{
			kty: "EC",
			crv: "P-384",
			x: "public-x",
			y: "public-y",
			alg: "ES384",
		},
		{
			kty: "EC",
			crv: "P-521",
			x: "public-x",
			y: "public-y",
			alg: "ES512",
		},
		{
			kty: "OKP",
			crv: "Ed25519",
			x: "public-x",
			alg: "EdDSA",
		},
		{
			kty: "OKP",
			crv: "Ed25519",
			x: "public-x",
			alg: "Ed25519",
		},
		{
			kty: "AKP",
			pub: "public",
			alg: "ML-DSA-65",
		},
	])("accepts $alg for a compatible public $kty key", (key) => {
		expect(validatePublicClientJwks({ keys: [key] })).toMatchObject({
			valid: true,
			jwks: { keys: [key] },
		});
	});

	it.each([
		{ name: "missing set", jwks: undefined },
		{
			name: "bare key array",
			jwks: [{ kty: "RSA", n: "public-modulus", e: "AQAB" }],
		},
		{ name: "empty set", jwks: { keys: [] } },
		{ name: "non-object key", jwks: { keys: ["key"] } },
		{
			name: "symmetric key",
			jwks: { keys: [{ kty: "oct", k: "secret" }] },
		},
		{
			name: "private RSA key",
			jwks: { keys: [{ kty: "RSA", n: "n", e: "AQAB", d: "private" }] },
		},
		{
			name: "private EC key",
			jwks: {
				keys: [{ kty: "EC", crv: "P-256", x: "x", y: "y", d: "private" }],
			},
		},
		{
			name: "private OKP key",
			jwks: {
				keys: [{ kty: "OKP", crv: "Ed25519", x: "x", d: "private" }],
			},
		},
		{
			name: "incomplete RSA key",
			jwks: { keys: [{ kty: "RSA", n: "n" }] },
		},
		{
			name: "unknown key type",
			jwks: { keys: [{ kty: "unknown", x: "public-x" }] },
		},
		{
			name: "AKP key without its required alg",
			jwks: { keys: [{ kty: "AKP", pub: "public" }] },
		},
		{
			name: "AKP key with an RSA algorithm",
			jwks: { keys: [{ kty: "AKP", alg: "RS256", pub: "public" }] },
		},
		{
			name: "symmetric RSA algorithm",
			jwks: {
				keys: [{ kty: "RSA", n: "public-modulus", e: "AQAB", alg: "HS256" }],
			},
		},
		{
			name: "RSA key with an EC algorithm",
			jwks: {
				keys: [{ kty: "RSA", n: "public-modulus", e: "AQAB", alg: "ES256" }],
			},
		},
		{
			name: "EC key with an RSA algorithm",
			jwks: {
				keys: [
					{
						kty: "EC",
						crv: "P-256",
						x: "public-x",
						y: "public-y",
						alg: "RS256",
					},
				],
			},
		},
		{
			name: "OKP key with an EC algorithm",
			jwks: {
				keys: [{ kty: "OKP", crv: "Ed25519", x: "public-x", alg: "ES256" }],
			},
		},
		{
			name: "EC key with a mismatched signing curve",
			jwks: {
				keys: [
					{
						kty: "EC",
						crv: "P-256",
						x: "public-x",
						y: "public-y",
						alg: "ES384",
					},
				],
			},
		},
		{
			name: "EC key with an unsupported signing curve",
			jwks: {
				keys: [
					{
						kty: "EC",
						crv: "secp256k1",
						x: "public-x",
						y: "public-y",
					},
				],
			},
		},
		{
			name: "OKP key with an X25519 encryption curve",
			jwks: {
				keys: [{ kty: "OKP", crv: "X25519", x: "public-x" }],
			},
		},
		{
			name: "OKP key with an X448 encryption curve",
			jwks: {
				keys: [{ kty: "OKP", crv: "X448", x: "public-x" }],
			},
		},
		{
			name: "OKP key with unsupported Ed448 signing curve",
			jwks: {
				keys: [{ kty: "OKP", crv: "Ed448", x: "public-x", alg: "EdDSA" }],
			},
		},
		{
			name: "OKP key with an unknown curve",
			jwks: {
				keys: [{ kty: "OKP", crv: "unknown", x: "public-x" }],
			},
		},
	])("rejects a $name", ({ jwks }) => {
		expect(validatePublicClientJwks(jwks)).toMatchObject({ valid: false });
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc7517#section-5
	 */
	it("skips keys it cannot use and keeps the rest", () => {
		const rsaKey = { kty: "RSA", n: "public-modulus", e: "AQAB" };
		expect(
			validatePublicClientJwks({
				keys: [
					{ kty: "OKP", crv: "X25519", x: "public-x" },
					{ kty: "OKP", crv: "Ed448", x: "public-x" },
					rsaKey,
				],
			}),
		).toEqual({
			valid: true,
			jwks: { keys: [rsaKey] },
		});
	});

	it("rejects a set when any key carries private key material", () => {
		expect(
			validatePublicClientJwks({
				keys: [
					{ kty: "RSA", n: "public-modulus", e: "AQAB" },
					{ kty: "OKP", crv: "Ed448", x: "public-x", d: "private" },
				],
			}),
		).toMatchObject({
			valid: false,
			error: "jwks must contain only public asymmetric keys",
		});
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9964#section-3.1
	 */
	it("rejects an AKP key carrying its private seed as private key material", () => {
		expect(
			validatePublicClientJwks({
				keys: [
					{ kty: "AKP", alg: "ML-DSA-65", pub: "public", priv: "private" },
				],
			}),
		).toEqual({
			valid: false,
			error: "jwks must contain only public asymmetric keys",
		});
	});

	describe("with the provider's assertion signing algorithms", () => {
		const rsaKey = { kty: "RSA", n: "public-modulus", e: "AQAB" };
		const ecKey = { kty: "EC", crv: "P-256", x: "public-x", y: "public-y" };
		const mlDsaKey = { kty: "AKP", pub: "public", alg: "ML-DSA-65" };

		it("rejects a set with no key for an enabled algorithm", () => {
			expect(validatePublicClientJwks({ keys: [rsaKey] }, ["ES256"])).toEqual({
				valid: false,
				error:
					"jwks key alg must be supported for private_key_jwt and compatible with its key type and signing curve",
			});
			expect(
				validatePublicClientJwks(
					{ keys: [mlDsaKey] },
					PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
				),
			).toMatchObject({ valid: false });
		});

		it("keeps only the keys an enabled algorithm can use", () => {
			expect(
				validatePublicClientJwks({ keys: [rsaKey, ecKey, mlDsaKey] }, [
					"ES256",
				]),
			).toEqual({ valid: true, jwks: { keys: [ecKey] } });
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/11348
		 */
		it("enforces exact EdDSA vs Ed25519 matching on OKP keys", () => {
			const okpNoAlg = { kty: "OKP", crv: "Ed25519", x: "public-x" };
			const okpEdDsa = { ...okpNoAlg, alg: "EdDSA" };
			const okpEd25519 = { ...okpNoAlg, alg: "Ed25519" };

			expect(
				validatePublicClientJwks(
					{ keys: [okpEd25519] },
					PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
				),
			).toEqual({ valid: true, jwks: { keys: [okpEd25519] } });

			// Allowlist with only EdDSA accepts untagged and EdDSA keys, rejects Ed25519
			expect(validatePublicClientJwks({ keys: [okpNoAlg] }, ["EdDSA"])).toEqual(
				{ valid: true, jwks: { keys: [okpNoAlg] } },
			);
			expect(validatePublicClientJwks({ keys: [okpEdDsa] }, ["EdDSA"])).toEqual(
				{ valid: true, jwks: { keys: [okpEdDsa] } },
			);
			expect(
				validatePublicClientJwks({ keys: [okpEd25519] }, ["EdDSA"]),
			).toMatchObject({ valid: false });

			// Allowlist with only Ed25519 accepts untagged and Ed25519 keys, rejects EdDSA
			expect(
				validatePublicClientJwks({ keys: [okpNoAlg] }, ["Ed25519"]),
			).toEqual({ valid: true, jwks: { keys: [okpNoAlg] } });
			expect(
				validatePublicClientJwks({ keys: [okpEd25519] }, ["Ed25519"]),
			).toEqual({ valid: true, jwks: { keys: [okpEd25519] } });
			expect(
				validatePublicClientJwks({ keys: [okpEdDsa] }, ["Ed25519"]),
			).toMatchObject({ valid: false });
		});
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc7517#section-5
	 */
	describe("size and key-count bounds", () => {
		const makeOkpKey = (index: number) => ({
			kty: "OKP",
			crv: "Ed25519",
			x: "public-x",
			kid: `k-${index}`,
		});

		it("accepts up to 100 keys and rejects 101 keys", () => {
			const atLimit = {
				keys: Array.from({ length: MAX_CLIENT_JWKS_KEYS }, (_, i) =>
					makeOkpKey(i),
				),
			};
			expect(clientJwksSchema.safeParse(atLimit).success).toBe(true);
			expect(validatePublicClientJwks(atLimit)).toMatchObject({ valid: true });

			const overLimit = {
				keys: Array.from({ length: MAX_CLIENT_JWKS_KEYS + 1 }, (_, i) =>
					makeOkpKey(i),
				),
			};
			expect(clientJwksSchema.safeParse(overLimit).success).toBe(false);
			expect(validatePublicClientJwks(overLimit)).toEqual({
				valid: false,
				error: "jwks must contain at most 100 keys",
			});
		});

		it("accepts a 64 KiB serialized set and rejects one over 64 KiB", () => {
			const base = {
				keys: [{ kty: "OKP", crv: "Ed25519", x: "public-x", kid: "" }],
			};
			const overhead = new TextEncoder().encode(
				JSON.stringify(base),
			).byteLength;
			const exact = {
				keys: [
					{
						kty: "OKP",
						crv: "Ed25519",
						x: "public-x",
						kid: "a".repeat(MAX_CLIENT_JWKS_BYTES - overhead),
					},
				],
			};
			expect(new TextEncoder().encode(JSON.stringify(exact)).byteLength).toBe(
				MAX_CLIENT_JWKS_BYTES,
			);
			expect(clientJwksSchema.safeParse(exact).success).toBe(true);
			expect(validatePublicClientJwks(exact)).toMatchObject({ valid: true });

			const over = {
				keys: [
					{
						kty: "OKP",
						crv: "Ed25519",
						x: "public-x",
						kid: "a".repeat(MAX_CLIENT_JWKS_BYTES - overhead + 1),
					},
				],
			};
			expect(clientJwksSchema.safeParse(over).success).toBe(false);
			expect(validatePublicClientJwks(over)).toEqual({
				valid: false,
				error: "jwks must not exceed 64 KiB",
			});
		});

		it("measures the 64 KiB cap in UTF-8 bytes rather than UTF-16 code units", () => {
			// Each "€" is 1 UTF-16 code unit but 3 UTF-8 bytes: 25,000 units = 75,000 bytes.
			const multibyte = {
				keys: [
					{
						kty: "OKP",
						crv: "Ed25519",
						x: "public-x",
						kid: "€".repeat(25_000),
					},
				],
			};
			const serialized = JSON.stringify(multibyte);
			expect(serialized.length).toBeLessThan(MAX_CLIENT_JWKS_BYTES);
			expect(new TextEncoder().encode(serialized).byteLength).toBeGreaterThan(
				MAX_CLIENT_JWKS_BYTES,
			);
			expect(clientJwksSchema.safeParse(multibyte).success).toBe(false);
			expect(validatePublicClientJwks(multibyte)).toEqual({
				valid: false,
				error: "jwks must not exceed 64 KiB",
			});
		});
	});
});
