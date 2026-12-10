import { defineErrorCodes } from "@better-auth/core/utils/error-codes";

export const SAML_ERROR_CODES = defineErrorCodes({
	// SLO errors
	SINGLE_LOGOUT_NOT_ENABLED: "Single Logout is not enabled",
	INVALID_LOGOUT_RESPONSE: "Invalid LogoutResponse",
	INVALID_LOGOUT_REQUEST: "Invalid LogoutRequest",
	LOGOUT_FAILED_AT_IDP: "Logout failed at IdP",
	IDP_SLO_NOT_SUPPORTED: "IdP does not support Single Logout Service",
	SAML_PROVIDER_NOT_FOUND: "SAML provider not found",
	// ACS response rejections
	SAML_SIGNATURE_INVALID: "SAML response signature is invalid",
	SAML_SIGNING_CERT_MISMATCH:
		"SAML response is signed with a certificate the provider does not list",
	SAML_ISSUER_MISMATCH: "SAML response issuer does not match the provider",
	SAML_ASSERTION_EXPIRED: "SAML assertion has expired",
	SAML_ASSERTION_NOT_YET_VALID: "SAML assertion is not yet valid",
	SAML_SESSION_EXPIRED: "SAML session has expired",
	SAML_RESPONSE_STATUS_NOT_SUCCESS: "IdP did not return a successful status",
	// Cert source error
	CERT_SOURCE_MISSING:
		"samlConfig requires either a signing certificate (cert or idpMetadata.cert) or an idpMetadata.metadata XML document.",
});
