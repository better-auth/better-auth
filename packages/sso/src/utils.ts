import { X509Certificate } from "node:crypto";
import { getHostname, parse } from "tldts";

const unsafeSAMLRedirectPathPrefix = /^\/(?:\/|\\|%2f|%5c)/i;

export const isSafeSAMLRedirectPath = (url: string): boolean =>
	url.startsWith("/") && !unsafeSAMLRedirectPathPrefix.test(url);

/**
 * Safely parses a value that might be a JSON string or already a parsed object.
 * This handles cases where ORMs like Drizzle might return already parsed objects
 * instead of JSON strings from TEXT/JSON columns.
 *
 * @param value - The value to parse (string, object, null, or undefined)
 * @returns The parsed object or null
 * @throws Error if string parsing fails
 */
export function safeJsonParse<T>(
	value: string | T | null | undefined,
): T | null {
	if (!value) return null;

	if (typeof value === "object") {
		return value as T;
	}

	if (typeof value === "string") {
		try {
			return JSON.parse(value) as T;
		} catch (error) {
			throw new Error(
				`Failed to parse JSON: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	}

	return null;
}

export function domainSuffixes(domain: string) {
	const domains = [domain];
	// A shared suffix cannot speak for the independently registered domains below it.
	const parsed = parse(domain, { allowPrivateDomains: true });
	if (parsed.isIp) return domains;
	/* cspell:ignore Icann */
	const boundary =
		parsed.isIcann || parsed.isPrivate ? parsed.publicSuffix : null;
	const end = boundary
		? domain.length - boundary.length - 1
		: domain.length - 1;
	let dot = domain.indexOf(".", Math.max(0, domain.length - 254));
	while (dot !== -1 && dot < end) {
		domains.push(domain.slice(dot + 1));
		dot = domain.indexOf(".", dot + 1);
	}
	return domains;
}

/**
 * Checks if a domain matches any domain in a comma-separated list.
 */
export const domainMatches = (searchDomain: string, domainList: string) => {
	const search = searchDomain.trim().toLowerCase();
	const domains = parseProviderDomains(domainList);
	if (!search || !domains) {
		return false;
	}
	return domains.some(
		(domain) => search === domain || search.endsWith(`.${domain}`),
	);
};

/**
 * Validates email domain against allowed domain(s).
 * Supports comma-separated domains for multi-domain SSO.
 */
export const validateEmailDomain = (email: string, domain: string) => {
	const emailDomain = email.split("@")[1]?.toLowerCase();
	if (!emailDomain || !domain) {
		return false;
	}
	return domainMatches(emailDomain, domain);
};

export function parseCertificate(certPem: string) {
	// SAML metadata X509Certificate elements contain raw base64 without PEM headers,
	// but users may also provide full PEM-formatted certificates. Normalize to PEM.
	const normalized = certPem.includes("-----BEGIN")
		? certPem
		: `-----BEGIN CERTIFICATE-----\n${certPem}\n-----END CERTIFICATE-----`;

	const cert = new X509Certificate(normalized);

	return {
		fingerprintSha256: cert.fingerprint256,
		notBefore: cert.validFrom,
		notAfter: cert.validTo,
		publicKeyAlgorithm:
			cert.publicKey.asymmetricKeyType?.toUpperCase() || "UNKNOWN",
	};
}

/**
 * samlify >= 2.11 parses private keys with Node's native crypto (OpenSSL 3),
 * which rejects PEM blocks carrying leading indentation that the previous
 * node-forge implementation tolerated. Trim each line so keys pasted with
 * surrounding whitespace (e.g. indented YAML/JSON config) still load.
 */
export function normalizePem(key: string): string;
export function normalizePem(key: string | undefined): string | undefined;
export function normalizePem(key: string | undefined): string | undefined {
	if (!key) return key;
	return `${key
		.split("\n")
		.map((line) => line.trim())
		.join("\n")
		.trim()}\n`;
}

function getHostnameFromDomain(domain: string): string | null {
	return getHostname(domain) || null;
}

/**
 * Normalize a provider `domain` value to the email domains it authorizes.
 *
 * TODO(next): replace the serialized provider.domain string with a canonical
 * domains array and reject URL/path-shaped values at register/update once main
 * and next provider schemas are reconciled.
 */
export function parseProviderDomains(domain: string): string[] | null {
	const entries = domain
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (entries.length === 0) {
		return null;
	}
	const domains = new Set<string>();
	for (const entry of entries) {
		const parsedDomain = getHostnameFromDomain(entry)?.toLowerCase();
		if (!parsedDomain) {
			return null;
		}
		domains.add(parsedDomain);
	}
	return [...domains];
}

export function maskClientId(clientId: string): string {
	if (clientId.length <= 4) {
		return "****";
	}
	return `****${clientId.slice(-4)}`;
}
