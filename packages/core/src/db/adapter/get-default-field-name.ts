import { BetterAuthError } from "../../error";
import type { BetterAuthDBSchema } from "../type";
import { initGetDefaultModelName } from "./get-default-model-name";

// Prefer a schema key when another field uses the same name for its column.
export function resolveFieldKey(
	fields: BetterAuthDBSchema[string]["fields"],
	field: string,
) {
	if (field === "id" || field === "_id" || Object.hasOwn(fields, field))
		return field;
	return Object.entries(fields).find(
		([, attr]) => attr.fieldName === field,
	)?.[0];
}

export const initGetDefaultFieldName = ({
	schema,
	usePlural,
}: {
	schema: BetterAuthDBSchema;
	usePlural: boolean | undefined;
}) => {
	const getDefaultModelName = initGetDefaultModelName({
		schema,
		usePlural,
	});

	/**
	 * This function helps us get the default field name from the schema defined by devs.
	 * Often times, the user will be using the `fieldName` which could had been customized by the users.
	 * This function helps us get the actual field name useful to match against the schema. (eg: schema[model].fields[field])
	 *
	 * If it's still unclear what this does:
	 *
	 * 1. User can define a custom fieldName.
	 * 2. When using a custom fieldName, doing something like `schema[model].fields[field]` will not work.
	 */
	const getDefaultFieldName = ({
		field,
		model: inputModel,
	}: {
		model: string;
		field: string;
	}) => {
		// Plugin `schema`s can't define their own `id`. Better-auth auto provides `id` to every schema model.
		// Given this, we can't just check if the `field` (that being `id`) is within the schema's fields, since it is never defined.
		// So we check if the `field` is `id` and if so, we return `id` itself. Otherwise, we return the `field` from the schema.
		if (field === "id" || field === "_id") {
			return "id";
		}
		const modelKey = getDefaultModelName(inputModel);

		const key = resolveFieldKey(schema[modelKey]!.fields, field);
		if (key === undefined) {
			throw new BetterAuthError(
				`Field ${field} not found in model ${modelKey}`,
			);
		}
		return key;
	};

	return getDefaultFieldName;
};
