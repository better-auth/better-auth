import type { Awaitable } from "@better-auth/core";
import type { PredefinedApiKeyOptions } from "../config";
import { deleteAllExpiredApiKeys } from "../expired";
import type { apiKeySchema } from "../schema";
import { createApiKey } from "./create-api-key";
import { deleteAllExpiredApiKeysEndpoint } from "./delete-all-expired-api-keys";
import { deleteApiKey } from "./delete-api-key";
import { getApiKey } from "./get-api-key";
import { listApiKeys } from "./list-api-keys";
import { updateApiKey } from "./update-api-key";
import { verifyApiKey } from "./verify-api-key";

export {
	configIdMatches,
	isDefaultConfigId,
	type PredefinedApiKeyOptions,
	resolveConfiguration,
} from "../config";
export { deleteAllExpiredApiKeys } from "../expired";

export function createApiKeyRoutes({
	defaultKeyGenerator,
	configurations,
	schema,
}: {
	defaultKeyGenerator: (options: {
		length: number;
		prefix: string | undefined;
	}) => Awaitable<string>;
	configurations: PredefinedApiKeyOptions[];
	schema: ReturnType<typeof apiKeySchema>;
}) {
	return {
		createApiKey: createApiKey({
			defaultKeyGenerator,
			configurations,
			schema,
			deleteAllExpiredApiKeys,
		}),
		verifyApiKey: verifyApiKey({
			configurations,
			schema,
			deleteAllExpiredApiKeys,
		}),
		getApiKey: getApiKey({ configurations, schema, deleteAllExpiredApiKeys }),
		updateApiKey: updateApiKey({
			configurations,
			schema,
			deleteAllExpiredApiKeys,
		}),
		deleteApiKey: deleteApiKey({
			configurations,
			schema,
			deleteAllExpiredApiKeys,
		}),
		listApiKeys: listApiKeys({
			configurations,
			schema,
			deleteAllExpiredApiKeys,
		}),
		deleteAllExpiredApiKeys: deleteAllExpiredApiKeysEndpoint({
			deleteAllExpiredApiKeys,
		}),
	};
}
