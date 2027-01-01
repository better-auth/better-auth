import type { BetterAuthDBSchema } from "../type";
import { initGetDefaultModelName } from "./get-default-model-name";

/**
 * Applies the `usePlural` adapter option to a model name. A name that already
 * ends in `s` is left as is, so the `jwks` table stays `jwks` instead of
 * becoming `jwkss`.
 */
export const pluralizeModelName = (
	modelName: string,
	usePlural: boolean | undefined,
) => (usePlural && !modelName.endsWith("s") ? `${modelName}s` : modelName);

export const initGetModelName = ({
	usePlural,
	schema,
}: {
	usePlural: boolean | undefined;
	schema: BetterAuthDBSchema;
}) => {
	const getDefaultModelName = initGetDefaultModelName({
		schema,
		usePlural,
	});
	/**
	 * Users can overwrite the default model of some tables. This function helps find the correct model name.
	 * Furthermore, if the user passes `usePlural` as true in their adapter config,
	 * then we should return the model name ending with an `s`.
	 */
	const getModelName = (model: string) => {
		const defaultModelKey = getDefaultModelName(model);
		const useCustomModelName =
			schema &&
			schema[defaultModelKey] &&
			schema[defaultModelKey].modelName !== model;

		if (useCustomModelName) {
			return pluralizeModelName(
				schema[defaultModelKey]!.modelName,
				usePlural,
			);
		}

		return pluralizeModelName(model, usePlural);
	};
	return getModelName;
};
