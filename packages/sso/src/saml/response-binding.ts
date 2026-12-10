import type { Element as XMLElement } from "@xmldom/xmldom";
import { DOMParser } from "@xmldom/xmldom";
import { APIError } from "better-auth/api";
import {
	SAML_EMAIL_NAME_ID_FORMAT,
	SAML_FALLBACK_EMAIL_ATTRIBUTES,
} from "../constants";
import type { SAMLAssertionExtract } from "../types";
import { countAllNodes, xmlParser } from "./parser";

const SAML_HTTP_POST_BINDING = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST";

const SAML_BEARER_CONFIRMATION_METHOD = "urn:oasis:names:tc:SAML:2.0:cm:bearer";
const SAML_METADATA_NAMESPACE = "urn:oasis:names:tc:SAML:2.0:metadata";
const SAML_PROTOCOL_NAMESPACE = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML_ASSERTION_NAMESPACE = "urn:oasis:names:tc:SAML:2.0:assertion";

export interface SAMLResponseBindingValidationOptions {
	expectedAudiences: Array<string | undefined>;
	expectedRecipients: Array<string | undefined>;
	/** Tolerance, in milliseconds, applied to bearer `NotOnOrAfter`. */
	clockSkew: number;
}

export interface SAMLResponseBinding {
	/**
	 * Latest bearer `SubjectConfirmationData/@NotOnOrAfter`, in epoch
	 * milliseconds, among the confirmations that matched this Service Provider
	 * and had not expired.
	 */
	bearerNotOnOrAfter: number;
	/**
	 * `InResponseTo` from the accepted bearer `SubjectConfirmationData`, when
	 * present on the verified assertion.
	 */
	bearerInResponseTo?: string;
}

function toStringSet(values: Array<string | undefined>): Set<string> {
	return new Set(values.filter((value): value is string => !!value));
}

function toFragmentArray(
	value: string | string[] | null | undefined,
): string[] {
	if (typeof value === "string") {
		return value ? [value] : [];
	}
	if (Array.isArray(value)) {
		return value.filter(
			(entry): entry is string => typeof entry === "string" && !!entry,
		);
	}
	return [];
}

function parseXMLFragment(xml: string): XMLElement | null {
	try {
		const doc = new DOMParser({
			onError: (_level, message) => {
				throw new Error(message);
			},
		}).parseFromString(xml, "text/xml");
		return doc.documentElement;
	} catch {
		return null;
	}
}

function directChildElements(
	element: XMLElement,
	localName: string,
): XMLElement[] {
	return Array.from(element.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 && node.localName === localName,
	);
}

function elementTextValue(element: XMLElement): string {
	return Array.from(element.childNodes)
		.filter((child) => child.nodeType === 3 || child.nodeType === 4)
		.map((child) => child.nodeValue ?? "")
		.join("");
}

export interface SAMLServiceProviderMetadata {
	entityID: string;
	nameIDFormats: string[];
	postAssertionConsumerServiceUrls: string[];
	wantAssertionsSigned: boolean;
}

function directMetadataChildren(
	element: XMLElement,
	localName: string,
): XMLElement[] {
	return Array.from(element.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 &&
			node.localName === localName &&
			node.namespaceURI === SAML_METADATA_NAMESPACE,
	);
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
	const document = new DOMParser({
		onError: (_level, message) => {
			throw new Error(message);
		},
	}).parseFromString(metadata, "text/xml");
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

	const serviceProviderDescriptors = directMetadataChildren(
		entityDescriptor,
		"SPSSODescriptor",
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

		for (const nameIDFormat of directMetadataChildren(
			descriptor,
			"NameIDFormat",
		)) {
			const value = nameIDFormat.textContent?.trim();
			if (value) {
				nameIDFormats.push(value);
			}
		}

		for (const service of directMetadataChildren(
			descriptor,
			"AssertionConsumerService",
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

function getAudienceRestrictionGroups(
	extract: SAMLAssertionExtract,
): string[][] {
	const fragments = toFragmentArray(extract.audienceRestriction);
	return fragments.map((fragment) => {
		const root = parseXMLFragment(fragment);
		if (!root) {
			return [];
		}
		return directChildElements(root, "Audience")
			.map((node) => elementTextValue(node).trim())
			.filter(Boolean);
	});
}

function validateAudienceRestrictions(
	extract: SAMLAssertionExtract,
	expectedAudiences: Set<string>,
): void {
	const audienceGroups = getAudienceRestrictionGroups(extract);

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

/**
 * Reads `Subject/NameID/@Format` from the verified assertion whose `ID`
 * matches `expectedAssertionId`. samlify 2.15's login-response extractor
 * returns only the `NameID` text value, so this reads the attribute through
 * the DOM with namespace and assertion-ID checks bound to the verified extract.
 */
export function getSAMLNameIDFormat(
	samlContent: string,
	expectedAssertionId: string,
): string | undefined {
	const response = parseXMLFragment(samlContent);
	if (
		!response ||
		response.localName !== "Response" ||
		response.namespaceURI !== SAML_PROTOCOL_NAMESPACE
	) {
		return undefined;
	}
	const assertions = Array.from(response.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 &&
			node.localName === "Assertion" &&
			node.namespaceURI === SAML_ASSERTION_NAMESPACE,
	);
	if (assertions.length !== 1) {
		return undefined;
	}
	const assertion = assertions[0]!;
	if (assertion.getAttribute("ID")?.trim() !== expectedAssertionId) {
		return undefined;
	}
	const subjects = Array.from(assertion.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 &&
			node.localName === "Subject" &&
			node.namespaceURI === SAML_ASSERTION_NAMESPACE,
	);
	if (subjects.length !== 1) {
		return undefined;
	}
	const nameIDs = Array.from(subjects[0]!.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 &&
			node.localName === "NameID" &&
			node.namespaceURI === SAML_ASSERTION_NAMESPACE,
	);
	if (nameIDs.length !== 1) {
		return undefined;
	}
	const format = nameIDs[0]!.getAttribute("Format")?.trim();
	return format || undefined;
}

function getBearerSubjectConfirmationData(
	extract: SAMLAssertionExtract,
): XMLElement[] {
	const fragments = toFragmentArray(extract.subjectConfirmations);
	const confirmationData: XMLElement[] = [];

	for (const fragment of fragments) {
		const confirmation = parseXMLFragment(fragment);
		if (
			!confirmation ||
			confirmation.getAttribute("Method") !== SAML_BEARER_CONFIRMATION_METHOD
		) {
			continue;
		}
		const data = directChildElements(
			confirmation,
			"SubjectConfirmationData",
		)[0];
		if (data) {
			confirmationData.push(data);
		}
	}

	return confirmationData;
}

/**
 * A bearer confirmation is satisfied only when one `SubjectConfirmationData`
 * carries both a matching `Recipient` and an unexpired `NotOnOrAfter`
 * (SAML Profiles §4.1.4.2, §4.1.4.3). Returns the latest such `NotOnOrAfter`,
 * which bounds how long the assertion can be delivered, and any `InResponseTo`
 * carried on the accepted confirmation(s).
 */
function validateBearerConfirmation(
	extract: SAMLAssertionExtract,
	expectedRecipients: Set<string>,
	clockSkew: number,
): { bearerNotOnOrAfter: number; bearerInResponseTo?: string } {
	const confirmationData = getBearerSubjectConfirmationData(extract);

	if (!confirmationData.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML assertion is missing bearer SubjectConfirmationData",
			code: "SAML_BEARER_CONFIRMATION_MISSING",
		});
	}

	const recipients = confirmationData
		.map((data) => data.getAttribute("Recipient"))
		.filter(
			(recipient): recipient is string =>
				typeof recipient === "string" && recipient.length > 0,
		);

	if (!recipients.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData is missing a Recipient",
			code: "SAML_RECIPIENT_MISSING",
		});
	}

	const matchingConfirmations = confirmationData.filter((data) => {
		const recipient = data.getAttribute("Recipient");
		return typeof recipient === "string" && expectedRecipients.has(recipient);
	});

	if (!matchingConfirmations.length) {
		throw new APIError("BAD_REQUEST", {
			message:
				"SAML bearer SubjectConfirmationData Recipient does not match this Service Provider",
			code: "SAML_RECIPIENT_MISMATCH",
		});
	}

	const withNotOnOrAfter = matchingConfirmations
		.map((element) => ({
			element,
			notOnOrAfter: element.getAttribute("NotOnOrAfter"),
		}))
		.filter(
			(
				entry,
			): entry is {
				element: XMLElement;
				notOnOrAfter: string;
			} => typeof entry.notOnOrAfter === "string" && !!entry.notOnOrAfter,
		);
	if (!withNotOnOrAfter.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData is missing NotOnOrAfter",
			code: "SAML_BEARER_NOT_ON_OR_AFTER_MISSING",
		});
	}

	const validConfirmations = withNotOnOrAfter
		.map(({ element, notOnOrAfter }) => ({
			element,
			deadline: new Date(notOnOrAfter).getTime(),
		}))
		.filter(({ deadline }) => !Number.isNaN(deadline));
	if (!validConfirmations.length) {
		throw new APIError("BAD_REQUEST", {
			message:
				"SAML bearer SubjectConfirmationData has an invalid NotOnOrAfter",
			code: "SAML_BEARER_NOT_ON_OR_AFTER_INVALID",
		});
	}

	const now = Date.now();
	const acceptedConfirmations = validConfirmations.filter(
		({ deadline }) => now < deadline + clockSkew,
	);
	if (!acceptedConfirmations.length) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData has expired",
			code: "SAML_BEARER_CONFIRMATION_EXPIRED",
		});
	}

	const bearerNotOnOrAfter = Math.max(
		...acceptedConfirmations.map(({ deadline }) => deadline),
	);

	const inResponseToValues = new Set(
		acceptedConfirmations
			.map(({ element }) => element.getAttribute("InResponseTo"))
			.filter((value): value is string => typeof value === "string" && !!value),
	);
	if (inResponseToValues.size > 1) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML bearer SubjectConfirmationData InResponseTo mismatch",
			code: "SAML_IN_RESPONSE_TO_MISMATCH",
		});
	}
	const bearerInResponseTo = inResponseToValues.values().next().value;

	return { bearerNotOnOrAfter, bearerInResponseTo };
}

function validateResponseDestination(
	extract: SAMLAssertionExtract,
	expectedRecipients: Set<string>,
): void {
	const destination = extract.response?.destination;
	if (typeof destination !== "string" || !destination) {
		return;
	}

	if (!expectedRecipients.has(destination)) {
		throw new APIError("BAD_REQUEST", {
			message: "SAML response Destination does not match this Service Provider",
			code: "SAML_DESTINATION_MISMATCH",
		});
	}
}

export function validateSAMLResponseBinding(
	extract: SAMLAssertionExtract,
	options: SAMLResponseBindingValidationOptions,
): SAMLResponseBinding {
	const expectedAudiences = toStringSet(options.expectedAudiences);
	const expectedRecipients = toStringSet(options.expectedRecipients);

	validateAudienceRestrictions(extract, expectedAudiences);
	const { bearerNotOnOrAfter, bearerInResponseTo } = validateBearerConfirmation(
		extract,
		expectedRecipients,
		options.clockSkew,
	);
	validateResponseDestination(extract, expectedRecipients);
	return { bearerNotOnOrAfter, bearerInResponseTo };
}
