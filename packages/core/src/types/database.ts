type D1Result<T> = {
	results: T[];
	meta: {
		changes: number;
		last_row_id: number;
	};
};

interface D1PreparedStatement {
	bind(...values: unknown[]): D1PreparedStatement;
	all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

/**
 * A Cloudflare D1-compatible database.
 */
export interface D1Database {
	prepare(query: string): D1PreparedStatement;
	batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
	exec(query: string): Promise<unknown>;
}

/**
 * A reserved connection handle returned by `Bun.SQL.prototype.reserve()`.
 */
export interface BunSqlReservedConnection {
	unsafe<T = any>(query: string, values?: any[]): Promise<T>;
	release(): void | Promise<void>;
}

/**
 * Structural interface for a `Bun.SQL` client instance.
 *
 * Defined structurally without a call signature so `@better-auth/core` and
 * `@better-auth/kysely-adapter` do not emit `import("bun")` references into
 * published `.d.ts` files and `DBAdapterInstance` keeps contextual parameter
 * typing in `BetterAuthOptions["database"]`.
 */
export interface BunSqlClient {
	readonly options?:
		| {
				readonly adapter?: string | undefined;
		  }
		| undefined;
	unsafe<T = any>(query: string, values?: any[]): Promise<T>;
	reserve(): Promise<BunSqlReservedConnection>;
	close(options?: { timeout?: number }): Promise<void>;
}
