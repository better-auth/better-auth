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

/**
 * Returns the provider handed to `provisionUser` and
 * `organizationProvisioning.getRole`, with both configs as objects, as
 * `SSOProvider` declares.
 *
 * A config still in its stored JSON form is parsed without its credentials,
 * because callers could never read them from the string. A config that a
 * sign-in already parsed is passed through unchanged.
 */
export function toCallbackProvider(
	provider: SSOProvider<SSOOptions>,
): SSOProvider<SSOOptions> {
	const oidcConfig: unknown = provider.oidcConfig;
	const samlConfig: unknown = provider.samlConfig;
	let callbackOIDCConfig: OIDCConfig | undefined;
	if (typeof oidcConfig === "string") {
		const parsed = parseStoredConfig<OIDCConfig>(oidcConfig);
		if (parsed) {
			const { clientSecret: _clientSecret, ...rest } = parsed;
			callbackOIDCConfig = rest;
		}
	} else if (oidcConfig && typeof oidcConfig === "object") {
		callbackOIDCConfig = oidcConfig as OIDCConfig;
	}
	let callbackSAMLConfig: SAMLConfig | undefined;
	if (typeof samlConfig === "string") {
		callbackSAMLConfig = withoutSAMLPrivateKeys(
			parseStoredConfig<SAMLConfig>(samlConfig),
		);
	} else if (samlConfig && typeof samlConfig === "object") {
		callbackSAMLConfig = samlConfig as SAMLConfig;
	}
	return {
		...provider,
		oidcConfig: callbackOIDCConfig,
		samlConfig: callbackSAMLConfig,
	};
}
