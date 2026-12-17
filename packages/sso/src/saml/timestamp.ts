import { APIError } from "better-auth/api";
import * as constants from "../constants";

export interface TimestampValidationOptions {
	clockSkew?: number;
	requireTimestamps?: boolean;
	logger?: {
		warn: (message: string, data?: Record<string, unknown>) => void;
	};
}

/**
 * Returns the SAML clock skew in milliseconds, or the 5-minute default when it
 * is not set.
 * @throws {TypeError} If the clock skew is not a finite, nonnegative number
 */
export function resolveSAMLClockSkew(clockSkew: number | undefined): number {
	if (clockSkew === undefined) {
		return constants.DEFAULT_CLOCK_SKEW_MS;
	}
	if (!Number.isFinite(clockSkew) || clockSkew < 0) {
		throw new TypeError(
			"SAML clockSkew must be a finite, nonnegative number of milliseconds.",
		);
	}
	return clockSkew;
}

/** Conditions extracted from SAML assertion */
export interface SAMLConditions {
	notBefore?: string;
	notOnOrAfter?: string;
}

/**
 * Validates SAML assertion timestamp conditions (NotBefore/NotOnOrAfter).
 * Prevents acceptance of expired or future-dated assertions.
 * @throws {TypeError} If `clockSkew` is not a finite, nonnegative number
 * @throws {APIError} If timestamps are invalid, expired, or not yet valid
 */
export function validateSAMLTimestamp(
	conditions: SAMLConditions | undefined,
	options: TimestampValidationOptions = {},
): void {
	const clockSkew = resolveSAMLClockSkew(options.clockSkew);
	const hasTimestamps = conditions?.notBefore || conditions?.notOnOrAfter;

	if (!hasTimestamps) {
		if (options.requireTimestamps) {
			throw new APIError("BAD_REQUEST", {
				message: "SAML assertion missing required timestamp conditions",
				details:
					"Assertions must include NotBefore and/or NotOnOrAfter conditions",
			});
		}
		options.logger?.warn(
			"SAML assertion accepted without timestamp conditions",
			{ hasConditions: !!conditions },
		);
		return;
	}

	const now = Date.now();

	if (conditions?.notBefore) {
		const notBeforeTime = new Date(conditions.notBefore).getTime();
		if (Number.isNaN(notBeforeTime)) {
			throw new APIError("BAD_REQUEST", {
				message: "SAML assertion has invalid NotBefore timestamp",
				details: `Unable to parse NotBefore value: ${conditions.notBefore}`,
			});
		}
		if (now < notBeforeTime - clockSkew) {
			throw new APIError("BAD_REQUEST", {
				message: "SAML assertion is not yet valid",
				details: `Current time is before NotBefore (with ${clockSkew}ms clock skew tolerance)`,
			});
		}
	}

	if (conditions?.notOnOrAfter) {
		const notOnOrAfterTime = new Date(conditions.notOnOrAfter).getTime();
		// Replay protection stores the end of the acceptance window as a Date.
		const expiresAt = notOnOrAfterTime + clockSkew;
		if (Number.isNaN(new Date(expiresAt).getTime())) {
			throw new APIError("BAD_REQUEST", {
				message: "SAML assertion has invalid NotOnOrAfter timestamp",
				details: "NotOnOrAfter plus clock skew must be a valid date.",
			});
		}
		if (now > expiresAt) {
			throw new APIError("BAD_REQUEST", {
				message: "SAML assertion has expired",
				details: `Current time is after NotOnOrAfter (with ${clockSkew}ms clock skew tolerance)`,
			});
		}
	}
}
