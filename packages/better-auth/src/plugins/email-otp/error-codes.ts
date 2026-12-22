import { defineErrorCodes } from "@better-auth/core/utils/error-codes";

export const EMAIL_OTP_ERROR_CODES = defineErrorCodes({
	OTP_EXPIRED: "OTP expired",
	INVALID_OTP: "Invalid OTP",
	TOO_MANY_ATTEMPTS: "Too many attempts",
	TOO_MANY_OTP_REQUESTS: "Too many codes requested. Please try again later.",
});
