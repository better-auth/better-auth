import type { Element as XMLElement } from "@xmldom/xmldom";
import { DOMParser } from "@xmldom/xmldom";
import { APIError } from "better-auth/api";
import {
	SAML_ASSERTION_NAMESPACE,
	SAML_EMAIL_NAME_ID_FORMAT,
	SAML_FALLBACK_EMAIL_ATTRIBUTES,
	SAML_PROTOCOL_NAMESPACE,
} from "../constants";
import { countAllNodes, xmlParser } from "./parser";

const SAML_HTTP_POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

const SAML_BEARER_CONFIRMATION_METHOD = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const SAML_METADATA_NAMESPACE = "urn:oasis:names:tc:SAML:2.0:metadata";

export interface SAMLResponseBindingValidationOptions {
	expectedAudiences: Array<string | undefined>;
	expectedRecipients: Array<string | undefined>;
	/** Tolerance, in milliseconds, applied to bearer `NotOnOrAfter`. */
	clockSkew: number;
}

interface SAMLResponseBinding {
	assertionId: string | null;
	nameIDFormat?: string;
	/**
	 * Latest bearer `SubjectConfirmationData/@NotOnOrAfter`, in epoch
	 * milliseconds, among the confirmations that matched this Service Provider
	 * and had not expired.
	 */
	bearerNotOnOrAfter: number;
}

function toStringSet(values: Array<string | undefined>): Set<string> {
	return new Set(values.filter((value): value is string => !!value));
}

function parseXML(xml: string) {
	return new DOMParser({
		onError: (_level, message) => {
			throw new Error(message);
		},
	}).parseFromString(xml, "text/xml");
}

function parseSAMLContent(samlContent: string): XMLElement {
	try {
		const root = parseXML(samlContent).documentElement;
		if (root) return root;
	} catch {
		// Fall through to the APIError below so callers receive a stable code.
	}
	throw new APIError("BAD_REQUEST", {
		message: "SAML response XML could not be parsed",
		code: "SAML_RESPONSE_INVALID_XML",
	});
}

export interface SAMLServiceProviderMetadata {
	entityID: string;
	nameIDFormats: string[];
	postAssertionConsumerServiceUrls: string[];
	wantAssertionsSigned: boolean;
}

function directChildren(
	element: XMLElement | undefined,
	localName: string,
	namespaceURI: string,
): XMLElement[] {
	if (!element) return [];
	return Array.from(element.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 &&
			node.localName === localName &&
			node.namespaceURI === namespaceURI,
	);
}

function assertionChildren(
	element: XMLElement | undefined,
	localName: string,
): XMLElement[] {
	return directChildren(element, localName, SAML_ASSERTION_NAMESPACE);
}

function parseXMLSchemaBoolean(value: string | null): boolean {
	if (value === null) {
		return false;
	}

	switch (value.trim()) {
		case "true":
		case "1":
			return true;
		case "false":
		case "0":
			return false;
		default:
			throw new Error("Invalid XML Schema boolean");
	}
}

function isAbsoluteHttpUrl(value: string): boolean {
	// A lone trailing "#" normalizes to an empty url.hash, so check the raw
	// string rather than the parsed URL to catch every fragment occurrence.
	if (value.includes("#")) return false;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Parses the security- and identity-relevant parts of SAML service-provider
 * metadata without relying on local-name-only XML matching.
 */
export function parseSAMLServiceProviderMetadata(
	metadata: string,
): SAMLServiceProviderMetadata {
	const document = parseXML(metadata);
	const entityDescriptor = document.documentElement;
	if (
		!entityDescriptor ||
		entityDescriptor.localName !== "EntityDescriptor" ||
		entityDescriptor.namespaceURI !== SAML_METADATA_NAMESPACE
	) {
		throw new Error("Invalid SAML EntityDescriptor");
	}

	const entityID = entityDescriptor.getAttribute("entityID")?.trim();
	if (!entityID) {
		throw new Error("Missing SAML entityID");
	}

	const serviceProviderDescriptors = directChildren(
		entityDescriptor,
		"SPSSODescriptor",
		SAML_METADATA_NAMESPACE,
	);
	if (serviceProviderDescriptors.length === 0) {
		throw new Error("SAML metadata must contain an SPSSODescriptor");
	}
	const acceptedServiceProviderDescriptors = new Set<XMLElement>(
		serviceProviderDescriptors,
	);
	for (const element of Array.from(document.getElementsByTagName("*"))) {
		if (
			element.localName === "EntityDescriptor" &&
			element !== entityDescriptor
		) {
			throw new Error("Invalid nested SAML EntityDescriptor");
		}
		if (
			element.localName === "SPSSODescriptor" &&
			!acceptedServiceProviderDescriptors.has(element)
		) {
			throw new Error("Invalid SAML SPSSODescriptor namespace or position");
		}
		if (
			(element.localName === "AssertionConsumerService" ||
				element.localName === "NameIDFormat") &&
			(element.namespaceURI !== SAML_METADATA_NAMESPACE ||
				!element.parentNode ||
				!acceptedServiceProviderDescriptors.has(
					element.parentNode as XMLElement,
				))
		) {
			throw new Error(
				`Invalid SAML ${element.localName} namespace or position`,
			);
		}
	}

	const postAssertionConsumerServiceUrls: string[] = [];
	const nameIDFormats: string[] = [];
	let wantAssertionsSigned = false;
	for (const descriptor of serviceProviderDescriptors) {
		wantAssertionsSigned =
			parseXMLSchemaBoolean(descriptor.getAttribute("WantAssertionsSigned")) ||
			wantAssertionsSigned;

		for (const nameIDFormat of directChildren(
			descriptor,
			"NameIDFormat",
			SAML_METADATA_NAMESPACE,
		)) {
			const value = nameIDFormat.textContent?.trim();
			if (value) {
				nameIDFormats.push(value);
			}
		}

		for (const service of directChildren(
			descriptor,
			"AssertionConsumerService",
			SAML_METADATA_NAMESPACE,
		)) {
			if (service.getAttribute("Binding") !== SAML_HTTP_POST_BINDING) {
				continue;
			}
			const location = service.getAttribute("Location")?.trim();
			if (!location || !isAbsoluteHttpUrl(location)) {
				throw new Error("Invalid SAML POST AssertionConsumerService");
			}
			postAssertionConsumerServiceUrls.push(location);
		}
	}

	return {
		entityID,
		nameIDFormats: [...new Set(nameIDFormats)],
		postAssertionConsumerServiceUrls: [
			...new Set(postAssertionConsumerServiceUrls),
		],
		wantAssertionsSigned,
	};
}

export function getSAMLPostAssertionConsumerServiceUrls(
	metadata: string | undefined,
): string[] {
	if (!metadata) {
		return [];
	}

	try {
		return parseSAMLServiceProviderMetadata(metadata)
			.postAssertionConsumerServiceUrls;
	} catch {
		return [];
	}
}

export function hasSAMLEncryptedAssertion(samlContent: string): boolean {
	try {
		const parsed = xmlParser.parse(samlContent);
		return countAllNodes(parsed, "EncryptedAssertion") > 0;
	} catch {
		return false;
	}
}

function elementTextValue(element: XMLElement): string {
	return Array.from(element.childNodes)
		.filter((node) => node.nodeType === 3 || node.nodeType === 4)
		.map((node) => node.nodeValue)
		.join("");
}

function getAudienceRestrictionGroups(assertion: XMLElement): string[][] {
	const [conditions] = assertionChildren(assertion, "Conditions");
	return assertionChildren(conditions, "AudienceRestriction").map(
		(restriction) =>
			assertionChildren(restriction, "Audience")
				.map((audience) => elementTextValue(audience).trim())
				.filter(Boolean),
	);
}

function validateAudienceRestrictions(
	assertion: XMLElement,
	expectedAudiences: Set<string>,
): void {
	const audienceGroups = getAudienceRestrictionGroups(assertion);

	if (
		audienceGroups.length === 0 ||
		audienceGroups.every((group) => !group.length)
	) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML assertion is missing an AudienceRestriction",
			code: "SAML_AUDIENCE_MISSING",
		});
	}

	const hasRejectedAudienceRestriction = audienceGroups.some(
		(group) => !group.some((audience) => expectedAudiences.has(audience)),
	);

	if (hasRejectedAudienceRestriction) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML assertion audience does not match this Service Provider",
			code: "SAML_AUDIENCE_MISMATCH",
		});
	}
}

/**
 * Reads the user's email from a SAML assertion: the mapped attribute (default
 * `email`), then a NameID whose Format is `emailAddress`, then, without a
 * mapped attribute, the fallback email attributes. Other NameIDs are opaque or
 * unspecified, so they never become the email.
 */
export function readSAMLEmail(
	attr: (name: string) => string | undefined,
	options: {
		mappedAttribute?: string | undefined;
		nameID?: string | undefined;
		nameIDFormat?: string | undefined;
	},
): string | undefined {
	return (
		attr(options.mappedAttribute || "email") ||
		(options.nameIDFormat === SAML_EMAIL_NAME_ID_FORMAT
			? options.nameID
			: undefined) ||
		(options.mappedAttribute
			? undefined
			: SAML_FALLBACK_EMAIL_ATTRIBUTES.map(attr).find(Boolean))
	);
}

function getBearerSubjectConfirmationData(
	subject: XMLElement | undefined,
): XMLElement[] {
	return assertionChildren(subject, "SubjectConfirmation")
		.filter(
			(confirmation) =>
				confirmation.getAttribute("Method") === SAML_BEARER_CONFIRMATION_METHOD,
		)
		.map(
			(confirmation) =>
				assertionChildren(confirmation, "SubjectConfirmationData")[0],
		)
		.filter((data): data is XMLElement => !!data);
}

/**
 * A bearer confirmation is satisfied only when one `SubjectConfirmationData`
 * carries both a matching `Recipient` and an unexpired `NotOnOrAfter`
 * (SAML Profiles §4.1.4.2, §4.1.4.3). Returns the latest such `NotOnOrAfter`,
 * which bounds how long the assertion can be delivered.
 */
function validateBearerConfirmation(
	subject: XMLElement | undefined,
	expectedRecipients: Set<string>,
	clockSkew: number,
): number {
	const confirmationData = getBearerSubjectConfirmationData(subject);

	if (!confirmationData.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML assertion is missing bearer SubjectConfirmationData",
			code: "SAML_BEARER_CONFIRMATION_MISSING",
		});
	}

	if (!confirmationData.some((data) => data.getAttribute("Recipient"))) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData is missing a Recipient",
			code: "SAML_RECIPIENT_MISSING",
		});
	}

	const notOnOrAfterValues = confirmationData
		.filter((data) => {
			const recipient = data.getAttribute("Recipient");
			return typeof recipient === "string" && expectedRecipients.has(recipient);
		})
		.map((data) => data.getAttribute("NotOnOrAfter"));

	if (!notOnOrAfterValues.length) {
		throw new APIError("BAD_REQUEST", {
			message:
				"SAML bearer SubjectConfirmationData Recipient does not match this Service Provider",
			code: "SAML_RECIPIENT_MISMATCH",
		});
	}

	const presentValues = notOnOrAfterValues.filter(
		(value): value is string => typeof value === "string" && !!value,
	);
	if (!presentValues.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData is missing NotOnOrAfter",
			code: "SAML_BEARER_NOT_ON_OR_AFTER_MISSING",
		});
	}

	const deadlines = presentValues
		.map((value) => new Date(value).getTime())
		.filter(
			(deadline) => !Number.isNaN(new Date(deadline + clockSkew).getTime()),
		);
	if (!deadlines.length) {
		throw new APIError("BAD_REQUEST", {
			message:
				"SAML bearer SubjectConfirmationData has an invalid NotOnOrAfter",
			code: "SAML_BEARER_NOT_ON_OR_AFTER_INVALID",
		});
	}

	const latestDeadline = Math.max(...deadlines);
	if (Date.now() >= latestDeadline + clockSkew) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData has expired",
			code: "SAML_BEARER_CONFIRMATION_EXPIRED",
		});
	}

	return latestDeadline;
}

function validateResponseDestination(
	response: XMLElement | undefined,
	expectedRecipients: Set<string>,
): void {
	const destination = response?.getAttribute("Destination");
	if (!destination) {
		return;
	}

	if (!expectedRecipients.has(destination)) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML response Destination does not match this Service Provider",
			code: "SAML_DESTINATION_MISMATCH",
		});
	}
}

/**
 * Validates that the assertion is bound to this Service Provider, then returns
 * the ID, bearer deadline, and NameID format from that same assertion.
 */
export function validateSAMLResponseBinding(
	samlContent: string,
	options: SAMLResponseBindingValidationOptions,
): SAMLResponseBinding {
	const expectedAudiences = toStringSet(options.expectedAudiences);
	const expectedRecipients = toStringSet(options.expectedRecipients);
	const root = parseSAMLContent(samlContent);
	const response =
		root.localName === "Response" &&
		root.namespaceURI === SAML_PROTOCOL_NAMESPACE
			? root
			: undefined;
	const assertion =
		root.localName === "Assertion" &&
		root.namespaceURI === SAML_ASSERTION_NAMESPACE
			? root
			: assertionChildren(response, "Assertion")[0];
	if (!assertion) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML response is missing an assertion",
			code: "SAML_ASSERTION_MISSING",
		});
	}

	const [subject] = assertionChildren(assertion, "Subject");
	validateAudienceRestrictions(assertion, expectedAudiences);
	const bearerNotOnOrAfter = validateBearerConfirmation(
		subject,
		expectedRecipients,
		options.clockSkew,
	);
	validateResponseDestination(response, expectedRecipients);

	const [nameID] = assertionChildren(subject, "NameID");
	return {
		// The DOM decodes character references in the ID just as signature verification does.
		assertionId: assertion.getAttribute("ID") || null,
		bearerNotOnOrAfter,
		nameIDFormat: nameID?.getAttribute("Format") || undefined,
	};
}
