// cspell:ignore COSEALG
import type { BetterAuthPlugin } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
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
