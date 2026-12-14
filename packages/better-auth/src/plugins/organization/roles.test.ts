import { describe, expect, it } from "vitest";
import { parseBoundedRoleList, parseRoleList, parseRoles } from "./roles";

describe("parseRoleList", () => {
	it("splits a comma separated string into trimmed roles", () => {
		expect(parseRoleList("admin, owner")).toEqual(["admin", "owner"]);
		expect(parseRoleList(" admin ,owner ")).toEqual(["admin", "owner"]);
		expect(parseRoleList("member")).toEqual(["member"]);
	});

	it("flattens arrays and trims each entry", () => {
		expect(parseRoleList(["admin", " owner "])).toEqual(["admin", "owner"]);
		expect(parseRoleList(["admin, member", "owner"])).toEqual([
			"admin",
			"member",
			"owner",
		]);
	});

	it("drops empty entries", () => {
		expect(parseRoleList("")).toEqual([]);
		expect(parseRoleList(" , ,")).toEqual([]);
		expect(parseRoleList(["", "admin", " "])).toEqual(["admin"]);
	});

	it("deduplicates repeated roles while preserving first-seen order", () => {
		expect(parseRoleList("admin, owner, admin, member, owner")).toEqual([
			"admin",
			"owner",
			"member",
		]);
		expect(parseRoleList(["admin, member", " admin ", "owner"])).toEqual([
			"admin",
			"member",
			"owner",
		]);
	});
});

describe("parseBoundedRoleList", () => {
	it("deduplicates within the bound and reports overflow beyond maxDistinct", () => {
		expect(parseBoundedRoleList("admin, admin, owner, owner", 2)).toEqual({
			roles: ["admin", "owner"],
			overflow: false,
		});
		expect(parseBoundedRoleList("admin, owner, member", 2)).toEqual({
			roles: ["admin", "owner"],
			overflow: true,
		});
	});

	it("evaluates known configured roles beyond maxDistinct while keeping unknown-role bounds order-independent", () => {
		const knownRoles = { r1: true, r2: true, r3: true };
		expect(parseBoundedRoleList("r1, r2, r3", 2, { knownRoles })).toEqual({
			roles: ["r1", "r2", "r3"],
			overflow: false,
		});

		expect(
			parseBoundedRoleList("r1, r2, r3, stale-1, stale-2", 2, { knownRoles }),
		).toEqual({
			roles: ["r1", "r2", "r3", "stale-1", "stale-2"],
			overflow: false,
		});

		expect(
			parseBoundedRoleList("r1, r2, u1, u2, toString", 2, { knownRoles })
				.overflow,
		).toBe(true);
		expect(
			parseBoundedRoleList("toString, u1, u2, r1, r2", 2, { knownRoles })
				.overflow,
		).toBe(true);
	});
});

describe("parseRoles", () => {
	it("stores the deduplicated normalized comma separated list", () => {
		expect(parseRoles("admin, owner")).toBe("admin,owner");
		expect(parseRoles(["admin", " owner"])).toBe("admin,owner");
		expect(parseRoles("admin, owner, admin")).toBe("admin,owner");
		expect(parseRoles("member")).toBe("member");
		expect(parseRoles([])).toBe("");
	});
});
