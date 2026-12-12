import type { CookieOptions } from "better-call";
import { serializeCookie } from "better-call";
import type { JWK } from "jose";
import { EmbeddedJWK, importJWK, jwtVerify } from "jose";
import { getDomain } from "tldts";

/**
 * Header and JSON names from the Device Bound Session Credentials
 * specification (W3C WebAppSec). Chrome ships these names.
 */
export const REGISTRATION_HEADER = "Secure-Session-Registration";
export const CHALLENGE_HEADER = "Secure-Session-Challenge";
export const RESPONSE_HEADER = "secure-session-response";
export const SESSION_ID_HEADER = "sec-secure-session-id";

const JWT_TYPE = "dbsc+jwt";
const SUPPORTED_ALGORITHMS = ["ES256", "RS256"] as const;
type SupportedAlgorithm = (typeof SUPPORTED_ALGORITHMS)[number];

/**
 * Reads a header value sent as a structured-field string or token, ignoring
 * any parameters after it (RFC 9651; DBSC §9.3 and §9.4). Chrome sends the
 * session id and the proof bare, without quotes. Returns `null` for an empty
 * value or an unterminated string.
 */
export function readHeaderString(value: string | null | undefined) {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed.startsWith('"')) {
		const item = trimmed.split(";", 1)[0]!.trim();
		return item || null;
	}
	let result = "";
	for (let index = 1; index < trimmed.length; index++) {
		const char = trimmed[index]!;
		if (char === "\\") {
			const next = trimmed[index + 1];
			if (next !== '"' && next !== "\\") return null;
			result += next;
			index++;
		} else if (char === '"') {
			const rest = trimmed.slice(index + 1).trimStart();
			if (rest && !rest.startsWith(";")) return null;
			return result || null;
		} else {
			result += char;
		}
	}
	return null;
}

function quote(value: string) {
	return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

export function serializeRegistrationHeader(input: {
	path: string;
	challenge: string;
}) {
	return `(${SUPPORTED_ALGORITHMS.join(" ")});path=${quote(input.path)};challenge=${quote(input.challenge)}`;
}

export function serializeChallengeHeader(input: {
	challenge: string;
	sessionIdentifier: string;
}) {
	return `${quote(input.challenge)};id=${quote(input.sessionIdentifier)}`;
}

function toPublicJwk(jwk: JWK): JWK | null {
	if (jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y) {
		return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
	}
	if (jwk.kty === "RSA" && jwk.n && jwk.e) {
		return { kty: "RSA", n: jwk.n, e: jwk.e };
	}
	return null;
}

function algorithmFor(jwk: JWK): SupportedAlgorithm {
	return jwk.kty === "EC" ? "ES256" : "RS256";
}

/**
 * Verifies a registration proof, which carries the device's new public key
 * in its protected header. Returns `null` for any invalid proof.
 */
export async function verifyRegistrationProof(jws: string) {
	try {
		const { payload, protectedHeader } = await jwtVerify(jws, EmbeddedJWK, {
			algorithms: [...SUPPORTED_ALGORITHMS],
			typ: JWT_TYPE,
		});
		const publicKey = protectedHeader.jwk && toPublicJwk(protectedHeader.jwk);
		if (!publicKey || typeof payload.jti !== "string") return null;
		if (algorithmFor(publicKey) !== protectedHeader.alg) return null;
		return { publicKey, jti: payload.jti };
	} catch {
		return null;
	}
}

/**
 * Verifies a refresh proof against the key stored at registration, never a
 * key supplied by the request: a proof that carries its own `jwk` header is
 * refused. Returns the signed challenge, or `null`.
 */
export async function verifyRefreshProof(jws: string, publicKey: JWK) {
	try {
		const algorithm = algorithmFor(publicKey);
		const { payload, protectedHeader } = await jwtVerify(
			jws,
			await importJWK(publicKey, algorithm),
			{ algorithms: [algorithm], typ: JWT_TYPE },
		);
		if (protectedHeader.jwk !== undefined) return null;
		return typeof payload.jti === "string" ? payload.jti : null;
	} catch {
		return null;
	}
}

/** The device key a binding record stores, or `null` if it is not one. */
export function parsePublicKey(value: unknown): JWK | null {
	return typeof value === "object" && value !== null
		? toPublicJwk(value as JWK)
		: null;
}

const CRAVING_ATTRIBUTES = new Set([
	"domain",
	"path",
	"secure",
	"httponly",
	"samesite",
]);

/**
 * The cookie attributes Chrome compares when deciding whether the bound
 * cookie is present, taken from the serialized cookie so they match what is
 * actually set. Chrome accepts only these five attributes here.
 */
export function serializeCookieAttributes(
	name: string,
	attributes: CookieOptions,
) {
	return serializeCookie(name, "", attributes)
		.split("; ")
		.slice(1)
		.filter((part) => CRAVING_ATTRIBUTES.has(part.split("=")[0]!.toLowerCase()))
		.join("; ");
}

const HOST_PATTERN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/i;

/** Whether `value` is a host, or a `*.host` pattern, as refresh initiators are listed. */
export function isHostPattern(value: string) {
	return HOST_PATTERN.test(value);
}

/**
 * The registrable domain that makes a host's site, as browsers compute it from
 * the Public Suffix List, or the host itself when it has none (`localhost`).
 */
function siteOf(host: string) {
	return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

function originOf(value: string) {
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

export function toRefreshInitiators(
	trustedOrigins: string[],
	authOrigin: string,
) {
	const site = siteOf(new URL(authOrigin).hostname);
	const hosts = new Set<string>();
	for (const origin of trustedOrigins) {
		// The auth origin needs no entry, but an app on another port of the same
		// host does: host patterns carry no port.
		if (originOf(origin) === authOrigin) continue;
		const host = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/:?#]+)/i
			.exec(origin)?.[1]
			?.toLowerCase();
		if (
			host &&
			HOST_PATTERN.test(host) &&
			siteOf(host.replace(/^\*\./, "")) === site
		) {
			hosts.add(host);
		}
	}
	return [...hosts];
}
