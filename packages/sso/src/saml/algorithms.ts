import { APIError } from "better-auth/api";
import { findNode, xmlParser } from "./parser";

export const SignatureAlgorithm = {
	RSA_SHA1: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
	RSA_SHA256: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
	RSA_SHA384: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384",
	RSA_SHA512: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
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

function collectNodes(
	obj: unknown,
	nodeName: string,
): Record<string, unknown>[] {
	const results: Record<string, unknown>[] = [];
	if (!obj || typeof obj !== "object") return results;

	const record = obj as Record<string, unknown>;
	if (nodeName in record) {
		const match = record[nodeName];
		if (Array.isArray(match)) {
			for (const item of match) {
				if (item && typeof item === "object" && !Array.isArray(item)) {
					results.push(item as Record<string, unknown>);
				}
			}
		} else if (match && typeof match === "object") {
			results.push(match as Record<string, unknown>);
		}
	}

	for (const value of Object.values(record)) {
		if (Array.isArray(value)) {
			for (const item of value) {
				results.push(...collectNodes(item, nodeName));
			}
		} else if (typeof value === "object" && value !== null) {
			results.push(...collectNodes(value, nodeName));
		}
	}

	return results;
}

function getEncryptionMethodAlgorithms(
	node: Record<string, unknown>,
): string[] {
	const encMethod = node.EncryptionMethod;
	if (!encMethod) return [];
	const methods = Array.isArray(encMethod) ? encMethod : [encMethod];
	const algorithms: string[] = [];
	for (const method of methods) {
		if (method && typeof method === "object" && !Array.isArray(method)) {
			const alg = (method as Record<string, unknown>)["@_Algorithm"];
			if (typeof alg === "string" && alg.length > 0) {
				algorithms.push(alg);
			}
		}
	}
	return algorithms;
}

/**
 * Extracts all key-encryption (`EncryptedKey/EncryptionMethod/@Algorithm`) and
 * data-encryption (`EncryptedData/EncryptionMethod/@Algorithm`) algorithm URIs
 * from raw SAML XML so encryption policy can be enforced before decryption
 * touches the SP private key (XML Encryption 1.1 §5.4.1).
 */
function extractEncryptionAlgorithms(xml: string): {
	keyEncryption: string[];
	dataEncryption: string[];
} {
	try {
		const parsed = xmlParser.parse(xml);
		const encryptedAssertions = collectNodes(parsed, "EncryptedAssertion");
		const keyEncryption: string[] = [];
		const dataEncryption: string[] = [];

		for (const encryptedAssertion of encryptedAssertions) {
			for (const encryptedKey of collectNodes(
				encryptedAssertion,
				"EncryptedKey",
			)) {
				keyEncryption.push(...getEncryptionMethodAlgorithms(encryptedKey));
			}
			for (const encryptedData of collectNodes(
				encryptedAssertion,
				"EncryptedData",
			)) {
				dataEncryption.push(...getEncryptionMethodAlgorithms(encryptedData));
			}
		}

		return {
			keyEncryption,
			dataEncryption,
		};
	} catch {
		return {
			keyEncryption: [],
			dataEncryption: [],
		};
	}
}

function hasEncryptedAssertion(xml: string): boolean {
	try {
		const parsed = xmlParser.parse(xml);
		return findNode(parsed, "EncryptedAssertion") !== null;
	} catch {
		return false;
	}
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
		if (!allowedSignatureAlgorithms.includes(algorithm)) {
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
	if (hasEncryptedAssertion(samlContent)) {
		const encAlgs = extractEncryptionAlgorithms(samlContent);
		validateEncryptionAlgorithms(encAlgs, options);
	}
}

export function validateSAMLAlgorithms(
	response: { sigAlg?: string | null; samlContent: string },
	options?: AlgorithmValidationOptions,
): void {
	validateSAMLSignatureAlgorithm(response.sigAlg, options);
	validateSAMLEncryptionAlgorithms(response.samlContent, options);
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
