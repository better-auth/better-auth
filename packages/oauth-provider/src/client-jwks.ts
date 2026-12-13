import { BetterAuthError } from "@better-auth/core/error";
import type { ClientAssertionSigningAlgorithm } from "@better-auth/core/oauth2";
import {
	CLIENT_ASSERTION_SIGNING_ALGORITHMS,
	PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
} from "@better-auth/core/oauth2";
import {
	hasPrivateJwkMember,
	runtimeCanVerifyJws,
} from "@better-auth/core/oauth2/internal";
import { APIError } from "better-auth/api";
import type { JSONWebKeySet } from "jose";
import type { OAuthClient } from "./types/oauth";

/** A client's inline public JWK Set, as registration and key rotation accept it. */
export type ClientJwks = NonNullable<OAuthClient["jwks"]>;

export const MAX_CLIENT_JWKS_KEYS = 100;
export const MAX_CLIENT_JWKS_BYTES = 64 * 1024;

const utf8Encoder = new TextEncoder();

/**
 * Returns `true` when `serialized` exceeds {@link MAX_CLIENT_JWKS_BYTES} in
 * UTF-8 bytes. Each UTF-16 code unit encodes to between 1 and 3 UTF-8 bytes
 * (surrogate pairs: 2 units to 4 bytes), so `length <= bytes <= length * 3`.
 */
export function exceedsMaxClientJwksStringBytes(serialized: string): boolean {
	if (serialized.length > MAX_CLIENT_JWKS_BYTES) return true;
	if (serialized.length * 3 <= MAX_CLIENT_JWKS_BYTES) return false;
	return utf8Encoder.encode(serialized).byteLength > MAX_CLIENT_JWKS_BYTES;
}

/** Returns `true` when `value` cannot serialize within {@link MAX_CLIENT_JWKS_BYTES} UTF-8 bytes. */
export function exceedsMaxClientJwksBytes(value: unknown): boolean {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		return true;
	}
	return (
		typeof serialized !== "string" ||
		exceedsMaxClientJwksStringBytes(serialized)
	);
}

const EC_PRIVATE_KEY_JWT_ALGORITHM_BY_CURVE = {
	"P-256": "ES256",
	"P-384": "ES384",
	"P-521": "ES512",
} as const satisfies Record<
	string,
	(typeof PRIVATE_KEY_JWT_SIGNING_ALGORITHMS)[number]
>;
const OKP_PRIVATE_KEY_JWT_SIGNING_CURVES = ["Ed25519"] as const;

/**
 * Throws unless `algorithms` is a non-empty list of distinct algorithms the
 * provider can verify. Rejects `none` and MAC algorithms (RFC 8414 §2).
 */
export function assertValidAssertionSigningAlgorithms(
	algorithms: readonly string[],
) {
	if (algorithms.length === 0) {
		throw new BetterAuthError("assertionSigningAlgorithms cannot be empty");
	}
	const supported: readonly string[] = CLIENT_ASSERTION_SIGNING_ALGORITHMS;
	const seen = new Set<string>();
	for (const algorithm of algorithms) {
		if (!supported.includes(algorithm)) {
			throw new BetterAuthError(
				`assertionSigningAlgorithms does not support ${algorithm}. Use one of ${supported.join(", ")}.`,
			);
		}
		if (!runtimeCanVerifyJws(algorithm)) {
			throw new BetterAuthError(
				`assertionSigningAlgorithms includes ${algorithm}, which this runtime's WebCrypto cannot verify`,
			);
		}
		if (seen.has(algorithm)) {
			throw new BetterAuthError(
				`assertionSigningAlgorithms lists ${algorithm} more than once`,
			);
		}
		seen.add(algorithm);
	}
}

/** The algorithms the provider accepts on `private_key_jwt` assertions. */
export function getAssertionSigningAlgorithms(options: {
	assertionSigningAlgorithms?: readonly ClientAssertionSigningAlgorithm[];
}): readonly ClientAssertionSigningAlgorithm[] {
	return (
		options.assertionSigningAlgorithms ?? PRIVATE_KEY_JWT_SIGNING_ALGORITHMS
	);
}

export type PublicClientJwksValidationResult =
	| {
			valid: true;
			jwks: JSONWebKeySet;
	  }
	| {
			valid: false;
			error:
				| "jwks must be an RFC 7517 JWK Set object with a non-empty keys array"
				| "jwks must contain at most 100 keys"
				| "jwks must not exceed 64 KiB"
				| "jwks must contain only public asymmetric keys"
				| "jwks keys must be supported public JWKs with required key parameters"
				| "jwks key alg must be supported for private_key_jwt and compatible with its key type and signing curve";
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStringMember(
	key: Record<string, unknown>,
	memberName: string,
): boolean {
	return typeof key[memberName] === "string" && key[memberName].length > 0;
}

function isSupportedEcSigningCurve(
	curve: unknown,
): curve is keyof typeof EC_PRIVATE_KEY_JWT_ALGORITHM_BY_CURVE {
	return (
		typeof curve === "string" &&
		Object.prototype.hasOwnProperty.call(
			EC_PRIVATE_KEY_JWT_ALGORITHM_BY_CURVE,
			curve,
		)
	);
}

function isSupportedOkpSigningCurve(
	curve: unknown,
): curve is (typeof OKP_PRIVATE_KEY_JWT_SIGNING_CURVES)[number] {
	return OKP_PRIVATE_KEY_JWT_SIGNING_CURVES.some(
		(signingCurve) => signingCurve === curve,
	);
}

function isSupportedPublicJwk(key: Record<string, unknown>): boolean {
	switch (key.kty) {
		case "RSA":
			return hasStringMember(key, "n") && hasStringMember(key, "e");
		case "EC":
			return (
				isSupportedEcSigningCurve(key.crv) &&
				hasStringMember(key, "x") &&
				hasStringMember(key, "y")
			);
		case "OKP":
			return isSupportedOkpSigningCurve(key.crv) && hasStringMember(key, "x");
		case "AKP":
			return hasStringMember(key, "alg") && hasStringMember(key, "pub");
		default:
			return false;
	}
}

function canSignWith(
	key: Record<string, unknown>,
	algorithm: ClientAssertionSigningAlgorithm,
): boolean {
	switch (key.kty) {
		case "RSA":
			return algorithm.startsWith("RS") || algorithm.startsWith("PS");
		case "EC":
			return (
				isSupportedEcSigningCurve(key.crv) &&
				EC_PRIVATE_KEY_JWT_ALGORITHM_BY_CURVE[key.crv] === algorithm
			);
		case "OKP":
			return (
				isSupportedOkpSigningCurve(key.crv) &&
				(algorithm === "EdDSA" || algorithm === "Ed25519")
			);
		case "AKP":
			return algorithm.startsWith("ML-DSA-");
		default:
			return false;
	}
}

/**
 * Whether the key can sign an assertion with one of `algorithms`. A key that
 * declares `alg` is usable only with that algorithm (RFC 7517 §4.4).
 */
function hasUsableAlgorithm(
	key: Record<string, unknown>,
	algorithms: readonly ClientAssertionSigningAlgorithm[],
): boolean {
	if (key.alg === undefined) {
		return algorithms.some((algorithm) => canSignWith(key, algorithm));
	}
	const algorithm = algorithms.find((candidate) => candidate === key.alg);
	return algorithm !== undefined && canSignWith(key, algorithm);
}

/**
 * Validates an OAuth client's public asymmetric JWK set.
 *
 * This boundary accepts only the RFC 7517 `{ keys: [...] }` representation.
 * It performs no I/O and returns the validated set for downstream JOSE
 * verification. A key counts only when it can sign with one of `algorithms`,
 * which defaults to every algorithm `assertionSigningAlgorithms` can enable.
 *
 * @internal
 */
export function validatePublicClientJwks(
	input: unknown,
	algorithms: readonly ClientAssertionSigningAlgorithm[] = CLIENT_ASSERTION_SIGNING_ALGORITHMS,
): PublicClientJwksValidationResult {
	const keys =
		isRecord(input) && Array.isArray(input.keys) ? input.keys : undefined;
	if (!keys?.length) {
		return {
			valid: false,
			error:
				"jwks must be an RFC 7517 JWK Set object with a non-empty keys array",
		};
	}
	if (keys.length > MAX_CLIENT_JWKS_KEYS) {
		return {
			valid: false,
			error: "jwks must contain at most 100 keys",
		};
	}
	if (exceedsMaxClientJwksBytes(input)) {
		return {
			valid: false,
			error: "jwks must not exceed 64 KiB",
		};
	}

	if (!keys.every(isRecord)) {
		return {
			valid: false,
			error:
				"jwks keys must be supported public JWKs with required key parameters",
		};
	}
	if (keys.some((key) => key.kty === "oct" || hasPrivateJwkMember(key))) {
		return {
			valid: false,
			error: "jwks must contain only public asymmetric keys",
		};
	}

	// Keys this server cannot use are skipped, so a client can publish keys for
	// other algorithms beside the ones it signs with here.
	const supportedKeys = keys.filter(
		(key) => isSupportedPublicJwk(key) && hasUsableAlgorithm(key, algorithms),
	);
	if (!supportedKeys.length) {
		return {
			valid: false,
			error: keys.some(isSupportedPublicJwk)
				? "jwks key alg must be supported for private_key_jwt and compatible with its key type and signing curve"
				: "jwks keys must be supported public JWKs with required key parameters",
		};
	}
	return {
		valid: true,
		jwks: { keys: supportedKeys } as JSONWebKeySet,
	};
}

/**
 * Throws `invalid_client_metadata` unless `jwks` is a public JWK Set that
 * {@link validatePublicClientJwks} accepts for `algorithms`.
 */
export function assertValidClientJwks(
	jwks: ClientJwks,
	algorithms?: readonly ClientAssertionSigningAlgorithm[],
) {
	const result = validatePublicClientJwks(jwks, algorithms);
	if (!result.valid) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: result.error,
		});
	}
}
