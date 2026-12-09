import { defineErrorCodes } from "@better-auth/core/utils/error-codes";

export const PASSKEY_ERROR_CODES = defineErrorCodes({
	ORIGIN_NOT_CONFIGURED:
		"Passkey origin is not configured. Set the `origin` option of the passkey plugin or configure `baseURL`.",
	CHALLENGE_NOT_FOUND: "Challenge not found",
	YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY:
		"You are not allowed to register this passkey",
	FAILED_TO_VERIFY_REGISTRATION: "Failed to verify registration",
	PASSKEY_NOT_FOUND: "Passkey not found",
	AUTHENTICATION_FAILED: "Authentication failed",
	UNABLE_TO_CREATE_SESSION: "Unable to create session",
	USER_NOT_FOUND: "User not found",
	FAILED_TO_UPDATE_PASSKEY: "Failed to update passkey",
	PREVIOUSLY_REGISTERED: "Previously registered",
	REGISTRATION_CANCELLED: "Registration cancelled",
	AUTH_CANCELLED: "Auth cancelled",
	NO_MATCHING_CREDENTIAL:
		"None of the credentials in allowCredentials are registered to this user",
	UNKNOWN_ERROR: "Unknown error",
	SESSION_REQUIRED: "Passkey registration requires an authenticated session",
	RESOLVE_USER_REQUIRED:
		"Passkey registration requires either an authenticated session or a resolveUser callback when requireSession is false",
	RESOLVED_USER_INVALID: "Resolved user is invalid",
	RP_ID_NOT_ALLOWED: "The RP ID for this request is not listed in allowedRPIDs",
	STEP_UP_NOT_ENABLED: "Passkey confirmations are not enabled",
	NO_PASSKEYS_REGISTERED: "The user has no registered passkeys",
	FIRST_PASSKEY_AUTHORIZATION_REQUIRED:
		"Verify your identity another way before adding your first passkey",
	STEP_UP_REQUIRED: "Confirm with one of your passkeys to change your passkeys",
	STEP_UP_ACTION_MISMATCH:
		"The passkey confirmation was requested for a different action",
	INVALID_USER_HANDLE: "Passkey user handle must be a string of 1 to 64 bytes",
});
