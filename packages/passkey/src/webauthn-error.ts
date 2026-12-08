import { WebAuthnError } from "@simplewebauthn/browser";
import type { PASSKEY_ERROR_CODES } from "./error-codes";

type PasskeyErrorCode = keyof typeof PASSKEY_ERROR_CODES;

const CANCELLED_CODES = {
	registration: "REGISTRATION_CANCELLED",
	authentication: "AUTH_CANCELLED",
} as const;

/**
 * Maps a failure from a WebAuthn ceremony to a passkey error code key.
 *
 * SimpleWebAuthn reports user cancellation as `NotAllowedError` passed through
 * `ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY`, so the underlying `cause` is checked
 * too. Returns `undefined` when there is no Better Auth equivalent.
 */
export function mapWebAuthnError(
	error: unknown,
	ceremony: "registration" | "authentication",
): PasskeyErrorCode | undefined {
	if (!(error instanceof Error)) return undefined;
	const code = error instanceof WebAuthnError ? error.code : undefined;
	const names = [error.name, (error.cause as Error | undefined)?.name];

	if (
		ceremony === "registration" &&
		(code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" ||
			names.includes("InvalidStateError"))
	) {
		return "PREVIOUSLY_REGISTERED";
	}
	if (
		code === "ERROR_CEREMONY_ABORTED" ||
		names.includes("NotAllowedError") ||
		names.includes("AbortError")
	) {
		return CANCELLED_CODES[ceremony];
	}
	return undefined;
}
