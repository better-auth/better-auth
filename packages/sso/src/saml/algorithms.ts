import { APIError } from "better-auth/api";
import type { AlgorithmValidationOptions } from "./algorithm-config";
import {
	DEPRECATED_DATA_ENCRYPTION_ALGORITHMS,
	DEPRECATED_KEY_ENCRYPTION_ALGORITHMS,
	DEPRECATED_SIGNATURE_ALGORITHMS,
	handleDeprecatedAlgorithm,
	SECURE_SIGNATURE_ALGORITHMS,
} from "./algorithm-config";
import { findNode, xmlParser } from "./parser";

export {
	type AlgorithmValidationOptions,
	type ConfigAlgorithmValidationOptions,
	DataEncryptionAlgorithm,
	type DeprecatedAlgorithmBehavior,
	DigestAlgorithm,
	KeyEncryptionAlgorithm,
	SignatureAlgorithm,
	validateConfigAlgorithms,
} from "./algorithm-config";

function extractEncryptionAlgorithms(xml: string): {
	keyEncryption: string | null;
	dataEncryption: string | null;
} {
	try {
		const parsed = xmlParser.parse(xml);

		const encryptedKey = findNode(parsed, "EncryptedKey") as Record<
			string,
			unknown
		> | null;
		const keyEncMethod = encryptedKey?.EncryptionMethod as Record<
			string,
			unknown
		> | null;
		const keyAlg = keyEncMethod?.["@_Algorithm"] as string | undefined;

		const encryptedData = findNode(parsed, "EncryptedData") as Record<
			string,
			unknown
		> | null;
		const dataEncMethod = encryptedData?.EncryptionMethod as Record<
			string,
			unknown
		> | null;
		const dataAlg = dataEncMethod?.["@_Algorithm"] as string | undefined;

		return {
			keyEncryption: keyAlg || null,
			dataEncryption: dataAlg || null,
		};
	} catch {
		return {
			keyEncryption: null,
			dataEncryption: null,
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

function validateSignatureAlgorithm(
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
	algorithms: { keyEncryption: string | null; dataEncryption: string | null },
	options: AlgorithmValidationOptions = {},
): void {
	const {
		onDeprecated = "warn",
		allowedKeyEncryptionAlgorithms,
		allowedDataEncryptionAlgorithms,
	} = options;

	const { keyEncryption, dataEncryption } = algorithms;

	if (keyEncryption) {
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

	if (dataEncryption) {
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

export function validateSAMLAlgorithms(
	response: { sigAlg?: string | null; samlContent: string },
	options?: AlgorithmValidationOptions,
): void {
	validateSignatureAlgorithm(response.sigAlg, options);

	if (hasEncryptedAssertion(response.samlContent)) {
		const encAlgs = extractEncryptionAlgorithms(response.samlContent);
		validateEncryptionAlgorithms(encAlgs, options);
	}
}
