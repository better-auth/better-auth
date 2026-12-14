import { BetterAuthError } from "@better-auth/core/error";
import type { ilike, SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

type DrizzleColumn = Parameters<typeof ilike>[0];

type DrizzleProvider = "pg" | "mysql" | "sqlite";

/**
 * Escape SQL LIKE metacharacters using `!` as a portable escape character.
 *
 * `!` is escaped first so prefixes added for `%` and `_` are not re-escaped.
 * Using `!` instead of `\` works on MySQL regardless of `NO_BACKSLASH_ESCAPES`
 * and keeps literal backslashes in bound parameters literal across dialects.
 */
export function escapeLikePattern(value: string): string {
	return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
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
 * `%`, `_`, `!`, and `\` characters across SQLite, PostgreSQL, and MySQL.
 * SQLite has no default LIKE escape, so the ESCAPE clause is always supplied.
 *
 * @see https://www.sqlite.org/lang_expr.html
 */
export function escapedLike(
	column: DrizzleColumn,
	pattern: string,
	provider: DrizzleProvider,
	mode: "sensitive" | "insensitive" = "sensitive",
): SQL {
	if (mode === "insensitive") {
		return provider === "pg"
			? sql`${column} ILIKE ${pattern} ESCAPE '!'`
			: sql`LOWER(${column}) LIKE LOWER(${pattern}) ESCAPE '!'`;
	}
	return sql`${column} LIKE ${pattern} ESCAPE '!'`;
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
