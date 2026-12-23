/* cspell:ignore xenc */
import { describe, expect, it } from "vitest";
import { getSAMLParseError } from "./parse-error";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const SKEW = 5 * 60 * 1000;
const minutes = (n: number) => new Date(NOW + n * 60_000).toISOString();

function encodeResponse(conditions: string): string {
	const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><saml:Assertion ID="_a"><saml:Subject><saml:NameID>user@example.com</saml:NameID></saml:Subject>${conditions}</saml:Assertion></samlp:Response>`;
	return Buffer.from(xml).toString("base64");
}

const context = (samlResponse = encodeResponse("")) => ({
	samlResponse,
	clockSkew: SKEW,
	now: NOW,
});

describe("getSAMLParseError", () => {
	it.each([
		["FAILED_TO_VERIFY_SIGNATURE", "SAML_SIGNATURE_INVALID"],
		[
			"invalid signature: the signature value c2lnbmF0dXJl is incorrect",
			"SAML_SIGNATURE_INVALID",
		],
		[
			"ERROR_UNMATCH_CERTIFICATE_DECLARATION_IN_METADATA",
			"SAML_SIGNING_CERT_MISMATCH",
		],
		["ERR_UNMATCH_ISSUER", "SAML_ISSUER_MISMATCH"],
		["ERR_EXPIRED_SESSION", "SAML_SESSION_EXPIRED"],
		[
			"ERR_FAILED_STATUS with top tier code: urn:oasis:names:tc:SAML:2.0:status:Requester, second tier code: urn:oasis:names:tc:SAML:2.0:status:RequestDenied",
			"SAML_RESPONSE_STATUS_NOT_SUCCESS",
		],
	])("maps %s", (message, code) => {
		expect(getSAMLParseError(new Error(message), context())?.code).toBe(code);
	});

	it("never returns the samlify or xml-crypto message", () => {
		const cause = getSAMLParseError(
			new Error(
				"invalid signature: the signature value c2lnbmF0dXJl is incorrect",
			),
			context(),
		);

		expect(cause?.message).not.toContain("c2lnbmF0dXJl");
	});

	it.each([
		"ERR_UNDEFINED_STATUS",
		"ERR_POTENTIAL_WRAPPING_ATTACK",
		"Invalid SAML response structure",
		"",
	])("returns null for %j", (message) => {
		expect(getSAMLParseError(new Error(message), context())).toBeNull();
	});

	it("returns null for a non-Error rejection", () => {
		expect(getSAMLParseError("ERR_UNMATCH_ISSUER", context())).toBeNull();
	});

	describe("ERR_SUBJECT_UNCONFIRMED", () => {
		const windowError = (conditions: string) =>
			getSAMLParseError(
				new Error("ERR_SUBJECT_UNCONFIRMED"),
				context(encodeResponse(conditions)),
			)?.code ?? null;

		it("names an assertion past NotOnOrAfter plus the clock skew as expired", () => {
			expect(
				windowError(
					`<saml:Conditions NotBefore="${minutes(-20)}" NotOnOrAfter="${minutes(-6)}"/>`,
				),
			).toBe("SAML_ASSERTION_EXPIRED");
		});

		it("names an assertion before NotBefore minus the clock skew as not yet valid", () => {
			expect(
				windowError(
					`<saml:Conditions NotBefore="${minutes(6)}" NotOnOrAfter="${minutes(20)}"/>`,
				),
			).toBe("SAML_ASSERTION_NOT_YET_VALID");
		});

		it("reads a window with only one bound", () => {
			expect(
				windowError(`<saml:Conditions NotOnOrAfter="${minutes(-6)}"/>`),
			).toBe("SAML_ASSERTION_EXPIRED");
			expect(windowError(`<saml:Conditions NotBefore="${minutes(6)}"/>`)).toBe(
				"SAML_ASSERTION_NOT_YET_VALID",
			);
		});

		it("returns null when the conditions do not explain the rejection", () => {
			expect(
				windowError(
					`<saml:Conditions NotBefore="${minutes(-1)}" NotOnOrAfter="${minutes(1)}"/>`,
				),
			).toBeNull();
			expect(
				windowError(`<saml:Conditions NotOnOrAfter="not-a-date"/>`),
			).toBeNull();
			expect(windowError("")).toBeNull();
		});

		it("returns null for an encrypted assertion", () => {
			const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"><saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#"/></saml:EncryptedAssertion></samlp:Response>`;

			expect(
				getSAMLParseError(
					new Error("ERR_SUBJECT_UNCONFIRMED"),
					context(Buffer.from(xml).toString("base64")),
				),
			).toBeNull();
		});
	});
});
