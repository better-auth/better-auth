import type { DBAdapter } from "@better-auth/core/db/adapter";
import { describe, expect, it, vi } from "vitest";
import { findAllRows } from "./find-all";

function fakeAdapter(rows: number[], onCount?: () => void) {
	const findMany = vi.fn(async ({ limit }: { limit?: number }) =>
		rows.slice(0, limit),
	);
	const count = vi.fn(async () => {
		onCount?.();
		return rows.length;
	});
	return {
		adapter: { findMany, count } as unknown as Pick<
			DBAdapter,
			"findMany" | "count"
		>,
		findMany,
		count,
	};
}

describe("findAllRows", () => {
	it.each([0, 99])("returns %i rows with one read", async (size) => {
		const rows = Array.from({ length: size }, (_, i) => i);
		const { adapter, findMany, count } = fakeAdapter(rows);
		await expect(findAllRows(adapter, { model: "m" })).resolves.toEqual(rows);
		expect(findMany).toHaveBeenCalledTimes(1);
		expect(count).not.toHaveBeenCalled();
	});

	it.each([100, 101, 250])(
		"returns all %i rows past the first read",
		async (size) => {
			const rows = Array.from({ length: size }, (_, i) => i);
			const { adapter } = fakeAdapter(rows);
			await expect(findAllRows(adapter, { model: "m" })).resolves.toEqual(rows);
		},
	);

	it("returns rows inserted while it reads", async () => {
		const rows = Array.from({ length: 150 }, (_, i) => i);
		const { adapter } = fakeAdapter(rows, () => {
			if (rows.length === 150) rows.push(150, 151);
		});
		await expect(findAllRows(adapter, { model: "m" })).resolves.toHaveLength(
			152,
		);
	});

	it("passes the query through without an offset", async () => {
		const { adapter, findMany } = fakeAdapter([1]);
		const where = [{ field: "userId", value: "u1" }];
		const sortBy = { field: "createdAt", direction: "desc" as const };
		await findAllRows(adapter, { model: "session", where, sortBy });
		expect(findMany).toHaveBeenCalledWith({
			model: "session",
			where,
			sortBy,
			limit: 100,
		});
	});
});
