import { APIError } from "better-auth/api";
import { DEFAULT_CLOCK_SKEW_MS } from "../constants";
import { resolveSigningCerts } from "../saml";
import { parseSAMLServiceProviderMetadata } from "../saml/response-binding";
import { ensureSamlSchemaValidator, saml } from "../samlify";
import type { SAMLConfig } from "../types";
import { normalizePem } from "../utils";
import { assertSAMLIdentityProviderAuthority } from "./saml-light-helpers";

export {
	assertSAMLIdentityProviderAuthority,
	assertSAMLMetadataSize,
	createSAMLPostForm,
	findSAMLProvider,
} from "./saml-light-helpers";

/**
 * Same as `normalizePem`, but applied across the resolved list of IdP signing
 * certificates so multi-cert rotation configs survive the line-trim step.
 */
function normalizePemList(certs: string[] | undefined): string[] | undefined {
	if (!certs) return certs;
	return certs.map((pem) => normalizePem(pem) ?? pem);
}

export function createSP(
	config: SAMLConfig,
	baseURL: string,
	providerId: string,
	opts?: {
		clockSkew?: number;
		relayState?: string;
		sloOptions?: {
			wantLogoutRequestSigned?: boolean;
			wantLogoutResponseSigned?: boolean;
		};
	},
) {
	ensureSamlSchemaValidator();
	const spData = config.spMetadata;
	const clockSkew = opts?.clockSkew ?? DEFAULT_CLOCK_SKEW_MS;
	const sloLocation = `${baseURL}/sso/saml2/sp/slo/${providerId}`;
	const acsUrl = `${baseURL}/sso/saml2/sp/acs/${providerId}`;

	// When no SP metadata XML is provided, generate it so samlify can read
	// authnRequestsSigned and other flags that only work via metadata.
	let metadata = spData?.metadata;
	assertSAMLServiceProviderMetadataPolicy(config);
	if (!metadata) {
		metadata =
			saml
				.SPMetadata({
					entityID: spData?.entityID || config.issuer,
					assertionConsumerService: [
						{
							Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST",
							Location: acsUrl,
						},
					],
					singleLogoutService: opts?.sloOptions
						? [
								{
									Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST",
									Location: sloLocation,
								},
								{
									Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
									Location: sloLocation,
								},
							]
						: undefined,
					wantAssertionsSigned: config.wantAssertionsSigned || false,
					authnRequestsSigned: config.authnRequestsSigned || false,
					nameIDFormat: config.identifierFormat
						? [config.identifierFormat]
						: undefined,
				})
				.getMetadata() || "";
	}

	const provider = saml.ServiceProvider({
		metadata,
		allowCreate: true,
		wantLogoutRequestSigned: opts?.sloOptions?.wantLogoutRequestSigned ?? false,
		wantLogoutResponseSigned:
			opts?.sloOptions?.wantLogoutResponseSigned ?? false,
		privateKey: normalizePem(spData?.privateKey || config.privateKey),
		privateKeyPass: spData?.privateKeyPass,
		isAssertionEncrypted: spData?.isAssertionEncrypted || false,
		encPrivateKey: normalizePem(spData?.encPrivateKey),
		encPrivateKeyPass: spData?.encPrivateKeyPass,
		relayState: opts?.relayState,
		// samlify checks the assertion window before the pipeline's own
		// timestamp step and defaults to zero tolerance, so the documented
		// default must reach it too.
		clockDrifts: [-clockSkew, clockSkew],
	});
	return provider;
}

/**
 * Ensures custom SP metadata cannot weaken the configured assertion-signing
 * policy. This is safe to call before persisting a provider configuration.
 */
export function assertSAMLServiceProviderMetadataPolicy(
	config: SAMLConfig,
): void {
	const policy = deriveSAMLServiceProviderPolicy(config);
	if (config.wantAssertionsSigned !== true || policy.wantAssertionsSigned) {
		return;
	}

	throw new APIError("BAD_REQUEST", {
		code: "SAML_SP_METADATA_ASSERTION_SIGNATURE_MISMATCH",
		message: "SAML service provider metadata must require signed assertions",
	});
}

export interface SAMLServiceProviderPolicy {
	/** Effective assertion-signing requirement advertised by SP metadata. */
	wantAssertionsSigned: boolean;
}

/**
 * Parses custom SP metadata and returns its effective verification policy.
 *
 * Configurations without custom metadata use the code-defined policy directly.
 * Invalid or unusable custom metadata throws an API error with the
 * `SAML_INVALID_SP_METADATA` code.
 */
export function deriveSAMLServiceProviderPolicy(
	config: Pick<SAMLConfig, "spMetadata" | "wantAssertionsSigned">,
): SAMLServiceProviderPolicy {
	const metadata = config.spMetadata?.metadata;
	if (!metadata) {
		return { wantAssertionsSigned: config.wantAssertionsSigned === true };
	}
	try {
		const parsedMetadata = parseSAMLServiceProviderMetadata(metadata);
		if (!parsedMetadata.postAssertionConsumerServiceUrls.length) {
			throw new Error("Unusable SAML service provider metadata");
		}
		return {
			wantAssertionsSigned: parsedMetadata.wantAssertionsSigned,
		};
	} catch {
		throw new APIError("BAD_REQUEST", {
			code: "SAML_INVALID_SP_METADATA",
			message: "Invalid SAML service provider metadata",
		});
	}
}

export function createIdP(config: SAMLConfig) {
	ensureSamlSchemaValidator();
	assertSAMLIdentityProviderAuthority(config);
	const idpData = config.idpMetadata;
	if (idpData?.metadata) {
		return saml.IdentityProvider({
			metadata: idpData.metadata,
			privateKey: normalizePem(idpData.privateKey),
			privateKeyPass: idpData.privateKeyPass,
			isAssertionEncrypted: idpData.isAssertionEncrypted,
			encPrivateKey: normalizePem(idpData.encPrivateKey),
			encPrivateKeyPass: idpData.encPrivateKeyPass,
		});
	}
	return saml.IdentityProvider({
		entityID: idpData.entityID,
		singleSignOnService: idpData.singleSignOnService || [
			{
				Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
				Location: config.entryPoint,
			},
		],
		singleLogoutService: idpData.singleLogoutService,
		signingCert: normalizePemList(resolveSigningCerts(config)),
		wantAuthnRequestsSigned: config.authnRequestsSigned || false,
		isAssertionEncrypted: idpData.isAssertionEncrypted || false,
		encPrivateKey: normalizePem(idpData.encPrivateKey),
		encPrivateKeyPass: idpData.encPrivateKeyPass,
	});
}

/**
 * Derive the verified SAML identity-provider entity ID using the same metadata
 * parsing and manual-configuration validation as SAML authentication.
 */
export function deriveSAMLIdentityProviderEntityID(config: SAMLConfig): string {
	return createIdP(config).entityMeta.getEntityID();
}
