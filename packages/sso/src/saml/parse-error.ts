/* cspell:ignore UNMATCH */
import type { RawError } from "@better-auth/core/utils/error-codes";
import { base64 } from "@better-auth/utils/base64";
import { SAML_ERROR_CODES } from "./error-codes";
import { findNode, xmlParser } from "./parser";

export interface SAMLParseErrorContext {
	/** The base64-encoded `SAMLResponse` that samlify rejected. */
	samlResponse: string;
	/** The clock skew samlify was given, in milliseconds. */
	clockSkew: number;
	now?: number;
}

/**
 * Maps a rejection from samlify's `parseLoginResponse` (or xml-crypto beneath
 * it) to a SAML error code. Returns `null` for anything unrecognized.
 *
 * Only the code leaves this function: samlify and xml-crypto messages can
 * carry response content, such as the signature value.
 */
export function getSAMLParseError(
	error: unknown,
	context: SAMLParseErrorContext,
): RawError | null {
	const message = error instanceof Error ? error.message : "";
	switch (message) {
		case "FAILED_TO_VERIFY_SIGNATURE":
			return SAML_ERROR_CODES.SAML_SIGNATURE_INVALID;
		case "ERROR_UNMATCH_CERTIFICATE_DECLARATION_IN_METADATA":
			return SAML_ERROR_CODES.SAML_SIGNING_CERT_MISMATCH;
		case "ERR_UNMATCH_ISSUER":
			return SAML_ERROR_CODES.SAML_ISSUER_MISMATCH;
		case "ERR_EXPIRED_SESSION":
			return SAML_ERROR_CODES.SAML_SESSION_EXPIRED;
		case "ERR_SUBJECT_UNCONFIRMED":
			// samlify reports both ends of the validity window with this one error.
			return getValidityWindowError(context);
	}
	// xml-crypto: the signature value does not verify with the configured key.
	if (message.startsWith("invalid signature:")) {
		return SAML_ERROR_CODES.SAML_SIGNATURE_INVALID;
	}
	if (message.startsWith("ERR_FAILED_STATUS")) {
		return SAML_ERROR_CODES.SAML_RESPONSE_STATUS_NOT_SUCCESS;
	}
	return null;
}

/**
 * samlify rejects when `now < NotBefore - clockSkew` or
 * `now >= NotOnOrAfter + clockSkew`. Reads the sole assertion's `Conditions`
 * to tell the two apart. When neither bound explains the rejection, as with
 * an encrypted assertion or an invalid timestamp, returns `null`.
 */
function getValidityWindowError({
	samlResponse,
	clockSkew,
	now = Date.now(),
}: SAMLParseErrorContext): RawError | null {
	let assertion: unknown;
	try {
		const xml = new TextDecoder().decode(
			base64.decode(samlResponse.replace(/\s+/g, "")),
		);
		assertion = findNode(xmlParser.parse(xml), "Assertion");
	} catch {
		return null;
	}
	const node: unknown = Array.isArray(assertion) ? assertion[0] : assertion;
	const conditions =
		node && typeof node === "object" && "Conditions" in node
			? node.Conditions
			: undefined;
	const notBefore = getTime(conditions, "@_NotBefore");
	const notOnOrAfter = getTime(conditions, "@_NotOnOrAfter");
	if (notBefore !== null && now < notBefore - clockSkew) {
		return SAML_ERROR_CODES.SAML_ASSERTION_NOT_YET_VALID;
	}
	if (notOnOrAfter !== null && now >= notOnOrAfter + clockSkew) {
		return SAML_ERROR_CODES.SAML_ASSERTION_EXPIRED;
	}
	return null;
}

function getTime(conditions: unknown, attribute: string): number | null {
	if (!conditions || typeof conditions !== "object") {
		return null;
	}
	const value = (conditions as Record<string, unknown>)[attribute];
	const time = typeof value === "string" ? new Date(value).getTime() : NaN;
	return Number.isNaN(time) ? null : time;
}
