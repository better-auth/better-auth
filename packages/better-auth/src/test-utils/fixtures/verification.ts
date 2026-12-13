import type { SecondaryStorage } from "@better-auth/core/db";

export function createSecondaryStorage(): SecondaryStorage {
	const values = new Map<string, string>();
	return {
		get: (key) => values.get(key) ?? null,
		getAndDelete: (key) => {
			const value = values.get(key) ?? null;
			values.delete(key);
			return value;
		},
		increment: (key) => {
			const value = Number(values.get(key) ?? 0) + 1;
			values.set(key, String(value));
			return value;
		},
		set: (key, value) => {
			values.set(key, value);
		},
		delete: (key) => {
			values.delete(key);
		},
	};
}

export const verificationStorages = [
	"database",
	"database with custom ids",
	"database with hashed identifiers",
	"secondary",
	"secondary with hashed identifiers",
	"mirrored",
] as const;

export function verificationStorageOptions(
	storage: (typeof verificationStorages)[number],
) {
	const hashed = storage.endsWith("hashed identifiers");
	return {
		...(storage === "database with custom ids"
			? {
					advanced: {
						database: { generateId: () => crypto.randomUUID() },
					},
				}
			: {}),
		...(storage.startsWith("secondary") || storage === "mirrored"
			? { secondaryStorage: createSecondaryStorage() }
			: {}),
		verification: {
			...(hashed ? { storeIdentifier: "hashed" as const } : {}),
			...(storage === "mirrored" ? { storeInDatabase: true } : {}),
		},
	};
}

export function createGate() {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: () => released.resolve(),
		hold() {
			started.resolve();
			return released.promise;
		},
	};
}
