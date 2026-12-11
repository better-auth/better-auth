import { describe, expect, it } from "vitest";
import { escapeLikePattern } from "./query-builders";

describe("escapeLikePattern", () => {
	it("escapes backslash, percent, and underscore", () => {
		expect(escapeLikePattern("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
	});

	it("escapes opening brackets only on mssql", () => {
		expect(escapeLikePattern("[ab]")).toBe("[ab]");
		expect(escapeLikePattern("[ab]", "mssql")).toBe("\\[ab]");
	});
});
