import { decodeJwt } from "jose";

/** Compare raw subjects after the provider has verified the ID token. */
export function hasMismatchedIdTokenSubject(token: string, profile: unknown) {
	if (
		!profile ||
		typeof profile !== "object" ||
		!("sub" in profile) ||
		typeof profile.sub !== "string"
	) {
		return false;
	}
	try {
		const { sub } = decodeJwt(token);
		return typeof sub === "string" && sub !== profile.sub;
	} catch {
		// Provider verifiers can accept opaque credentials.
		return false;
	}
}
