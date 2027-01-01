import type { DBFieldAttribute } from "../db";

/**
 * Filters output data by removing fields with the `returned: false` attribute.
 * This ensures sensitive fields are not exposed in API responses.
 */
export function filterOutputFields<T extends Record<string, unknown> | null>(
	data: T,
	additionalFields: Record<string, DBFieldAttribute> | undefined,
): T {
	if (!data || !additionalFields) {
		return data;
	}
	// Deleting from the clone keeps every other key, in order, without
	// copying the object once per key.
	const filtered: Record<string, unknown> = structuredClone(data);
	for (const key in additionalFields) {
		if (additionalFields[key]?.returned === false) {
			delete filtered[key];
		}
	}
	return filtered as T;
}
