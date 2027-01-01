import { describe, expect, it } from "vitest";
import {
	getSAMLPostAssertionConsumerServiceUrls,
	hasSAMLEncryptedAssertion,
	parseSAMLServiceProviderMetadata,
	validateSAMLResponseBinding,
} from "./response-binding";

const serviceProviderEntityId = "https://sp.example.com/metadata";
const serviceProviderAcsUrl = "https://sp.example.com/sso/acs";
const otherServiceProvider = "https://other.example.com/metadata";

function buildAudienceRestrictions(audienceGroups: string[][]): string {
	return audienceGroups
		.map(
			(audiences) => `
				<saml:AudienceRestriction>
					${audiences
						.map((audience) => `<saml:Audience>${audience}</saml:Audience>`)
						.join("")}
				</saml:AudienceRestriction>
			`,
		)
		.join("");
}

function buildSAMLResponse({
	audienceGroups = [[serviceProviderEntityId]],
	destination = serviceProviderAcsUrl,
	recipient = serviceProviderAcsUrl,
}: {
	audienceGroups?: string[][];
	destination?: string | null;
	recipient?: string | null;
} = {}): string {
	const destinationAttribute = destination
		? ` Destination="${destination}"`
		: "";
	const recipientAttribute = recipient ? ` Recipient="${recipient}"` : "";

	return `
		<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"${destinationAttribute}>
			<saml:Assertion>
				<saml:Subject>
					<saml:NameID>user@example.com</saml:NameID>
					<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
						<saml:SubjectConfirmationData${recipientAttribute} NotOnOrAfter="2030-01-01T00:00:00.000Z" />
					</saml:SubjectConfirmation>
				</saml:Subject>
				<saml:Conditions>
					${buildAudienceRestrictions(audienceGroups)}
				</saml:Conditions>
			</saml:Assertion>
		</samlp:Response>
	`;
}

function validate(xml: string, expectedAudiences = [serviceProviderEntityId]) {
	return validateSAMLResponseBinding(xml, {
		expectedAudiences,
		expectedRecipients: [serviceProviderAcsUrl],
		clockSkew: 5 * 60 * 1000,
	});
}

function buildBearerConfirmations(
	confirmations: Array<{ recipient: string; notOnOrAfter?: string }>,
): string {
	const data = confirmations
		.map(({ recipient, notOnOrAfter }) => {
			const notOnOrAfterAttribute =
				notOnOrAfter === undefined ? "" : ` NotOnOrAfter="${notOnOrAfter}"`;
			return `
				<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
					<saml:SubjectConfirmationData Recipient="${recipient}"${notOnOrAfterAttribute} />
				</saml:SubjectConfirmation>`;
		})
		.join("");
	return `
		<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
			<saml:Assertion>
				<saml:Subject>
					<saml:NameID>user@example.com</saml:NameID>${data}
				</saml:Subject>
				<saml:Conditions>
					${buildAudienceRestrictions([[serviceProviderEntityId]])}
				</saml:Conditions>
			</saml:Assertion>
		</samlp:Response>
	`;
}

const minutesFromNow = (minutes: number) =>
	new Date(Date.now() + minutes * 60 * 1000).toISOString();

/**
 * @see https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf (§4.1.4.2, §4.1.4.3)
 */
describe("validateSAMLResponseBinding bearer NotOnOrAfter", () => {
	it("returns the bearer NotOnOrAfter", () => {
		const notOnOrAfter = minutesFromNow(5);
		expect(
			validate(
				buildBearerConfirmations([
					{ recipient: serviceProviderAcsUrl, notOnOrAfter },
				]),
			).bearerNotOnOrAfter,
		).toBe(new Date(notOnOrAfter).getTime());
	});

	it("rejects a matching confirmation without NotOnOrAfter", () => {
		expect(() =>
			validate(
				buildBearerConfirmations([{ recipient: serviceProviderAcsUrl }]),
			),
		).toThrow(/missing NotOnOrAfter/);
	});

	it("rejects an unparseable NotOnOrAfter", () => {
		expect(() =>
			validate(
				buildBearerConfirmations([
					{ recipient: serviceProviderAcsUrl, notOnOrAfter: "not-a-date" },
				]),
			),
		).toThrow(/invalid NotOnOrAfter/);
	});

	/**
	 * @see https://tc39.es/ecma262/#sec-timeclip
	 */
	it("rejects a bearer deadline outside the Date range after clock skew", () => {
		const notOnOrAfter = new Date(8_640_000_000_000_000).toISOString();
		expect(() =>
			validate(
				buildBearerConfirmations([
					{ recipient: serviceProviderAcsUrl, notOnOrAfter },
				]),
			),
		).toThrow(/invalid NotOnOrAfter/);
	});

	it("accepts NotOnOrAfter that passed within the clock skew", () => {
		expect(() =>
			validate(
				buildBearerConfirmations([
					{
						recipient: serviceProviderAcsUrl,
						notOnOrAfter: minutesFromNow(-4),
					},
				]),
			),
		).not.toThrow();
	});

	it("rejects NotOnOrAfter that passed beyond the clock skew", () => {
		expect(() =>
			validate(
				buildBearerConfirmations([
					{
						recipient: serviceProviderAcsUrl,
						notOnOrAfter: minutesFromNow(-6),
					},
				]),
			),
		).toThrow(/has expired/);
	});

	it("does not take NotOnOrAfter from a confirmation for another recipient", () => {
		expect(() =>
			validate(
				buildBearerConfirmations([
					{
						recipient: "https://other.example.com/sso/acs",
						notOnOrAfter: minutesFromNow(5),
					},
					{ recipient: serviceProviderAcsUrl },
				]),
			),
		).toThrow(/missing NotOnOrAfter/);
	});

	it("uses the latest unexpired NotOnOrAfter among matching confirmations", () => {
		const latest = minutesFromNow(30);
		expect(
			validate(
				buildBearerConfirmations([
					{
						recipient: serviceProviderAcsUrl,
						notOnOrAfter: minutesFromNow(-30),
					},
					{ recipient: serviceProviderAcsUrl, notOnOrAfter: latest },
					{ recipient: serviceProviderAcsUrl },
				]),
			).bearerNotOnOrAfter,
		).toBe(new Date(latest).getTime());
	});
});

/**
 * @see https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf (§2.4.1.1, §2.4.1.2, §2.5.1.4)
 */
describe("SAML assertion namespace", () => {
	it.each([
		["SubjectConfirmation", /missing bearer SubjectConfirmationData/],
		["SubjectConfirmationData", /missing bearer SubjectConfirmationData/],
		["Audience", /missing an AudienceRestriction/],
	] as const)("ignores %s from another namespace", (name, error) => {
		const xml = buildSAMLResponse()
			.replace(
				new RegExp(`<saml:${name}\\b`),
				`<ext:${name} xmlns:ext="urn:example:extension"`,
			)
			.replace(`</saml:${name}>`, `</ext:${name}>`);
		expect(() => validate(xml)).toThrow(error);
	});

	it("accepts another prefix for the SAML assertion namespace", () => {
		const xml = buildSAMLResponse()
			.replace("xmlns:saml=", "xmlns:identity=")
			.replaceAll("saml:", "identity:");
		expect(validate(xml).bearerNotOnOrAfter).toBe(
			Date.parse("2030-01-01T00:00:00.000Z"),
		);
	});

	it("reads the ID, NameID format, and deadline from a standalone assertion", () => {
		const format = "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent";
		const deadline = minutesFromNow(5);
		const xml = `
			<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="example-id">
				<Subject>
					<NameID Format="${format}">example</NameID>
					<SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
						<SubjectConfirmationData Recipient="${serviceProviderAcsUrl}" NotOnOrAfter="${deadline}" />
					</SubjectConfirmation>
				</Subject>
				<Conditions>
					<AudienceRestriction><Audience>${serviceProviderEntityId}</Audience></AudienceRestriction>
				</Conditions>
			</Assertion>
		`;
		expect(validate(xml)).toMatchObject({
			assertionId: "example-id",
			nameIDFormat: format,
			bearerNotOnOrAfter: Date.parse(deadline),
		});
	});
});

describe("validateSAMLResponseBinding", () => {
	it("accepts an assertion addressed to this Service Provider", () => {
		expect(() => validate(buildSAMLResponse())).not.toThrow();
	});

	it("accepts an explicitly configured audience alias", () => {
		const audienceAlias = "https://app.example.com/saml";

		expect(() =>
			validate(buildSAMLResponse({ audienceGroups: [[audienceAlias]] }), [
				serviceProviderEntityId,
				audienceAlias,
			]),
		).not.toThrow();
	});

	it("accepts multiple audiences in one AudienceRestriction when one matches", () => {
		expect(() =>
			validate(
				buildSAMLResponse({
					audienceGroups: [[otherServiceProvider, serviceProviderEntityId]],
				}),
			),
		).not.toThrow();
	});

	it("rejects an assertion with no AudienceRestriction", () => {
		expect(() => validate(buildSAMLResponse({ audienceGroups: [] }))).toThrow(
			/missing an AudienceRestriction/,
		);
	});

	it("rejects an assertion whose AudienceRestriction does not include this Service Provider", () => {
		expect(() =>
			validate(buildSAMLResponse({ audienceGroups: [[otherServiceProvider]] })),
		).toThrow(/audience does not match/);
	});

	it("rejects multiple AudienceRestriction conditions unless every condition matches", () => {
		expect(() =>
			validate(
				buildSAMLResponse({
					audienceGroups: [[serviceProviderEntityId], [otherServiceProvider]],
				}),
			),
		).toThrow(/audience does not match/);
	});

	it("rejects a bearer confirmation without Recipient", () => {
		expect(() => validate(buildSAMLResponse({ recipient: null }))).toThrow(
			/missing a Recipient/,
		);
	});

	it("rejects a bearer Recipient for another Service Provider", () => {
		expect(() =>
			validate(
				buildSAMLResponse({ recipient: "https://other.example.com/sso/acs" }),
			),
		).toThrow(/Recipient does not match/);
	});

	it("rejects a response Destination for another Service Provider", () => {
		expect(() =>
			validate(
				buildSAMLResponse({
					destination: "https://other.example.com/sso/acs",
				}),
			),
		).toThrow(/Destination does not match/);
	});

	it("accepts a response without Destination", () => {
		expect(() =>
			validate(buildSAMLResponse({ destination: null })),
		).not.toThrow();
	});
});

describe("getSAMLPostAssertionConsumerServiceUrls", () => {
	it("extracts only POST AssertionConsumerService locations from SP metadata", () => {
		const metadata = `
			<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
				<md:SPSSODescriptor WantAssertionsSigned="false">
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://sp.example.com/saml/redirect" />
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
				</md:SPSSODescriptor>
			</md:EntityDescriptor>
		`;

		expect(getSAMLPostAssertionConsumerServiceUrls(metadata)).toEqual([
			"https://sp.example.com/saml/post",
		]);
	});

	it("returns no locations for empty or invalid metadata", () => {
		expect(getSAMLPostAssertionConsumerServiceUrls(undefined)).toEqual([]);
		expect(getSAMLPostAssertionConsumerServiceUrls("<")).toEqual([]);
	});

	it("rejects a mixed foreign-namespace POST endpoint decoy", () => {
		const metadata = `
			<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:foreign="urn:example:foreign" entityID="https://sp.example.com/metadata">
				<md:SPSSODescriptor WantAssertionsSigned="false">
					<foreign:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://attacker.example.com/saml/post" />
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
				</md:SPSSODescriptor>
			</md:EntityDescriptor>
		`;

		expect(() => parseSAMLServiceProviderMetadata(metadata)).toThrow();
		expect(getSAMLPostAssertionConsumerServiceUrls(metadata)).toEqual([]);
	});
});

describe("parseSAMLServiceProviderMetadata", () => {
	it.each([
		["true", true],
		["1", true],
		["false", false],
		["0", false],
	] as const)("parses XML Schema boolean %s", (value, expected) => {
		const metadata = `
			<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
				<md:SPSSODescriptor WantAssertionsSigned="${value}">
					<md:NameIDFormat>urn:example:name-id</md:NameIDFormat>
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
				</md:SPSSODescriptor>
			</md:EntityDescriptor>
		`;

		expect(parseSAMLServiceProviderMetadata(metadata)).toEqual({
			entityID: "https://sp.example.com/metadata",
			nameIDFormats: ["urn:example:name-id"],
			postAssertionConsumerServiceUrls: ["https://sp.example.com/saml/post"],
			wantAssertionsSigned: expected,
		});
	});

	it.each([
		[
			"an invalid boolean",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
					<md:SPSSODescriptor WantAssertionsSigned="TRUE">
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					</md:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
		[
			"an unqualified tree",
			`
				<EntityDescriptor entityID="https://sp.example.com/metadata">
					<SPSSODescriptor WantAssertionsSigned="true">
						<AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					</SPSSODescriptor>
				</EntityDescriptor>
			`,
		],
		[
			"a foreign root around a metadata decoy",
			`
				<foreign:EntityDescriptor xmlns:foreign="urn:example:foreign" xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
					<md:EntityDescriptor entityID="https://sp.example.com/metadata">
						<md:SPSSODescriptor WantAssertionsSigned="true">
							<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
						</md:SPSSODescriptor>
					</md:EntityDescriptor>
				</foreign:EntityDescriptor>
			`,
		],
		[
			"a foreign service-provider descriptor",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:foreign="urn:example:foreign" entityID="https://sp.example.com/metadata">
					<foreign:SPSSODescriptor WantAssertionsSigned="true">
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					</foreign:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
		[
			"a valid descriptor mixed with a later foreign descriptor",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:foreign="urn:example:foreign" entityID="https://sp.example.com/metadata">
					<md:SPSSODescriptor WantAssertionsSigned="false">
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					</md:SPSSODescriptor>
					<foreign:SPSSODescriptor WantAssertionsSigned="false">
						<foreign:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://attacker.example.com/saml/post" />
					</foreign:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
		[
			"a foreign NameIDFormat before a valid NameIDFormat",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:foreign="urn:example:foreign" entityID="https://sp.example.com/metadata">
					<md:SPSSODescriptor WantAssertionsSigned="false">
						<foreign:NameIDFormat>urn:example:attacker</foreign:NameIDFormat>
						<md:NameIDFormat>urn:example:valid</md:NameIDFormat>
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post" />
					</md:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
		[
			"no SPSSODescriptor",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata" />
			`,
		],
		[
			"a POST AssertionConsumerService Location containing a fragment",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
					<md:SPSSODescriptor WantAssertionsSigned="false">
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post#fragment" />
					</md:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
		[
			"a POST AssertionConsumerService Location ending in a lone fragment marker",
			`
				<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
					<md:SPSSODescriptor WantAssertionsSigned="false">
						<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/post#" />
					</md:SPSSODescriptor>
				</md:EntityDescriptor>
			`,
		],
	])("rejects metadata with %s", (_description, metadata) => {
		expect(() => parseSAMLServiceProviderMetadata(metadata)).toThrow();
	});

	it("accepts and aggregates multiple standard SPSSODescriptor elements", () => {
		const metadata = `
			<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com/metadata">
				<md:SPSSODescriptor WantAssertionsSigned="false">
					<md:NameIDFormat>urn:example:name-id:legacy</md:NameIDFormat>
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/legacy-acs" />
				</md:SPSSODescriptor>
				<md:SPSSODescriptor WantAssertionsSigned="true">
					<md:NameIDFormat>urn:example:name-id:current</md:NameIDFormat>
					<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://sp.example.com/saml/current-acs" />
				</md:SPSSODescriptor>
			</md:EntityDescriptor>
		`;

		expect(parseSAMLServiceProviderMetadata(metadata)).toEqual({
			entityID: "https://sp.example.com/metadata",
			nameIDFormats: [
				"urn:example:name-id:legacy",
				"urn:example:name-id:current",
			],
			postAssertionConsumerServiceUrls: [
				"https://sp.example.com/saml/legacy-acs",
				"https://sp.example.com/saml/current-acs",
			],
			wantAssertionsSigned: true,
		});
	});
});

describe("hasSAMLEncryptedAssertion", () => {
	it("detects encrypted assertions without treating plain assertions as encrypted", () => {
		const encryptedResponse = `
			<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
				<saml:EncryptedAssertion />
			</samlp:Response>
		`;

		expect(hasSAMLEncryptedAssertion(encryptedResponse)).toBe(true);
		expect(hasSAMLEncryptedAssertion(buildSAMLResponse())).toBe(false);
	});
});
