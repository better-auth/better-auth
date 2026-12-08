import { WebAuthnError } from "@simplewebauthn/browser";

/**
 * Maps a failed `startRegistration()` to a passkey error code key, or
 * `undefined` when the failure has no Better Auth equivalent. A passthrough
 * `NotAllowedError` is left unmapped because platforms overload it.
 */
export function mapRegistrationError(
	error: unknown,
): "PREVIOUSLY_REGISTERED" | "REGISTRATION_CANCELLED" | undefined {
	if (!(error instanceof WebAuthnError)) return undefined;
	if (error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") {
		return "PREVIOUSLY_REGISTERED";
	}
	if (error.code === "ERROR_CEREMONY_ABORTED") return "REGISTRATION_CANCELLED";
	return undefined;
}
