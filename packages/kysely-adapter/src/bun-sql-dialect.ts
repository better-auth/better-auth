import type { BunSqlClient, BunSqlReservedConnection } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import type {
	DatabaseConnection,
	DatabaseIntrospector,
	Dialect,
	DialectAdapter,
	Driver,
	Kysely,
	QueryCompiler,
	QueryResult,
	TransactionSettings,
} from "kysely";
import {
	CompiledQuery,
	MysqlAdapter,
	MysqlIntrospector,
	MysqlQueryCompiler,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
} from "kysely";

export type { BunSqlClient, BunSqlReservedConnection };

type SupportedBunSqlAdapter = "postgres" | "mysql";

interface BunSqlResultMetadata {
	affectedRows?: number | bigint | string | null | undefined;
	count?: number | bigint | string | null | undefined;
	lastInsertRowid?: number | bigint | string | null | undefined;
}

function toBigInt(value: unknown): bigint | undefined {
	if (typeof value === "bigint") {
		return value;
	}
	if (typeof value === "number" && Number.isInteger(value)) {
		return BigInt(value);
	}
	if (typeof value === "string" && /^-?\d+$/.test(value)) {
		return BigInt(value);
	}
	return undefined;
}

function resolveBunSqlAdapter(sql: BunSqlClient): SupportedBunSqlAdapter {
	const adapter = sql.options?.adapter ?? "postgres";
	if (adapter === "postgres") {
		return "postgres";
	}
	if (adapter === "mysql" || adapter === "mariadb") {
		return "mysql";
	}
	throw new BetterAuthError(
		adapter === "sqlite"
			? 'Bun.SQL with the "sqlite" adapter is not supported by the Kysely adapter. Pass a "bun:sqlite" Database instance instead.'
			: `Unsupported Bun.SQL adapter "${adapter}". Supported adapters are "postgres", "mysql", and "mariadb".`,
	);
}

/**
 * Config for the Bun.SQL Kysely dialect.
 */
export interface BunSqlDialectConfig {
	sql: BunSqlClient;
}

class BunSqlConnection implements DatabaseConnection {
	readonly #sql: BunSqlClient;
	#reserved: BunSqlReservedConnection | undefined;

	constructor(sql: BunSqlClient) {
		this.#sql = sql;
	}

	setReserved(reserved: BunSqlReservedConnection): void {
		this.#reserved = reserved;
	}

	async release(): Promise<void> {
		const reserved = this.#reserved;
		this.#reserved = undefined;
		if (reserved) {
			await reserved.release();
		}
	}

	async executeQuery<O>(compiledQuery: CompiledQuery): Promise<QueryResult<O>> {
		const executor = this.#reserved ?? this.#sql;
		const result = await executor.unsafe<O[] & BunSqlResultMetadata>(
			compiledQuery.sql,
			[...compiledQuery.parameters],
		);
		const rows = Array.isArray(result) ? result : [];
		const numAffectedRows =
			toBigInt(result?.affectedRows) ?? toBigInt(result?.count);
		const insertId = toBigInt(result?.lastInsertRowid);

		return {
			rows,
			...(numAffectedRows !== undefined ? { numAffectedRows } : {}),
			...(insertId !== undefined ? { insertId } : {}),
		};
	}

	async *streamQuery<O>(): AsyncIterableIterator<QueryResult<O>> {
		throw new Error("Streaming query is not supported by the Bun.SQL driver.");
	}
}

class BunSqlDriver implements Driver {
	readonly #sql: BunSqlClient;
	readonly #adapter: SupportedBunSqlAdapter;

	constructor(sql: BunSqlClient, adapter: SupportedBunSqlAdapter) {
		this.#sql = sql;
		this.#adapter = adapter;
	}

	async init(): Promise<void> {}

	async acquireConnection(): Promise<DatabaseConnection> {
		return new BunSqlConnection(this.#sql);
	}

	async beginTransaction(
		connection: DatabaseConnection,
		settings: TransactionSettings,
	): Promise<void> {
		if (!(connection instanceof BunSqlConnection)) {
			throw new BetterAuthError("Expected a BunSqlConnection instance.");
		}
		const reserved = await this.#sql.reserve();
		connection.setReserved(reserved);
		try {
			if (settings.isolationLevel || settings.accessMode) {
				if (this.#adapter === "mysql") {
					const parts: string[] = [];
					if (settings.isolationLevel) {
						parts.push(`isolation level ${settings.isolationLevel}`);
					}
					if (settings.accessMode) {
						parts.push(settings.accessMode);
					}
					await connection.executeQuery(
						CompiledQuery.raw(`set transaction ${parts.join(", ")}`),
					);
					await connection.executeQuery(CompiledQuery.raw("begin"));
				} else {
					let sql = "start transaction";
					if (settings.isolationLevel) {
						sql += ` isolation level ${settings.isolationLevel}`;
					}
					if (settings.accessMode) {
						sql += ` ${settings.accessMode}`;
					}
					await connection.executeQuery(CompiledQuery.raw(sql));
				}
			} else {
				await connection.executeQuery(CompiledQuery.raw("begin"));
			}
		} catch (error) {
			await connection.release();
			throw error;
		}
	}

	async commitTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw("commit"));
	}

	async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw("rollback"));
	}

	async releaseConnection(connection: DatabaseConnection): Promise<void> {
		if (connection instanceof BunSqlConnection) {
			await connection.release();
		}
	}

	async destroy(): Promise<void> {
		await this.#sql.close();
	}
}

/**
 * Kysely dialect backed by a `Bun.SQL` client instance.
 *
 * Standalone queries execute directly on Bun's native connection pool via
 * `sql.unsafe()`, while transactions pin a single connection via `sql.reserve()`
 * and release it when the transaction completes or fails.
 */
export class BunSqlDialect implements Dialect {
	readonly #sql: BunSqlClient;
	readonly #adapter: SupportedBunSqlAdapter;

	constructor(config: BunSqlDialectConfig) {
		this.#sql = config.sql;
		this.#adapter = resolveBunSqlAdapter(config.sql);
	}

	createDriver(): Driver {
		return new BunSqlDriver(this.#sql, this.#adapter);
	}

	createQueryCompiler(): QueryCompiler {
		return this.#adapter === "mysql"
			? new MysqlQueryCompiler()
			: new PostgresQueryCompiler();
	}

	createAdapter(): DialectAdapter {
		return this.#adapter === "mysql"
			? new MysqlAdapter()
			: new PostgresAdapter();
	}

	createIntrospector(db: Kysely<any>): DatabaseIntrospector {
		return this.#adapter === "mysql"
			? new MysqlIntrospector(db)
			: new PostgresIntrospector(db);
	}
}
