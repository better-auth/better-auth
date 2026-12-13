import type { BetterAuthOptions } from "@better-auth/core";
import type {
	BetterAuthDBSchema,
	DBFieldAttribute,
} from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";

function isNonReturnedInPlugins(
	options: BetterAuthOptions | undefined,
	model: string,
	canonicalKey: string,
): boolean {
	for (const plugin of options?.plugins ?? []) {
		const pluginField = plugin.schema?.[model]?.fields?.[canonicalKey];
		if (pluginField?.returned === false) {
			return true;
		}
	}
	return false;
}

/**
 * Resolves a caller-supplied filter or sort field name (canonical key or
 * custom `fieldName` alias) against the model schema and rejects fields
 * marked `returned: false`.
 */
export function assertQueryableField(
	tables: BetterAuthDBSchema,
	model: string,
	field: string | undefined,
	options?: BetterAuthOptions,
) {
	if (!field || field === "id" || field === "_id") {
		return;
	}
	const tableFields: Record<string, DBFieldAttribute> | undefined =
		tables[model]?.fields;
	if (!tableFields) {
		return;
	}
	let canonicalKey: string | undefined;
	if (Object.hasOwn(tableFields, field)) {
		canonicalKey = field;
	} else {
		for (const [key, attr] of Object.entries(tableFields)) {
			if (attr.fieldName === field) {
				canonicalKey = key;
				break;
			}
		}
	}
	if (!canonicalKey) {
		return;
	}
	if (
		tableFields[canonicalKey]?.returned === false ||
		isNonReturnedInPlugins(options, model, canonicalKey)
	) {
		throw APIError.from("BAD_REQUEST", {
			code: BASE_ERROR_CODES.FIELD_NOT_ALLOWED.code,
			message: "Field is not allowed for filtering or sorting",
		});
	}
}
