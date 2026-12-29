import type { InternalLogger } from "@better-auth/core/env";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { API_KEY_ERROR_CODES } from "./error-codes";
import type { ApiKeyConfigurationOptions, ApiKeyOptions } from "./types";

export type PredefinedApiKeyOptions = ApiKeyConfigurationOptions &
	Required<
		Pick<
			ApiKeyConfigurationOptions,
			| "apiKeyHeaders"
			| "defaultKeyLength"
			| "keyExpiration"
			| "rateLimit"
			| "maximumPrefixLength"
			| "minimumPrefixLength"
			| "maximumNameLength"
			| "disableKeyHashing"
			| "minimumNameLength"
			| "requireName"
			| "enableMetadata"
			| "enableSessionForAPIKeys"
			| "startingCharactersConfig"
			| "storage"
			| "fallbackToDatabase"
			| "deferUpdates"
		>
	> & {
		keyExpiration: Required<
			NonNullable<ApiKeyConfigurationOptions["keyExpiration"]>
		>;
		startingCharactersConfig: Required<
			NonNullable<ApiKeyConfigurationOptions["startingCharactersConfig"]>
		>;
		rateLimit: Required<NonNullable<ApiKeyConfigurationOptions["rateLimit"]>>;
	};

export function normalizeApiKeyConfigurations(
	_configurations?:
		| (ApiKeyConfigurationOptions & ApiKeyOptions)
		| ApiKeyConfigurationOptions[]
		| undefined,
): PredefinedApiKeyOptions[] {
	if (Array.isArray(_configurations) && _configurations.length > 0) {
		if (!_configurations.every((option) => option.configId)) {
			throw new BetterAuthError(
				"configId is required for each API key configuration in the api-key plugin.",
			);
		}
		const configIds = _configurations.map((option) => option.configId);
		if (new Set(configIds).size !== configIds.length) {
			throw new BetterAuthError(
				"configId must be unique for each API key configuration in the api-key plugin.",
			);
		}
	}

	return [
		...(Array.isArray(_configurations)
			? _configurations
			: [_configurations]
		).map((config) => ({
			...config,
			apiKeyHeaders: config?.apiKeyHeaders ?? "x-api-key",
			defaultKeyLength: config?.defaultKeyLength || 64,
			maximumPrefixLength: config?.maximumPrefixLength ?? 32,
			minimumPrefixLength: config?.minimumPrefixLength ?? 1,
			maximumNameLength: config?.maximumNameLength ?? 32,
			minimumNameLength: config?.minimumNameLength ?? 1,
			enableMetadata: config?.enableMetadata ?? false,
			disableKeyHashing: config?.disableKeyHashing ?? false,
			requireName: config?.requireName ?? false,
			storage: config?.storage ?? "database",
			rateLimit: {
				enabled:
					config?.rateLimit?.enabled === undefined
						? true
						: config?.rateLimit?.enabled,
				timeWindow: config?.rateLimit?.timeWindow ?? 1000 * 60 * 60 * 24,
				maxRequests: config?.rateLimit?.maxRequests ?? 10,
			},
			keyExpiration: {
				defaultExpiresIn: config?.keyExpiration?.defaultExpiresIn ?? null,
				disableCustomExpiresTime:
					config?.keyExpiration?.disableCustomExpiresTime ?? false,
				maxExpiresIn: config?.keyExpiration?.maxExpiresIn ?? 365,
				minExpiresIn: config?.keyExpiration?.minExpiresIn ?? 1,
			},
			startingCharactersConfig: {
				shouldStore: config?.startingCharactersConfig?.shouldStore ?? true,
				charactersLength:
					config?.startingCharactersConfig?.charactersLength ?? 6,
			},
			enableSessionForAPIKeys: config?.enableSessionForAPIKeys ?? false,
			fallbackToDatabase: config?.fallbackToDatabase ?? false,
			customStorage: config?.customStorage,
			deferUpdates: config?.deferUpdates ?? false,
		})),
	] as PredefinedApiKeyOptions[];
}

export function resolveConfiguration(
	authContext: { logger: Pick<InternalLogger, "error"> },
	configurations: PredefinedApiKeyOptions[],
	configId?: string | null,
): PredefinedApiKeyOptions {
	// Defined in a function to avoid running the code when not needed.
	// If ran unnecessarily, it could throw an error saying "No default api-key configuration found." when the configId is provided.
	const getDefaultConfig = () => {
		const defaultConfig = configurations.find(
			(c) => !c.configId || c.configId === "default",
		);
		if (!defaultConfig) {
			const message =
				"No default api-key configuration found. Either provide an api-key configuration with configId 'default' or provide a configuration with no `configId` set.";
			authContext.logger.error(message);
			const error = API_KEY_ERROR_CODES.NO_DEFAULT_API_KEY_CONFIGURATION_FOUND;
			throw APIError.from("BAD_REQUEST", error);
		}
		return { ...defaultConfig, configId: "default" };
	};
	if (!configId) return getDefaultConfig();
	return (
		configurations.find((c) => c.configId === configId) ?? getDefaultConfig()
	);
}

/**
 * Checks if a configId value represents the default configuration.
 * Treats null, undefined, and "default" as equivalent (all are default).
 * This handles backward compatibility for keys created before the configId field existed.
 */
export function isDefaultConfigId(
	configId: string | null | undefined,
): boolean {
	return !configId || configId === "default";
}

/**
 * Checks if two configId values match, treating null/undefined as "default".
 * This handles backward compatibility for keys created before the configId field existed.
 */
export function configIdMatches(
	keyConfigId: string | null | undefined,
	expectedConfigId: string | null | undefined,
): boolean {
	// Both are default (null, undefined, or "default")
	if (isDefaultConfigId(keyConfigId) && isDefaultConfigId(expectedConfigId)) {
		return true;
	}
	// Direct match
	return keyConfigId === expectedConfigId;
}
