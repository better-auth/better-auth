import { PRIVATE_KEY_JWT_SIGNING_ALGORITHMS } from "./client-assertion";

/**
 * The DOM lib does not declare `SubtleCrypto.supports()` yet.
 */
type SubtleCryptoWithSupports = typeof SubtleCrypto & {
	supports?: (operation: string, algorithm: AlgorithmIdentifier) => boolean;
};

/**
 * Whether this runtime can verify the JWS algorithm. WebCrypto does not know
 * classical JWS names, so it only checks the rest.
 */
export function runtimeCanVerifyJws(algorithm: string): boolean {
	const classical: readonly string[] = PRIVATE_KEY_JWT_SIGNING_ALGORITHMS;
	if (algorithm === "Ed25519" || classical.includes(algorithm)) return true;
	const subtleCrypto = globalThis.SubtleCrypto as
		| SubtleCryptoWithSupports
		| undefined;
	return (
		typeof subtleCrypto?.supports === "function" &&
		subtleCrypto.supports("verify", algorithm)
	);
}
