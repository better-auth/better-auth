import type { sso } from "./plugin";

export {
	DEFAULT_CLOCK_SKEW_MS,
	DEFAULT_MAX_SAML_METADATA_SIZE,
	DEFAULT_MAX_SAML_RESPONSE_SIZE,
} from "./constants";
export {
	computeDiscoveryUrl,
	type DiscoverOIDCConfigParams,
	DiscoveryError,
	type DiscoveryErrorCode,
	discoverOIDCConfig,
	fetchDiscoveryDocument,
	type HydratedOIDCConfig,
	needsRuntimeDiscovery,
	normalizeDiscoveryUrls,
	normalizeUrl,
	type OIDCDiscoveryDocument,
	REQUIRED_DISCOVERY_FIELDS,
	type RequiredDiscoveryField,
	selectTokenEndpointAuthMethod,
	validateDiscoveryDocument,
	validateDiscoveryUrl,
} from "./oidc";
export { type SSOPlugin, sso } from "./plugin";
export {
	deriveSAMLIdentityProviderEntityID,
	deriveSAMLServiceProviderPolicy,
	type SAMLServiceProviderPolicy,
} from "./routes/helpers";
export {
	type AlgorithmValidationOptions,
	DataEncryptionAlgorithm,
	type DeprecatedAlgorithmBehavior,
	DigestAlgorithm,
	KeyEncryptionAlgorithm,
	SignatureAlgorithm,
} from "./saml/algorithm-config";
export {
	type SAMLConditions,
	type TimestampValidationOptions,
	validateSAMLTimestamp,
} from "./saml/timestamp";
export type {
	OIDCConfig,
	SAMLConfig,
	SAMLIdentityProviderMetadata,
	SSOOIDCUserResolutionInput,
	SSOOptions,
	SSOProvider,
	SSOProviderMutationGuardContext,
	SSOProviderMutationGuardInput,
	SSOProviderReference,
	SSOProviderUserProfile,
	SSOSAMLUserResolutionInput,
	SSOUserResolution,
	SSOUserResolutionContext,
	SSOUserResolutionInput,
} from "./types";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		sso: {
			creator: typeof sso;
		};
	}
}
