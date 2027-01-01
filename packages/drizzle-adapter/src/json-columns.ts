import type { DBFieldType } from "@better-auth/core/db";
import { safeJSONParse } from "@better-auth/core/utils/json";

const storesJSON = (type: DBFieldType) =>
	type === "json" || type === "string[]" || type === "number[]";

// Drizzle 0.x names the data type "json", and 1.x names it "object json".
function isJSONColumn(column: unknown): boolean {
	const dataType = (column as { dataType?: unknown } | undefined)?.dataType;
	return typeof dataType === "string" && dataType.split(" ").includes("json");
}

/**
 * Stringifies a JSON or array value for a plain text column. A JSON-mode
 * column serializes the value itself.
 */
export function toDriverJSON(
	value: unknown,
	type: DBFieldType,
	column: unknown,
): unknown {
	if (!storesJSON(type) || isJSONColumn(column)) return value;
	if (value === null || typeof value !== "object") return value;
	return JSON.stringify(value);
}

/**
 * Parses a JSON or array value read as text, including one that earlier
 * versions stored twice encoded.
 */
export function fromDriverJSON(value: unknown, type: DBFieldType): unknown {
	// `safeJSONParse` would turn `undefined` into `null`.
	if (!storesJSON(type) || value == null) return value;
	return safeJSONParse(value);
}
