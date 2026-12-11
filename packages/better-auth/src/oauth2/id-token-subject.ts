import type { JWTPayload } from "jose";
import { decodeJwt } from "jose";

function tryDecodeJwt(token: string): JWTPayload | null {
	try {
		return decodeJwt(token);
	} catch {
		// Provider verifiers can accept opaque credentials.
		return null;
	}
}

/** Compare raw subjects after the provider has verified the ID token. */
export function hasMismatchedIdTokenSubject(token: string, profile: unknown) {
	if (
		!profile ||
		typeof profile !== "object" ||
		!("sub" in profile) ||
		profile.sub == null
	) {
		return false;
	}
	const claims = tryDecodeJwt(token);
	if (!claims) {
		return false;
	}
	if (typeof claims.sub !== "string" || claims.sub.trim().length === 0) {
		return true;
	}
	if (typeof profile.sub === "string") {
		return profile.sub !== claims.sub;
	}
	if (typeof profile.sub === "number") {
		return (
			!Number.isSafeInteger(profile.sub) || String(profile.sub) !== claims.sub
		);
	}
	return true;
}

function normalizeJwtSubject(value: unknown): string | null {
	if (typeof value === "string") {
		return value.trim().length > 0 ? value : null;
	}
	if (typeof value === "number" && Number.isSafeInteger(value)) {
		return String(value);
	}
	return null;
}

/**
 * Checks whether a refreshed ID token contradicts the previously stored ID
 * token's subject, issuer, or Entra ID `oid`/`tid` claims (`sub` and `iss` per
 * OIDC Core 1.0 §12.2).
 */
export function hasMismatchedRefreshedIdTokenSubject(
	previousIdToken: string | null | undefined,
	refreshedIdToken: string | undefined,
): boolean {
	if (!previousIdToken || !refreshedIdToken) {
		return false;
	}
	const previous = tryDecodeJwt(previousIdToken);
	if (!previous) {
		return false;
	}
	const next = tryDecodeJwt(refreshedIdToken);
	if (!next) {
		return true;
	}
	if (previous.sub !== undefined && previous.sub !== null) {
		const previousSub = normalizeJwtSubject(previous.sub);
		const nextSub = normalizeJwtSubject(next.sub);
		if (previousSub === null || nextSub === null || nextSub !== previousSub) {
			return true;
		}
	}
	if (previous.iss !== undefined && previous.iss !== null) {
		if (
			typeof previous.iss !== "string" ||
			previous.iss.trim().length === 0 ||
			typeof next.iss !== "string" ||
			next.iss.trim().length === 0 ||
			next.iss !== previous.iss
		) {
			return true;
		}
	}
	if (
		typeof previous.oid === "string" &&
		typeof next.oid === "string" &&
		previous.oid !== next.oid
	) {
		return true;
	}
	if (
		typeof previous.tid === "string" &&
		typeof next.tid === "string" &&
		previous.tid !== next.tid
	) {
		return true;
	}
	return false;
}
