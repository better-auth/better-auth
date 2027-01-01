import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { DigestAlgorithm, SignatureAlgorithm, sso } from ".";
import { saml } from "./samlify";

const require = createRequire(import.meta.url);
const samlifyRequire = createRequire(require.resolve("samlify"));
const { SignedXml } = samlifyRequire("xml-crypto") as {
	SignedXml: new (opts: {
		privateKey: string;
		signatureAlgorithm: string;
		canonicalizationAlgorithm: string;
	}) => {
		addReference: (opts: {
			xpath: string;
			digestAlgorithm: string;
			transforms: string[];
		}) => void;
		computeSignature: (
			xml: string,
			opts: { location: { reference: string; action: "after" } },
		) => void;
		getSignedXml: () => string;
	};
};

const IDP_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC0VjkOqj0N7u9b
MTnhAOdWKG4858FzEZR4WHY7oECxYHozETHlrgX8tQz8b6zuEcWrGCHudyWUAyjT
PJ09pwlEuLtdU6KbOpFvmxGkbDMmFSvYicpNqw2oArpEzXaieSMGXKunGJy2sWJP
PC6q7JhgU39Xzsl7kgpPBnLKVrB6xGofQC13ktjOp6D/0N5C8i58seqqviQdfY0f
sgwh7o7OvGrPvSPEdBemCQyvR9IufJzcY+LGyXCeTSx2GGvCAyIglK37nUVjCpYN
ocET/7wZDwxj21Et+D3xrwIgFLcjm3o1fQniHSZ+Mh/82yKbnk0SYfurjuQpm4qP
fF6azBNvAgMBAAECggEAeyHUW5sJjRX0AMQfzO4dBsscWiG0CKmcQn/EWvoUsgg5
59x5wWWNWPsWHtbxsKwZ17TmljhsRB/UJEdi5dHDllS8OgD9KhhXbWjoJuhqFDqo
cXXD2DxPWsRiAtB3jIBB1fo4iiNX/bYodgmVo8dgU4UvkfjzwZf5yfORNW7zmR6U
34w/8B/QO45GaGYfU3wDtX9puASSAfWGhNPSDh2a9kQCsyTjz9jUsR8Y00GA5YyM
a3ZOgOcKWhSUFTRQU2tJtngEWwOy8N4HMIDayG2/xCItB9o9g5KvqV2MyXo7/sjK
yHcSfS1FwM6ZCjyJWBjrNmlcyHwt51Xg2hBmGHBNQQKBgQDrhk+Ck4xTysjHVp5b
LemzHzBY2hOH82b7EB5bmjt9CGi4ESx+CWSqEOiDFx/OFa15CaU4LhKlkXwQufV1
nBU3vqy1ZNj1uVi+P0nltXM+xA7nY0w3oP7Wj32kiSkrNicFsdc19DEZ/bl2qnn9
89R3DePDsSfrFaBP5iKKMQYS1wKBgQDEA6+oasn9eoIXYsf3kuuPvvkMxcK9oPjA
FuLlfqmRCB+cALli5/RUpqg/5TceTd5BOo10huD421kvc1F/ix+RFIbEjpL8UTKn
sKPP39azR/IcNAdSrlCMo1Ab5V78iE3u0glmnMz6mEqQJRtCPYygRH7XVGX5rQGF
ZmiuK3KJKQKBgExKxISqoOEfpewUXdVxSOtx5epSMdNu/+PBs+O+URjOWYWOYpgt
GMOSGI8mNXI/SWMUwcUx/25McyDD7AP93E2jYTSdBz6JnHp768cSANPLFHzViIHY
j9QWxP9AQuqxbvCETA85G5Kswp/y1vNxQViTUj04rJKU/coD5RpYiPwfAoGACYp8
ZGA+UL5D0suWHDDkkmyjRsHhhsVtFjyG8tDFhC+3Cirm2y+bLvuluOZ5VlpH9Tja
Zc+i57oVjz+3udOVx8QOA0dFVE7Hfm4UqyukEbnwyPqnWJjvhsj0P0dc5kHkOTm0
B3CecZw0FOwZdZH1ZF+xJN4Q0KRhLJMdiUzIGHECgYACDkjT8Aj8t5T/hVan1SBg
YAuJuD7CZ4S0Ejpzpq29p1ZGIkUObVutq1e6TNlqX09AZ4mc8j2rqxQGHsWpGXoC
GTiXjqmD0wVhDKVxAQk6ofSsKXIvWvwSIU1nVOW8xKOac+3A1fnCNwIcF+DreXX1
WtR5NoV4s3ccEpQ3ucds0Q==
-----END PRIVATE KEY-----`;

const IDP_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIICxDCCAawCCQCzwtqqB9Kw0DANBgkqhkiG9w0BAQsFADAkMSIwIAYDVQQDDBlC
ZXR0ZXIgQXV0aCBTQU1MIFRlc3QgSWRQMB4XDTI2MDczMTEwNTMxOVoXDTM2MDcy
ODEwNTMxOVowJDEiMCAGA1UEAwwZQmV0dGVyIEF1dGggU0FNTCBUZXN0IElkUDCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALRWOQ6qPQ3u71sxOeEA51Yo
bjznwXMRlHhYdjugQLFgejMRMeWuBfy1DPxvrO4RxasYIe53JZQDKNM8nT2nCUS4
u11Tops6kW+bEaRsMyYVK9iJyk2rDagCukTNdqJ5IwZcq6cYnLaxYk88LqrsmGBT
f1fOyXuSCk8GcspWsHrEah9ALXeS2M6noP/Q3kLyLnyx6qq+JB19jR+yDCHujs68
as+9I8R0F6YJDK9H0i58nNxj4sbJcJ5NLHYYa8IDIiCUrfudRWMKlg2hwRP/vBkP
DGPbUS34PfGvAiAUtyObejV9CeIdJn4yH/zbIpueTRJh+6uO5Cmbio98XprME28C
AwEAATANBgkqhkiG9w0BAQsFAAOCAQEAUUPYWz+fzH34xWLhRpNXdk1OfNeVwYb7
pJGcPReh+0bl5WcyudwX3MaUYWtFkYU6XCX6zIfBrbQdm0J/KQdcdtITPQ/XESQo
BSu3NySpcqjyEwLleHI7k4urE03T0LwiaGywyVMYkxD8aQwIkoLOIFX6+5dnYnNv
DYuat3WCusVdr36EzsHdxkjLR9pjH/TOvb+a1V5EeUrvo/o0s3dmV53sYUu9o+uE
F/Aspp/I9A4sWaZ7gZuHLJWqu2JeVLqFSYDik8BINLgBT8WHsjlpxjOZbmF6TK2H
ygOFfRgdqY9FjlD0qkyBH2tqYhoOyIdIZi/4zTd3L3sLx18mib4KVA==
-----END CERTIFICATE-----`;

const BASE_URL = "http://localhost:3000/api/auth";
const IDP_ENTITY_ID = "https://idp.example.com/saml";
const SP_ENTITY_ID = `${BASE_URL}/sso/saml2/sp/metadata`;

const SHA1 = {
	signature: SignatureAlgorithm.RSA_SHA1,
	digest: DigestAlgorithm.SHA1,
};
const SHA256 = {
	signature: SignatureAlgorithm.RSA_SHA256,
	digest: DigestAlgorithm.SHA256,
};

interface SignatureSpec {
	signature: string;
	digest: string;
}

function buildUnsignedSAMLResponse(providerId: string): string {
	const acsUrl = `${BASE_URL}/sso/saml2/sp/acs/${providerId}`;
	const email = `saml-${randomUUID()}@example.com`;
	const at = (ms: number) => new Date(Date.now() + ms).toISOString();
	return [
		`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${at(0)}" Destination="${acsUrl}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
		`<saml:Assertion ID="_${randomUUID()}" Version="2.0" IssueInstant="${at(0)}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<saml:Subject>`,
		`<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>`,
		`<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`,
		`<saml:SubjectConfirmationData NotOnOrAfter="${at(300_000)}" Recipient="${acsUrl}"/>`,
		`</saml:SubjectConfirmation>`,
		`</saml:Subject>`,
		`<saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}">`,
		`<saml:AudienceRestriction><saml:Audience>${SP_ENTITY_ID}</saml:Audience></saml:AudienceRestriction>`,
		`</saml:Conditions>`,
		`<saml:AuthnStatement AuthnInstant="${at(0)}" SessionIndex="_${randomUUID()}">`,
		`<saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext>`,
		`</saml:AuthnStatement>`,
		`<saml:AttributeStatement>`,
		`<saml:Attribute Name="email"><saml:AttributeValue>${email}</saml:AttributeValue></saml:Attribute>`,
		`</saml:AttributeStatement>`,
		`</saml:Assertion>`,
		`</samlp:Response>`,
	].join("");
}

function signXmlElement(
	xml: string,
	element: "Assertion" | "Response",
	spec: SignatureSpec,
): string {
	const signer = new SignedXml({
		privateKey: IDP_PRIVATE_KEY,
		signatureAlgorithm: spec.signature,
		canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
	});
	signer.addReference({
		xpath: `//*[local-name(.)='${element}']`,
		digestAlgorithm: spec.digest,
		transforms: [
			"http://www.w3.org/2000/09/xmldsig#enveloped-signature",
			"http://www.w3.org/2001/10/xml-exc-c14n#",
		],
	});
	signer.computeSignature(xml, {
		location: {
			reference: `//*[local-name(.)='${element}']/*[local-name(.)='Issuer']`,
			action: "after",
		},
	});
	return signer.getSignedXml();
}

function buildSignedSAMLResponse(
	providerId: string,
	signatures: { assertion?: SignatureSpec; response?: SignatureSpec },
): string {
	let xml = buildUnsignedSAMLResponse(providerId);
	if (signatures.assertion) {
		xml = signXmlElement(xml, "Assertion", signatures.assertion);
	}
	if (signatures.response) {
		xml = signXmlElement(xml, "Response", signatures.response);
	}
	return xml;
}

function buildPssSignedSAMLResponse(providerId: string): string {
	const xml = buildUnsignedSAMLResponse(providerId);
	return saml.SamlLib.constructSAMLSignature({
		rawSamlMessage: xml,
		isMessageSigned: true,
		privateKey: IDP_PRIVATE_KEY,
		signatureAlgorithm: SignatureAlgorithm.RSA_SHA256_MGF1,
		signingCert: saml.Utility.normalizeCerString(IDP_CERTIFICATE),
		isBase64Output: false,
		signatureConfig: {
			prefix: "ds",
			location: {
				reference: "/*[local-name(.)='Response']/*[local-name(.)='Issuer']",
				action: "after",
			},
		},
	});
}

function buildSpMetadata(
	providerId: string,
	wantAssertionsSigned: boolean,
	encrypted: boolean,
): string {
	const acsUrl = `${BASE_URL}/sso/saml2/sp/acs/${providerId}`;
	const certBody = IDP_CERTIFICATE.replace(
		/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----/g,
		"",
	).replace(/\s+/g, "");
	const encKeyDescriptor = encrypted
		? `<md:KeyDescriptor use="encryption"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${certBody}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
		: "";
	return `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${SP_ENTITY_ID}"><md:SPSSODescriptor WantAssertionsSigned="${wantAssertionsSigned}" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">${encKeyDescriptor}<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${acsUrl}" index="1"/></md:SPSSODescriptor></md:EntityDescriptor>`;
}

/**
 * @see https://github.com/better-auth/better-auth/issues/13782
 */
describe("SAML HTTP-POST XML algorithm enforcement", () => {
	async function setup(opts: {
		algorithms?: NonNullable<
			NonNullable<Parameters<typeof sso>[0]>["saml"]
		>["algorithms"];
		wantAssertionsSigned?: boolean;
		encrypted?: boolean;
	}) {
		const providerId = `post-alg-${randomUUID()}`;
		const wantAssertionsSigned = opts.wantAssertionsSigned ?? true;
		const encrypted = opts.encrypted ?? false;
		const spMetadataXml = buildSpMetadata(
			providerId,
			wantAssertionsSigned,
			encrypted,
		);
		const { auth } = await getTestInstance({
			logger: { disabled: true },
			plugins: [
				sso({
					defaultSSO: [
						{
							domain: "example.com",
							providerId,
							samlConfig: {
								issuer: SP_ENTITY_ID,
								entryPoint: "https://idp.example.com/sso",
								cert: IDP_CERTIFICATE,
								callbackUrl: "http://localhost:3000/dashboard",
								wantAssertionsSigned,
								idpMetadata: {
									entityID: IDP_ENTITY_ID,
									cert: IDP_CERTIFICATE,
									isAssertionEncrypted: encrypted,
								},
								spMetadata: {
									entityID: SP_ENTITY_ID,
									metadata: spMetadataXml,
									isAssertionEncrypted: encrypted,
									encPrivateKey: encrypted ? IDP_PRIVATE_KEY : undefined,
								},
							},
						},
					],
					saml: {
						allowIdpInitiated: true,
						...(opts.algorithms ? { algorithms: opts.algorithms } : {}),
					},
				}),
			],
		});

		async function postAcs(samlResponseBase64: string) {
			const response = await auth.handler(
				new Request(`${BASE_URL}/sso/saml2/sp/acs/${providerId}`, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ SAMLResponse: samlResponseBase64 }),
				}),
			);
			const location = new URL(
				response.headers.get("location") ?? "",
				BASE_URL,
			);
			return {
				signedIn: response.headers
					.getSetCookie()
					.some((cookie) => /session_token=[^;]/.test(cookie)),
				error: location.searchParams.get("error"),
				errorDescription: location.searchParams.get("error_description"),
			};
		}

		async function encryptXml(signedXml: string) {
			const idp = saml.IdentityProvider({
				entityID: IDP_ENTITY_ID,
				singleSignOnService: [
					{
						Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
						Location: "https://idp.example.com/sso",
					},
				],
				signingCert: saml.Utility.normalizeCerString(IDP_CERTIFICATE),
				privateKey: IDP_PRIVATE_KEY,
				isAssertionEncrypted: true,
			});
			const sp = saml.ServiceProvider({
				metadata: spMetadataXml,
			});
			return saml.SamlLib.encryptAssertion(idp, sp, signedXml);
		}

		return { providerId, postAcs, encryptXml };
	}

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13782
	 */
	it("rejects an assertion signed with RSA-SHA1 when onDeprecated is reject", async () => {
		const { providerId, postAcs } = await setup({
			algorithms: { onDeprecated: "reject" },
		});
		const xml = buildSignedSAMLResponse(providerId, { assertion: SHA1 });
		const result = await postAcs(Buffer.from(xml).toString("base64"));

		expect(result.signedIn).toBe(false);
		expect(result.error).toBe("saml_deprecated_algorithm");
		expect(result.errorDescription).toContain(SignatureAlgorithm.RSA_SHA1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13782
	 */
	it("rejects an assertion signed with RSA-SHA256 over a SHA-1 digest when onDeprecated is reject", async () => {
		const { providerId, postAcs } = await setup({
			algorithms: { onDeprecated: "reject" },
		});
		const xml = buildSignedSAMLResponse(providerId, {
			assertion: { signature: SHA256.signature, digest: SHA1.digest },
		});
		const result = await postAcs(Buffer.from(xml).toString("base64"));

		expect(result.signedIn).toBe(false);
		expect(result.error).toBe("saml_deprecated_algorithm");
		expect(result.errorDescription).toContain(DigestAlgorithm.SHA1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13782
	 */
	it("rejects an RSA-SHA256 response wrapping an RSA-SHA1 assertion when onDeprecated is reject", async () => {
		const { providerId, postAcs } = await setup({
			algorithms: { onDeprecated: "reject" },
		});
		const xml = buildSignedSAMLResponse(providerId, {
			assertion: SHA1,
			response: SHA256,
		});
		const result = await postAcs(Buffer.from(xml).toString("base64"));

		expect(result.signedIn).toBe(false);
		expect(result.error).toBe("saml_deprecated_algorithm");
		expect(result.errorDescription).toContain(SignatureAlgorithm.RSA_SHA1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13782
	 */
	it("enforces signature and digest allow-lists for all three HTTP-POST signing combinations", async () => {
		const algorithms = {
			allowedSignatureAlgorithms: [SHA256.signature],
			allowedDigestAlgorithms: [SHA256.digest],
		};

		const assertionSha1 = await setup({ algorithms });
		const res1 = await assertionSha1.postAcs(
			Buffer.from(
				buildSignedSAMLResponse(assertionSha1.providerId, { assertion: SHA1 }),
			).toString("base64"),
		);
		expect(res1.signedIn).toBe(false);
		expect(res1.error).toBe("saml_algorithm_not_allowed");
		expect(res1.errorDescription).toBe(
			`SAML signature algorithm not in allow-list: ${SignatureAlgorithm.RSA_SHA1}`,
		);

		const sha1Digest = await setup({ algorithms });
		const res2 = await sha1Digest.postAcs(
			Buffer.from(
				buildSignedSAMLResponse(sha1Digest.providerId, {
					assertion: { signature: SHA256.signature, digest: SHA1.digest },
				}),
			).toString("base64"),
		);
		expect(res2.signedIn).toBe(false);
		expect(res2.error).toBe("saml_algorithm_not_allowed");
		expect(res2.errorDescription).toBe(
			`SAML digest algorithm not in allow-list: ${DigestAlgorithm.SHA1}`,
		);

		const wrappedSha1 = await setup({ algorithms });
		const res3 = await wrappedSha1.postAcs(
			Buffer.from(
				buildSignedSAMLResponse(wrappedSha1.providerId, {
					assertion: SHA1,
					response: SHA256,
				}),
			).toString("base64"),
		);
		expect(res3.signedIn).toBe(false);
		expect(res3.error).toBe("saml_algorithm_not_allowed");
		expect(res3.errorDescription).toBe(
			`SAML signature algorithm not in allow-list: ${SignatureAlgorithm.RSA_SHA1}`,
		);
	});

	it("accepts RSA-SHA256 assertion-only and response+assertion responses under a strict policy", async () => {
		const algorithms = {
			onDeprecated: "reject" as const,
			allowedSignatureAlgorithms: [SHA256.signature],
			allowedDigestAlgorithms: [SHA256.digest],
		};

		const assertionOnly = await setup({ algorithms });
		expect(
			await assertionOnly.postAcs(
				Buffer.from(
					buildSignedSAMLResponse(assertionOnly.providerId, {
						assertion: SHA256,
					}),
				).toString("base64"),
			),
		).toEqual({ signedIn: true, error: null, errorDescription: null });

		const bothSigned = await setup({ algorithms });
		expect(
			await bothSigned.postAcs(
				Buffer.from(
					buildSignedSAMLResponse(bothSigned.providerId, {
						assertion: SHA256,
						response: SHA256,
					}),
				).toString("base64"),
			),
		).toEqual({ signedIn: true, error: null, errorDescription: null });
	});

	it("accepts a response signed with RSA-PSS (sha256-rsa-MGF1) under default warn and reject policies", async () => {
		const warnSetup = await setup({ wantAssertionsSigned: false });
		expect(
			await warnSetup.postAcs(
				Buffer.from(buildPssSignedSAMLResponse(warnSetup.providerId)).toString(
					"base64",
				),
			),
		).toEqual({ signedIn: true, error: null, errorDescription: null });

		const rejectSetup = await setup({
			wantAssertionsSigned: false,
			algorithms: { onDeprecated: "reject" },
		});
		expect(
			await rejectSetup.postAcs(
				Buffer.from(
					buildPssSignedSAMLResponse(rejectSetup.providerId),
				).toString("base64"),
			),
		).toEqual({ signedIn: true, error: null, errorDescription: null });
	});

	it("accepts RSA-SHA1 by default with a single deprecation warning", async () => {
		const { providerId, postAcs } = await setup({
			wantAssertionsSigned: false,
		});
		const xml = buildSignedSAMLResponse(providerId, { response: SHA1 });
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const result = await postAcs(Buffer.from(xml).toString("base64"));
			expect(result).toEqual({
				signedIn: true,
				error: null,
				errorDescription: null,
			});
			const sigWarnings = warnSpy.mock.calls.filter(([msg]) =>
				String(msg).includes("deprecated signature algorithm"),
			);
			const digestWarnings = warnSpy.mock.calls.filter(([msg]) =>
				String(msg).includes("deprecated digest algorithm"),
			);
			expect(sigWarnings).toHaveLength(1);
			expect(String(sigWarnings[0]?.[0])).toContain(
				SignatureAlgorithm.RSA_SHA1,
			);
			expect(digestWarnings).toHaveLength(1);
			expect(String(digestWarnings[0]?.[0])).toContain(DigestAlgorithm.SHA1);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("rejects a sign-then-encrypt assertion signed with RSA-SHA1 when onDeprecated is reject", async () => {
		const { providerId, postAcs, encryptXml } = await setup({
			encrypted: true,
			algorithms: { onDeprecated: "reject" },
		});
		const xml = buildSignedSAMLResponse(providerId, { assertion: SHA1 });
		const encryptedBase64 = await encryptXml(xml);
		const result = await postAcs(encryptedBase64);

		expect(result.signedIn).toBe(false);
		expect(result.error).toBe("saml_deprecated_algorithm");
		expect(result.errorDescription).toContain(SignatureAlgorithm.RSA_SHA1);
	});

	it("reuses decryption for algorithm policy and wantAssertionsSigned and warns only once", async () => {
		const { providerId, postAcs, encryptXml } = await setup({
			encrypted: true,
			wantAssertionsSigned: true,
		});
		const xml = buildSignedSAMLResponse(providerId, {
			assertion: SHA1,
		});
		const encryptedBase64 = await encryptXml(xml);
		const decryptSpy = vi.spyOn(saml.SamlLib, "decryptAssertion");
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const result = await postAcs(encryptedBase64);
			expect(result).toEqual({
				signedIn: true,
				error: null,
				errorDescription: null,
			});
			expect(decryptSpy).toHaveBeenCalledTimes(2);
			const sigWarnings = warnSpy.mock.calls.filter(([msg]) =>
				String(msg).includes("deprecated signature algorithm"),
			);
			expect(sigWarnings).toHaveLength(1);
		} finally {
			decryptSpy.mockRestore();
			warnSpy.mockRestore();
		}
	});
});
