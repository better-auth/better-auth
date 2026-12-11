import { describe, expect, it } from "vitest";
import type { SAMLAssertionExtract } from "../types";
import {
	getSAMLPostAssertionConsumerServiceUrls,
	hasSAMLEncryptedAssertion,
	parseSAMLServiceProviderMetadata,
	validateSAMLResponseBinding,
} from "./response-binding";

const serviceProviderEntityId = "https://sp.example.com/metadata";
const serviceProviderAcsUrl = "https://sp.example.com/sso/acs";
const otherServiceProvider = "https://other.example.com/metadata";

function buildAudienceRestrictions(audienceGroups: string[][]): string[] {
	return audienceGroups.map(
		(audiences) => `
			<saml:AudienceRestriction xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
				${audiences
					.map((audience) => `<saml:Audience>${audience}</saml:Audience>`)
					.join("")}
			</saml:AudienceRestriction>
		`,
	);
}

function buildSAMLExtract({
	audienceGroups = [[serviceProviderEntityId]],
	destination = serviceProviderAcsUrl,
	recipient = serviceProviderAcsUrl,
	inResponseTo,
}: {
	audienceGroups?: string[][];
	destination?: string | null;
	recipient?: string | null;
	inResponseTo?: string;
} = {}): SAMLAssertionExtract {
	const recipientAttribute = recipient ? ` Recipient="${recipient}"` : "";
	const inResponseToAttribute = inResponseTo
		? ` InResponseTo="${inResponseTo}"`
		: "";

	return {
		response: destination ? { destination } : {},
		audienceRestriction: buildAudienceRestrictions(audienceGroups),
		subjectConfirmations: `
			<saml:SubjectConfirmation xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
				<saml:SubjectConfirmationData${recipientAttribute}${inResponseToAttribute} NotOnOrAfter="2030-01-01T00:00:00.000Z" />
			</saml:SubjectConfirmation>
		`,
	};
}

function validate(
	extract: SAMLAssertionExtract,
	expectedAudiences = [serviceProviderEntityId],
) {
	return validateSAMLResponseBinding(extract, {
		expectedAudiences,
		expectedRecipients: [serviceProviderAcsUrl],
		clockSkew: 5 * 60 * 1000,
	});
}

function buildBearerConfirmations(
	confirmations: Array<{
		recipient: string;
		notOnOrAfter?: string;
		inResponseTo?: string;
	}>,
): SAMLAssertionExtract {
	return {
		response: {},
		audienceRestriction: buildAudienceRestrictions([[serviceProviderEntityId]]),
		subjectConfirmations: confirmations.map(
			({ recipient, notOnOrAfter, inResponseTo }) => {
				const notOnOrAfterAttribute =
					notOnOrAfter === undefined ? "" : ` NotOnOrAfter="${notOnOrAfter}"`;
				const inResponseToAttribute =
					inResponseTo === undefined ? "" : ` InResponseTo="${inResponseTo}"`;
				return `
					<saml:SubjectConfirmation xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
						<saml:SubjectConfirmationData Recipient="${recipient}"${notOnOrAfterAttribute}${inResponseToAttribute} />
					</saml:SubjectConfirmation>`;
			},
		),
	};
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

describe("validateSAMLResponseBinding", () => {
	it("accepts an assertion addressed to this Service Provider", () => {
		expect(() => validate(buildSAMLExtract())).not.toThrow();
	});

	it("accepts an explicitly configured audience alias", () => {
		const audienceAlias = "https://app.example.com/saml";

		expect(() =>
			validate(buildSAMLExtract({ audienceGroups: [[audienceAlias]] }), [
				serviceProviderEntityId,
				audienceAlias,
			]),
		).not.toThrow();
	});

	it("accepts multiple audiences in one AudienceRestriction when one matches", () => {
		expect(() =>
			validate(
				buildSAMLExtract({
					audienceGroups: [[otherServiceProvider, serviceProviderEntityId]],
				}),
			),
		).not.toThrow();
	});

	it("rejects an assertion with no AudienceRestriction", () => {
		expect(() => validate(buildSAMLExtract({ audienceGroups: [] }))).toThrow(
			/missing an AudienceRestriction/,
		);
	});

	it("rejects an assertion whose AudienceRestriction does not include this Service Provider", () => {
		expect(() =>
			validate(buildSAMLExtract({ audienceGroups: [[otherServiceProvider]] })),
		).toThrow(/audience does not match/);
	});

	it("rejects multiple AudienceRestriction conditions unless every condition matches", () => {
		expect(() =>
			validate(
				buildSAMLExtract({
					audienceGroups: [[serviceProviderEntityId], [otherServiceProvider]],
				}),
			),
		).toThrow(/audience does not match/);
	});

	it("ignores an Audience outside the SAML assertion namespace", () => {
		const extract = buildSAMLExtract();
		extract.audienceRestriction = `
			<saml:AudienceRestriction xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:x="urn:example:foreign">
				<x:Audience>${serviceProviderEntityId}</x:Audience>
			</saml:AudienceRestriction>
		`;
		expect(() => validate(extract)).toThrow(/missing an AudienceRestriction/);
	});

	it("ignores a bearer SubjectConfirmationData outside the SAML assertion namespace", () => {
		const extract = buildSAMLExtract();
		extract.subjectConfirmations = `
			<saml:SubjectConfirmation xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:x="urn:example:foreign" Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
				<x:SubjectConfirmationData Recipient="${serviceProviderAcsUrl}" NotOnOrAfter="2030-01-01T00:00:00.000Z" />
			</saml:SubjectConfirmation>
		`;
		expect(() => validate(extract)).toThrow(
			/missing bearer SubjectConfirmationData/,
		);
	});

	it("rejects a bearer confirmation without Recipient", () => {
		expect(() => validate(buildSAMLExtract({ recipient: null }))).toThrow(
			/missing a Recipient/,
		);
	});

	it("rejects a bearer Recipient for another Service Provider", () => {
		expect(() =>
			validate(
				buildSAMLExtract({ recipient: "https://other.example.com/sso/acs" }),
			),
		).toThrow(/Recipient does not match/);
	});

	it("rejects a response Destination for another Service Provider", () => {
		expect(() =>
			validate(
				buildSAMLExtract({
					destination: "https://other.example.com/sso/acs",
				}),
			),
		).toThrow(/Destination does not match/);
	});

	it("accepts a response without Destination", () => {
		expect(() =>
			validate(buildSAMLExtract({ destination: null })),
		).not.toThrow();
	});

	it("returns bearerInResponseTo from the accepted bearer confirmation", () => {
		expect(
			validate(buildSAMLExtract({ inResponseTo: "_req-123" }))
				.bearerInResponseTo,
		).toBe("_req-123");
	});

	it("ignores InResponseTo on a confirmation addressed to another recipient", () => {
		const latest = minutesFromNow(10);
		expect(
			validate(
				buildBearerConfirmations([
					{
						recipient: "https://other.example.com/sso/acs",
						notOnOrAfter: latest,
						inResponseTo: "_other-req",
					},
					{
						recipient: serviceProviderAcsUrl,
						notOnOrAfter: latest,
						inResponseTo: "_sp-req",
					},
				]),
			).bearerInResponseTo,
		).toBe("_sp-req");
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
		const plainResponse = `
			<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
				<saml:Assertion />
			</samlp:Response>
		`;

		expect(hasSAMLEncryptedAssertion(encryptedResponse)).toBe(true);
		expect(hasSAMLEncryptedAssertion(plainResponse)).toBe(false);
	});
});
