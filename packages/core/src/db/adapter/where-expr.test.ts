import { describe, expect, it } from "vitest";
import { matchWhereExpr } from "./where-expr";

describe("matchWhereExpr", () => {
	it("does not treat a null field as the string null under insensitive equality", () => {
		expect(
			matchWhereExpr(
				{ image: null },
				{ field: "image", value: "null", operator: "eq", mode: "insensitive" },
			),
		).toBe(false);
		expect(
			matchWhereExpr(
				{},
				{
					field: "image",
					value: "undefined",
					operator: "eq",
					mode: "insensitive",
				},
			),
		).toBe(false);
	});

	it("matches contains against array fields with includes", () => {
		expect(
			matchWhereExpr(
				{ roles: ["admin", "viewer"] },
				{
					field: "roles",
					value: "admin",
					operator: "contains",
					mode: "sensitive",
				},
			),
		).toBe(true);
		expect(
			matchWhereExpr(
				{ roles: ["viewer"] },
				{
					field: "roles",
					value: "admin",
					operator: "contains",
					mode: "sensitive",
				},
			),
		).toBe(false);
	});
});
