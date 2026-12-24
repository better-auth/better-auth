/**
 * OAuth 2.0 Token Exchange grant type (RFC 8693 §2.1).
 */
export const XAA_TOKEN_EXCHANGE_GRANT_TYPE =
	"urn:ietf:params:oauth:grant-type:token-exchange";

/**
 * OAuth 2.0 JWT Bearer Authorization Grant type (RFC 7523 §2.1).
 */
export const XAA_JWT_BEARER_GRANT_TYPE =
	"urn:ietf:params:oauth:grant-type:jwt-bearer";

/**
 * OAuth 2.0 JWT Authorization Grant with DPoP Binding grant type
 * (draft-ietf-oauth-identity-assertion-authz-grant §4.4).
 */
export const XAA_JWT_DPOP_GRANT_TYPE =
	"urn:ietf:params:oauth:grant-type:jwt-dpop";

/**
 * Token type URI for an Identity Assertion JWT Authorization Grant (ID-JAG)
 * (draft-ietf-oauth-identity-assertion-authz-grant §11.2).
 */
export const XAA_ID_JAG_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id-jag";

/**
 * Token type URI for an OpenID Connect ID Token (RFC 8693 §3).
 */
export const XAA_ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";

/**
 * Token type URI for an OAuth 2.0 Refresh Token (RFC 8693 §3).
 */
export const XAA_REFRESH_TOKEN_TYPE =
	"urn:ietf:params:oauth:token-type:refresh_token";

/**
 * Token type URI for a SAML 2.0 Assertion (RFC 8693 §3).
 */
export const XAA_SAML2_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:saml2";

/**
 * Authorization grant profile identifier for ID-JAG
 * (draft-ietf-oauth-identity-assertion-authz-grant §7.2, §11.2).
 */
export const XAA_ID_JAG_GRANT_PROFILE =
	"urn:ietf:params:oauth:grant-profile:id-jag";

/**
 * Required JWS `typ` header media type for an ID-JAG
 * (draft-ietf-oauth-identity-assertion-authz-grant §3.1, §11.1).
 */
export const XAA_ID_JAG_JWT_TYP = "oauth-id-jag+jwt";

/**
 * SAML NameID Subject Identifier Format name for `sub_id`
 * (draft-ietf-oauth-identity-assertion-authz-grant §3.2.1, §11.6).
 */
export const XAA_SAML_NAMEID_FORMAT = "saml-nameid";

/**
 * SAML 2.0 transient NameID format, which MUST NOT be used in `sub_id`
 * (draft-ietf-oauth-identity-assertion-authz-grant §3.2.2).
 */
export const SAML_TRANSIENT_NAMEID_FORMAT =
	"urn:oasis:names:tc:SAML:2.0:nameid-format:transient";

/**
 * Default ID-JAG lifetime in seconds (5 minutes).
 */
export const DEFAULT_ID_JAG_EXPIRES_IN = 300;

/**
 * Default maximum accepted ID-JAG lifetime in seconds at the Resource AS (10 minutes).
 */
export const DEFAULT_ID_JAG_MAX_LIFETIME = 600;

/**
 * Default JWS algorithms accepted for ID-JAG signatures
 * (draft-ietf-oauth-identity-assertion-authz-grant §3).
 */
export const DEFAULT_ID_JAG_ALGORITHMS = ["RS256", "ES256", "EdDSA"] as const;

/**
 * Default JWT clock tolerance in seconds.
 */
export const DEFAULT_CLOCK_TOLERANCE = 60;
