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
 * `SSOProvider` declares.
 *
 * Only the config of the protocol the user signed in with keeps its
 * credentials, and only when the sign-in already parsed it. A config still in
 * its stored JSON form never does, because callers could not read the
 * credentials from the string.
 */
export function toCallbackProvider(
	provider: SSOProvider<SSOOptions>,
	signInProtocol?: "oidc" | "saml",
): SSOProvider<SSOOptions> {
	const oidcConfig: unknown = provider.oidcConfig;
	const samlConfig: unknown = provider.samlConfig;
	let callbackOIDCConfig: OIDCConfig | undefined;
	if (typeof oidcConfig === "string") {
		const parsed = parseStoredConfig<OIDCConfig>(oidcConfig);
		callbackOIDCConfig = parsed && withoutClientSecret(parsed);
	} else if (oidcConfig && typeof oidcConfig === "object") {
		callbackOIDCConfig =
			signInProtocol === "oidc"
				? (oidcConfig as OIDCConfig)
				: withoutClientSecret(oidcConfig as OIDCConfig);
	}
	let callbackSAMLConfig: SAMLConfig | undefined;
	if (typeof samlConfig === "string") {
		callbackSAMLConfig = withoutSAMLPrivateKeys(
			parseStoredConfig<SAMLConfig>(samlConfig),
		);
	} else if (samlConfig && typeof samlConfig === "object") {
		callbackSAMLConfig =
			signInProtocol === "saml"
				? (samlConfig as SAMLConfig)
				: withoutSAMLPrivateKeys(samlConfig as SAMLConfig);
	}
	return {
		...provider,
		oidcConfig: callbackOIDCConfig,
		samlConfig: callbackSAMLConfig,
	};
}
