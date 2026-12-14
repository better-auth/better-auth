import { PRIVATE_KEY_JWT_SIGNING_ALGORITHMS } from "./client-assertion";

/**
 * The DOM lib does not declare `SubtleCrypto.supports()` yet.
 */
type SubtleCryptoWithSupports = typeof SubtleCrypto & {
	supports?: (operation: string, algorithm: AlgorithmIdentifier) => boolean;
};

/**
 * Runtimes that verify Ed25519 may lack SubtleCrypto.supports(). Reserve
 * the capability check for algorithms outside Ed25519 and the defaults.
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
