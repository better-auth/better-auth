import type {
	CleanedWhereExpr,
	CleanedWherePredicate,
	DBAdapter,
} from "./index";

export const MAX_WHERE_EXPR_DEPTH = 8;

function compareOrdered(fieldValue: unknown, value: unknown): number | null {
	if (typeof fieldValue === "number" && typeof value === "number") {
		return fieldValue - value;
	}
	if (typeof fieldValue === "string" && typeof value === "string") {
		return fieldValue < value ? -1 : fieldValue > value ? 1 : 0;
	}
	if (fieldValue instanceof Date && value instanceof Date) {
		return fieldValue.getTime() - value.getTime();
	}
	return null;
}

/**
 * Whether the adapter opted into nested `whereExpr` trees on read methods.
 */
export function adapterSupportsCompoundWhere(adapter: DBAdapter): boolean {
	return adapter.options?.adapterConfig.supportsCompoundWhere === true;
}

function matchWherePredicate(
	row: Record<string, unknown>,
	clause: CleanedWherePredicate,
): boolean {
	const { field, value, operator, mode = "sensitive" } = clause;
	const fieldValue = row[field];
	const isInsensitive =
		mode === "insensitive" &&
		(typeof value === "string" ||
			(Array.isArray(value) && value.every((v) => typeof v === "string")));

	const lower = (input: unknown) =>
		typeof input === "string" ? input.toLowerCase() : input;

	switch (operator) {
		case "in": {
			if (!Array.isArray(value)) {
				throw new Error("Value must be an array");
			}
			if (isInsensitive) {
				const needle = lower(fieldValue);
				return value.some((v) => lower(v) === needle);
			}
			return value.some((v) => v === fieldValue);
		}
		case "not_in": {
			if (!Array.isArray(value)) {
				throw new Error("Value must be an array");
			}
			if (isInsensitive) {
				const needle = lower(fieldValue);
				return value.every((v) => lower(v) !== needle);
			}
			return value.every((v) => v !== fieldValue);
		}
		case "contains":
			if (Array.isArray(fieldValue)) {
				return fieldValue.includes(value);
			}
			if (typeof fieldValue !== "string") {
				return false;
			}
			if (isInsensitive && typeof value === "string") {
				return fieldValue.toLowerCase().includes(value.toLowerCase());
			}
			return fieldValue.includes(value as string);
		case "starts_with":
			if (typeof fieldValue !== "string") {
				return false;
			}
			if (isInsensitive && typeof value === "string") {
				return fieldValue.toLowerCase().startsWith(value.toLowerCase());
			}
			return fieldValue.startsWith(value as string);
		case "ends_with":
			if (typeof fieldValue !== "string") {
				return false;
			}
			if (isInsensitive && typeof value === "string") {
				return fieldValue.toLowerCase().endsWith(value.toLowerCase());
			}
			return fieldValue.endsWith(value as string);
		case "ne":
			if (isInsensitive && typeof value === "string") {
				return lower(fieldValue) !== lower(value);
			}
			if (value === null) {
				return fieldValue != null;
			}
			return fieldValue !== value;
		case "gt": {
			const comparison = compareOrdered(fieldValue, value);
			return comparison !== null && comparison > 0;
		}
		case "gte": {
			const comparison = compareOrdered(fieldValue, value);
			return comparison !== null && comparison >= 0;
		}
		case "lt": {
			const comparison = compareOrdered(fieldValue, value);
			return comparison !== null && comparison < 0;
		}
		case "lte": {
			const comparison = compareOrdered(fieldValue, value);
			return comparison !== null && comparison <= 0;
		}
		default:
			if (isInsensitive && typeof value === "string") {
				return lower(fieldValue) === lower(value);
			}
			if (value === null) {
				return fieldValue == null;
			}
			return fieldValue === value;
	}
}

/**
 * Evaluate a cleaned `whereExpr` tree against one row.
 *
 * AND is every child, OR is some child, NOT negates its child, and leaves
 * use the same operators as a flat `Where` predicate. `NOT` of an equality
 * matches `ne`, including missing or null field values.
 */
export function matchWhereExpr(
	row: Record<string, unknown>,
	expr: CleanedWhereExpr,
): boolean {
	if ("kind" in expr) {
		if (expr.kind === "AND") {
			return expr.conditions.every((condition) =>
				matchWhereExpr(row, condition),
			);
		}
		if (expr.kind === "OR") {
			return expr.conditions.some((condition) =>
				matchWhereExpr(row, condition),
			);
		}
		return !matchWhereExpr(row, expr.condition);
	}
	return matchWherePredicate(row, expr);
}
