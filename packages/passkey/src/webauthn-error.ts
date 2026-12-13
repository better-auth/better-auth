import { WebAuthnError } from "@simplewebauthn/browser";

/**
 * SimpleWebAuthn passes `NotAllowedError` through unchanged because platforms
 * overload it, so the original DOMException name lives on `cause`.
 */
const isPassthrough = (error: WebAuthnError, name: string) =>
	error.code === "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" &&
	(error.cause as Error | undefined)?.name === name;

/**
 * Maps a failed `startAuthentication()` to a passkey error code key, or
 * `undefined` when the failure has no Better Auth equivalent.
 */
export function mapAuthenticationError(
	error: unknown,
): "AUTH_CANCELLED" | undefined {
	if (!(error instanceof WebAuthnError)) return undefined;
	if (
		error.code === "ERROR_CEREMONY_ABORTED" ||
		isPassthrough(error, "NotAllowedError")
	) {
		return "AUTH_CANCELLED";
	}
	return undefined;
}
