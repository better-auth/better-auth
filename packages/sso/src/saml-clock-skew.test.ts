import { randomUUID } from "node:crypto";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { sso } from ".";
import { SignatureAlgorithm } from "./saml";
import { IDP_CERTIFICATE, IDP_PRIVATE_KEY } from "./saml-test-keys";
import { saml } from "./samlify";

const IDP_ENTITY_ID = "https://idp.example.com/saml";
const SP_ENTITY_ID = "http://localhost:3000/api/auth/sso/saml2/sp/metadata";
const BASE_URL = "http://localhost:3000/api/auth";

const minutesFromNow = (minutes: number) =>
	new Date(Date.now() + minutes * 60_000).toISOString();

interface ResponseSpec {
	providerId: string;
	email: string;
	notBefore?: string;
	notOnOrAfter?: string;
}

/**
 * A signed Response whose assertion validity window is under the test's
 * control. The bearer confirmation keeps the same deadline as Conditions.
 */
function buildSAMLResponse(spec: ResponseSpec): string {
	const acsUrl = `${BASE_URL}/sso/saml2/sp/acs/${spec.providerId}`;
	const now = new Date().toISOString();
	const notBefore = spec.notBefore ?? minutesFromNow(-1);
	const notOnOrAfter = spec.notOnOrAfter ?? minutesFromNow(5);
	const xml = [
		`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}" Destination="${acsUrl}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
		`<saml:Assertion ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<saml:Subject>`,
		`<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${spec.email}</saml:NameID>`,
		`<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`,
		`<saml:SubjectConfirmationData NotOnOrAfter="${notOnOrAfter}" Recipient="${acsUrl}"/>`,
		`</saml:SubjectConfirmation>`,
		`</saml:Subject>`,
		`<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">`,
		`<saml:AudienceRestriction><saml:Audience>${SP_ENTITY_ID}</saml:Audience></saml:AudienceRestriction>`,
		`</saml:Conditions>`,
		`<saml:AuthnStatement AuthnInstant="${now}" SessionIndex="_${randomUUID()}">`,
		`<saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>`,
		`</saml:AuthnStatement>`,
		`<saml:AttributeStatement>`,
		`<saml:Attribute Name="email"><saml:AttributeValue>${spec.email}</saml:AttributeValue></saml:Attribute>`,
		`</saml:AttributeStatement>`,
		`</saml:Assertion>`,
		`</samlp:Response>`,
	].join("");
	const signed = saml.SamlLib.constructSAMLSignature({
		rawSamlMessage: xml,
		isMessageSigned: true,
		privateKey: IDP_PRIVATE_KEY,
		signatureAlgorithm: SignatureAlgorithm.RSA_SHA256,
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
	return Buffer.from(signed).toString("base64");
}

/**
 * @see https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf
 * SAML Profiles §4.1.4.3: validity times are checked "subject to allowable
 * clock skew between the providers". The spec sets no value. Better Auth's
 * documented default is 5 minutes and must apply to every layer that checks
 * the assertion window.
 */
describe("SAML assertion clock skew", () => {
	async function setup(clockSkew?: number) {
		const providerId = `clock-skew-${randomUUID()}`;
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				sso({
					saml: {
						allowIdpInitiated: true,
						...(clockSkew === undefined ? {} : { clockSkew }),
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		await auth.api.registerSSOProvider({
			body: {
				providerId,
				issuer: IDP_ENTITY_ID,
				domain: "example.com",
				samlConfig: {
					entryPoint: "https://idp.example.com/sso",
					cert: IDP_CERTIFICATE,
					callbackUrl: "http://localhost:3000/dashboard",
					wantAssertionsSigned: false,
					identifierFormat:
						"urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
					idpMetadata: { entityID: IDP_ENTITY_ID },
					spMetadata: { entityID: SP_ENTITY_ID },
				},
			},
			headers,
		});

		return async function postResponse(
			spec: Omit<ResponseSpec, "providerId" | "email">,
		) {
			const SAMLResponse = buildSAMLResponse({
				...spec,
				providerId,
				email: `saml-${randomUUID()}@example.com`,
			});
			const response = await auth.handler(
				new Request(`${BASE_URL}/sso/saml2/sp/acs/${providerId}`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ SAMLResponse }),
				}),
			);
			const location = new URL(
				response.headers.get("location") ?? "",
				BASE_URL,
			);
			return {
				error: location.searchParams.get("error"),
				signedIn: (response.headers.get("set-cookie") ?? "").includes(
					"better-auth.session_token=",
				),
			};
		};
	}

	it("accepts an assertion that expired within the default clock skew", async () => {
		const postResponse = await setup();

		await expect(
			postResponse({ notOnOrAfter: minutesFromNow(-2) }),
		).resolves.toEqual({ error: null, signedIn: true });
	});

	it("accepts an assertion whose NotBefore is within the default clock skew", async () => {
		const postResponse = await setup();

		await expect(
			postResponse({ notBefore: minutesFromNow(2) }),
		).resolves.toEqual({ error: null, signedIn: true });
	});

	it("rejects an assertion that expired beyond the default clock skew", async () => {
		const postResponse = await setup();

		await expect(
			postResponse({ notOnOrAfter: minutesFromNow(-6) }),
		).resolves.toEqual({ error: "saml_error", signedIn: false });
	});

	it("applies a configured clock skew to the assertion window", async () => {
		const strict = await setup(60_000);
		const lenient = await setup(3 * 60_000);
		const notOnOrAfter = minutesFromNow(-2);

		await expect(strict({ notOnOrAfter })).resolves.toEqual({
			error: "saml_error",
			signedIn: false,
		});
		await expect(lenient({ notOnOrAfter })).resolves.toEqual({
			error: null,
			signedIn: true,
		});
	});
});
