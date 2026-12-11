import type { SecretConfig } from "@better-auth/core";

/**
 * List the secrets a signed value may have been signed with: the current
 * secret first, then the other configured versions in order, then the legacy
 * `secret` when it differs from all of them.
 *
 * Sign new values with the current secret only.
 *
 * @internal
 */
export function getVerificationSecrets(
	secret: string | SecretConfig,
): string[] {
	if (typeof secret === "string") {
		return [secret];
	}
	const current = secret.keys.get(secret.currentVersion);
	if (current === undefined) {
		throw new Error(
			`Secret version ${secret.currentVersion} not found in keys`,
		);
	}
	const secrets = [current];
	for (const value of secret.keys.values()) {
		if (!secrets.includes(value)) {
			secrets.push(value);
		}
	}
	if (secret.legacySecret && !secrets.includes(secret.legacySecret)) {
		secrets.push(secret.legacySecret);
	}
	return secrets;
}

/**
 * Verify a signed value against every configured secret: the current secret
 * first, then the others in configuration order, then the legacy `secret`.
 *
 * `verify` returns the verified result, `false` when the signature does not
 * match the given secret, or `null` when the value is missing or malformed.
 * Only `false` moves on to the next secret. Errors propagate, so a caller can
 * still report a value that matched a secret but failed a later check.
 *
 * @returns The verified result and whether the current secret signed it, or
 * `null` when no configured secret signed it.
 *
 * @internal
 */
export async function verifyWithSecrets<T>(
	secret: string | SecretConfig,
	verify: (secret: string) => Promise<T | false | null>,
): Promise<{ value: T; current: boolean } | null> {
	const secrets = getVerificationSecrets(secret);
	for (let index = 0; index < secrets.length; index++) {
		const value = await verify(secrets[index]!);
		if (value === null) {
			return null;
		}
		if (value !== false) {
			return { value, current: index === 0 };
		}
	}
	return null;
}
