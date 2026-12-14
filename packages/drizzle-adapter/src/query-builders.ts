import type { Where } from "@better-auth/core/db/adapter";
import { BetterAuthError } from "@better-auth/core/error";
import type { Column, ilike, SQL } from "drizzle-orm";
import {
	and,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	notInArray,
	sql,
} from "drizzle-orm";
import { getMySqlAffectedRows } from "./driver-result";
import type { DB } from "./drizzle-adapter";

type DrizzleColumn = Parameters<typeof ilike>[0];

type DrizzleProvider = "pg" | "mysql" | "sqlite";

/**
 * Escape SQL LIKE metacharacters using `!` as a portable escape character.
 *
 * `!` is escaped first so prefixes added for `%` and `_` are not re-escaped.
 * Using `!` instead of `\` works on MySQL regardless of `NO_BACKSLASH_ESCAPES`
 * and keeps literal backslashes in bound parameters literal across dialects.
 */
function escapeLikePattern(value: string): string {
	return value.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
}

/**
 * Normalize a LIKE pattern operand to string, rejecting nullish and non-primitive values.
 */
function normalizeLikeValue(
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
function escapedLike(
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
function insensitiveInArray(column: DrizzleColumn, values: string[]): SQL {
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
function insensitiveNotInArray(column: DrizzleColumn, values: string[]): SQL {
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
function insensitiveEq(column: DrizzleColumn, value: string): SQL {
	return sql`LOWER(${column}) = LOWER(${value})`;
}

/**
 * Case-insensitive inequality for strings.
 */
function insensitiveNe(column: DrizzleColumn, value: string): SQL {
	return sql`LOWER(${column}) <> LOWER(${value})`;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * Maps a single Where entry to a Drizzle SQL expression.
 * Uses `w.field` in validation errors so callers see the original field label.
 */
export function applyWhereOperator(
	column: Column,
	w: Where,
	provider: DrizzleProvider,
): SQL {
	const insensitive = w.mode === "insensitive";

	if (w.operator === "in") {
		if (!Array.isArray(w.value)) {
			throw new BetterAuthError(
				`The value for the field "${w.field}" must be an array when using the "in" operator.`,
			);
		}
		if (insensitive && isStringArray(w.value)) {
			return insensitiveInArray(column, w.value);
		}
		return inArray(column, w.value);
	}
	if (w.operator === "not_in") {
		if (!Array.isArray(w.value)) {
			throw new BetterAuthError(
				`The value for the field "${w.field}" must be an array when using the "not_in" operator.`,
			);
		}
		if (insensitive && isStringArray(w.value)) {
			return insensitiveNotInArray(column, w.value);
		}
		return notInArray(column, w.value);
	}
	if (
		w.operator === "contains" ||
		w.operator === "starts_with" ||
		w.operator === "ends_with"
	) {
		const escaped = escapeLikePattern(
			normalizeLikeValue(w.value, w.field, w.operator),
		);
		const pattern =
			w.operator === "contains"
				? `%${escaped}%`
				: w.operator === "starts_with"
					? `${escaped}%`
					: `%${escaped}`;
		return escapedLike(
			column,
			pattern,
			provider,
			insensitive && typeof w.value === "string" ? "insensitive" : "sensitive",
		);
	}
	if (w.operator === "lt") {
		return lt(column, w.value);
	}
	if (w.operator === "lte") {
		return lte(column, w.value);
	}
	if (w.operator === "ne") {
		if (w.value === null) {
			return isNotNull(column);
		}
		if (insensitive && typeof w.value === "string") {
			return insensitiveNe(column, w.value);
		}
		return ne(column, w.value);
	}
	if (w.operator === "gt") {
		return gt(column, w.value);
	}
	if (w.operator === "gte") {
		return gte(column, w.value);
	}
	// eq operator (default)
	if (w.value === null) {
		return isNull(column);
	}
	if (insensitive && typeof w.value === "string") {
		return insensitiveEq(column, w.value);
	}
	return eq(column, w.value);
}

/**
 * Predicate that reads a row back after a MySQL UPDATE matched it.
 *
 * For AND-only predicates, non-equality guards on updated fields (e.g.
 * `expiresAt > now`) are omitted: the UPDATE already enforced them, and
 * re-comparing with `eq` can miss when MySQL truncates or rounds sub-second
 * precision on `timestamp`/`datetime` columns. With an OR connector, or when
 * omitting guards would leave no predicates, every updated field is compared
 * with `eq` to its new value instead.
 */
function mysqlUpdateReadWhere(
	where: Where[],
	data: Partial<Record<string, Where["value"]>>,
): Where[] {
	const hasOrConnector = where.some((w) => w.connector === "OR");
	const filteredWhere = hasOrConnector
		? []
		: where.flatMap((w) => {
				const value = data[w.field];
				if (value === undefined) {
					return [w];
				}
				if (w.operator === undefined || w.operator === "eq") {
					return [{ ...w, value }];
				}
				return [];
			});
	if (filteredWhere.length > 0) {
		return filteredWhere;
	}
	return where.map((w) => {
		const value = data[w.field];
		return value === undefined ? w : { ...w, operator: "eq" as const, value };
	});
}

/**
 * Builds the `WHERE` expression for confirming an unchanged MySQL row when an
 * UPDATE reported 0 affected rows: combines the original `clause` with equality
 * checks for every defined column in `data` present on `table`.
 */
function mysqlUnchangedRowWhere(
	table: Partial<Record<string, Column>>,
	clause: SQL<unknown>[],
	data: Record<string, unknown>,
): SQL<unknown> | undefined {
	const conditions = [...clause];
	for (const [column, value] of Object.entries(data)) {
		const tableColumn = table[column];
		if (value === undefined || !tableColumn) continue;
		conditions.push(
			value === null ? isNull(tableColumn) : eq(tableColumn, value),
		);
	}
	return and(...conditions);
}

/**
 * A driver that counts changed rows can report zero for an unchanged match.
 * Use FOR UPDATE in that case to check the current row even under REPEATABLE
 * READ. A positive or missing count only needs a normal read.
 */
export async function readMySqlUpdatedRow({
	db,
	table,
	insertResult,
	where,
	data,
	convertWhere,
}: {
	db: DB;
	table: Partial<Record<string, Column>>;
	insertResult: unknown;
	where: Where[];
	data: Partial<Record<string, Where["value"]>>;
	convertWhere: (where: Where[]) => SQL<unknown>[];
}) {
	if (getMySqlAffectedRows(insertResult) === 0) {
		const rows = await db
			.select()
			.from(table)
			.where(mysqlUnchangedRowWhere(table, convertWhere(where), data))
			.for("update")
			.limit(1);
		return rows[0] ?? null;
	}
	const clause = convertWhere(mysqlUpdateReadWhere(where, data));
	const res = await db
		.select()
		.from(table)
		.where(...clause);
	return res[0];
}
