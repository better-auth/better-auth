import type { Where } from "@better-auth/core/db/adapter";
import type { Column, ilike, SQL } from "drizzle-orm";
import { eq, inArray, ne, notInArray, sql } from "drizzle-orm";

type DrizzleColumn = Parameters<typeof ilike>[0];

type DrizzleProvider = "pg" | "mysql" | "sqlite";

export function isJsonColumn(column: Column | undefined): boolean {
	return (
		column !== undefined && ["json", "object json"].includes(column.dataType)
	);
}

/** Compare JSON strings with their quotes so "1" cannot match the number 1. */
export function insensitiveJson(
	column: Column,
	{ mode, operator = "eq", value }: Where,
	provider: DrizzleProvider,
	serialized = false,
): SQL | undefined {
	if (mode !== "insensitive" || !isJsonColumn(column)) return;
	const lhs =
		provider === "pg"
			? sql`LOWER(${column}::jsonb::text)`
			: sql`LOWER(${column})`;
	const rhs = (item: string) => sql`LOWER(${JSON.stringify(item)})`;
	if (operator === "in" || operator === "not_in") {
		if (
			Array.isArray(value) &&
			value.every((item) => typeof item === "string")
		) {
			const compare = operator === "in" ? inArray : notInArray;
			return compare(lhs, value.map(rhs));
		}
		return;
	}
	if (operator !== "eq" && operator !== "ne") return;
	const compare = operator === "eq" ? eq : ne;
	if (typeof value === "string") return compare(lhs, rhs(value));
	// MySQL treats a bound JSON array as a string unless the server decodes it.
	if (provider === "mysql" && Array.isArray(value))
		return compare(column, sql`JSON_EXTRACT(${JSON.stringify(value)}, '$')`);
	// Keep the default adapter's JSON null distinct from SQL NULL.
	if (serialized && value === null) return compare(lhs, sql`'null'`);
}

/**
 * Escapes backslash, `%` and `_` so a value matches literally inside a LIKE pattern
 * used with {@link escapedLike}.
 */
export function escapeLikePattern(
	value: string | number | boolean | string[] | number[] | Date | null,
): string {
	// Escape the backslash first so the `\` added for `%` and `_` is not
	// re-escaped, and a literal backslash in the input stays literal under the
	// `ESCAPE '\'` clause.
	return String(value)
		.replace(/\\/g, "\\\\")
		.replace(/%/g, "\\%")
		.replace(/_/g, "\\_");
}

/**
 * LIKE/ILIKE with an explicit backslash escape character so callers can match a
 * literal `%` or `_`. SQLite has no default LIKE escape, so the ESCAPE clause is
 * always supplied. The escape character is passed as a bound parameter.
 *
 * This does not support MySQL's `NO_BACKSLASH_ESCAPES` sql_mode, under which the
 * bound backslash is rejected as a two-character ESCAPE argument.
 *
 * @see https://www.sqlite.org/lang_expr.html
 */
export function escapedLike(
	column: DrizzleColumn,
	pattern: string,
	provider: DrizzleProvider,
	mode: "sensitive" | "insensitive" = "sensitive",
): SQL {
	const escape = "\\";
	if (mode === "insensitive") {
		return provider === "pg"
			? sql`${column} ILIKE ${pattern} ESCAPE ${escape}`
			: sql`LOWER(${column}) LIKE LOWER(${pattern}) ESCAPE ${escape}`;
	}
	return sql`${column} LIKE ${pattern} ESCAPE ${escape}`;
}

/**
 * Case-insensitive IN for string arrays.
 */
export function insensitiveInArray(
	column: DrizzleColumn,
	values: string[],
): SQL {
	if (values.length === 0) {
		return sql`false`;
	}
	return sql`LOWER(${column}) IN (${sql.join(
		values.map((v) => sql`LOWER(${v})`),
		sql`, `,
	)})`;
}

/**
 * Case-insensitive NOT IN for string arrays.
 */
export function insensitiveNotInArray(
	column: DrizzleColumn,
	values: string[],
): SQL {
	if (values.length === 0) {
		return sql`true`;
	}
	return sql`LOWER(${column}) NOT IN (${sql.join(
		values.map((v) => sql`LOWER(${v})`),
		sql`, `,
	)})`;
}

/**
 * Case-insensitive equality for strings.
 */
export function insensitiveEq(column: DrizzleColumn, value: string): SQL {
	return sql`LOWER(${column}) = LOWER(${value})`;
}

/**
 * Case-insensitive inequality for strings.
 */
export function insensitiveNe(column: DrizzleColumn, value: string): SQL {
	return sql`LOWER(${column}) <> LOWER(${value})`;
}
