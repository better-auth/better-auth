import { sql } from "kysely";
import type { KyselyDatabaseType } from "./types";

/**
 * Escape `\`, `%`, and `_` so they are literals under `ESCAPE '\'`.
 * On MSSQL, `[` is also a LIKE wildcard and is escaped the same way.
 */
export function escapeLikePattern(
	value: string | number | boolean | string[] | number[] | Date | null,
	dbType?: KyselyDatabaseType,
): string {
	let escaped = String(value)
		.replace(/\\/g, "\\\\")
		.replace(/%/g, "\\%")
		.replace(/_/g, "\\_");
	if (dbType === "mssql") {
		escaped = escaped.replace(/\[/g, "\\[");
	}
	return escaped;
}

/**
 * LIKE/ILIKE with an explicit backslash escape character so callers can match a
 * literal `%` or `_`. SQLite has no default LIKE escape, so the ESCAPE clause is
 * always supplied. The escape character is passed as a bound parameter.
 *
 * This does not support MySQL's `NO_BACKSLASH_ESCAPES` sql_mode, under which the
 * bound backslash is rejected as a two-character ESCAPE argument.
 */
export function escapedLike(
	columnRef: string,
	pattern: string,
	dbType?: KyselyDatabaseType,
	mode: "sensitive" | "insensitive" = "sensitive",
) {
	const escape = "\\";
	if (mode === "insensitive") {
		return dbType === "postgres"
			? sql`${sql.ref(columnRef)} ILIKE ${pattern} ESCAPE ${escape}`
			: sql`LOWER(${sql.ref(columnRef)}) LIKE LOWER(${pattern}) ESCAPE ${escape}`;
	}
	return sql`${sql.ref(columnRef)} LIKE ${pattern} ESCAPE ${escape}`;
}

/**
 * Case-insensitive IN for string arrays.
 * Returns { lhs, values } for use with eb(lhs, "in", values).
 */
export function insensitiveIn(columnRef: string, values: string[]) {
	return {
		lhs: sql`LOWER(${sql.ref(columnRef)})`,
		values: values.map((v) => v.toLowerCase()),
	};
}

/**
 * Case-insensitive NOT IN for string arrays.
 */
export function insensitiveNotIn(columnRef: string, values: string[]) {
	return {
		lhs: sql`LOWER(${sql.ref(columnRef)})`,
		values: values.map((v) => v.toLowerCase()),
	};
}

/**
 * Case-insensitive equality for strings.
 * Returns { lhs, value } for use with eb(lhs, "=", value).
 */
export function insensitiveEq(columnRef: string, value: string) {
	return {
		lhs: sql`LOWER(${sql.ref(columnRef)})`,
		value: value.toLowerCase(),
	};
}

/**
 * Case-insensitive inequality for strings.
 */
export function insensitiveNe(columnRef: string, value: string) {
	return {
		lhs: sql`LOWER(${sql.ref(columnRef)})`,
		value: value.toLowerCase(),
	};
}
