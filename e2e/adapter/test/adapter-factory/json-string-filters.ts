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
	('a', '"Ada"'), ('b', '"1"'), ('c', '1'), ('d', '"Adams"'), ('e', NULL),
	('f', 'null'), ('g', '"null"'), ('h', '[1]'), ('i', '"[1]"')`;

export function jsonStringFilters(
	adapter: DBAdapter,
	kind: "drizzle" | "kysely",
	storage: "serialized" | "native" | "mysql" = "native",
) {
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
		{ operator: "eq", value: "NULL", expected: ["g"] },
		{ operator: "eq", value: "[1]", expected: ["i"] },
		{ operator: "eq", value: "ADA", expected: ["a"] },
		{
			operator: "ne",
			value: "ADA",
			expected: ["b", "c", "d", "f", "g", "h", "i"],
		},
		{ operator: "in", value: ["ADA", "1"], expected: ["a", "b"] },
		{
			operator: "not_in",
			value: ["ADA", "1"],
			expected: ["c", "d", "f", "g", "h", "i"],
		},
		{ operator: "in", value: [], expected: [] },
		{
			operator: "not_in",
			value: [],
			expected: ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
		},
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

	/** @see https://orm.drizzle.team/docs/operators#isnull */
	if (storage !== "serialized" && kind === "drizzle") {
		it.each(["sensitive", "insensitive"] as const)(
			"matches SQL NULL for native columns in %s mode",
			async (mode) => {
				const filter = {
					field: "metadata",
					value: null,
					mode,
				} as const;
				expect(await ids([filter])).toEqual(["e"]);
				expect(await ids([{ ...filter, operator: "ne" }])).toEqual([
					"a",
					"b",
					"c",
					"d",
					"f",
					"g",
					"h",
					"i",
				]);
			},
		);
	}

	/** @see https://dev.mysql.com/doc/refman/8.4/en/json.html */
	if (storage === "serialized" && kind === "kysely") {
		it("excludes JSON null for scalar not_in without excluding the string null", async () => {
			expect(
				await ids([
					{
						field: "metadata",
						operator: "not_in",
						mode: "insensitive",
						value: null,
					},
				]),
			).toEqual(["a", "b", "c", "d", "g", "h", "i"]);
		});
	}

	if (storage !== "native") {
		/** @see https://dev.mysql.com/doc/refman/8.4/en/json.html */
		it.each([
			...(storage === "serialized"
				? [{ value: null, match: "f", other: "g" }]
				: []),
			{ value: [1], match: "h", other: "i" },
		])(
			"does not quote a serialized $value a second time",
			async ({ value, match, other }) => {
				const filter = {
					field: "metadata",
					mode: "insensitive",
					value,
				} as const;
				expect(await ids([filter])).toEqual([match]);
				const rest = await ids([{ ...filter, operator: "ne" }]);
				expect(rest).toContain(other);
				expect(rest).not.toContain(match);
			},
		);
	}

	/** @see https://orm.drizzle.team/docs/operators#notinarray */
	it("keeps the adapter's scalar not_in behavior", async () => {
		const result = ids([
			{
				field: "metadata",
				operator: "not_in",
				mode: "insensitive",
				value: "ADA",
			},
		]);
		if (kind === "drizzle") {
			await expect(result).rejects.toThrow(/must be an array/);
		} else {
			await expect(result).resolves.toEqual([
				"b",
				"c",
				"d",
				"f",
				"g",
				"h",
				"i",
			]);
		}
	});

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
