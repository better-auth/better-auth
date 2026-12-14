import type { SecretConfig } from "@better-auth/core";
import type { createLogger } from "@better-auth/core/env";
import { isProduction } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import { DEFAULT_SECRET } from "../utils/constants";

/**
 * Estimates the entropy of a string in bits.
 * This is a simple approximation that helps detect low-entropy secrets.
 */
function estimateEntropy(str: string): number {
	const unique = new Set(str).size;
	if (unique === 0) return 0;
	return Math.log2(Math.pow(unique, str.length));
}

export function parseSecretsEnv(
	envValue: string | undefined,
): Array<{ version: number; value: string }> | null {
	if (!envValue) return null;
	const entries = envValue.split(",").map((entry, index) => {
		entry = entry.trim();
		const colonIdx = entry.indexOf(":");
		if (colonIdx === -1) {
			throw new BetterAuthError(
				`Invalid BETTER_AUTH_SECRETS entry at position ${index + 1}. Expected format: "<version>:<secret>"`,
			);
		}
		const rawVersion = entry.slice(0, colonIdx).trim();
		const version = Number(rawVersion);
		if (
			!/^(?:0|[1-9]\d*)$/.test(rawVersion) ||
			!Number.isSafeInteger(version)
		) {
			throw new BetterAuthError(
				`Invalid version in BETTER_AUTH_SECRETS entry at position ${index + 1}. Version must be a non-negative integer.`,
			);
		}
		const value = entry.slice(colonIdx + 1).trim();
		if (!value) {
			throw new BetterAuthError(
				`Empty secret value for version ${version} in BETTER_AUTH_SECRETS.`,
			);
		}
		return { version, value };
	});
	return entries;
}

export function validateSecretsArray(
	secrets: Array<{ version: number; value: string }>,
	logger: ReturnType<typeof createLogger>,
): void {
	if (secrets.length === 0) {
		throw new BetterAuthError(
			"`secrets` array must contain at least one entry.",
		);
	}
	const seen = new Set<number>();
	for (const s of secrets) {
		const rawVersion = String(s.version).trim();
		const version = Number(rawVersion);
		if (
			!/^(?:0|[1-9]\d*)$/.test(rawVersion) ||
			!Number.isSafeInteger(version)
		) {
			throw new BetterAuthError(
				`Invalid version ${s.version} in \`secrets\`. Version must be a non-negative integer.`,
			);
		}
		if (!s.value) {
			throw new BetterAuthError(
				`Empty secret value for version ${version} in \`secrets\`.`,
			);
		}
		if (isProduction && s.value === DEFAULT_SECRET) {
			throw new BetterAuthError(
				`You are using the default secret for version ${version}. Replace it in \`secrets\` or \`BETTER_AUTH_SECRETS\`.`,
			);
		}
		if (seen.has(version)) {
			throw new BetterAuthError(
				`Duplicate version ${version} in \`secrets\`. Each version must be unique.`,
			);
		}
		seen.add(version);
	}
	const current = secrets[0]!;
	if (current.value.length < 32) {
		logger.warn(
			`[better-auth] Warning: the current secret (version ${current.version}) should be at least 32 characters long for adequate security.`,
		);
	}
	const entropy = estimateEntropy(current.value);
	if (entropy < 120) {
		logger.warn(
			"[better-auth] Warning: the current secret appears low-entropy. Use a randomly generated secret for production.",
		);
	}
}

export function buildSecretConfig(
	secrets: Array<{ version: number; value: string }>,
	legacySecret: string,
): SecretConfig {
	const keys = new Map<number, string>();
	for (const s of secrets) {
		keys.set(parseInt(String(s.version), 10), s.value);
	}
	return {
		keys,
		currentVersion: parseInt(String(secrets[0]!.version), 10),
		legacySecret:
			legacySecret && legacySecret !== DEFAULT_SECRET
				? legacySecret
				: undefined,
	};
}
