import type { BetterAuthOptions } from "@better-auth/core";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { describe, expect, it } from "vitest";
import type { MemoryDB } from "./memory-adapter";
import { memoryAdapter } from "./memory-adapter";

/**
 * A self-contained plugin model with loosely-typed optional fields. Using a
 * custom table keeps these adapter-fidelity tests independent of the auth
 * user/session schema and its required-field validation.
 */
const widgetPlugin = {
	id: "widget-test",
	schema: {
		widget: {
			fields: {
				name: { type: "string" as const, required: false },
				tag: { type: "string" as const, required: false },
				count: { type: "number" as const, required: false },
				remaining: { type: "number" as const, required: false },
			},
		},
	},
};

const options: BetterAuthOptions = {
	plugins: [widgetPlugin as any],
};

function setup(): { db: MemoryDB; adapter: DBAdapter<BetterAuthOptions> } {
	const db: MemoryDB = { widget: [] };
	const adapter = memoryAdapter(db)(options);
	return { db, adapter };
}

async function seedWidget(
	adapter: DBAdapter<BetterAuthOptions>,
	id: string,
	name: string,
) {
	return adapter.create({
		model: "widget",
		data: { id, name },
		forceAllowId: true,
	});
}

describe("findMany with select", () => {
	it("sorts by a field that is not selected", async () => {
		const { adapter } = setup();
		for (const [id, count] of [
			["b", 2],
			["c", 3],
			["a", 1],
		] as const) {
			await adapter.create({
				model: "widget",
				data: { id, name: `widget-${id}`, count },
				forceAllowId: true,
			});
		}

		const widgets = await adapter.findMany<{ name: string; count?: number }>({
			model: "widget",
			select: ["name"],
			sortBy: { field: "count", direction: "desc" },
			limit: 2,
		});

		expect(widgets.map((widget) => widget.name)).toEqual([
			"widget-c",
			"widget-b",
		]);
		expect(widgets[0]?.count).toBeUndefined();
	});

	it("returns every joined row when the id is not selected", async () => {
		const db: MemoryDB = { user: [], session: [] };
		const adapter = memoryAdapter(db)({
			advanced: { database: { joins: true } },
		});
		const now = new Date();
		for (const name of ["ada", "grace"]) {
			await adapter.create({
				model: "user",
				data: {
					id: name,
					name,
					email: `${name}@example.com`,
					emailVerified: false,
					createdAt: now,
					updatedAt: now,
				},
				forceAllowId: true,
			});
			await adapter.create({
				model: "session",
				data: {
					id: `session-${name}`,
					token: `token-${name}`,
					userId: name,
					expiresAt: new Date(now.getTime() + 60_000),
					createdAt: now,
					updatedAt: now,
				},
				forceAllowId: true,
			});
		}

		const sessions = await adapter.findMany<{
			token: string;
			user: { email: string };
		}>({
			model: "session",
			select: ["token"],
			join: { user: true },
		});

		expect(
			sessions.map((session) => [session.token, session.user.email]),
		).toEqual([
			["token-ada", "ada@example.com"],
			["token-grace", "grace@example.com"],
		]);
	});
});

it("keeps model identity when a custom name matches another schema key", async () => {
	const db: MemoryDB = { account: [], identity: [], session: [] };
	const adapter = memoryAdapter(db)({
		user: { modelName: "account" },
		account: { modelName: "identity" },
		advanced: { database: { joins: true } },
	});

	await adapter.create({
		model: "user",
		data: {
			id: "user-id",
			name: "Ada",
			email: "ada@example.com",
			emailVerified: false,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
		forceAllowId: true,
	});
	await adapter.create({
		model: "session",
		data: {
			id: "session-id",
			token: "session-token",
			userId: "user-id",
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		},
		forceAllowId: true,
	});

	const session = await adapter.findOne<{
		user: { email: string };
	}>({
		model: "session",
		where: [{ field: "id", value: "session-id" }],
		join: { user: true },
	});

	expect(session?.user.email).toBe("ada@example.com");
});

describe("memory adapter singular mutation with empty predicate", () => {
	it("singular update with an empty where is a no-op and leaves every row untouched", async () => {
		const { adapter } = setup();
		await seedWidget(adapter, "1", "alice");
		await seedWidget(adapter, "2", "bob");

		const result = await adapter.update({
			model: "widget",
			where: [],
			update: { name: "overwritten" },
		});

		expect(result).toBeNull();
		const rows = await adapter.findMany<{ id: string; name: string }>({
			model: "widget",
		});
		expect(rows.map((r) => r.name).sort()).toEqual(["alice", "bob"]);
	});

	it("singular delete with an empty where is a no-op and removes no rows", async () => {
		const { adapter } = setup();
		await seedWidget(adapter, "1", "alice");
		await seedWidget(adapter, "2", "bob");

		await adapter.delete({ model: "widget", where: [] });

		const rows = await adapter.findMany<{ id: string }>({ model: "widget" });
		expect(rows).toHaveLength(2);
	});
});

describe("memory adapter updateMany return shape", () => {
	it("returns the number of affected rows, not a record", async () => {
		const { adapter } = setup();
		await seedWidget(adapter, "1", "alice");
		await seedWidget(adapter, "2", "bob");
		await seedWidget(adapter, "3", "carol");

		const affected = await adapter.updateMany({
			model: "widget",
			where: [{ field: "tag", value: "x" }],
			update: { tag: "x" },
		});
		expect(affected).toBe(0);

		const matched = await adapter.updateMany({
			model: "widget",
			where: [
				{ field: "id", value: "1", connector: "OR" },
				{ field: "id", value: "2", connector: "OR" },
			],
			update: { tag: "grouped" },
		});
		expect(matched).toBe(2);

		const all = await adapter.updateMany({
			model: "widget",
			where: [],
			update: { tag: "everyone" },
		});
		expect(all).toBe(3);
	});
});

describe("memory adapter incrementOne", () => {
	it("applies a positive delta and returns the updated row", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", count: 5 },
			forceAllowId: true,
		});

		const updated = await adapter.incrementOne<{ id: string; count: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
			increment: { count: 3 },
		});

		expect(updated?.count).toBe(8);
		const row = await adapter.findOne<{ count: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
		});
		expect(row?.count).toBe(8);
	});

	it("applies a negative delta to decrement", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", remaining: 2 },
			forceAllowId: true,
		});

		const updated = await adapter.incrementOne<{ remaining: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
			increment: { remaining: -1 },
		});

		expect(updated?.remaining).toBe(1);
	});

	it("treats a missing counter field as zero before applying the delta", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice" },
			forceAllowId: true,
		});

		const updated = await adapter.incrementOne<{ count: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
			increment: { count: 4 },
		});

		expect(updated?.count).toBe(4);
	});

	it("applies absolute set assignments alongside increments", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", count: 1 },
			forceAllowId: true,
		});

		const updated = await adapter.incrementOne<{
			count: number;
			tag: string;
		}>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
			increment: { count: 1 },
			set: { tag: "touched" },
		});

		expect(updated?.count).toBe(2);
		expect(updated?.tag).toBe("touched");
	});

	it("mutates only the single guarded row matching the where clause", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", count: 0 },
			forceAllowId: true,
		});
		await adapter.create({
			model: "widget",
			data: { id: "2", name: "bob", count: 0 },
			forceAllowId: true,
		});

		await adapter.incrementOne({
			model: "widget",
			where: [{ field: "id", value: "1" }],
			increment: { count: 10 },
		});

		const rows = await adapter.findMany<{ id: string; count: number }>({
			model: "widget",
		});
		const byId = Object.fromEntries(rows.map((r) => [r.id, r.count]));
		expect(byId["1"]).toBe(10);
		expect(byId["2"]).toBe(0);
	});

	it("when the guard matches no row, returns null and mutates nothing", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", remaining: 0 },
			forceAllowId: true,
		});

		// The guard `remaining > 0` excludes the row, so no mutation may occur.
		const updated = await adapter.incrementOne<{ remaining: number }>({
			model: "widget",
			where: [
				{ field: "id", value: "1" },
				{ field: "remaining", value: 0, operator: "gt" },
			],
			increment: { remaining: -1 },
		});

		expect(updated).toBeNull();
		const row = await adapter.findOne<{ remaining: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
		});
		expect(row?.remaining).toBe(0);
	});

	it("participates in copy-on-write so a failed transaction discards the increment", async () => {
		const { adapter } = setup();
		await adapter.create({
			model: "widget",
			data: { id: "1", name: "alice", count: 5 },
			forceAllowId: true,
		});

		const failed = await adapter
			.transaction(async (trx) => {
				await trx.incrementOne({
					model: "widget",
					where: [{ field: "id", value: "1" }],
					increment: { count: 100 },
				});
				throw new Error("Simulated failure");
			})
			.catch((error) => error);

		expect(failed).toBeInstanceOf(Error);
		const row = await adapter.findOne<{ count: number }>({
			model: "widget",
			where: [{ field: "id", value: "1" }],
		});
		expect(row?.count).toBe(5);
	});
});

describe("memory adapter transaction isolation", () => {
	it("a failing transaction must not erase a write made by a concurrent in-flight operation", async () => {
		const { adapter } = setup();

		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		const failingTransaction = adapter
			.transaction(async (tx) => {
				await tx.create({
					model: "widget",
					data: { id: "tx", name: "in-transaction" },
					forceAllowId: true,
				});
				// Yield so the concurrent write below lands on the live db before
				// this transaction rolls back.
				await gate;
				throw new Error("Simulated failure");
			})
			.catch((error) => error);

		// Concurrent write against the live db while the transaction is in flight.
		await seedWidget(adapter, "outside", "outside-write");
		releaseGate();

		const error = await failingTransaction;
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe("Simulated failure");

		const rows = await adapter.findMany<{ id: string; name: string }>({
			model: "widget",
		});
		// The rollback discarded the transaction's own write but preserved the
		// concurrent outside write.
		expect(rows.map((r) => r.id).sort()).toEqual(["outside"]);
	});

	it("a committing transaction must not erase a write made by a concurrent in-flight operation", async () => {
		const { adapter } = setup();

		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		const committingTransaction = adapter.transaction(async (tx) => {
			await tx.create({
				model: "widget",
				data: { id: "tx", name: "in-transaction" },
				forceAllowId: true,
			});
			// Yield so the concurrent write below lands on the live db before
			// this transaction commits.
			await gate;
			return "committed";
		});

		// Concurrent write against the live db while the transaction is in flight.
		await seedWidget(adapter, "outside", "outside-write");
		releaseGate();

		const result = await committingTransaction;
		expect(result).toBe("committed");

		const rows = await adapter.findMany<{ id: string; name: string }>({
			model: "widget",
		});
		// The commit applied the transaction's own write and preserved the
		// concurrent outside write made while it was in flight.
		expect(rows.map((r) => r.id).sort()).toEqual(["outside", "tx"]);
	});

	it("a committing transaction's update to one row does not clobber a concurrent update to a different row", async () => {
		const { adapter } = setup();
		await seedWidget(adapter, "a", "a-original");
		await seedWidget(adapter, "b", "b-original");

		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		const tx = adapter.transaction(async (trx) => {
			await trx.update({
				model: "widget",
				where: [{ field: "id", value: "a" }],
				update: { name: "a-from-tx" },
			});
			await gate;
			return "done";
		});

		// Concurrent update of a different row while the transaction is in flight.
		await adapter.update({
			model: "widget",
			where: [{ field: "id", value: "b" }],
			update: { name: "b-from-outside" },
		});
		releaseGate();
		await tx;

		const rows = await adapter.findMany<{ id: string; name: string }>({
			model: "widget",
		});
		const byId = Object.fromEntries(rows.map((r) => [r.id, r.name]));
		expect(byId.a).toBe("a-from-tx");
		expect(byId.b).toBe("b-from-outside");
	});

	it("a committing transaction's delete is applied while a concurrent insert survives", async () => {
		const { adapter } = setup();
		await seedWidget(adapter, "doomed", "to-be-deleted");

		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});

		const tx = adapter.transaction(async (trx) => {
			await trx.delete({
				model: "widget",
				where: [{ field: "id", value: "doomed" }],
			});
			await gate;
			return "done";
		});

		await seedWidget(adapter, "fresh", "concurrent-insert");
		releaseGate();
		await tx;

		const rows = await adapter.findMany<{ id: string }>({ model: "widget" });
		expect(rows.map((r) => r.id).sort()).toEqual(["fresh"]);
	});

	it("uncommitted transaction writes are invisible to operations outside the transaction", async () => {
		const { adapter } = setup();

		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		let signalWriteDone: () => void = () => {};
		const writeDone = new Promise<void>((resolve) => {
			signalWriteDone = resolve;
		});

		const tx = adapter.transaction(async (trx) => {
			await trx.create({
				model: "widget",
				data: { id: "tx", name: "in-transaction" },
				forceAllowId: true,
			});
			// The transaction's write has landed in its scope; hold here so the
			// outside read below runs while the write is uncommitted.
			signalWriteDone();
			await gate;
			return "committed";
		});

		await writeDone;
		const observedDuringTransaction = (
			await adapter.findMany<{ id: string }>({ model: "widget" })
		).length;
		releaseGate();
		const result = await tx;

		expect(observedDuringTransaction).toBe(0);
		expect(result).toBe("committed");
		// After commit, the row is visible on the live db.
		const rows = await adapter.findMany<{ id: string }>({ model: "widget" });
		expect(rows.map((r) => r.id)).toEqual(["tx"]);
	});

	it("a committed transaction mutates the original db object in place", async () => {
		const { db, adapter } = setup();

		await adapter.transaction(async (trx) => {
			await trx.create({
				model: "widget",
				data: { id: "committed", name: "kept" },
				forceAllowId: true,
			});
		});

		// The reference the caller passed to memoryAdapter reflects the commit.
		expect(db.widget?.map((r) => r.id)).toEqual(["committed"]);
	});
});

/**
 * Serial ids follow database sequence semantics: a value is never reused
 * after a delete and is never handed to two overlapping transactions.
 *
 * @see https://www.sqlite.org/autoinc.html
 * @see https://www.postgresql.org/docs/current/functions-sequence.html
 */
describe("memory adapter serial ids", () => {
	it("does not reuse a stored serial id after a delete", async () => {
		const db: MemoryDB = { widget: [] };
		const adapter = memoryAdapter(db)({
			...options,
			advanced: { database: { generateId: "serial" } },
		});
		const first = await adapter.create({
			model: "widget",
			data: { name: "a" },
		});
		const second = await adapter.create({
			model: "widget",
			data: { name: "b" },
		});
		await adapter.delete({
			model: "widget",
			where: [{ field: "id", value: first.id }],
		});
		const third = await adapter.create({
			model: "widget",
			data: { name: "c" },
		});
		expect(third.id).not.toBe(second.id);
		expect(new Set(db.widget!.map((row) => row.id)).size).toBe(
			db.widget!.length,
		);
	});

	it("gives overlapping transactions distinct serial ids", async () => {
		const db: MemoryDB = { widget: [] };
		const adapter = memoryAdapter(db)({
			...options,
			advanced: { database: { generateId: "serial" } },
		});
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = adapter.transaction(async (tx) => {
			const row = await tx.create({ model: "widget", data: { name: "a" } });
			await gate;
			return row;
		});
		const second = adapter.transaction(async (tx) => {
			const row = await tx.create({ model: "widget", data: { name: "b" } });
			release();
			return row;
		});
		const [a, b] = await Promise.all([first, second]);
		expect(a.id).not.toBe(b.id);
		expect(db.widget!.map((row) => row.name).sort()).toEqual(["a", "b"]);
	});

	it("gives overlapping transactions from two adapters on one db distinct serial ids", async () => {
		const db: MemoryDB = { widget: [] };
		const serialOptions = {
			...options,
			advanced: { database: { generateId: "serial" as const } },
		};
		const first = memoryAdapter(db)(serialOptions);
		const second = memoryAdapter(db)(serialOptions);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const a = first.transaction(async (tx) => {
			const row = await tx.create({ model: "widget", data: { name: "a" } });
			await gate;
			return row;
		});
		const b = second.transaction(async (tx) => {
			const row = await tx.create({ model: "widget", data: { name: "b" } });
			release();
			return row;
		});
		const [rowA, rowB] = await Promise.all([a, b]);
		expect(rowA.id).not.toBe(rowB.id);
		expect(db.widget!.map((row) => row.name).sort()).toEqual(["a", "b"]);
	});
});

/**
 * Mixing default/`AND` conditions with `OR` must apply as
 * `(AND group) AND (OR group)`. A left-to-right fold lets any matching OR
 * clause pass a row that fails the AND group.
 *
 * @see https://github.com/better-auth/better-auth/issues/12536
 */
describe("memory adapter mixed AND/OR where clauses", () => {
	async function seedMixedWidgets(adapter: DBAdapter<BetterAuthOptions>) {
		for (const [id, name, tag] of [
			["1", "alice", "keep"],
			["2", "bob", "keep"],
			["3", "carol", "keep"],
			["4", "alice", "other"],
		] as const) {
			await adapter.create({
				model: "widget",
				data: { id, name, tag },
				forceAllowId: true,
			});
		}
	}

	const mixedWhere = [
		{ field: "tag", value: "keep" },
		{ field: "name", value: "alice", connector: "OR" as const },
		{ field: "name", value: "bob", connector: "OR" as const },
	];

	it("findMany applies the AND group and the OR group together", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const rows = await adapter.findMany<{ id: string }>({
			model: "widget",
			where: mixedWhere,
		});

		expect(rows.map((r) => r.id).sort()).toEqual(["1", "2"]);
	});

	it("findOne applies the AND group and the OR group together", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const row = await adapter.findOne<{ id: string }>({
			model: "widget",
			where: [
				{ field: "tag", value: "keep" },
				{ field: "name", value: "bob", connector: "OR" },
				{ field: "name", value: "carol", connector: "OR" },
			],
		});

		expect(row?.id).toBe("2");
	});

	it("deleteMany only removes rows matching both the AND and OR groups", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const removed = await adapter.deleteMany({
			model: "widget",
			where: mixedWhere,
		});

		expect(removed).toBe(2);
		const remaining = await adapter.findMany<{ id: string }>({
			model: "widget",
		});
		expect(remaining.map((r) => r.id).sort()).toEqual(["3", "4"]);
	});

	it("updateMany only touches rows matching both the AND and OR groups", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const affected = await adapter.updateMany({
			model: "widget",
			where: mixedWhere,
			update: { tag: "claimed" },
		});

		expect(affected).toBe(2);
		const claimed = await adapter.findMany<{ id: string }>({
			model: "widget",
			where: [{ field: "tag", value: "claimed" }],
		});
		expect(claimed.map((r) => r.id).sort()).toEqual(["1", "2"]);

		const carol = await adapter.findOne<{ tag: string }>({
			model: "widget",
			where: [{ field: "id", value: "3" }],
		});
		expect(carol?.tag).toBe("keep");
	});

	it("returns no rows when the AND group matches and the OR group misses", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const rows = await adapter.findMany<{ id: string }>({
			model: "widget",
			where: [
				{ field: "tag", value: "keep" },
				{ field: "name", value: "nobody", connector: "OR" },
			],
		});

		expect(rows).toEqual([]);
	});

	it("keeps pure AND where conjunctive", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const rows = await adapter.findMany<{ id: string }>({
			model: "widget",
			where: [
				{ field: "tag", value: "keep" },
				{ field: "name", value: "alice" },
			],
		});

		expect(rows.map((r) => r.id)).toEqual(["1"]);
	});

	it("keeps pure OR where disjunctive", async () => {
		const { adapter } = setup();
		await seedMixedWidgets(adapter);

		const rows = await adapter.findMany<{ id: string }>({
			model: "widget",
			where: [
				{ field: "name", value: "alice", connector: "OR" },
				{ field: "name", value: "bob", connector: "OR" },
			],
		});

		expect(rows.map((r) => r.id).sort()).toEqual(["1", "2", "4"]);
	});
});

it("throws an error when inserting a record with an existing id", async () => {
	const { db, adapter } = setup();
	await seedWidget(adapter, "w1", "first");

	await expect(
		adapter.create({
			model: "widget",
			data: { id: "w1", name: "second" },
			forceAllowId: true,
		}),
	).rejects.toThrow(/already exists/i);

	expect(db.widget?.filter((r) => r.id === "w1")).toHaveLength(1);
	expect(db.widget?.[0]?.name).toBe("first");
});

it("throws an error when inserting a duplicate id inside a transaction", async () => {
	const { db, adapter } = setup();
	await seedWidget(adapter, "w1", "first");

	await expect(
		adapter.transaction(async (tx) => {
			await tx.create({
				model: "widget",
				data: { id: "w1", name: "second" },
				forceAllowId: true,
			});
		}),
	).rejects.toThrow(/already exists/i);

	expect(db.widget?.filter((r) => r.id === "w1")).toHaveLength(1);
});

it("rejects committing a transaction when a concurrent operation created the same id", async () => {
	const { db, adapter } = setup();

	let releaseTx: () => void;
	const holdTx = new Promise<void>((r) => {
		releaseTx = r;
	});

	const inFlight = adapter.transaction(async (tx) => {
		await tx.create({
			model: "widget",
			data: { id: "w-concurrent", name: "from-tx" },
			forceAllowId: true,
		});
		await holdTx;
	});

	// Concurrent write directly on live db while transaction is in flight
	await adapter.create({
		model: "widget",
		data: { id: "w-concurrent", name: "concurrent-live" },
		forceAllowId: true,
	});

	// Now release tx to commit; it should throw conflict on commit
	releaseTx!();
	await expect(inFlight).rejects.toThrow(/already exists/i);

	// The live row remains preserved and wasn't overwritten
	expect(db.widget?.filter((r) => r.id === "w-concurrent")).toHaveLength(1);
	expect(db.widget?.[0]?.name).toBe("concurrent-live");
});

it("rejects the transaction that commits last when an overlapping transaction already created the same id", async () => {
	const { db, adapter } = setup();

	let releaseFirst: () => void;
	const firstHold = new Promise<void>((r) => {
		releaseFirst = r;
	});

	const tx1 = adapter.transaction(async (tx) => {
		await tx.create({
			model: "widget",
			data: { id: "w-overlap", name: "tx1" },
			forceAllowId: true,
		});
		await firstHold;
	});

	const tx2 = adapter.transaction(async (tx) => {
		await tx.create({
			model: "widget",
			data: { id: "w-overlap", name: "tx2" },
			forceAllowId: true,
		});
	});

	// tx2 commits first
	await tx2;

	// now release tx1 to commit
	releaseFirst!();
	await expect(tx1).rejects.toThrow(/already exists/i);

	expect(db.widget?.filter((r) => r.id === "w-overlap")).toHaveLength(1);
	expect(db.widget?.[0]?.name).toBe("tx2");
});
