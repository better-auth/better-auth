import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import type { StoreIdentifierOption } from "../types";

const defaultKeyHasher = async (identifier: string) => {
	const hash = await createHash("SHA-256").digest(
		new TextEncoder().encode(identifier),
	);
	return base64Url.encode(new Uint8Array(hash), { padding: false });
};

export async function processIdentifier(
	identifier: string,
	option: StoreIdentifierOption | undefined,
): Promise<string> {
	if (!option || option === "plain") {
		return identifier;
	}
	if (option === "hashed") {
		return defaultKeyHasher(identifier);
	}
	if (typeof option === "object" && "hash" in option) {
		return option.hash(identifier);
	}
	return identifier;
}

export function getStorageOption(
	identifier: string,
	config:
		| StoreIdentifierOption
		| {
				default: StoreIdentifierOption;
				overrides?: Record<string, StoreIdentifierOption>;
		  }
		| undefined,
): StoreIdentifierOption | undefined {
	if (!config) {
		return undefined;
	}

	if (typeof config === "object" && "default" in config) {
		// Every matching prefix is a prefix of the same identifier, so the longest
		// one is the most specific, whatever order the overrides are declared in.
		let match: string | undefined;
		for (const prefix of Object.keys(config.overrides ?? {})) {
			if (
				identifier.startsWith(prefix) &&
				(match === undefined || prefix.length > match.length)
			) {
				match = prefix;
			}
		}
		return match === undefined ? config.default : config.overrides?.[match];
	}

	return config;
}

function isStorageOption(option: unknown): boolean {
	if (option === "plain" || option === "hashed") {
		return true;
	}
	return (
		typeof option === "object" &&
		option !== null &&
		"hash" in option &&
		typeof option.hash === "function"
	);
}

/**
 * Lists the `verification.storeIdentifier` settings that hold an unrecognized
 * value, by option path. TypeScript rejects these, but a config read from JSON
 * or an environment variable can still carry one. `undefined` counts only
 * inside `default` and `overrides`, since the option itself may be left out.
 */
export function findInvalidStorageOptions(config: unknown): string[] {
	const path = "verification.storeIdentifier";
	if (typeof config !== "object" || config === null || !("default" in config)) {
		return config === undefined || isStorageOption(config) ? [] : [path];
	}
	const invalid = isStorageOption(config.default) ? [] : [`${path}.default`];
	const overrides = ("overrides" in config ? config.overrides : null) ?? {};
	if (typeof overrides !== "object" || Array.isArray(overrides)) {
		return [...invalid, `${path}.overrides`];
	}
	for (const [prefix, option] of Object.entries(overrides)) {
		if (!isStorageOption(option)) {
			invalid.push(`${path}.overrides["${prefix}"]`);
		}
	}
	return invalid;
}
