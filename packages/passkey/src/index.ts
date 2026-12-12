// cspell:ignore COSEALG isPQCCOSEAlg
import type { BetterAuthPlugin } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { SettingsService } from "@simplewebauthn/server";
import { COSEALG, cose } from "@simplewebauthn/server/helpers";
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

// SimpleWebAuthn 14 exports COSE IDs but no list of verifiable algorithms.
// Keep this list aligned with its EC2, OKP, RSA, and AKP signature verifiers.
const supportedAlgorithmIDs = new Set<number>([
	COSEALG.EdDSA,
	COSEALG.ES256,
	COSEALG.ES384,
	COSEALG.ES512,
	COSEALG.PS256,
	COSEALG.PS384,
	COSEALG.PS512,
	COSEALG.RS256,
	COSEALG.RS384,
	COSEALG.RS512,
	COSEALG.RS1,
	COSEALG.ML_DSA_44,
	COSEALG.ML_DSA_65,
	COSEALG.ML_DSA_87,
]);

function assertSupportedAlgorithmIDs(ids: readonly number[] | undefined) {
	if (ids === undefined) return;
	// With attestation "none", registration only checks the algorithm ID, so an
	// ID the verifier cannot handle would store passkeys that can never sign in.
	const unsupported = ids.filter((id) => !supportedAlgorithmIDs.has(id));
	if (ids.length === 0 || unsupported.length > 0) {
		throw new BetterAuthError(
			`passkey: registration.supportedAlgorithmIDs must list one or more COSE algorithms SimpleWebAuthn can verify${unsupported.length > 0 ? `; unsupported: ${unsupported.join(", ")}` : ""}`,
		);
	}
	if (new Set(ids).size !== ids.length) {
		throw new BetterAuthError(
			"passkey: registration.supportedAlgorithmIDs must not repeat an algorithm",
		);
	}
	const mlDsaIDs = ids.filter(cose.isPQCCOSEAlg);
	if (mlDsaIDs.length > 0 && !SettingsService.runtimeSupportsPQC()) {
		throw new BetterAuthError(
			`passkey: registration.supportedAlgorithmIDs includes ML-DSA algorithms (${mlDsaIDs.join(", ")}) that this runtime cannot verify. Remove them or use a runtime with ML-DSA support.`,
		);
	}
}

export const passkey = (options?: PasskeyOptions | undefined) => {
	assertSupportedAlgorithmIDs(options?.registration?.supportedAlgorithmIDs);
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
