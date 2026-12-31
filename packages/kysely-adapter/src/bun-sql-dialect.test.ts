import type { BunSqlClient, BunSqlReservedConnection } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { Kysely, sql } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { BunSqlDialect } from "./bun-sql-dialect";
import { createKyselyAdapter, getKyselyDatabaseType } from "./dialect";

type MockResult<T = Record<string, unknown>> = T[] & {
	affectedRows?: number | bigint;
	count?: number | bigint;
	lastInsertRowid?: number | bigint;
};

function createMockBunSql(options?: {
	adapter?: string;
	unsafeImpl?: (query: string, params?: unknown[]) => Promise<MockResult>;
	reservedUnsafeImpl?: (
		query: string,
		params?: unknown[],
	) => Promise<MockResult>;
}) {
	const reservedUnsafe = vi.fn(
		options?.reservedUnsafeImpl ?? (async () => [] as MockResult),
	);
	const release = vi.fn();
	const reserved: BunSqlReservedConnection = {
		unsafe: reservedUnsafe as BunSqlReservedConnection["unsafe"],
		release,
	};

	const unsafe = vi.fn(options?.unsafeImpl ?? (async () => [] as MockResult));
	const reserve = vi.fn(async () => reserved);
	const connect = vi.fn(async () => {
		throw new Error("pg.Pool connect() should not be called on Bun.SQL");
	});
	const close = vi.fn(async () => {});

	const callable = vi.fn(async () => []) as unknown as BunSqlClient & {
		connect: typeof connect;
	};
	Object.assign(callable, {
		options:
			options?.adapter !== undefined ? { adapter: options.adapter } : undefined,
		unsafe,
		reserve,
		connect,
		close,
	});

	return {
		client: callable,
		unsafe,
		reserve,
		connect,
		close,
		reserved,
		reservedUnsafe,
		release,
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12020
 */
describe("BunSqlDialect and Bun.SQL detection", () => {
	it("detects a callable Bun.SQL instance as postgres with transaction support instead of pg.Pool", async ({
		onTestFinished,
	}) => {
		const mock = createMockBunSql({
			adapter: "postgres",
			unsafeImpl: async () => [{ id: "u1" }],
		});

		expect(getKyselyDatabaseType(mock.client)).toBe("postgres");

		const { kysely, databaseType, transaction } = await createKyselyAdapter({
			database: mock.client,
		});
		expect(kysely).not.toBeNull();
		onTestFinished(() => kysely!.destroy());

		expect(databaseType).toBe("postgres");
		expect(transaction).toBe(true);

		const rows = await kysely!.selectFrom("user").select("id").execute();
		expect(rows).toEqual([{ id: "u1" }]);
		expect(mock.connect).not.toHaveBeenCalled();
		expect(mock.unsafe).toHaveBeenCalledWith('select "id" from "user"', []);
	});

	it("runs standalone queries through sql.unsafe() without calling sql.reserve() and converts affected row counts", async ({
		onTestFinished,
	}) => {
		const updateResult = Object.assign([] as Record<string, unknown>[], {
			count: 3,
		});
		const mock = createMockBunSql({
			adapter: "postgres",
			unsafeImpl: async () => updateResult,
		});
		const db = new Kysely<{ user: { id: string; name: string } }>({
			dialect: new BunSqlDialect({ sql: mock.client }),
		});
		onTestFinished(() => db.destroy());

		const result = await db
			.updateTable("user")
			.set({ name: "Ada" })
			.where("id", "=", "u1")
			.executeTakeFirst();

		expect(mock.reserve).not.toHaveBeenCalled();
		expect(mock.unsafe).toHaveBeenCalledWith(
			'update "user" set "name" = $1 where "id" = $2',
			["Ada", "u1"],
		);
		expect(result.numUpdatedRows).toBe(3n);
	});

	it("reserves one connection for a transaction, runs begin/queries/commit on it, and releases it", async ({
		onTestFinished,
	}) => {
		const mock = createMockBunSql({
			adapter: "postgres",
			reservedUnsafeImpl: async (query) => {
				if (query.startsWith("select")) {
					return [{ id: "u1" }];
				}
				return [];
			},
		});
		const db = new Kysely<{ user: { id: string } }>({
			dialect: new BunSqlDialect({ sql: mock.client }),
		});
		onTestFinished(() => db.destroy());

		const rows = await db.transaction().execute(async (trx) => {
			return trx
				.selectFrom("user")
				.select("id")
				.where("id", "=", "u1")
				.execute();
		});

		expect(rows).toEqual([{ id: "u1" }]);
		expect(mock.reserve).toHaveBeenCalledTimes(1);
		expect(mock.unsafe).not.toHaveBeenCalled();
		expect(mock.reservedUnsafe.mock.calls).toEqual([
			["begin", []],
			['select "id" from "user" where "id" = $1', ["u1"]],
			["commit", []],
		]);
		expect(mock.release).toHaveBeenCalledTimes(1);
	});

	it("rolls back and releases the reserved connection when a transaction query throws", async ({
		onTestFinished,
	}) => {
		const mock = createMockBunSql({
			adapter: "postgres",
			reservedUnsafeImpl: async (query) => {
				if (query.startsWith("insert")) {
					throw new Error("constraint violation");
				}
				return [];
			},
		});
		const db = new Kysely<{ user: { id: string } }>({
			dialect: new BunSqlDialect({ sql: mock.client }),
		});
		onTestFinished(() => db.destroy());

		await expect(
			db.transaction().execute(async (trx) => {
				await trx.insertInto("user").values({ id: "u1" }).execute();
			}),
		).rejects.toThrow("constraint violation");

		expect(mock.reserve).toHaveBeenCalledTimes(1);
		expect(mock.reservedUnsafe.mock.calls).toEqual([
			["begin", []],
			['insert into "user" ("id") values ($1)', ["u1"]],
			["rollback", []],
		]);
		expect(mock.release).toHaveBeenCalledTimes(1);
	});

	it("still releases the reserved connection if rollback itself throws", async ({
		onTestFinished,
	}) => {
		const mock = createMockBunSql({
			adapter: "postgres",
			reservedUnsafeImpl: async (query) => {
				if (query === "rollback") {
					throw new Error("rollback failed");
				}
				if (query.startsWith("delete")) {
					throw new Error("query failed");
				}
				return [];
			},
		});
		const db = new Kysely<{ user: { id: string } }>({
			dialect: new BunSqlDialect({ sql: mock.client }),
		});
		onTestFinished(() => db.destroy());

		await expect(
			db.transaction().execute(async (trx) => {
				await trx.deleteFrom("user").where("id", "=", "u1").execute();
			}),
		).rejects.toThrow("rollback failed");

		expect(mock.release).toHaveBeenCalledTimes(1);
	});

	it("closes the underlying Bun.SQL client on destroy()", async () => {
		const mock = createMockBunSql({ adapter: "postgres" });
		const db = new Kysely<Record<string, never>>({
			dialect: new BunSqlDialect({ sql: mock.client }),
		});

		await sql`select 1`.execute(db);
		await db.destroy();
		expect(mock.close).toHaveBeenCalledTimes(1);
	});

	it("supports mysql adapter with MySQL SQL compilation and affectedRows metadata", async ({
		onTestFinished,
	}) => {
		const insertResult = Object.assign([] as Record<string, unknown>[], {
			affectedRows: 1,
			lastInsertRowid: 42,
		});
		const mock = createMockBunSql({
			adapter: "mysql",
			unsafeImpl: async () => insertResult,
		});

		expect(getKyselyDatabaseType(mock.client)).toBe("mysql");

		const { kysely, databaseType, transaction } = await createKyselyAdapter({
			database: mock.client,
		});
		expect(kysely).not.toBeNull();
		onTestFinished(() => kysely!.destroy());

		expect(databaseType).toBe("mysql");
		expect(transaction).toBe(true);

		const result = await kysely!
			.insertInto("user")
			.values({ id: "u1" })
			.executeTakeFirst();

		expect(mock.unsafe).toHaveBeenCalledWith(
			"insert into `user` (`id`) values (?)",
			["u1"],
		);
		expect(result.numInsertedOrUpdatedRows).toBe(1n);
		expect(result.insertId).toBe(42n);
	});

	it("supports mariadb adapter with MySQL SQL compilation and affectedRows metadata", async ({
		onTestFinished,
	}) => {
		const insertResult = Object.assign([] as Record<string, unknown>[], {
			affectedRows: 2,
			lastInsertRowid: 99,
		});
		const mock = createMockBunSql({
			adapter: "mariadb",
			unsafeImpl: async () => insertResult,
		});

		expect(getKyselyDatabaseType(mock.client)).toBe("mysql");

		const { kysely, databaseType, transaction } = await createKyselyAdapter({
			database: mock.client,
		});
		expect(kysely).not.toBeNull();
		onTestFinished(() => kysely!.destroy());

		expect(databaseType).toBe("mysql");
		expect(transaction).toBe(true);

		const result = await kysely!
			.insertInto("user")
			.values({ id: "u2" })
			.executeTakeFirst();

		expect(mock.unsafe).toHaveBeenCalledWith(
			"insert into `user` (`id`) values (?)",
			["u2"],
		);
		expect(result.numInsertedOrUpdatedRows).toBe(2n);
		expect(result.insertId).toBe(99n);
	});

	it("rejects Bun.SQL with the sqlite adapter cleanly with BetterAuthError", async () => {
		const mock = createMockBunSql({ adapter: "sqlite" });

		expect(getKyselyDatabaseType(mock.client)).toBe("sqlite");

		await expect(
			createKyselyAdapter({ database: mock.client }),
		).rejects.toThrow(BetterAuthError);
		await expect(
			createKyselyAdapter({ database: mock.client }),
		).rejects.toThrow('Bun.SQL with the "sqlite" adapter is not supported');
	});

	it("rejects unknown Bun.SQL adapters cleanly with BetterAuthError", async () => {
		const mock = createMockBunSql({ adapter: "oracle" });

		expect(getKyselyDatabaseType(mock.client)).toBeNull();

		await expect(
			createKyselyAdapter({ database: mock.client }),
		).rejects.toThrow(BetterAuthError);
		await expect(
			createKyselyAdapter({ database: mock.client }),
		).rejects.toThrow(
			'Unsupported Bun.SQL adapter "oracle". Supported adapters are "postgres", "mysql", and "mariadb".',
		);
	});

	it("does not detect a callable object missing close() as a Bun.SQL client", () => {
		const partial = Object.assign(vi.fn(), {
			reserve: vi.fn(),
			unsafe: vi.fn(),
		});

		expect(getKyselyDatabaseType(partial as never)).toBeNull();
	});

	it("defaults to postgres when options.adapter is omitted", async ({
		onTestFinished,
	}) => {
		const mock = createMockBunSql();

		expect(getKyselyDatabaseType(mock.client)).toBe("postgres");

		const { kysely, databaseType, transaction } = await createKyselyAdapter({
			database: mock.client,
		});
		expect(kysely).not.toBeNull();
		onTestFinished(() => kysely!.destroy());

		expect(databaseType).toBe("postgres");
		expect(transaction).toBe(true);

		await sql`select 1`.execute(kysely!);
		expect(mock.unsafe).toHaveBeenCalledWith("select 1", []);
	});
});
