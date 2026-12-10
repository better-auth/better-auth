import { describe, expect, it, vi } from "vitest";
import { BetterAuthError } from "../error";
import type { DBAdapter } from "./adapter";
import {
	chunkArray,
	findAllPages,
	isPaginationProgressError,
} from "./paginate";

describe("chunkArray", () => {
	it("returns an empty array for empty input", () => {
		expect(chunkArray([])).toEqual([]);
	});

	it("splits exact multiples and partial trailing chunks at the default batch size", () => {
		const exact = Array.from({ length: 200 }, (_, i) => i);
		const exactChunks = chunkArray(exact);
		expect(exactChunks.map((c) => c.length)).toEqual([100, 100]);
		expect(exactChunks.flat()).toEqual(exact);

		const partial = Array.from({ length: 235 }, (_, i) => i);
		const partialChunks = chunkArray(partial);
		expect(partialChunks.map((c) => c.length)).toEqual([100, 100, 35]);
		expect(partialChunks.flat()).toEqual(partial);
	});
});

describe("findAllPages", () => {
	function createPagedAdapter(rows: Array<Record<string, unknown>>) {
		const findMany = vi.fn(
			async (args: {
				model: string;
				limit?: number | undefined;
				offset?: number | undefined;
				sortBy?: { field: string; direction: "asc" | "desc" } | undefined;
			}) => {
				const offset = args.offset ?? 0;
				const limit = args.limit ?? 100;
				return rows.slice(offset, offset + limit);
			},
		);
		return {
			adapter: { findMany } as unknown as Pick<DBAdapter, "findMany">,
			findMany,
		};
	}

	it("handles empty sets in a single query", async () => {
		const { adapter, findMany } = createPagedAdapter([]);
		const result = await findAllPages(adapter, { model: "session" });
		expect(result).toEqual([]);
		expect(findMany).toHaveBeenCalledTimes(1);
		expect(findMany).toHaveBeenCalledWith({
			model: "session",
			sortBy: { field: "id", direction: "asc" },
			limit: 100,
			offset: 0,
		});
	});

	it("stops after a single partial page without a trailing query", async () => {
		const rows = Array.from({ length: 5 }, (_, i) => ({ id: `row-${i}` }));
		const { adapter, findMany } = createPagedAdapter(rows);
		const result = await findAllPages<{ id: string }>(adapter, {
			model: "session",
		});
		expect(result).toEqual(rows);
		expect(findMany).toHaveBeenCalledTimes(1);
	});

	it("drains exact multiples and partial trailing pages past 100 rows", async () => {
		const exactRows = Array.from({ length: 200 }, (_, i) => ({
			id: `exact-${String(i).padStart(3, "0")}`,
		}));
		const exact = createPagedAdapter(exactRows);
		const exactResult = await findAllPages<{ id: string }>(exact.adapter, {
			model: "session",
		});
		expect(exactResult).toEqual(exactRows);
		expect(exact.findMany).toHaveBeenCalledTimes(3);

		const partialRows = Array.from({ length: 235 }, (_, i) => ({
			id: `partial-${String(i).padStart(3, "0")}`,
		}));
		const partial = createPagedAdapter(partialRows);
		const partialResult = await findAllPages<{ id: string }>(partial.adapter, {
			model: "session",
		});
		expect(partialResult).toEqual(partialRows);
		expect(partial.findMany).toHaveBeenCalledTimes(3);
		expect(partial.findMany.mock.calls.map((c) => c[0].offset)).toEqual([
			0, 100, 200,
		]);
	});

	it("deduplicates rows shifted across page boundaries by concurrent inserts", async () => {
		const backingRows = Array.from({ length: 5 }, (_, i) => ({
			id: `row-${String(i + 1).padStart(2, "0")}`,
		}));
		let callCount = 0;
		const findMany = vi.fn(
			async (args: { limit?: number; offset?: number }) => {
				callCount++;
				if (callCount === 2) {
					// Simulate a concurrent insert ahead of the current offset.
					backingRows.unshift({ id: "row-00" });
				}
				const offset = args.offset ?? 0;
				const limit = args.limit ?? 100;
				return backingRows.slice(offset, offset + limit);
			},
		);
		const adapter = { findMany } as unknown as Pick<DBAdapter, "findMany">;

		const result = await findAllPages<{ id: string }>(
			adapter,
			{ model: "session" },
			{ defaultPageSize: 2 },
		);

		expect(result.map((r) => r.id)).toEqual([
			"row-01",
			"row-02",
			"row-03",
			"row-04",
			"row-05",
		]);
	});

	it("completes without error when a concurrent insert shifts a seen row onto the final short page", async () => {
		const backingRows = Array.from({ length: 4 }, (_, i) => ({
			id: `row-${String(i + 1).padStart(2, "0")}`,
		}));
		let callCount = 0;
		const findMany = vi.fn(
			async (args: { limit?: number; offset?: number }) => {
				callCount++;
				if (callCount === 3) {
					// Exact-multiple table gained one earlier row, so the trailing page has only an already-seen tail row.
					backingRows.unshift({ id: "row-00" });
				}
				const offset = args.offset ?? 0;
				const limit = args.limit ?? 100;
				return backingRows.slice(offset, offset + limit);
			},
		);
		const adapter = { findMany } as unknown as Pick<DBAdapter, "findMany">;

		const result = await findAllPages<{ id: string }>(
			adapter,
			{ model: "session" },
			{ defaultPageSize: 2 },
		);

		expect(result.map((r) => r.id)).toEqual([
			"row-01",
			"row-02",
			"row-03",
			"row-04",
		]);
	});

	it("fails closed when an adapter ignores offset and repeats a full page", async () => {
		const staticPage = [{ id: "row-1" }, { id: "row-2" }, { id: "row-3" }];
		const findMany = vi.fn(async () => staticPage);
		const adapter = { findMany } as unknown as Pick<DBAdapter, "findMany">;

		await expect(
			findAllPages(adapter, { model: "session" }, { defaultPageSize: 3 }),
		).rejects.toSatisfy((error: unknown) => {
			return (
				error instanceof BetterAuthError && isPaginationProgressError(error)
			);
		});
		expect(findMany).toHaveBeenCalledTimes(2);
		expect(isPaginationProgressError(new Error("plain"))).toBe(false);
	});

	it("stops cleanly when an adapter ignores limit and returns more rows than pageSize", async () => {
		const allRows = Array.from({ length: 150 }, (_, i) => ({
			id: `oversized-${String(i).padStart(3, "0")}`,
		}));
		const findMany = vi.fn(async () => allRows);
		const adapter = { findMany } as unknown as Pick<DBAdapter, "findMany">;

		const result = await findAllPages<{ id: string }>(
			adapter,
			{ model: "session" },
			{ defaultPageSize: 100 },
		);
		expect(result).toEqual(allRows);
		expect(findMany).toHaveBeenCalledTimes(1);
	});

	it("falls back to the default page size for non-positive or non-integer defaultPageSize values", async () => {
		const rows = Array.from({ length: 3 }, (_, i) => ({ id: `row-${i}` }));
		for (const badDefault of [0, -1, 1.5, Number.NaN]) {
			const { adapter, findMany } = createPagedAdapter(rows);
			const result = await findAllPages<{ id: string }>(
				adapter,
				{ model: "session" },
				{ defaultPageSize: badDefault },
			);
			expect(result).toEqual(rows);
			expect(findMany).toHaveBeenCalledWith({
				model: "session",
				sortBy: { field: "id", direction: "asc" },
				limit: 100,
				offset: 0,
			});
		}
	});
});
