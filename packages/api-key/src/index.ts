import type { BetterAuthPlugin, HookEndpointContext } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { getIP } from "@better-auth/core/utils/ip";
import { APIError, markSessionOutsideStore } from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import { mergeSchema } from "better-auth/db";
import type { PredefinedApiKeyOptions } from "./config";
import { normalizeApiKeyConfigurations } from "./config";
import { API_KEY_ERROR_CODES } from "./error-codes";
import { createApiKeyRoutes, deleteAllExpiredApiKeys } from "./routes";
import { apiKeySchema } from "./schema";
import type { ApiKeyConfigurationOptions, ApiKeyOptions } from "./types";
import { getDate } from "./utils";
import { validateApiKey } from "./verify-core";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"api-key": {
			creator: typeof apiKey;
		};
	}
}

export { API_KEY_TABLE_NAME } from "./constants";
export { API_KEY_ERROR_CODES } from "./error-codes";
export { defaultKeyHasher } from "./hash";
export {
	type VerifyApiKeyAdapter,
	type VerifyApiKeyContext,
	type VerifyApiKeyError,
	type VerifyApiKeyLogger,
	type VerifyApiKeyParams,
	type VerifyApiKeyResult,
	verifyApiKey,
} from "./verify";

export function apiKey(
	_configurations?:
		| (ApiKeyConfigurationOptions & ApiKeyOptions)
		| ApiKeyConfigurationOptions[]
		| undefined,
	_options?: ApiKeyOptions | undefined,
) {
	const configurations = normalizeApiKeyConfigurations(_configurations);

	const options: ApiKeyOptions = _options ?? {
		schema: Array.isArray(_configurations)
			? undefined
			: (_configurations as ApiKeyOptions | undefined)?.schema,
	};

	const schema = mergeSchema(
		apiKeySchema({
			defaultRateLimitMax:
				(configurations.length === 1
					? configurations[0]?.rateLimit.maxRequests
					: undefined) ?? 10,
			defaultTimeWindow:
				(configurations.length === 1
					? configurations[0]?.rateLimit.timeWindow
					: undefined) ?? 1000 * 60 * 60 * 24,
		}),
		options.schema,
	);

	const defaultKeyGenerator = async (opts: {
		length: number;
		prefix: string | undefined;
	}) => {
		const key = generateRandomString(opts.length, "a-z", "A-Z");
		return `${opts.prefix || ""}${key}`;
	};

	function getApiKeyFromConfig(
		ctx: HookEndpointContext,
		config: PredefinedApiKeyOptions,
	): string | null | undefined {
		if (config.customAPIKeyGetter) {
			return config.customAPIKeyGetter(ctx);
		}
		if (Array.isArray(config.apiKeyHeaders)) {
			for (const header of config.apiKeyHeaders) {
				const value = ctx.headers?.get(header);
				if (value) return value;
			}
			return null;
		}
		return ctx.headers?.get(config.apiKeyHeaders) ?? null;
	}

	function findApiKeyAndConfig(ctx: HookEndpointContext) {
		for (const config of configurations) {
			if (!config.enableSessionForAPIKeys) continue;
			const key = getApiKeyFromConfig(ctx, config);
			if (key) return { key, config };
		}
		return null;
	}

	const routes = createApiKeyRoutes({
		defaultKeyGenerator,
		configurations,
		schema,
	});

	return {
		id: "api-key",
		version: PACKAGE_VERSION,
		$ERROR_CODES: API_KEY_ERROR_CODES,
		hooks: {
			before: [
				{
					matcher: (ctx) => !!findApiKeyAndConfig(ctx),
					handler: createAuthMiddleware(async (ctx) => {
						const result = findApiKeyAndConfig(ctx)!;
						const { key, config } = result;

						if (typeof key !== "string") {
							throw APIError.from(
								"BAD_REQUEST",
								API_KEY_ERROR_CODES.INVALID_API_KEY_GETTER_RETURN_TYPE,
							);
						}

						if (key.length < config.defaultKeyLength) {
							throw APIError.from(
								"FORBIDDEN",
								API_KEY_ERROR_CODES.INVALID_API_KEY,
							);
						}

						if (config.customAPIKeyValidator) {
							const isValid = await config.customAPIKeyValidator({
								ctx,
								key,
							});
							if (!isValid) {
								throw APIError.from(
									"FORBIDDEN",
									API_KEY_ERROR_CODES.INVALID_API_KEY,
								);
							}
						}

						const { apiKey } = await validateApiKey({
							key,
							ctx,
							lookupOpts: config,
							configurations,
							expectedConfigId: config.configId,
						});

						const cleanupTask = deleteAllExpiredApiKeys(ctx.context).catch(
							(err) => {
								ctx.context.logger.error(
									"Failed to delete expired API keys:",
									err,
								);
							},
						);
						if (config.deferUpdates) {
							ctx.context.runInBackground(cleanupTask);
						}

						// Session mocking only works for user-owned API keys
						// Determine the reference type from the configuration
						const referencesType = config.references ?? "user";
						if (referencesType !== "user") {
							const msg = API_KEY_ERROR_CODES.INVALID_REFERENCE_ID_FROM_API_KEY;
							throw APIError.from("UNAUTHORIZED", msg);
						}

						const user = await ctx.context.internalAdapter.findUserById(
							apiKey.referenceId,
						);
						if (!user) {
							const msg = API_KEY_ERROR_CODES.INVALID_REFERENCE_ID_FROM_API_KEY;
							throw APIError.from("UNAUTHORIZED", msg);
						}

						const session = {
							user,
							session: {
								id: apiKey.id,
								token: key,
								userId: apiKey.referenceId,
								userAgent: ctx.request?.headers.get("user-agent") ?? null,
								ipAddress: ctx.request
									? getIP(ctx.request, ctx.context.options)
									: null,
								createdAt: new Date(),
								updatedAt: new Date(),
								expiresAt:
									apiKey.expiresAt ||
									getDate(
										ctx.context.options.session?.expiresIn || 60 * 60 * 24 * 7, // 7 days
										"sec",
									),
							},
						};

						await markSessionOutsideStore(key);
						ctx.context.session = session;

						if (ctx.path === "/get-session") {
							return session;
						} else {
							return {
								context: ctx,
							};
						}
					}),
				},
			],
		},
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * POST `/api-key/create`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.createApiKey`
			 *
			 * **client:**
			 * `authClient.apiKey.create`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-create)
			 */
			createApiKey: routes.createApiKey,
			/**
			 * ### Endpoint
			 *
			 * POST `/api-key/verify`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.verifyApiKey`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-verify)
			 */
			verifyApiKey: routes.verifyApiKey,
			/**
			 * ### Endpoint
			 *
			 * GET `/api-key/get`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.getApiKey`
			 *
			 * **client:**
			 * `authClient.apiKey.get`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-get)
			 */
			getApiKey: routes.getApiKey,
			/**
			 * ### Endpoint
			 *
			 * POST `/api-key/update`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.updateApiKey`
			 *
			 * **client:**
			 * `authClient.apiKey.update`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-update)
			 */
			updateApiKey: routes.updateApiKey,
			/**
			 * ### Endpoint
			 *
			 * POST `/api-key/delete`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.deleteApiKey`
			 *
			 * **client:**
			 * `authClient.apiKey.delete`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-delete)
			 */
			deleteApiKey: routes.deleteApiKey,
			/**
			 * ### Endpoint
			 *
			 * GET `/api-key/list`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.listApiKeys`
			 *
			 * **client:**
			 * `authClient.apiKey.list`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-list)
			 */
			listApiKeys: routes.listApiKeys,
			/**
			 * ### Endpoint
			 *
			 * POST `/api-key/delete-all-expired-api-keys`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.deleteAllExpiredApiKeys`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/api-key#api-method-api-key-delete-all-expired-api-keys)
			 */
			deleteAllExpiredApiKeys: routes.deleteAllExpiredApiKeys,
		},
		schema,
	} satisfies BetterAuthPlugin;
}

export type * from "./types";
