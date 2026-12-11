/* cspell:ignore xenc */
import { describe, expect, it, vi } from "vitest";
import * as alg from "./algorithms";

const encryptedAssertionXml = `
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
	<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
		<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
			<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
			<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
				<xenc:EncryptedKey>
					<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
				</xenc:EncryptedKey>
			</ds:KeyInfo>
		</xenc:EncryptedData>
	</saml:EncryptedAssertion>
</samlp:Response>
`;

const deprecatedEncryptionXml = `
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
	<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
		<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
			<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#tripledes-cbc"/>
			<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
				<xenc:EncryptedKey>
					<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-1_5"/>
				</xenc:EncryptedKey>
			</ds:KeyInfo>
		</xenc:EncryptedData>
	</saml:EncryptedAssertion>
</samlp:Response>
`;

const plainAssertionXml = `
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
	<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
		<saml:Subject>test</saml:Subject>
	</saml:Assertion>
</samlp:Response>
`;

describe("validateSAMLAlgorithms", () => {
	describe("signature validation", () => {
		it("should accept secure signature algorithms", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
					samlContent: plainAssertionXml,
				}),
			).not.toThrow();
		});

		it("should warn by default for deprecated signature algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA1,
					samlContent: plainAssertionXml,
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("SAML Security Warning"),
			);
		});

		it("should reject deprecated signature with onDeprecated: reject", () => {
			expect(() =>
				alg.validateSAMLAlgorithms(
					{
						sigAlg: alg.SignatureAlgorithm.RSA_SHA1,
						samlContent: plainAssertionXml,
					},
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});

		it("should silently allow deprecated with onDeprecated: allow", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateSAMLAlgorithms(
					{
						sigAlg: alg.SignatureAlgorithm.RSA_SHA1,
						samlContent: plainAssertionXml,
					},
					{ onDeprecated: "allow" },
				),
			).not.toThrow();

			expect(warnSpy).not.toHaveBeenCalled();
		});

		it("should enforce custom signature allow-list", () => {
			expect(() =>
				alg.validateSAMLAlgorithms(
					{
						sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
						samlContent: plainAssertionXml,
					},
					{ allowedSignatureAlgorithms: [alg.SignatureAlgorithm.RSA_SHA512] },
				),
			).toThrow(/not in allow-list/i);
		});

		it("should pass null/undefined sigAlg without error", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: null,
					samlContent: plainAssertionXml,
				}),
			).not.toThrow();
		});

		it("should reject unknown signature algorithms", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: "http://example.com/unknown-algo",
					samlContent: plainAssertionXml,
				}),
			).toThrow(/not recognized/i);
		});
	});

	describe("encryption validation", () => {
		it("should accept secure encryption algorithms", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
					samlContent: encryptedAssertionXml,
				}),
			).not.toThrow();
		});

		it("should warn by default for deprecated encryption algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
					samlContent: deprecatedEncryptionXml,
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalled();
		});

		it("should reject deprecated encryption with onDeprecated: reject", () => {
			expect(() =>
				alg.validateSAMLAlgorithms(
					{
						sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
						samlContent: deprecatedEncryptionXml,
					},
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});

		it("should skip encryption validation for plain assertions", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
					samlContent: plainAssertionXml,
				}),
			).not.toThrow();
		});

		it("should handle malformed XML gracefully", () => {
			expect(() =>
				alg.validateSAMLAlgorithms({
					sigAlg: alg.SignatureAlgorithm.RSA_SHA256,
					samlContent: "not valid xml",
				}),
			).not.toThrow();
		});
	});
});

/**
 * @see https://www.w3.org/TR/xmlenc-core1/ (§3.2, §5.4.1)
 * @see https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf (§2.3.4)
 */
describe("validateSAMLEncryptionAlgorithms namespace and structure enforcement", () => {
	const strictOptions: alg.AlgorithmValidationOptions = {
		onDeprecated: "reject",
		allowedKeyEncryptionAlgorithms: [alg.KeyEncryptionAlgorithm.RSA_OAEP],
		allowedDataEncryptionAlgorithms: [alg.DataEncryptionAlgorithm.AES_256_GCM],
	};

	it.each([
		[
			"foreign-namespace EncryptedAssertion",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<evil:EncryptedAssertion xmlns:evil="urn:example:evil">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#tripledes-cbc"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-1_5"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</evil:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"foreign-namespace EncryptedData",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<evil:EncryptedData xmlns:evil="urn:example:evil">
						<xenc:EncryptionMethod xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" Algorithm="http://www.w3.org/2001/04/xmlenc#tripledes-cbc"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</evil:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"foreign-namespace EncryptedKey",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<evil:EncryptedKey xmlns:evil="urn:example:evil">
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-1_5"/>
							</evil:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"foreign-namespace data EncryptionMethod",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<evil:EncryptionMethod xmlns:evil="urn:example:evil" Algorithm="http://www.w3.org/2001/04/xmlenc#tripledes-cbc"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"unnamespaced key EncryptionMethod",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<EncryptionMethod xmlns="" Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-1_5"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"missing EncryptionMethod on EncryptedData",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"missing EncryptionMethod on EncryptedKey",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey/>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"duplicate EncryptionMethod elements",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
						<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"empty Algorithm attribute",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
					<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
						<xenc:EncryptionMethod Algorithm=""/>
						<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
							<xenc:EncryptedKey>
								<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
							</xenc:EncryptedKey>
						</ds:KeyInfo>
					</xenc:EncryptedData>
				</saml:EncryptedAssertion>
			</samlp:Response>`,
		],
		[
			"EncryptedAssertion missing EncryptedData",
			`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
				<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"/>
			</samlp:Response>`,
		],
	])("rejects %s with SAML_INVALID_ENCRYPTED_ASSERTION", (_label, xml) => {
		expect(() =>
			alg.validateSAMLEncryptionAlgorithms(xml, strictOptions),
		).toThrow(
			expect.objectContaining({
				body: expect.objectContaining({
					code: "SAML_INVALID_ENCRYPTED_ASSERTION",
				}),
			}),
		);
	});

	it("validates sibling EncryptedKey referenced via RetrievalMethod", () => {
		const siblingKeyXml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
			<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
				<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">
					<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>
					<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
						<ds:RetrievalMethod URI="#_ek1"/>
					</ds:KeyInfo>
				</xenc:EncryptedData>
				<xenc:EncryptedKey xmlns:xenc="http://www.w3.org/2001/04/xmlenc#" Id="_ek1">
					<xenc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-1_5"/>
				</xenc:EncryptedKey>
			</saml:EncryptedAssertion>
		</samlp:Response>`;

		expect(() =>
			alg.validateSAMLEncryptionAlgorithms(siblingKeyXml, {
				onDeprecated: "reject",
			}),
		).toThrow(
			expect.objectContaining({
				body: expect.objectContaining({
					code: "SAML_DEPRECATED_ALGORITHM",
				}),
			}),
		);
		expect(() =>
			alg.validateSAMLEncryptionAlgorithms(siblingKeyXml, strictOptions),
		).toThrow(
			expect.objectContaining({
				body: expect.objectContaining({
					code: "SAML_ALGORITHM_NOT_ALLOWED",
				}),
			}),
		);
	});

	it("rejects malformed XML in validateSAMLEncryptionAlgorithms with SAML_INVALID_XML", () => {
		expect(() =>
			alg.validateSAMLEncryptionAlgorithms("<samlp:Response><broken"),
		).toThrow(
			expect.objectContaining({
				body: expect.objectContaining({
					code: "SAML_INVALID_XML",
				}),
			}),
		);
	});

	it("accepts valid responses containing Unicode replacement characters (U+FFFD)", () => {
		const plainWithReplacementChar = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">
			<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
				<saml:AttributeValue>Garbled \uFFFD Name</saml:AttributeValue>
			</saml:Assertion>
		</samlp:Response>`;

		expect(() =>
			alg.validateSAMLEncryptionAlgorithms(
				plainWithReplacementChar,
				strictOptions,
			),
		).not.toThrow();
	});
});

describe("algorithm constants", () => {
	it("should export signature algorithm constants", () => {
		expect(alg.SignatureAlgorithm.RSA_SHA256).toBe(
			"http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
		);
		expect(alg.SignatureAlgorithm.RSA_SHA1).toBe(
			"http://www.w3.org/2000/09/xmldsig#rsa-sha1",
		);
	});

	it("should export encryption algorithm constants", () => {
		expect(alg.KeyEncryptionAlgorithm.RSA_OAEP).toBe(
			"http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p",
		);
		expect(alg.DataEncryptionAlgorithm.AES_256_GCM).toBe(
			"http://www.w3.org/2009/xmlenc11#aes256-gcm",
		);
	});
});

describe("validateConfigAlgorithms", () => {
	describe("signature algorithm validation", () => {
		it("should accept secure signature algorithms", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA256,
				}),
			).not.toThrow();
		});

		it("should warn by default for deprecated signature algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA1,
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("SAML Security Warning"),
			);
		});

		it("should reject deprecated signature with onDeprecated: reject", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA1 },
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});

		it("should silently allow deprecated with onDeprecated: allow", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateConfigAlgorithms(
					{ signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA1 },
					{ onDeprecated: "allow" },
				),
			).not.toThrow();

			expect(warnSpy).not.toHaveBeenCalled();
		});

		it("should enforce custom signature allow-list", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA256 },
					{ allowedSignatureAlgorithms: [alg.SignatureAlgorithm.RSA_SHA512] },
				),
			).toThrow(/not in allow-list/i);
		});

		it("should reject unknown signature algorithms", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: "http://example.com/unknown-algo",
				}),
			).toThrow(/not recognized/i);
		});

		it("should pass undefined signatureAlgorithm without error", () => {
			expect(() => alg.validateConfigAlgorithms({})).not.toThrow();
		});

		it("should accept short-form signature algorithm names", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: "rsa-sha256",
				}),
			).not.toThrow();
		});

		it("should accept digest-style short-form for signature (backward compat)", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: "sha256",
				}),
			).not.toThrow();
		});

		it("should reject typos in short-form signature algorithm names", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: "rsa-sha257",
				}),
			).toThrow(/not recognized/i);
		});

		it("should warn for deprecated short-form signature algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: "rsa-sha1",
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("SAML Security Warning"),
			);
		});

		it("should support short-form names in signature allow-list", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ signatureAlgorithm: "rsa-sha256" },
					{ allowedSignatureAlgorithms: ["rsa-sha256", "rsa-sha512"] },
				),
			).not.toThrow();
		});
	});

	describe("digest algorithm validation", () => {
		it("should accept secure digest algorithms", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: alg.DigestAlgorithm.SHA256,
				}),
			).not.toThrow();
		});

		it("should warn by default for deprecated digest algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: alg.DigestAlgorithm.SHA1,
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("SAML Security Warning"),
			);
		});

		it("should reject deprecated digest with onDeprecated: reject", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ digestAlgorithm: alg.DigestAlgorithm.SHA1 },
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});

		it("should enforce custom digest allow-list", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ digestAlgorithm: alg.DigestAlgorithm.SHA256 },
					{ allowedDigestAlgorithms: [alg.DigestAlgorithm.SHA512] },
				),
			).toThrow(/not in allow-list/i);
		});

		it("should reject unknown digest algorithms", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: "http://example.com/unknown-digest",
				}),
			).toThrow(/not recognized/i);
		});

		it("should accept short-form digest algorithm names", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: "sha256",
				}),
			).not.toThrow();
		});

		it("should reject typos in short-form digest algorithm names", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: "sha257",
				}),
			).toThrow(/not recognized/i);
		});

		it("should warn for deprecated short-form digest algorithms", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			expect(() =>
				alg.validateConfigAlgorithms({
					digestAlgorithm: "sha1",
				}),
			).not.toThrow();

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("SAML Security Warning"),
			);
		});

		it("should support short-form names in digest allow-list", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{ digestAlgorithm: "sha256" },
					{ allowedDigestAlgorithms: ["sha256", "sha512"] },
				),
			).not.toThrow();
		});
	});

	describe("combined validation", () => {
		it("should validate both signature and digest algorithms", () => {
			expect(() =>
				alg.validateConfigAlgorithms({
					signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA256,
					digestAlgorithm: alg.DigestAlgorithm.SHA256,
				}),
			).not.toThrow();
		});

		it("should reject if signature is deprecated even if digest is secure", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{
						signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA1,
						digestAlgorithm: alg.DigestAlgorithm.SHA256,
					},
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});

		it("should reject if digest is deprecated even if signature is secure", () => {
			expect(() =>
				alg.validateConfigAlgorithms(
					{
						signatureAlgorithm: alg.SignatureAlgorithm.RSA_SHA256,
						digestAlgorithm: alg.DigestAlgorithm.SHA1,
					},
					{ onDeprecated: "reject" },
				),
			).toThrow(/deprecated/i);
		});
	});
});

describe("validateSAMLXmlSignatureAlgorithms", () => {
	const buildSignatureXml = (
		sigAlg: string,
		digestAlgs: string[] = [alg.DigestAlgorithm.SHA256],
		useDefaultNs = false,
	) => {
		const prefix = useDefaultNs ? "" : "ds:";
		const xmlns = useDefaultNs
			? 'xmlns="http://www.w3.org/2000/09/xmldsig#"'
			: 'xmlns:ds="http://www.w3.org/2000/09/xmldsig#"';
		const references = digestAlgs
			.map(
				(digestAlg) =>
					`<${prefix}Reference URI="#_ref"><${prefix}DigestMethod Algorithm="${digestAlg}"/><${prefix}DigestValue>abc</${prefix}DigestValue></${prefix}Reference>`,
			)
			.join("");
		return `<${prefix}Signature ${xmlns}><${prefix}SignedInfo><${prefix}SignatureMethod Algorithm="${sigAlg}"/>${references}</${prefix}SignedInfo></${prefix}Signature>`;
	};

	const wrapResponse = (opts: {
		responseSig?: string;
		assertionSig?: string;
		extraXml?: string;
	}) => `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
		${opts.responseSig ?? ""}
		<saml:Assertion ID="_a1">
			${opts.assertionSig ?? ""}
			<saml:Subject>test</saml:Subject>
		</saml:Assertion>
		${opts.extraXml ?? ""}
	</samlp:Response>`;

	it("accepts RSA-SHA256, RSA-SHA384, RSA-SHA512, RSA-PSS, and ECDSA-SHA256/384/512 signatures", () => {
		const secureAlgs = [
			alg.SignatureAlgorithm.RSA_SHA256,
			alg.SignatureAlgorithm.RSA_SHA384,
			alg.SignatureAlgorithm.RSA_SHA512,
			alg.SignatureAlgorithm.RSA_SHA256_MGF1,
			alg.SignatureAlgorithm.ECDSA_SHA256,
			alg.SignatureAlgorithm.ECDSA_SHA384,
			alg.SignatureAlgorithm.ECDSA_SHA512,
		];
		for (const sigAlg of secureAlgs) {
			const xml = wrapResponse({ responseSig: buildSignatureXml(sigAlg) });
			expect(() =>
				alg.validateSAMLXmlSignatureAlgorithms(xml, { onDeprecated: "reject" }),
			).not.toThrow();
		}
	});

	it("validates both prefixed and default-namespace Signature elements on Response and Assertion", () => {
		const xml = wrapResponse({
			responseSig: buildSignatureXml(
				alg.SignatureAlgorithm.RSA_SHA256,
				[alg.DigestAlgorithm.SHA256],
				true,
			),
			assertionSig: buildSignatureXml(
				alg.SignatureAlgorithm.RSA_SHA1,
				[alg.DigestAlgorithm.SHA1],
				false,
			),
		});
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms(xml, { onDeprecated: "reject" }),
		).toThrow(/deprecated signature algorithm/i);
	});

	it("validates a deprecated default-namespace Response signature next to a secure prefixed Assertion signature", () => {
		const xml = wrapResponse({
			responseSig: buildSignatureXml(
				alg.SignatureAlgorithm.RSA_SHA1,
				[alg.DigestAlgorithm.SHA256],
				true,
			),
			assertionSig: buildSignatureXml(
				alg.SignatureAlgorithm.RSA_SHA256,
				[alg.DigestAlgorithm.SHA256],
				false,
			),
		});
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms(xml, { onDeprecated: "reject" }),
		).toThrow(/deprecated signature algorithm/i);
	});

	it("validates every Reference DigestMethod in SignedInfo", () => {
		const xml = wrapResponse({
			assertionSig: buildSignatureXml(alg.SignatureAlgorithm.RSA_SHA256, [
				alg.DigestAlgorithm.SHA256,
				alg.DigestAlgorithm.SHA1,
			]),
		});
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms(xml, {
				allowedDigestAlgorithms: [alg.DigestAlgorithm.SHA256],
			}),
		).toThrow(/digest algorithm not in allow-list/i);
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms(xml, { onDeprecated: "reject" }),
		).toThrow(/deprecated digest algorithm/i);
	});

	it("does not scan Signature elements inside arbitrary descendants", () => {
		const xml = wrapResponse({
			responseSig: buildSignatureXml(alg.SignatureAlgorithm.RSA_SHA256, [
				alg.DigestAlgorithm.SHA256,
			]),
			extraXml: `<samlp:Extensions>${buildSignatureXml(
				alg.SignatureAlgorithm.RSA_SHA1,
				[alg.DigestAlgorithm.SHA1],
			)}</samlp:Extensions>`,
		});
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms(xml, {
				onDeprecated: "reject",
				allowedSignatureAlgorithms: [alg.SignatureAlgorithm.RSA_SHA256],
				allowedDigestAlgorithms: [alg.DigestAlgorithm.SHA256],
			}),
		).not.toThrow();
	});

	it("rejects unknown digest algorithms", () => {
		const xml = wrapResponse({
			responseSig: buildSignatureXml(alg.SignatureAlgorithm.RSA_SHA256, [
				"http://example.com/unknown-digest",
			]),
		});
		expect(() => alg.validateSAMLXmlSignatureAlgorithms(xml)).toThrow(
			/digest algorithm not recognized/i,
		);
	});

	it("rejects malformed XML with SAML_INVALID_XML", () => {
		expect(() =>
			alg.validateSAMLXmlSignatureAlgorithms("<not-valid-xml"),
		).toThrow(/Failed to parse SAML response XML/i);
	});
});
