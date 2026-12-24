import { describe, expect, it } from "vitest";
import type { DBFieldAttribute } from "../db";
import { filterOutputFields } from "./db";

describe("filterOutputFields", () => {
	const fields: Record<string, DBFieldAttribute> = {
		name: { type: "string" },
		secret: { type: "string", returned: false },
		createdAt: { type: "date" },
	};

	it("drops returned: false fields and keeps the rest in order", () => {
		const createdAt = new Date("2026-01-01T00:00:00.000Z");
		const data = { id: "1", secret: "s", name: "n", createdAt, extra: 1 };
		const output = filterOutputFields(data, fields);

		expect(output).toEqual({ id: "1", name: "n", createdAt, extra: 1 });
		expect(Object.keys(output)).toEqual(["id", "name", "createdAt", "extra"]);
	});

	it("returns a copy that does not share nested values", () => {
		const data = { id: "1", createdAt: new Date(0), meta: { a: 1 } };
		const output = filterOutputFields(data, fields);

		expect(output).not.toBe(data);
		expect(output.createdAt).not.toBe(data.createdAt);
		expect(output.meta).not.toBe(data.meta);
		expect(output).toEqual(data);
	});

	it("returns the input when there is no data or no field schema", () => {
		const data = { id: "1" };
		expect(filterOutputFields(null, fields)).toBeNull();
		expect(filterOutputFields(data, undefined)).toBe(data);
	});
});
