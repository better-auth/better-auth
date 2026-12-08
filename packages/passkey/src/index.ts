// cspell:ignore COSEALG
import type { BetterAuthPlugin } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { supportedCOSEAlgorithmIdentifiers } from "@simplewebauthn/server";
import { cose } from "@simplewebauthn/server/helpers";
import { mergeSchema } from "better-auth/db";
import { PASSKEY_ERROR_CODES } from "./error-codes";
import {
	deletePasskey,
	generatePasskeyAuthenticationOptions,
	generatePasskeyRegistrationOptions,
	listPasskeys,
	updatePasskey,
	verifyPasskeyAuthentication,
	verifyPasskeyRegistration,
} from "./routes";
import { schema } from "./schema";
import type { Passkey, PasskeyOptions } from "./types";
import { wildcardHostCoversRpID } from "./utils";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		passkey: {
			creator: typeof passkey;
		};
	}
}

export {
	commonAuthenticatorNames,
	getAuthenticatorName,
} from "./authenticator-metadata";
export { PASSKEY_ERROR_CODES } from "./error-codes";

const MAX_AGE_IN_SECONDS = 60 * 5; // 5 minutes

// The SimpleWebAuthn registration defaults omit ES384, which its EC2 verifier supports.
const { COSEALG } = cose;
const verifiableAlgorithmIDs = [
	...supportedCOSEAlgorithmIdentifiers,
	COSEALG.ES384,
];

function assertSupportedAlgorithmIDs(ids: readonly number[] | undefined) {
	if (ids === undefined) return;
	// With attestation "none", registration only checks the algorithm ID, so an
	// ID the verifier cannot handle would store passkeys that can never sign in.
	const unsupported = ids.filter((id) => !verifiableAlgorithmIDs.includes(id));
	if (ids.length === 0 || unsupported.length > 0) {
		throw new BetterAuthError(
			`passkey: registration.supportedAlgorithmIDs must list one or more of ${verifiableAlgorithmIDs.join(", ")}${unsupported.length > 0 ? `; unsupported: ${unsupported.join(", ")}` : ""}`,
		);
	}
	if (new Set(ids).size !== ids.length) {
		throw new BetterAuthError(
			"passkey: registration.supportedAlgorithmIDs must not repeat an algorithm",
		);
	}
}

function assertRPIDOptions(options: PasskeyOptions | undefined) {
	const { rpID, expectedRPID, allowedRPIDs } = options ?? {};
	const isNonEmptyList = (rpIDs: readonly string[]) =>
		rpIDs.length > 0 && rpIDs.every((entry) => !!entry.trim());
	// The verifier skips the RP ID check for an empty value.
	if (
		(typeof expectedRPID === "string" && !expectedRPID.trim()) ||
		(Array.isArray(expectedRPID) && !isNonEmptyList(expectedRPID))
	) {
		throw new BetterAuthError(
			"passkey: expectedRPID must be a non-empty RP ID or a list of non-empty RP IDs",
		);
	}
	if (allowedRPIDs !== undefined && !isNonEmptyList(allowedRPIDs)) {
		throw new BetterAuthError(
			"passkey: allowedRPIDs must list one or more non-empty RP IDs",
		);
	}
	if (
		(typeof rpID === "function" || typeof expectedRPID === "function") &&
		allowedRPIDs === undefined
	) {
		throw new BetterAuthError(
			"passkey: allowedRPIDs must list every RP ID that an rpID or expectedRPID function can return",
		);
	}
}

export const passkey = (options?: PasskeyOptions | undefined) => {
	assertSupportedAlgorithmIDs(options?.registration?.supportedAlgorithmIDs);
	assertRPIDOptions(options);
	const opts = {
		origin: null,
		...options,
		advanced: {
			webAuthnChallengeCookie: "better-auth-passkey",
			...options?.advanced,
		},
	};

	return {
		id: "passkey",
		version: PACKAGE_VERSION,
		init(ctx) {
			// Kept on this instance's context, since one plugin result can be shared.
			return {
				context: {
					passkeyBaseURLFromRequest: !ctx.options.baseURL,
					passkeyWildcardCoversRpID: wildcardHostCoversRpID(
						opts,
						ctx.options.baseURL,
					),
				},
			};
		},
		endpoints: {
			generatePasskeyRegistrationOptions: generatePasskeyRegistrationOptions(
				opts,
				{ maxAgeInSeconds: MAX_AGE_IN_SECONDS },
			),
			generatePasskeyAuthenticationOptions:
				generatePasskeyAuthenticationOptions(opts, {
					maxAgeInSeconds: MAX_AGE_IN_SECONDS,
				}),
			verifyPasskeyRegistration: verifyPasskeyRegistration(opts),
			verifyPasskeyAuthentication: verifyPasskeyAuthentication(opts),
			listPasskeys,
			deletePasskey,
			updatePasskey,
		},
		schema: mergeSchema(schema, options?.schema),
		$ERROR_CODES: PASSKEY_ERROR_CODES,
		options,
	} satisfies BetterAuthPlugin;
};

export type { Passkey, PasskeyOptions };
