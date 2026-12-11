import { describe, expect, it, vi } from "vitest";
import { logger } from "../../env";
import type { BetterAuthOptions } from "../../types";
import type { BetterAuthDBSchema } from "../type";
import {
	encodeDeterministicId,
	encodeDeterministicIdCandidates,
	initGetIdField,
} from "./get-id-field";

const minimalSchema: BetterAuthDBSchema = {
	user: {
		modelName: "user",
		fields: {
			name: { type: "string" },
			email: { type: "string" },
		},
	},
};

const uuidRegex =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getField(
	options: BetterAuthOptions,
	initExtra?: Partial<Parameters<typeof initGetIdField>[0]>,
	fieldExtra?: { customModelName?: string; forceAllowId?: boolean },
) {
	const idField = initGetIdField({
		schema: minimalSchema,
		options,
		...initExtra,
	});
	return idField({
		customModelName: fieldExtra?.customModelName ?? "user",
		forceAllowId: fieldExtra?.forceAllowId,
	});
}

describe("defaultValue priority", () => {
	it("should return undefined when disableIdGeneration is true", () => {
		const field = getField(
			{ database: {} as any },
			{ disableIdGeneration: true },
		);
		expect(field.defaultValue).toBeUndefined();
	});

	it("should return undefined when generateId is false", () => {
		const value = getField({
			database: {} as any,
			advanced: { database: { generateId: false } },
		}).defaultValue?.();
		expect(value).toBeUndefined();
	});

	it("should return undefined when generateId is 'serial'", () => {
		const value = getField({
			database: {} as any,
			advanced: { database: { generateId: "serial" } },
		}).defaultValue?.();
		expect(value).toBeUndefined();
	});

	it("should use generateId function over 'uuid' and customIdGenerator", () => {
		const value = getField(
			{
				database: {} as any,
				advanced: { database: { generateId: () => "fn-id" } },
			},
			{ customIdGenerator: () => "adapter-id" },
		).defaultValue?.();
		expect(value).toBe("fn-id");
	});

	it("should use 'uuid' over customIdGenerator", () => {
		const value = getField(
			{
				database: {} as any,
				advanced: { database: { generateId: "uuid" } },
			},
			{ customIdGenerator: () => "adapter-id", supportsUUIDs: false },
		).defaultValue?.();
		expect(value).toMatch(uuidRegex);
	});

	it("should use customIdGenerator when generateId is not set", () => {
		const value = getField(
			{ database: {} as any },
			{ customIdGenerator: () => "adapter-id" },
		).defaultValue?.();
		expect(value).toBe("adapter-id");
	});

	it("should fall back to default id generation", () => {
		const value = getField({ database: {} as any }).defaultValue?.();
		expect(typeof value).toBe("string");
		expect(value).not.toMatch(uuidRegex);
	});
});

describe("type and required", () => {
	it("should have type 'number' when generateId is 'serial'", () => {
		const field = getField({
			database: {} as any,
			advanced: { database: { generateId: "serial" } },
		});
		expect(field.type).toBe("number");
		expect(field.required).toBe(false);
	});

	it("should have type 'string' by default", () => {
		const field = getField({ database: {} as any });
		expect(field.type).toBe("string");
		expect(field.required).toBe(true);
	});

	it("should not generate id when useUUIDs and supportsUUIDs", () => {
		const field = getField(
			{
				database: {} as any,
				advanced: { database: { generateId: "uuid" } },
			},
			{ supportsUUIDs: true },
		);
		expect(field.required).toBe(false);
		expect(field.defaultValue).toBeUndefined();
	});
});

describe("transform.input", () => {
	it("should return undefined for falsy value", () => {
		const field = getField({ database: {} as any });
		expect(field.transform.input(undefined)).toBeUndefined();
		expect(field.transform.input(null)).toBeUndefined();
		expect(field.transform.input("")).toBeUndefined();
	});

	it("should return value as-is by default", () => {
		const field = getField({ database: {} as any });
		expect(field.transform.input("some-id")).toBe("some-id");
	});

	describe("serial", () => {
		it("should convert string to number", () => {
			const field = getField({
				database: {} as any,
				advanced: { database: { generateId: "serial" } },
			});
			expect(field.transform.input("42")).toBe(42);
		});

		it("should return undefined for non-numeric string", () => {
			const field = getField({
				database: {} as any,
				advanced: { database: { generateId: "serial" } },
			});
			expect(field.transform.input("not-a-number")).toBeUndefined();
		});
	});

	describe("uuid", () => {
		it("should return value as-is when shouldGenerateId and not forceAllowId", () => {
			const field = getField(
				{
					database: {} as any,
					advanced: { database: { generateId: "uuid" } },
				},
				{ supportsUUIDs: false },
			);
			const uuid = crypto.randomUUID();
			expect(field.transform.input(uuid)).toBe(uuid);
		});

		it("should return undefined when supportsUUIDs (DB handles it)", () => {
			const field = getField(
				{
					database: {} as any,
					advanced: { database: { generateId: "uuid" } },
				},
				{ supportsUUIDs: true },
			);
			expect(field.transform.input("some-value")).toBeUndefined();
		});

		it("should accept valid UUID when forceAllowId is true", () => {
			const uuid = crypto.randomUUID();
			const field = getField(
				{
					database: {} as any,
					advanced: { database: { generateId: "uuid" } },
				},
				{ supportsUUIDs: false },
				{ forceAllowId: true },
			);
			expect(field.transform.input(uuid)).toBe(uuid);
		});

		it("should generate new UUID for non-string value when DB doesn't support UUIDs", () => {
			const field = getField(
				{
					database: {} as any,
					advanced: { database: { generateId: "uuid" } },
				},
				{ supportsUUIDs: false },
				{ forceAllowId: true },
			);
			const result = field.transform.input(123);
			expect(result).toMatch(uuidRegex);
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10624
 * @see https://github.com/better-auth/better-auth/issues/10862
 */
describe("encodeDeterministicId", () => {
	const digest = (seed: number) =>
		Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i * 7) & 0xff);

	it.each([
		["default", {}, {}],
		["generateId function", { generateId: () => "custom" }, {}],
		["generateId false", { generateId: false }, {}],
		["uuid", { generateId: "uuid" }, { supportsUUIDs: false }],
		[
			"uuid with database-generated uuids",
			{ generateId: "uuid" },
			{ supportsUUIDs: true },
		],
	] as const)(
		"keeps the id under the %s strategy",
		(_, database, initExtra) => {
			const options = {
				database: {} as any,
				advanced: { database },
			} as BetterAuthOptions;
			const id = encodeDeterministicId(digest(1), options);
			const field = getField(options, initExtra, { forceAllowId: true });

			expect(field.transform.input(id)).toBe(id);
			expect(encodeDeterministicId(digest(1), options)).toBe(id);
			expect(encodeDeterministicId(digest(2), options)).not.toBe(id);
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12071
	 */
	describe("with ObjectId id columns", () => {
		const encode = (usesObjectIdKey?: (model: string) => boolean) =>
			encodeDeterministicId(
				digest(1),
				{ advanced: { database: { generateId: false } } },
				{ adapter: { options: { usesObjectIdKey } }, model: "verification" },
			);

		it("encodes ObjectId hex when the adapter reports an ObjectId column", () => {
			expect(encode((model) => model === "verification")).toBe(
				"1f262d343b424950575e656c",
			);
		});

		it.each([
			["another model's column", (model: string) => model === "user"],
			["an adapter without column metadata", undefined],
		])("keeps the base64url id for %s", (_, usesObjectIdKey) => {
			expect(encode(usesObjectIdKey)).toBe(
				encodeDeterministicId(digest(1), {}),
			);
		});
	});

	it.each([
		["default", {}],
		[
			"generateId function",
			{ advanced: { database: { generateId: () => "custom" } } },
		],
		[
			"generateId false",
			{ advanced: { database: { generateId: false as const } } },
		],
	])(
		"follows a base64url id with the prefix a varchar(36) column keeps (%s)",
		(_, options) => {
			const id = encodeDeterministicId(digest(1), options);
			expect(encodeDeterministicIdCandidates(digest(1), options)).toEqual([
				id,
				id.slice(0, 36),
			]);
			expect(id).toHaveLength(43);
		},
	);

	it("lists only the id when it already fits", () => {
		const uuidOptions = {
			advanced: { database: { generateId: "uuid" as const } },
		};
		expect(encodeDeterministicIdCandidates(digest(1), uuidOptions)).toEqual([
			encodeDeterministicId(digest(1), uuidOptions),
		]);
	});

	it("formats a uuid when ids are uuids", () => {
		const id = encodeDeterministicId(digest(1), {
			advanced: { database: { generateId: "uuid" } },
		});
		expect(id).toMatch(uuidRegex);
	});

	it("warns once and falls back to base64url when serial callers do not opt in", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const options = {
			advanced: { database: { generateId: "serial" as const } },
		};

		const id = encodeDeterministicId(digest(1), options, {
			adapter: { options: { type: "sqlite" } },
			model: "verification",
		});
		encodeDeterministicId(digest(2), options, {
			adapter: { options: { type: "sqlite" } },
			model: "verification",
		});

		expect(id).toBe(encodeDeterministicId(digest(1), {}));
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toMatch(/generateId: "serial"/);
		warn.mockRestore();
	});

	it("encodes a deterministic negative 32-bit integer when serial callers opt in", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const options: BetterAuthOptions = {
			database: {} as BetterAuthOptions["database"],
			advanced: { database: { generateId: "serial" as const } },
		};
		const target = {
			adapter: { options: { type: "sqlite" } },
			model: "oauthClientAssertion",
			allowSerialNumericId: true,
		};

		const id1 = encodeDeterministicId(digest(1), options, target);
		const id2 = encodeDeterministicId(digest(2), options, target);
		const field = getField(options, {}, { forceAllowId: true });

		expect(encodeDeterministicId(digest(1), options, target)).toBe(id1);
		expect(id2).not.toBe(id1);
		const parsed = Number(id1);
		expect(Number.isInteger(parsed)).toBe(true);
		expect(parsed).toBeLessThanOrEqual(-1);
		expect(parsed).toBeGreaterThanOrEqual(-0x7fffffff);
		expect(field.transform.input(id1)).toBe(parsed);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("falls back to base64url and warns once on SQL Server IDENTITY serial adapters", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const options = {
			advanced: { database: { generateId: "serial" as const } },
		};

		const mssqlId = encodeDeterministicId(digest(1), options, {
			adapter: { options: { type: "mssql" } },
			model: "oauthClientAssertion",
			allowSerialNumericId: true,
		});
		const prismaSqlServerId = encodeDeterministicId(digest(2), options, {
			adapter: { options: { provider: "sqlserver" } },
			model: "oauthClientAssertion",
			allowSerialNumericId: true,
		});

		expect(mssqlId).toBe(encodeDeterministicId(digest(1), {}));
		expect(prismaSqlServerId).toBe(encodeDeterministicId(digest(2), {}));
		expect(
			encodeDeterministicIdCandidates(digest(1), options, {
				adapter: { options: { type: "mssql" } },
				model: "oauthClientAssertion",
				allowSerialNumericId: true,
			}),
		).toEqual([mssqlId]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toMatch(/SQL Server IDENTITY/);
		warn.mockRestore();
	});

	it("keeps ObjectId hex precedence over serial id encoding", () => {
		const id = encodeDeterministicId(
			digest(1),
			{ advanced: { database: { generateId: "serial" } } },
			{
				adapter: {
					options: { usesObjectIdKey: (m: string) => m === "verification" },
				},
				model: "verification",
				allowSerialNumericId: true,
			},
		);
		expect(id).toBe("1f262d343b424950575e656c");
	});

	it("rejects digests shorter than 16 bytes", () => {
		expect(() => encodeDeterministicId(new Uint8Array(15), {})).toThrow(
			RangeError,
		);
	});

	it("lists only the numeric id when ids are database-generated numbers", () => {
		const serialOptions = {
			advanced: { database: { generateId: "serial" as const } },
		};
		const target = {
			adapter: { options: { type: "sqlite" } },
			model: "oauthClientAssertion",
			allowSerialNumericId: true,
		};
		expect(
			encodeDeterministicIdCandidates(digest(1), serialOptions, target),
		).toEqual([encodeDeterministicId(digest(1), serialOptions, target)]);
	});
});

describe("transform.output", () => {
	it("should return undefined for falsy value", () => {
		const field = getField({ database: {} as any });
		expect(field.transform.output(undefined)).toBeUndefined();
		expect(field.transform.output(null)).toBeUndefined();
		expect(field.transform.output("")).toBeUndefined();
	});

	it("should convert value to string", () => {
		const field = getField({ database: {} as any });
		expect(field.transform.output(123)).toBe("123");
		expect(field.transform.output("abc")).toBe("abc");
	});
});
