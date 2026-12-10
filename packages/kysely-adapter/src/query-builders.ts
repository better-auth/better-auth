import { BetterAuthError } from "@better-auth/core/error";
import type { SqlBool } from "kysely";
import { sql } from "kysely";
import type { KyselyDatabaseType } from "./types";

/**
 * Escape SQL LIKE metacharacters using `!` as a portable escape character.
 *
 * `!` is escaped first so prefixes added for `%`, `_`, and (on SQL Server) `[`
 * are not re-escaped. Using `!` instead of `\` avoids MySQL
 * `NO_BACKSLASH_ESCAPES` incompatibilities and keeps backslashes in bound
 * parameters literal across dialects.
 */
export function escapeLikePattern(
	value: string,
	dbType?: KyselyDatabaseType,
): string {
	const escaped = value
		.replace(/!/g, "!!")
		.replace(/%/g, "!%")
		.replace(/_/g, "!_");
	return dbType === "mssql" ? escaped.replace(/\[/g, "![") : escaped;
}

/**
 * Normalize a LIKE pattern operand to string, rejecting nullish and non-primitive values.
 */
export function normalizeLikeValue(
	value: unknown,
	field: string,
	operator: "contains" | "starts_with" | "ends_with",
): string {
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return String(value);
	}
	throw new BetterAuthError(
		`The value for the field "${field}" must be a string, number, or boolean when using the "${operator}" operator.`,
	);
}

/**
 * LIKE/ILIKE with an explicit `'!'` escape clause so callers match literal
 * `%`, `_`, `!`, `\`, and (on SQL Server) `[` characters across dialects.
 * Uses ILIKE on PostgreSQL and LOWER()+LIKE on MySQL/SQLite/MSSQL.
 */
export function escapedLike(
	columnRef: string,
	pattern: string,
	dbType?: KyselyDatabaseType,
	mode: "sensitive" | "insensitive" = "sensitive",
) {
	if (mode === "insensitive") {
		return dbType === "postgres"
			? sql<SqlBool>`${sql.ref(columnRef)} ILIKE ${pattern} ESCAPE '!'`
			: sql<SqlBool>`LOWER(${sql.ref(columnRef)}) LIKE LOWER(${pattern}) ESCAPE '!'`;
	}
	return sql<SqlBool>`${sql.ref(columnRef)} LIKE ${pattern} ESCAPE '!'`;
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
