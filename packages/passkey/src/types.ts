import type { GenericEndpointContext } from "@better-auth/core";
import type {
	AuthenticationExtensionsClientInputs,
	AuthenticationResponseJSON,
	COSEAlgorithmIdentifier,
	CredentialDeviceType,
	RegistrationResponseJSON,
	VerifiedAuthenticationResponse,
	VerifiedRegistrationResponse,
} from "@simplewebauthn/server";
import type { InferOptionSchema } from "better-auth/types";
import type { schema } from "./schema";

/**
 * @internal
 */
export interface WebAuthnChallengeValue {
	expectedChallenge: string;
	userData: {
		id: string;
		name?: string | undefined;
		displayName?: string | undefined;
	};
	context?: string | null;
}

type Awaitable<T> = T | Promise<T>;

export interface PasskeyRegistrationUser {
	id: string;
	name: string;
	displayName?: string | undefined;
}

export type PasskeyExtensionsResolver =
	| AuthenticationExtensionsClientInputs
	| ((args: {
			ctx: GenericEndpointContext;
	  }) => Awaitable<AuthenticationExtensionsClientInputs | undefined>);

export interface PasskeyRegistrationOptions {
	/**
	 * COSE algorithms to offer for new credentials, most preferred first.
	 * Registration verification accepts only algorithms in this list when set.
	 * Existing passkeys can still sign in with any algorithm the server can verify.
	 * By default, registration offers and accepts EdDSA, ES256, and RS256.
	 * On runtimes that support ML-DSA, ML-DSA-44 is also included and preferred.
	 * An empty list, duplicate IDs, or algorithms the verifier does not implement
	 * (such as ES256K) throw when the plugin is created.
	 * Configuring ML-DSA also throws at plugin creation if the runtime lacks support.
	 */
	supportedAlgorithmIDs?: readonly COSEAlgorithmIdentifier[] | undefined;
	/**
	 * Require an authenticated session for passkey registration.
	 *
	 * @default true
	 */
	requireSession?: boolean | undefined;
	/**
	 * Resolve the user when session is not available.
	 * Required when `requireSession` is false and no session exists.
	 */
	resolveUser?:
		| ((args: {
				ctx: GenericEndpointContext;
				context?: string | null | undefined;
		  }) => Awaitable<PasskeyRegistrationUser>)
		| undefined;
	/**
	 * Callback after a successful registration verification.
	 * Useful for user linking, auditing, or labeling the passkey.
	 *
	 * Return `userId` to attribute the passkey to a different user. Return `name`
	 * to set the stored label when the client did not provide one; the AAGUID is
	 * available via `verification.registrationInfo?.aaguid`. A non-empty
	 * client-supplied name always takes precedence over the returned `name`;
	 * whitespace-only input is treated as absent.
	 */
	afterVerification?:
		| ((args: {
				ctx: GenericEndpointContext;
				verification: VerifiedRegistrationResponse;
				user: PasskeyRegistrationUser;
				clientData: RegistrationResponseJSON;
				context?: string | null | undefined;
		  }) => Awaitable<{ userId?: string; name?: string } | void>)
		| undefined;
	/**
	 * Optional WebAuthn extensions to include in registration options.
	 */
	extensions?: PasskeyExtensionsResolver | undefined;
}

export interface PasskeyAuthenticationOptions {
	/**
	 * Optional WebAuthn extensions to include in authentication options.
	 */
	extensions?: PasskeyExtensionsResolver | undefined;
	/**
	 * Callback after a successful authentication verification.
	 */
	afterVerification?:
		| ((args: {
				ctx: GenericEndpointContext;
				verification: VerifiedAuthenticationResponse;
				clientData: AuthenticationResponseJSON;
		  }) => Awaitable<void>)
		| undefined;
}

export interface PasskeyOptions {
	/**
	 * A unique identifier for your website. 'localhost' is okay for
	 * local dev
	 *
	 * @default "localhost"
	 */
	rpID?: string | undefined;
	/**
	 * Human-readable title for your website
	 *
	 * @default "Better Auth"
	 */
	rpName?: string | undefined;
	/**
	 * The origin, or list of origins, where registrations and authentications
	 * run, without a trailing `/`.
	 *
	 * @default the origin of `baseURL`, plus a frontend origin listed exactly in
	 * `trustedOrigins`. When `rpID` is set and a wildcard in
	 * `baseURL.allowedHosts` covers it, the default is the origin the credential
	 * reports, if an exact `allowedHosts` entry, the `fallback`, or
	 * `trustedOrigins` lists it exactly.
	 */
	origin?: (string | string[] | null) | undefined;
	/**
	 * Allow customization of the authenticatorSelection options
	 * during passkey registration.
	 */
	authenticatorSelection?: AuthenticatorSelectionCriteria | undefined;
	/**
	 * Attestation conveyance preference for passkey registration.
	 *
	 * Forwarded as `attestationType` to `generateRegistrationOptions` from
	 * `@simplewebauthn/server`. Mirrors the subset of the WebAuthn
	 * `AttestationConveyancePreference` IDL accepted by the library
	 * (`"indirect"` is omitted because `@simplewebauthn/server` does not
	 * accept it).
	 *
	 * - `"none"` — the relying party is not interested in authenticator
	 *   attestation. The default; preserves the existing behavior and is
	 *   appropriate for most consumer sign-in flows.
	 * - `"direct"` — the relying party wants the attestation statement
	 *   generated by the authenticator. Required when verifying authenticator
	 *   metadata (e.g. FIDO MDS) for hardware-backed passkeys.
	 * - `"enterprise"` — the relying party wants an attestation statement that
	 *   may include uniquely identifying information. Only honored by
	 *   authenticators configured for enterprise attestation.
	 *
	 * @default "none"
	 */
	attestation?: "none" | "direct" | "enterprise" | undefined;
	/**
	 * Advanced options
	 */
	advanced?:
		| {
				/**
				 * Cookie name for storing WebAuthn challenge ID during authentication flow
				 *
				 * @default "better-auth-passkey"
				 */
				webAuthnChallengeCookie?: string;
		  }
		| undefined;
	/**
	 * Schema for the passkey model
	 */
	schema?: InferOptionSchema<typeof schema> | undefined;
	/**
	 * Registration behavior overrides
	 */
	registration?: PasskeyRegistrationOptions | undefined;
	/**
	 * Authentication behavior overrides
	 */
	authentication?: PasskeyAuthenticationOptions | undefined;
}

export type Passkey = {
	id: string;
	name?: string | undefined;
	publicKey: string;
	userId: string;
	credentialID: string;
	counter: number;
	deviceType: CredentialDeviceType;
	backedUp: boolean;
	transports?: string | undefined;
	createdAt: Date;
	aaguid?: string | undefined;
};
