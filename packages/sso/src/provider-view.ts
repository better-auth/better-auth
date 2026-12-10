import { withoutSAMLPrivateKeys } from "./provider-reference";
import type { OIDCConfig, SAMLConfig, SSOOptions, SSOProvider } from "./types";

function parseStoredConfig<T>(value: unknown): T | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object" ? (parsed as T) : undefined;
	} catch {
		return undefined;
	}
}

function withoutClientSecret(config: OIDCConfig): OIDCConfig {
	const { clientSecret: _clientSecret, ...rest } = config;
	return rest;
}

/**
 * Returns the provider handed to `provisionUser` and
 * `organizationProvisioning.getRole`, with both configs as objects, as
 * `SSOProvider` declares, and without the OIDC client secret or SAML private
 * keys, so hook code that logs or forwards the provider cannot leak them.
 */
export function toCallbackProvider(
	provider: SSOProvider<SSOOptions>,
): SSOProvider<SSOOptions> {
	const oidcConfig: unknown = provider.oidcConfig;
	const samlConfig: unknown = provider.samlConfig;
	const parsedOIDCConfig =
		typeof oidcConfig === "string"
			? parseStoredConfig<OIDCConfig>(oidcConfig)
			: oidcConfig && typeof oidcConfig === "object"
				? (oidcConfig as OIDCConfig)
				: undefined;
	const parsedSAMLConfig =
		typeof samlConfig === "string"
			? parseStoredConfig<SAMLConfig>(samlConfig)
			: samlConfig && typeof samlConfig === "object"
				? (samlConfig as SAMLConfig)
				: undefined;
	return {
		...provider,
		oidcConfig: parsedOIDCConfig && withoutClientSecret(parsedOIDCConfig),
		samlConfig: withoutSAMLPrivateKeys(parsedSAMLConfig),
	};
}
