import { describe, expect, expectTypeOf, it } from "vitest";
import type {
	SCIMGroupFilterAttribute,
	SCIMUserFilterAttribute,
} from "./collection-query";
import {
	parseSCIMAttributeProjection,
	parseSCIMCollectionQuery,
	parseSCIMSearchCollectionQuery,
	scimSearchRequestSchema,
} from "./collection-query";

const SCIM_ENTERPRISE_USER_SCHEMA =
	"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const MAX_START_INDEX = 100_000;
const MAX_FILTER_LENGTH = 4_096;
const MAX_FILTER_EXPRESSIONS = 10;
const MAX_ATTRIBUTE_LIST_LENGTH = 8_192;
const MAX_ATTRIBUTE_PATHS = 128;
const MAX_ATTRIBUTE_PATH_LENGTH = 256;
const SCIM_SEARCH_REQUEST_SCHEMA =
	"urn:ietf:params:scim:api:messages:2.0:SearchRequest";

describe("parseSCIMCollectionQuery", () => {
	it("defaults classic pagination to the first page capped at 100 resources", () => {
		const result = parseSCIMCollectionQuery("User", {});

		expect(result).toEqual({
			ok: true,
			value: {
				filterCombinator: "and",
				filters: [],
				pagination: {
					count: 100,
					offset: 0,
					startIndex: 1,
				},
				projection: { mode: "default" },
			},
		});
	});

	it("keeps the filter attribute type specific to the resource", () => {
		const userResult = parseSCIMCollectionQuery("User", {
			filter: 'userName eq "ada@example.com"',
		});
		const groupResult = parseSCIMCollectionQuery("Group", {
			filter: 'displayName eq "Engineering"',
		});

		if (!userResult.ok || !groupResult.ok) {
			throw new Error("expected valid collection queries");
		}
		expectTypeOf(userResult.value.filters[0]?.attribute).toEqualTypeOf<
			SCIMUserFilterAttribute | undefined
		>();
		expectTypeOf(groupResult.value.filters[0]?.attribute).toEqualTypeOf<
			SCIMGroupFilterAttribute | undefined
		>();
	});
});

describe("collection pagination", () => {
	it("normalizes one-based indexes and bounds count to the server maximum", () => {
		expect(
			parseSCIMCollectionQuery("User", {
				startIndex: "0",
				count: "500",
			}),
		).toMatchObject({
			value: { pagination: { startIndex: 1, offset: 0, count: 100 } },
		});
		expect(
			parseSCIMCollectionQuery("User", {
				startIndex: "42",
				count: "25",
			}),
		).toMatchObject({
			value: { pagination: { startIndex: 42, offset: 41, count: 25 } },
		});
		expect(
			parseSCIMCollectionQuery("User", {
				startIndex: -4,
				count: -10,
			}),
		).toMatchObject({
			value: { pagination: { startIndex: 1, offset: 0, count: 0 } },
		});
	});

	it.each([
		["startIndex", "1.5", "invalid-start-index"],
		["startIndex", "next", "invalid-start-index"],
		["startIndex", MAX_START_INDEX + 1, "invalid-start-index"],
		["startIndex", Number.MAX_SAFE_INTEGER, "invalid-start-index"],
		["startIndex", `${"0".repeat(64)}1`, "invalid-start-index"],
		["count", Number.POSITIVE_INFINITY, "invalid-count"],
		["count", "2e2", "invalid-count"],
		["count", `${"0".repeat(64)}1`, "invalid-count"],
	] as const)(
		"returns a typed failure for invalid %s values",
		(parameter, value, code) => {
			const result = parseSCIMCollectionQuery("User", { [parameter]: value });

			expect(result).toMatchObject({
				ok: false,
				error: { code, parameter, scimType: "invalidValue" },
			});
		},
	);

	it("accepts startIndex at the configured maximum and rejects values above it", () => {
		expect(
			parseSCIMCollectionQuery("User", { startIndex: MAX_START_INDEX }),
		).toMatchObject({
			ok: true,
			value: {
				pagination: {
					startIndex: MAX_START_INDEX,
					offset: MAX_START_INDEX - 1,
					count: 100,
				},
			},
		});
		expect(
			parseSCIMCollectionQuery("User", {
				startIndex: MAX_START_INDEX + 1,
			}),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-start-index",
				parameter: "startIndex",
				scimType: "invalidValue",
			},
		});
	});
});

describe("collection filters", () => {
	it.each([
		["ID", "id"],
		["UsErNaMe", "userName"],
		["EXTERNALID", "externalId"],
		["Emails.Value", "emails.value"],
	] as const)(
		"canonicalizes the User %s attribute",
		(rawAttribute, attribute) => {
			const result = parseSCIMCollectionQuery("User", {
				filter: `${rawAttribute} EQ "value"`,
			});

			expect(result).toMatchObject({
				ok: true,
				value: {
					filters: [{ attribute, operator: "eq", value: "value" }],
				},
			});
		},
	);

	it.each([
		["ID", "id"],
		["DisplayName", "displayName"],
		["EXTERNALID", "externalId"],
	] as const)(
		"canonicalizes the Group %s attribute",
		(rawAttribute, attribute) => {
			const result = parseSCIMCollectionQuery("Group", {
				filter: `${rawAttribute} eq "value"`,
			});

			expect(result).toMatchObject({
				ok: true,
				value: {
					filters: [{ attribute, operator: "eq", value: "value" }],
				},
			});
		},
	);

	it("decodes quoted and escaped JSON string values", () => {
		const result = parseSCIMCollectionQuery("User", {
			filter: 'UsErNaMe eq "Ada \\"Lovelace\\" \\\\ admin"',
		});

		expect(result).toMatchObject({
			ok: true,
			value: {
				filters: [
					{
						attribute: "userName",
						operator: "eq",
						value: 'Ada "Lovelace" \\ admin',
					},
				],
			},
		});
	});

	it.each([
		[
			'displayName eq "MyPlatform BA SCIM - Admins"',
			"MyPlatform BA SCIM - Admins",
		],
		['displayName eq "Research and Development"', "Research and Development"],
		['displayName eq "Platform - \\"Admins\\""', 'Platform - "Admins"'],
	] as const)(
		"finds the top-level equality operator in %s",
		(filter, value) => {
			expect(parseSCIMCollectionQuery("Group", { filter })).toMatchObject({
				ok: true,
				value: {
					filters: [{ attribute: "displayName", operator: "eq", value }],
				},
			});
		},
	);

	it("preserves top-level conjunctions when a quoted value contains and", () => {
		expect(
			parseSCIMCollectionQuery("Group", {
				filter:
					'displayName eq "Research and Development" and externalId eq "research-and-development"',
			}),
		).toMatchObject({
			ok: true,
			value: {
				filterCombinator: "and",
				filters: [
					{
						attribute: "displayName",
						operator: "eq",
						value: "Research and Development",
					},
					{
						attribute: "externalId",
						operator: "eq",
						value: "research-and-development",
					},
				],
			},
		});
	});

	it("parses a uniform disjunction of equality expressions", () => {
		expect(
			parseSCIMCollectionQuery("User", {
				filter:
					'UsErNaMe EQ "ada@example.com" OR Emails.Value eq "ada.alias@example.com"',
			}),
		).toMatchObject({
			ok: true,
			value: {
				filterCombinator: "or",
				filters: [
					{
						attribute: "userName",
						operator: "eq",
						value: "ada@example.com",
					},
					{
						attribute: "emails.value",
						operator: "eq",
						value: "ada.alias@example.com",
					},
				],
			},
		});
	});

	it("preserves top-level disjunctions when a quoted value contains or", () => {
		expect(
			parseSCIMCollectionQuery("Group", {
				filter:
					'displayName eq "Research or Development" or externalId eq "research-or-development"',
			}),
		).toMatchObject({
			ok: true,
			value: {
				filterCombinator: "or",
				filters: [
					{
						attribute: "displayName",
						operator: "eq",
						value: "Research or Development",
					},
					{
						attribute: "externalId",
						operator: "eq",
						value: "research-or-development",
					},
				],
			},
		});
	});

	it.each([
		["Group", 'userName eq "ada"', "unsupported-filter-attribute"],
		["User", 'user Name eq "ada"', "unsupported-filter-operator"],
		["User", 'userName ne "ada"', "unsupported-filter-operator"],
		[
			"Group",
			'displayName ne "MyPlatform BA SCIM - Admins"',
			"unsupported-filter-operator",
		],
		["User", "userName pr", "invalid-filter-syntax"],
		["User", "userName eq ada", "invalid-filter-value"],
		["User", 'userName eq "ada" trailing', "invalid-filter-value"],
		["User", "userName eq 7", "invalid-filter-value"],
		["Group", 'displayName eq "one" ne "two"', "invalid-filter-value"],
		[
			"User",
			'userName eq "ada" and externalId eq "entra-ada" or emails.value eq "ada.alias@example.com"',
			"invalid-filter-syntax",
		],
		["User", '(userName eq "ada")', "invalid-filter-syntax"],
		[
			"User",
			Array.from(
				{ length: 11 },
				(_, index) => `userName eq "user-${index}@example.com"`,
			).join(" or "),
			"invalid-filter-syntax",
		],
	] as const)(
		"returns %s filter failures without throwing",
		(resourceType, filter, code) => {
			const result =
				resourceType === "User"
					? parseSCIMCollectionQuery("User", { filter })
					: parseSCIMCollectionQuery("Group", { filter });

			expect(result).toMatchObject({
				ok: false,
				error: { code, parameter: "filter", scimType: "invalidFilter" },
			});
		},
	);

	it.each([
		["Group", 'displayName eq "unterminated'],
		["Group", 'displayName] eq "Admins"'],
		["User", 'emails[type eq "work".value eq "ada@example.com"'],
	] as const)(
		"returns invalid filter syntax for malformed %s quote or bracket state",
		(resourceType, filter) => {
			const result =
				resourceType === "User"
					? parseSCIMCollectionQuery("User", { filter })
					: parseSCIMCollectionQuery("Group", { filter });

			expect(result).toMatchObject({
				ok: false,
				error: {
					code: "invalid-filter-syntax",
					parameter: "filter",
					scimType: "invalidFilter",
				},
			});
		},
	);

	it("allows SCIM whitespace around the supported work-email value path", () => {
		const result = parseSCIMCollectionQuery("User", {
			filter: 'emails[ type eq "work" ].value eq "ada@example.com"',
		});

		expect(result).toMatchObject({
			ok: true,
			value: {
				filters: [
					{
						attribute: "emails.work.value",
						operator: "eq",
						value: "ada@example.com",
					},
				],
			},
		});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc7644#section-3.4.2.2
	 */
	it("bounds filter length and equality expression counts", () => {
		const prefix = 'userName eq "';
		const maxLengthFilter = `${prefix}${"a".repeat(MAX_FILTER_LENGTH - prefix.length - 1)}"`;
		expect(maxLengthFilter).toHaveLength(MAX_FILTER_LENGTH);
		expect(
			parseSCIMCollectionQuery("User", { filter: maxLengthFilter }),
		).toMatchObject({ ok: true });

		expect(
			parseSCIMCollectionQuery("User", { filter: `${maxLengthFilter} ` }),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-filter-syntax",
				parameter: "filter",
				scimType: "invalidFilter",
			},
		});

		const maxExpressions = Array.from(
			{ length: MAX_FILTER_EXPRESSIONS },
			(_, index) => `userName eq "u${index}"`,
		).join(" and ");
		expect(
			parseSCIMCollectionQuery("User", { filter: maxExpressions }),
		).toMatchObject({ ok: true });

		const tooManyExpressions = `${maxExpressions} and userName eq "overflow"`;
		expect(
			parseSCIMCollectionQuery("User", { filter: tooManyExpressions }),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-filter-syntax",
				parameter: "filter",
				scimType: "invalidFilter",
			},
		});
	});
});

describe("parseSCIMAttributeProjection", () => {
	it("normalizes and de-duplicates included attribute paths", () => {
		const result = parseSCIMAttributeProjection("User", {
			attributes: ["userName, Name.GivenName", "USERNAME"],
		});

		expect(result).toEqual({
			ok: true,
			value: {
				mode: "include",
				attributes: new Set(["username", "name.givenname"]),
			},
		});
	});

	it("normalizes excluded attribute paths", () => {
		const result = parseSCIMAttributeProjection("Group", {
			excludedAttributes: "Members, Meta.Version",
		});

		expect(result).toEqual({
			ok: true,
			value: {
				mode: "exclude",
				excludedAttributes: new Set(["members", "meta.version"]),
			},
		});
	});

	it("resolves qualified Enterprise User paths by their longest schema URI", () => {
		expect(
			parseSCIMAttributeProjection("User", {
				attributes: [
					SCIM_ENTERPRISE_USER_SCHEMA,
					`${SCIM_ENTERPRISE_USER_SCHEMA.toUpperCase()}:department`,
					`${SCIM_ENTERPRISE_USER_SCHEMA}:manager.value`,
				],
			}),
		).toEqual({
			ok: true,
			value: {
				mode: "include",
				attributes: new Set([
					SCIM_ENTERPRISE_USER_SCHEMA.toLowerCase(),
					`${SCIM_ENTERPRISE_USER_SCHEMA.toLowerCase()}.department`,
					`${SCIM_ENTERPRISE_USER_SCHEMA.toLowerCase()}.manager.value`,
				]),
			},
		});
	});

	it("rejects simultaneous attributes and excludedAttributes", () => {
		const result = parseSCIMAttributeProjection("User", {
			attributes: "userName",
			excludedAttributes: "emails",
		});

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "conflicting-attribute-projection",
				parameter: "attributes",
				scimType: "invalidValue",
			},
		});
	});

	it("rejects malformed attribute lists", () => {
		const result = parseSCIMAttributeProjection("User", {
			attributes: "userName,,emails",
		});

		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "invalid-attribute-list",
				parameter: "attributes",
			},
		});
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc7644#section-3.4.2.5
	 */
	it("bounds attribute list length, item count, and single path length", () => {
		const maxItems = Array.from(
			{ length: MAX_ATTRIBUTE_PATHS },
			() => "id",
		).join(",");
		expect(
			parseSCIMAttributeProjection("User", { attributes: maxItems }),
		).toMatchObject({ ok: true });

		expect(
			parseSCIMAttributeProjection("User", { attributes: `${maxItems},id` }),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-attribute-list",
				parameter: "attributes",
				scimType: "invalidValue",
			},
		});

		expect(
			parseSCIMAttributeProjection("User", {
				excludedAttributes: Array.from(
					{ length: MAX_ATTRIBUTE_PATHS + 1 },
					() => "",
				),
			}),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-attribute-list",
				parameter: "excludedAttributes",
				scimType: "invalidValue",
			},
		});

		const overCumulativeLength = Array.from(
			{ length: 33 },
			(_, index) => `p${index.toString().padStart(2, "0")}${"a".repeat(247)}`,
		).join(",");
		expect(overCumulativeLength.length).toBeGreaterThan(
			MAX_ATTRIBUTE_LIST_LENGTH,
		);
		expect(
			parseSCIMAttributeProjection("User", {
				excludedAttributes: overCumulativeLength,
			}),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-attribute-list",
				parameter: "excludedAttributes",
				scimType: "invalidValue",
				detail: expect.stringContaining(String(MAX_ATTRIBUTE_LIST_LENGTH)),
			},
		});

		expect(
			parseSCIMAttributeProjection("User", {
				attributes: "a".repeat(MAX_ATTRIBUTE_PATH_LENGTH + 1),
			}),
		).toMatchObject({
			ok: false,
			error: {
				code: "invalid-attribute-list",
				parameter: "attributes",
				scimType: "invalidValue",
			},
		});
	});
});

describe("SCIM SearchRequest", () => {
	it("maps a SearchRequest body onto the shared collection query", () => {
		const result = parseSCIMSearchCollectionQuery("User", {
			schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
			filter: 'userName eq "ada@example.com"',
			startIndex: 1,
			count: 100,
			attributes: ["userName", "emails"],
		});

		expect(result).toMatchObject({
			ok: true,
			value: {
				filterCombinator: "and",
				filters: [
					{
						attribute: "userName",
						operator: "eq",
						value: "ada@example.com",
					},
				],
				pagination: { startIndex: 1, offset: 0, count: 100 },
				projection: {
					mode: "include",
					attributes: new Set(["username", "emails"]),
				},
			},
		});
	});

	it("rejects string-valued startIndex and count in the JSON body", () => {
		expect(() =>
			scimSearchRequestSchema.parse({
				schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
				startIndex: "1",
			}),
		).toThrow();
		expect(() =>
			scimSearchRequestSchema.parse({
				schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
				count: "25",
			}),
		).toThrow();
	});

	it("parses JSON attribute arrays and or filters through the GET grammar", () => {
		const result = parseSCIMSearchCollectionQuery("User", {
			schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
			filter:
				'userName eq "ada@example.com" or emails.value eq "ada.alias@example.com"',
			attributes: ["userName", "emails"],
		});

		expect(result).toMatchObject({
			ok: true,
			value: {
				filterCombinator: "or",
				filters: [
					{
						attribute: "userName",
						operator: "eq",
						value: "ada@example.com",
					},
					{
						attribute: "emails.value",
						operator: "eq",
						value: "ada.alias@example.com",
					},
				],
				projection: {
					mode: "include",
					attributes: new Set(["username", "emails"]),
				},
			},
		});
	});

	it("does not treat omitted SearchRequest fields as a query-string filter", () => {
		expect(
			parseSCIMSearchCollectionQuery("User", {
				schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
			}),
		).toEqual(parseSCIMCollectionQuery("User", {}));
	});

	it.each(["sortBy", "sortOrder"] as const)(
		"ignores %s like unknown GET query parameters",
		(parameter) => {
			const parsed = scimSearchRequestSchema.parse({
				schemas: [SCIM_SEARCH_REQUEST_SCHEMA],
				[parameter]: parameter === "sortBy" ? "userName" : "ascending",
			});

			expect(parsed).toEqual({ schemas: [SCIM_SEARCH_REQUEST_SCHEMA] });
			expect(parseSCIMSearchCollectionQuery("User", parsed)).toEqual(
				parseSCIMCollectionQuery("User", {}),
			);
		},
	);
});
