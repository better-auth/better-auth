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
	generatePasskeyStepUpOptions,
	listPasskeys,
	updatePasskey,
	verifyPasskeyAuthentication,
	verifyPasskeyRegistration,
	verifyPasskeyStepUp,
} from "./routes";
import { schema } from "./schema";
import type {
	DynamicPasskeyOptions,
	Passkey,
	PasskeyOptions,
	PasskeyPluginOptions,
} from "./types";
import { wildcardHostCoversRpID } from "./utils";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		passkey: {
			creator: [Options] extends [never]
				? typeof createPasskey
				: [Options] extends [PasskeyPluginOptions | undefined]
					? (options: Options) => ConfiguredPasskey<Options>
					: typeof createPasskey;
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

function assertRPIDOptions(options: PasskeyPluginOptions | undefined) {
	const { rpID, expectedRPID, allowedRPIDs } = options ?? {};
	const isRPID = (value: unknown) =>
		typeof value === "string" && !!value.trim();
	const isRPIDList = (value: unknown) =>
		Array.isArray(value) && value.length > 0 && value.every(isRPID);
	// The verifier skips the RP ID check for an empty value.
	if (
		expectedRPID !== undefined &&
		!isRPID(expectedRPID) &&
		!isRPIDList(expectedRPID)
	) {
		throw new BetterAuthError(
			"passkey: expectedRPID must be a non-empty RP ID or a list of non-empty RP IDs",
		);
	}
	if (allowedRPIDs !== undefined && !isRPIDList(allowedRPIDs)) {
		throw new BetterAuthError(
			"passkey: allowedRPIDs must list one or more non-empty RP IDs",
		);
	}
	if (typeof rpID === "function" && allowedRPIDs === undefined) {
		throw new BetterAuthError(
			"passkey: allowedRPIDs must list every RP ID that the rpID function can return",
		);
	}
	if (typeof rpID !== "function" && allowedRPIDs !== undefined) {
		throw new BetterAuthError(
			"passkey: allowedRPIDs applies only when rpID is a function. To accept responses bound to other RP IDs, use expectedRPID",
		);
	}
}

type ConfiguredPasskey<O> = Omit<
	ReturnType<typeof createPasskey>,
	"options"
> & {
	options: O;
};

/** Enable passkey registration, authentication, and optional action confirmation. */
export function passkey(
	options: PasskeyOptions | undefined,
): ConfiguredPasskey<PasskeyOptions | undefined>;
export function passkey(
	options: DynamicPasskeyOptions,
): ConfiguredPasskey<DynamicPasskeyOptions>;
export function passkey(
	options: PasskeyPluginOptions | undefined,
): ReturnType<typeof createPasskey>;
// Parameters and ReturnType use the last overload. Keep the 1.7 static contract.
export function passkey(
	options?: PasskeyOptions,
): ConfiguredPasskey<PasskeyOptions | undefined>;
export function passkey(options?: PasskeyPluginOptions) {
	return createPasskey(options);
}

function createPasskey(options?: PasskeyPluginOptions) {
	assertSupportedAlgorithmIDs(options?.registration?.supportedAlgorithmIDs);
	assertRPIDOptions(options);
	if (
		options?.stepUp?.enabled &&
		typeof options.stepUp.authorizeFirstPasskey !== "function"
	) {
		throw new BetterAuthError(
			"passkey: stepUp.authorizeFirstPasskey is required when stepUp.enabled is true. It decides whether a signed-in user may add their first passkey.",
		);
	}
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
					passkeyDynamicBaseURL:
						ctx.options.baseURL && typeof ctx.options.baseURL === "object"
							? ctx.options.baseURL
							: undefined,
					passkeyWildcardCoversRpID: wildcardHostCoversRpID(
						options ?? {},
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
			generatePasskeyStepUpOptions: generatePasskeyStepUpOptions(opts, {
				maxAgeInSeconds: MAX_AGE_IN_SECONDS,
			}),
			verifyPasskeyStepUp: verifyPasskeyStepUp(opts),
			listPasskeys,
			deletePasskey: deletePasskey(opts),
			updatePasskey,
		},
		schema: mergeSchema(schema, options?.schema),
		$ERROR_CODES: PASSKEY_ERROR_CODES,
		options,
	} satisfies BetterAuthPlugin;
}

export type { DynamicPasskeyOptions, Passkey, PasskeyOptions };
