import type { Where, WhereOperator } from "@better-auth/core/db/adapter";

/**
 * A one-item array sent as a query parameter arrives as a plain value, so wrap
 * it again for the operators that need a list.
 */
export function normalizeFilterValue(
	operator: WhereOperator | undefined,
	value: Where["value"],
): Where["value"] {
	if ((operator !== "in" && operator !== "not_in") || Array.isArray(value)) {
		return value;
	}
	return [value] as string[];
}
