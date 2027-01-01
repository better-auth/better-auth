import type { BetterAuthOptions } from "@better-auth/core";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { expect, it } from "vitest";

export const options = {
	user: {
		modelName: "json_sample",
		additionalFields: {
			metadata: { type: "json", fieldName: "payload", required: false },
		},
	},
} satisfies BetterAuthOptions;

export const seed = `INSERT INTO json_sample VALUES
	('a', '"Ada"'), ('b', '"1"'), ('c', '1'), ('d', '"Adams"'), ('e', NULL)`;

export function jsonStringFilters(adapter: DBAdapter) {
	const ids = async (where: Where[]) => {
		const rows = await adapter.findMany<{ id: string }>({
			model: "user",
			where,
			select: ["id"],
			sortBy: { field: "id", direction: "asc" },
		});
		return rows.map((row) => row.id);
	};

	/**
	 * @see https://www.postgresql.org/docs/current/functions-json.html
	 * @see https://dev.mysql.com/doc/refman/8.4/en/json.html
	 */
	it.each([
		{ operator: "eq", value: "ADA", expected: ["a"] },
		{ operator: "ne", value: "ADA", expected: ["b", "c", "d"] },
		{ operator: "in", value: ["ADA", "1"], expected: ["a", "b"] },
		{ operator: "not_in", value: ["ADA", "1"], expected: ["c", "d"] },
		{ operator: "in", value: [], expected: [] },
		{ operator: "not_in", value: [], expected: ["a", "b", "c", "d", "e"] },
	] satisfies (Pick<Where, "operator" | "value"> & { expected: string[] })[])(
		"compares JSON strings with insensitive $operator $value",
		async ({ operator, value, expected }) => {
			expect(
				await ids([
					{ field: "metadata", operator, value, mode: "insensitive" },
				]),
			).toEqual(expected);
		},
	);

	/** @see https://github.com/better-auth/better-auth/issues/7271 */
	it("keeps JSON strings distinct from numbers in grouped filters", async () => {
		expect(
			await ids([
				{
					field: "metadata",
					operator: "ne",
					value: "ada",
					mode: "insensitive",
				},
				{
					field: "metadata",
					operator: "in",
					value: ["1", "ADA"],
					mode: "insensitive",
					connector: "OR",
				},
				{ field: "id", value: "a", connector: "OR" },
			]),
		).toEqual(["b"]);
	});
}
