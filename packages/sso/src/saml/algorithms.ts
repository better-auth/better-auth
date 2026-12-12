import { isAPIError } from "@better-auth/core/utils/is-api-error";
import type { Element as XMLElement } from "@xmldom/xmldom";
import { DOMParser } from "@xmldom/xmldom";
import { APIError } from "better-auth/api";

export const SignatureAlgorithm = {
	RSA_SHA1: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
	RSA_SHA256: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
	RSA_SHA384: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384",
	RSA_SHA512: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
	RSA_SHA256_MGF1: "http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1",
	ECDSA_SHA256: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256",
	ECDSA_SHA384: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384",
	ECDSA_SHA512: "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512",
} as const;

export const DigestAlgorithm = {
	SHA1: "http://www.w3.org/2000/09/xmldsig#sha1",
	SHA256: "http://www.w3.org/2001/04/xmlenc#sha256",
	SHA384: "http://www.w3.org/2001/04/xmldsig-more#sha384",
	SHA512: "http://www.w3.org/2001/04/xmlenc#sha512",
} as const;

export const KeyEncryptionAlgorithm = {
	RSA_1_5: "http://www.w3.org/2001/04/xmlenc#rsa-1_5",
	RSA_OAEP: "http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p",
	RSA_OAEP_SHA256: "http://www.w3.org/2009/xmlenc11#rsa-oaep",
} as const;

export const DataEncryptionAlgorithm = {
	TRIPLEDES_CBC: "http://www.w3.org/2001/04/xmlenc#tripledes-cbc",
	AES_128_CBC: "http://www.w3.org/2001/04/xmlenc#aes128-cbc",
	AES_192_CBC: "http://www.w3.org/2001/04/xmlenc#aes192-cbc",
	AES_256_CBC: "http://www.w3.org/2001/04/xmlenc#aes256-cbc",
	AES_128_GCM: "http://www.w3.org/2009/xmlenc11#aes128-gcm",
	AES_192_GCM: "http://www.w3.org/2009/xmlenc11#aes192-gcm",
	AES_256_GCM: "http://www.w3.org/2009/xmlenc11#aes256-gcm",
} as const;

const DEPRECATED_SIGNATURE_ALGORITHMS: readonly string[] = [
	SignatureAlgorithm.RSA_SHA1,
];

const DEPRECATED_KEY_ENCRYPTION_ALGORITHMS: readonly string[] = [
	KeyEncryptionAlgorithm.RSA_1_5,
];

const DEPRECATED_DATA_ENCRYPTION_ALGORITHMS: readonly string[] = [
	DataEncryptionAlgorithm.TRIPLEDES_CBC,
];

const DEPRECATED_DIGEST_ALGORITHMS: readonly string[] = [DigestAlgorithm.SHA1];

const SECURE_SIGNATURE_ALGORITHMS: readonly string[] = [
	SignatureAlgorithm.RSA_SHA256,
	SignatureAlgorithm.RSA_SHA384,
	SignatureAlgorithm.RSA_SHA512,
	SignatureAlgorithm.RSA_SHA256_MGF1,
	SignatureAlgorithm.ECDSA_SHA256,
	SignatureAlgorithm.ECDSA_SHA384,
	SignatureAlgorithm.ECDSA_SHA512,
];

const SECURE_DIGEST_ALGORITHMS: readonly string[] = [
	DigestAlgorithm.SHA256,
	DigestAlgorithm.SHA384,
	DigestAlgorithm.SHA512,
];

const SHORT_FORM_SIGNATURE_TO_URI: Record<string, string> = {
	sha1: SignatureAlgorithm.RSA_SHA1,
	sha256: SignatureAlgorithm.RSA_SHA256,
	sha384: SignatureAlgorithm.RSA_SHA384,
	sha512: SignatureAlgorithm.RSA_SHA512,
	"rsa-sha1": SignatureAlgorithm.RSA_SHA1,
	"rsa-sha256": SignatureAlgorithm.RSA_SHA256,
	"rsa-sha384": SignatureAlgorithm.RSA_SHA384,
	"rsa-sha512": SignatureAlgorithm.RSA_SHA512,
	"sha256-rsa-mgf1": SignatureAlgorithm.RSA_SHA256_MGF1,
	"rsa-sha256-mgf1": SignatureAlgorithm.RSA_SHA256_MGF1,
	"ecdsa-sha256": SignatureAlgorithm.ECDSA_SHA256,
	"ecdsa-sha384": SignatureAlgorithm.ECDSA_SHA384,
	"ecdsa-sha512": SignatureAlgorithm.ECDSA_SHA512,
};

const SHORT_FORM_DIGEST_TO_URI: Record<string, string> = {
	sha1: DigestAlgorithm.SHA1,
	sha256: DigestAlgorithm.SHA256,
	sha384: DigestAlgorithm.SHA384,
	sha512: DigestAlgorithm.SHA512,
};

function normalizeSignatureAlgorithm(alg: string): string {
	return SHORT_FORM_SIGNATURE_TO_URI[alg.toLowerCase()] ?? alg;
}

function normalizeDigestAlgorithm(alg: string): string {
	return SHORT_FORM_DIGEST_TO_URI[alg.toLowerCase()] ?? alg;
}

export type DeprecatedAlgorithmBehavior = "reject" | "warn" | "allow";

export interface AlgorithmValidationOptions {
	onDeprecated?: DeprecatedAlgorithmBehavior;
	allowedSignatureAlgorithms?: string[];
	allowedDigestAlgorithms?: string[];
	allowedKeyEncryptionAlgorithms?: string[];
	allowedDataEncryptionAlgorithms?: string[];
}

const SAML_ASSERTION_NAMESPACE = "urn:oasis:names:tc:SAML:2.0:assertion";
const XML_ENCRYPTION_NAMESPACE = "http://www.w3.org/2001/04/xmlenc#";

function invalidEncryptedAssertion(message: string): APIError {
	return new APIError("BAD_REQUEST", {
		message,
		code: "SAML_INVALID_ENCRYPTED_ASSERTION",
	});
}

function getRequiredEncryptionMethodAlgorithm(
	element: XMLElement,
	elementKind: "EncryptedData" | "EncryptedKey",
): string {
	const methods = directChildElements(element, "EncryptionMethod");
	if (methods.length !== 1) {
		throw invalidEncryptedAssertion(
			`SAML ${elementKind} must declare exactly one EncryptionMethod element`,
		);
	}
	const method = methods[0]!;
	if (method.namespaceURI !== XML_ENCRYPTION_NAMESPACE) {
		throw invalidEncryptedAssertion(
			`SAML ${elementKind} EncryptionMethod must use the XML Encryption namespace`,
		);
	}
	const algorithm = method.getAttribute("Algorithm");
	if (!algorithm || algorithm.trim() !== algorithm) {
		throw invalidEncryptedAssertion(
			`SAML ${elementKind} EncryptionMethod is missing a valid Algorithm attribute`,
		);
	}
	return algorithm;
}

/**
 * Extracts all key-encryption (`EncryptedKey/EncryptionMethod/@Algorithm`) and
 * data-encryption (`EncryptedData/EncryptionMethod/@Algorithm`) algorithm URIs
 * from raw SAML XML so encryption policy can be enforced before decryption
 * touches the SP private key (XML Encryption 1.1 §3.2, §5.4.1).
 *
 * Selects `EncryptedAssertion`, `EncryptedData`, `EncryptedKey`, and
 * `EncryptionMethod` by local name first to match the decryptor, then enforces
 * XML Encryption and SAML namespaces and single-method structure fail-closed.
 */
function extractEncryptionAlgorithms(xml: string): {
	keyEncryption: string[];
	dataEncryption: string[];
} | null {
	let doc: ReturnType<DOMParser["parseFromString"]>;
	try {
		doc = new DOMParser({
			onError: (level, message) => {
				if (level !== "warning") {
					throw new Error(message);
				}
			},
		}).parseFromString(xml, "text/xml");
	} catch {
		throw new APIError("BAD_REQUEST", {
			message: "Failed to parse SAML response XML",
			code: "SAML_INVALID_XML",
		});
	}
	if (!doc.documentElement) {
		throw new APIError("BAD_REQUEST", {
			message: "Failed to parse SAML response XML",
			code: "SAML_INVALID_XML",
		});
	}

	const encryptedAssertions = Array.from(doc.getElementsByTagName("*")).filter(
		(el) => el.localName === "EncryptedAssertion",
	);
	if (encryptedAssertions.length === 0) {
		return null;
	}

	const keyEncryption: string[] = [];
	const dataEncryption: string[] = [];

	for (const encryptedAssertion of encryptedAssertions) {
		if (encryptedAssertion.namespaceURI !== SAML_ASSERTION_NAMESPACE) {
			throw invalidEncryptedAssertion(
				"SAML EncryptedAssertion must use the SAML 2.0 assertion namespace",
			);
		}

		const descendants = Array.from(
			encryptedAssertion.getElementsByTagName("*"),
		);
		const encryptedDataNodes = descendants.filter(
			(el) => el.localName === "EncryptedData",
		);
		const encryptedKeyNodes = descendants.filter(
			(el) => el.localName === "EncryptedKey",
		);

		if (encryptedDataNodes.length === 0) {
			throw invalidEncryptedAssertion(
				"SAML EncryptedAssertion must contain an EncryptedData element",
			);
		}

		for (const encryptedData of encryptedDataNodes) {
			if (encryptedData.namespaceURI !== XML_ENCRYPTION_NAMESPACE) {
				throw invalidEncryptedAssertion(
					"SAML EncryptedData must use the XML Encryption namespace",
				);
			}
			dataEncryption.push(
				getRequiredEncryptionMethodAlgorithm(encryptedData, "EncryptedData"),
			);
		}

		for (const encryptedKey of encryptedKeyNodes) {
			if (encryptedKey.namespaceURI !== XML_ENCRYPTION_NAMESPACE) {
				throw invalidEncryptedAssertion(
					"SAML EncryptedKey must use the XML Encryption namespace",
				);
			}
			keyEncryption.push(
				getRequiredEncryptionMethodAlgorithm(encryptedKey, "EncryptedKey"),
			);
		}

		const allowedMethodParents = new Set<XMLElement>([
			...encryptedDataNodes,
			...encryptedKeyNodes,
		]);
		for (const element of descendants) {
			if (
				element.localName === "EncryptionMethod" &&
				(element.namespaceURI !== XML_ENCRYPTION_NAMESPACE ||
					!allowedMethodParents.has(element.parentNode as XMLElement))
			) {
				throw invalidEncryptedAssertion(
					"SAML EncryptedAssertion contains an unexpected EncryptionMethod element",
				);
			}
		}
	}

	return { keyEncryption, dataEncryption };
}

function handleDeprecatedAlgorithm(
	message: string,
	behavior: DeprecatedAlgorithmBehavior,
	errorCode: string,
): void {
	switch (behavior) {
		case "reject":
			throw new APIError("BAD_REQUEST", {
				message,
				code: errorCode,
			});
		case "warn":
			console.warn(`[SAML Security Warning] ${message}`);
			break;
		case "allow":
			break;
	}
}

export function validateSAMLSignatureAlgorithm(
	algorithm: string | null | undefined,
	options: AlgorithmValidationOptions = {},
): void {
	if (!algorithm) {
		return;
	}

	const { onDeprecated = "warn", allowedSignatureAlgorithms } = options;

	if (allowedSignatureAlgorithms) {
		const normalizedAllowList = allowedSignatureAlgorithms.map(
			normalizeSignatureAlgorithm,
		);
		if (!normalizedAllowList.includes(algorithm)) {
			throw new APIError("BAD_REQUEST", {
				message: `SAML signature algorithm not in allow-list: ${algorithm}`,
				code: "SAML_ALGORITHM_NOT_ALLOWED",
			});
		}
		return;
	}

	if (DEPRECATED_SIGNATURE_ALGORITHMS.includes(algorithm)) {
		handleDeprecatedAlgorithm(
			`SAML response uses deprecated signature algorithm: ${algorithm}. Please configure your IdP to use SHA-256 or stronger.`,
			onDeprecated,
			"SAML_DEPRECATED_ALGORITHM",
		);
		return;
	}

	if (!SECURE_SIGNATURE_ALGORITHMS.includes(algorithm)) {
		throw new APIError("BAD_REQUEST", {
			message: `SAML signature algorithm not recognized: ${algorithm}`,
			code: "SAML_UNKNOWN_ALGORITHM",
		});
	}
}

function validateSAMLDigestAlgorithm(
	algorithm: string | null | undefined,
	options: AlgorithmValidationOptions = {},
): void {
	if (!algorithm) {
		return;
	}

	const { onDeprecated = "warn", allowedDigestAlgorithms } = options;

	if (allowedDigestAlgorithms) {
		const normalizedAllowList = allowedDigestAlgorithms.map(
			normalizeDigestAlgorithm,
		);
		if (!normalizedAllowList.includes(algorithm)) {
			throw new APIError("BAD_REQUEST", {
				message: `SAML digest algorithm not in allow-list: ${algorithm}`,
				code: "SAML_ALGORITHM_NOT_ALLOWED",
			});
		}
		return;
	}

	if (DEPRECATED_DIGEST_ALGORITHMS.includes(algorithm)) {
		handleDeprecatedAlgorithm(
			`SAML response uses deprecated digest algorithm: ${algorithm}. Please configure your IdP to use SHA-256 or stronger.`,
			onDeprecated,
			"SAML_DEPRECATED_ALGORITHM",
		);
		return;
	}

	if (!SECURE_DIGEST_ALGORITHMS.includes(algorithm)) {
		throw new APIError("BAD_REQUEST", {
			message: `SAML digest algorithm not recognized: ${algorithm}`,
			code: "SAML_UNKNOWN_ALGORITHM",
		});
	}
}

function directChildElements(
	parent: XMLElement,
	localName: string,
): XMLElement[] {
	return Array.from(parent.childNodes).filter(
		(node): node is XMLElement =>
			node.nodeType === 1 && node.localName === localName,
	);
}

/**
 * Extracts XML-DSig signature (`SignedInfo/SignatureMethod/@Algorithm`) and
 * digest (`SignedInfo/Reference/DigestMethod/@Algorithm`) algorithm URIs from
 * the `Signature` elements that are direct children of the SAML `Response` and
 * its direct-child `Assertion` (XML-DSig §4.1, SAML Core §5.4).
 */
function extractXmlSignatureAlgorithms(samlContent: string): {
	signatureAlgorithms: string[];
	digestAlgorithms: string[];
} {
	const signatureAlgorithms: string[] = [];
	const digestAlgorithms: string[] = [];

	const doc = new DOMParser({
		onError: (level, message) => {
			if (level !== "warning") {
				throw new Error(message);
			}
		},
	}).parseFromString(samlContent, "text/xml");

	const response = doc.documentElement;
	if (!response || response.localName !== "Response") {
		return { signatureAlgorithms, digestAlgorithms };
	}

	const signatureElements: XMLElement[] = [
		...directChildElements(response, "Signature"),
	];
	for (const assertion of directChildElements(response, "Assertion")) {
		signatureElements.push(...directChildElements(assertion, "Signature"));
	}

	for (const signature of signatureElements) {
		for (const signedInfo of directChildElements(signature, "SignedInfo")) {
			for (const signatureMethod of directChildElements(
				signedInfo,
				"SignatureMethod",
			)) {
				const algorithm = signatureMethod.getAttribute("Algorithm")?.trim();
				if (algorithm) {
					signatureAlgorithms.push(algorithm);
				}
			}
			for (const reference of directChildElements(signedInfo, "Reference")) {
				for (const digestMethod of directChildElements(
					reference,
					"DigestMethod",
				)) {
					const algorithm = digestMethod.getAttribute("Algorithm")?.trim();
					if (algorithm) {
						digestAlgorithms.push(algorithm);
					}
				}
			}
		}
	}

	return { signatureAlgorithms, digestAlgorithms };
}

/**
 * Validates every `SignedInfo/SignatureMethod/@Algorithm` and
 * `Reference/DigestMethod/@Algorithm` on the `Signature` elements covering the
 * verified SAML `Response` and its direct-child `Assertion`.
 */
export function validateSAMLXmlSignatureAlgorithms(
	samlContent: string,
	options?: AlgorithmValidationOptions,
): void {
	let algorithms: {
		signatureAlgorithms: string[];
		digestAlgorithms: string[];
	};
	try {
		algorithms = extractXmlSignatureAlgorithms(samlContent);
	} catch {
		throw new APIError("BAD_REQUEST", {
			message: "Failed to parse SAML response XML",
			code: "SAML_INVALID_XML",
		});
	}

	for (const signatureAlgorithm of algorithms.signatureAlgorithms) {
		validateSAMLSignatureAlgorithm(signatureAlgorithm, options);
	}
	for (const digestAlgorithm of algorithms.digestAlgorithms) {
		validateSAMLDigestAlgorithm(digestAlgorithm, options);
	}
}

function validateEncryptionAlgorithms(
	algorithms: { keyEncryption: string[]; dataEncryption: string[] },
	options: AlgorithmValidationOptions = {},
): void {
	const {
		onDeprecated = "warn",
		allowedKeyEncryptionAlgorithms,
		allowedDataEncryptionAlgorithms,
	} = options;

	for (const keyEncryption of algorithms.keyEncryption) {
		if (allowedKeyEncryptionAlgorithms) {
			if (!allowedKeyEncryptionAlgorithms.includes(keyEncryption)) {
				throw new APIError("BAD_REQUEST", {
					message: `SAML key encryption algorithm not in allow-list: ${keyEncryption}`,
					code: "SAML_ALGORITHM_NOT_ALLOWED",
				});
			}
		} else if (DEPRECATED_KEY_ENCRYPTION_ALGORITHMS.includes(keyEncryption)) {
			handleDeprecatedAlgorithm(
				`SAML response uses deprecated key encryption algorithm: ${keyEncryption}. Please configure your IdP to use RSA-OAEP.`,
				onDeprecated,
				"SAML_DEPRECATED_ALGORITHM",
			);
		}
	}

	for (const dataEncryption of algorithms.dataEncryption) {
		if (allowedDataEncryptionAlgorithms) {
			if (!allowedDataEncryptionAlgorithms.includes(dataEncryption)) {
				throw new APIError("BAD_REQUEST", {
					message: `SAML data encryption algorithm not in allow-list: ${dataEncryption}`,
					code: "SAML_ALGORITHM_NOT_ALLOWED",
				});
			}
		} else if (DEPRECATED_DATA_ENCRYPTION_ALGORITHMS.includes(dataEncryption)) {
			handleDeprecatedAlgorithm(
				`SAML response uses deprecated data encryption algorithm: ${dataEncryption}. Please configure your IdP to use AES-GCM.`,
				onDeprecated,
				"SAML_DEPRECATED_ALGORITHM",
			);
		}
	}
}

/**
 * Validates key- and data-encryption algorithms declared on `<EncryptedAssertion>`
 * elements in the raw decoded SAML XML. Run before `parseLoginResponse` so
 * deprecated algorithms are rejected before the SP decryption key is used.
 */
export function validateSAMLEncryptionAlgorithms(
	samlContent: string,
	options?: AlgorithmValidationOptions,
): void {
	const encAlgs = extractEncryptionAlgorithms(samlContent);
	if (encAlgs) {
		validateEncryptionAlgorithms(encAlgs, options);
	}
}

/**
 * Validates signature and encryption algorithms together. Used by tests.
 *
 * @internal
 */
export function validateSAMLAlgorithms(
	response: { sigAlg?: string | null; samlContent: string },
	options?: AlgorithmValidationOptions,
): void {
	validateSAMLSignatureAlgorithm(response.sigAlg, options);
	try {
		validateSAMLEncryptionAlgorithms(response.samlContent, options);
		validateSAMLXmlSignatureAlgorithms(response.samlContent, options);
	} catch (error) {
		if (!isAPIError(error) || error.body?.code !== "SAML_INVALID_XML") {
			throw error;
		}
	}
}

export interface ConfigAlgorithmValidationOptions {
	onDeprecated?: DeprecatedAlgorithmBehavior;
	allowedSignatureAlgorithms?: string[];
	allowedDigestAlgorithms?: string[];
}

export function validateConfigAlgorithms(
	config: {
		signatureAlgorithm?: string | undefined;
		digestAlgorithm?: string | undefined;
	},
	options: ConfigAlgorithmValidationOptions = {},
): void {
	const {
		onDeprecated = "warn",
		allowedSignatureAlgorithms,
		allowedDigestAlgorithms,
	} = options;

	if (config.signatureAlgorithm) {
		const normalized = normalizeSignatureAlgorithm(config.signatureAlgorithm);
		if (allowedSignatureAlgorithms) {
			const normalizedAllowList = allowedSignatureAlgorithms.map(
				normalizeSignatureAlgorithm,
			);
			if (!normalizedAllowList.includes(normalized)) {
				throw new APIError("BAD_REQUEST", {
					message: `SAML signature algorithm not in allow-list: ${config.signatureAlgorithm}`,
					code: "SAML_ALGORITHM_NOT_ALLOWED",
				});
			}
		} else if (DEPRECATED_SIGNATURE_ALGORITHMS.includes(normalized)) {
			handleDeprecatedAlgorithm(
				`SAML config uses deprecated signature algorithm: ${config.signatureAlgorithm}. Consider using SHA-256 or stronger.`,
				onDeprecated,
				"SAML_DEPRECATED_CONFIG_ALGORITHM",
			);
		} else if (!SECURE_SIGNATURE_ALGORITHMS.includes(normalized)) {
			throw new APIError("BAD_REQUEST", {
				message: `SAML signature algorithm not recognized: ${config.signatureAlgorithm}`,
				code: "SAML_UNKNOWN_ALGORITHM",
			});
		}
	}

	if (config.digestAlgorithm) {
		const normalized = normalizeDigestAlgorithm(config.digestAlgorithm);
		if (allowedDigestAlgorithms) {
			const normalizedAllowList = allowedDigestAlgorithms.map(
				normalizeDigestAlgorithm,
			);
			if (!normalizedAllowList.includes(normalized)) {
				throw new APIError("BAD_REQUEST", {
					message: `SAML digest algorithm not in allow-list: ${config.digestAlgorithm}`,
					code: "SAML_ALGORITHM_NOT_ALLOWED",
				});
			}
		} else if (DEPRECATED_DIGEST_ALGORITHMS.includes(normalized)) {
			handleDeprecatedAlgorithm(
				`SAML config uses deprecated digest algorithm: ${config.digestAlgorithm}. Consider using SHA-256 or stronger.`,
				onDeprecated,
				"SAML_DEPRECATED_CONFIG_ALGORITHM",
			);
		} else if (!SECURE_DIGEST_ALGORITHMS.includes(normalized)) {
			throw new APIError("BAD_REQUEST", {
				message: `SAML digest algorithm not recognized: ${config.digestAlgorithm}`,
				code: "SAML_UNKNOWN_ALGORITHM",
			});
		}
	}
}
