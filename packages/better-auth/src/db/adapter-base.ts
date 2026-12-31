import type { BetterAuthOptions } from "@better-auth/core";
import { getAuthTables } from "@better-auth/core/db";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { logger } from "@better-auth/core/env";
import type { MemoryDB } from "@better-auth/memory-adapter";

export function isBunSqlDatabase(
	database: BetterAuthOptions["database"],
): boolean {
	return (
		typeof database === "function" &&
		"reserve" in database &&
		"unsafe" in database &&
		"close" in database &&
		typeof database.reserve === "function" &&
		typeof database.unsafe === "function" &&
		typeof database.close === "function"
	);
}

export async function getBaseAdapter(
	options: BetterAuthOptions,
	handleDirectDatabase: (
		options: BetterAuthOptions,
	) => Promise<DBAdapter<BetterAuthOptions>>,
): Promise<DBAdapter<BetterAuthOptions>> {
	let adapter: DBAdapter<BetterAuthOptions>;

	if (!options.database) {
		const tables = getAuthTables(options);
		const memoryDB = Object.keys(tables).reduce<MemoryDB>((acc, key) => {
			acc[key] = [];
			return acc;
		}, {});
		const { memoryAdapter } = await import("@better-auth/memory-adapter");
		adapter = memoryAdapter(memoryDB)(options);
	} else if (
		typeof options.database === "function" &&
		!isBunSqlDatabase(options.database)
	) {
		adapter = options.database(options);
	} else {
		adapter = await handleDirectDatabase(options);
	}

	// patch for 1.3.x to ensure we have a transaction function in the adapter
	if (!adapter.transaction) {
		logger.warn(
			"Adapter does not correctly implement transaction function, patching it automatically. Please update your adapter implementation.",
		);
		adapter.transaction = async (cb) => {
			return cb(adapter);
		};
	}

	return adapter;
}
