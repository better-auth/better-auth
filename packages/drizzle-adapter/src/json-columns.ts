import type { DBFieldAttribute } from "@better-auth/core/db";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { isStringColumn } from "./date-columns";

const iso8601Regex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function reviveDate(value: unknown): unknown {
	if (typeof value === "string" && iso8601Regex.test(value)) {
		const date = new Date(value);
		if (!Number.isNaN(date.getTime())) {
			return date;
		}
	}
	return value;
}

function isJsonOrArrayField(type: DBFieldAttribute["type"]): boolean {
	return type === "json" || type === "string[]" || type === "number[]";
}

/**
 * Looks up the Drizzle column on a table by adapter field key or mapped
 * `fieldName`.
 */
export function resolveDrizzleColumn(
	table: unknown,
	field: string,
	fieldName?: string | undefined,
): unknown {
	const record = table as Record<string, unknown> | undefined;
	return record?.[field] ?? (fieldName ? record?.[fieldName] : undefined);
}

/**
 * Serializes `json`, `string[]`, and `number[]` values when the target Drizzle
 * column stores plain text (`dataType` starting with `"string"`), such as:
 * - SQLite schemas generated before JSON mode was added (`text('col')`), and
 * - MySQL schemas generated with `text('col', { mode: 'json' })` where Drizzle
 *   ignores `mode: 'json'` and passes the value straight to the driver.
 *
 * Columns with `dataType: "json"` (SQLite `text({ mode: "json" })`, MySQL
 * `json()`, Postgres `json()` / `jsonb()`) or `"array"` (Postgres `.array()`)
 * handle serialization natively, so values pass through as-is to prevent
 * double-encoding.
 */
export function toDriverJsonOrArray(
	value: unknown,
	column: unknown,
	fieldType: DBFieldAttribute["type"],
): unknown {
	if (!isJsonOrArrayField(fieldType)) return value;
	if (value === null || value === undefined || typeof value !== "object") {
		return value;
	}
	if (isStringColumn(column)) {
		return JSON.stringify(value);
	}
	return value;
}

/**
 * Decodes `json`, `string[]`, and `number[]` values read back from Drizzle:
 * - On plain text columns (`MySqlText`, pre-#6601 `SQLiteText`), Drizzle returns
 *   the stored JSON string untouched, so `safeJSONParse` restores the value.
 * - On JSON-mode columns (such as SQLite `text(..., { mode: "json" })`), rows
 *   written before JSON mode / `supportsJSON: true` were double-encoded: Drizzle's
 *   `mapFromDriverValue` parses one JSON layer and returns the inner JSON string.
 *   We unwrap that legacy layer without corrupting plain string JSON payloads.
 */
export function fromDriverJsonOrArray(
	value: unknown,
	column: unknown,
	fieldType: DBFieldAttribute["type"],
): unknown {
	if (!isJsonOrArrayField(fieldType) || typeof value !== "string") {
		return value;
	}
	if (isStringColumn(column) || fieldType !== "json") {
		return safeJSONParse(value);
	}
	// Pre-fix Better Auth (`supportsJSON: false`) only serialized values where
	// `typeof value === "object"` (objects, arrays, and null), leaving primitive
	// strings single-encoded. Only unwrap strings shaped like serialized
	// objects, arrays, or null so legitimate string values (e.g. "hello", "123")
	// stored in a `json` column are preserved.
	const trimmed = value.trim();
	if (
		trimmed === "null" ||
		trimmed.startsWith("{") ||
		trimmed.startsWith("[")
	) {
		try {
			return JSON.parse(value, (_, nested) => reviveDate(nested));
		} catch {
			return value;
		}
	}
	return value;
}
