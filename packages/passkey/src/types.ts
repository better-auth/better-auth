import type { GenericEndpointContext } from "@better-auth/core";
import type {
	AuthenticationExtensionsClientInputs,
	AuthenticationResponseJSON,
	COSEAlgorithmIdentifier,
	CredentialDeviceType,
	RegistrationResponseJSON,
	UserVerificationRequirement,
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
	 * By default, registration offers EdDSA, ES256, and RS256 and uses the
	 * bundled SimpleWebAuthn registration allowlist. ES384 requires an explicit list.
	 * An empty list, duplicate IDs, or IDs unsupported by the bundled
	 * SimpleWebAuthn throw when the plugin is created.
	 */
	supportedAlgorithmIDs?: readonly COSEAlgorithmIdentifier[] | undefined;
	/**
	 * User verification (biometric or PIN) to request when registering a
	 * passkey. With `"required"`, registration rejects a credential created
	 * without user verification.
	 *
	 * @default authenticatorSelection.userVerification, or `"preferred"`
	 */
	userVerification?: UserVerificationRequirement | undefined;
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
	/**
	 * Return the WebAuthn user handle for the user registering a passkey.
	 * The value must be a string of 1 to 64 bytes in UTF-8. Any other value
	 * fails the options request with a 500 `INVALID_USER_HANDLE` error.
	 *
	 * Return a stable value, so a password manager can replace a user's
	 * existing passkey instead of saving a second entry. The most private
	 * choice is a random value generated once per user and stored. `user.id`
	 * also works, but the handle is visible in the registration options,
	 * including to a caller that starts a passkey-first registration without a
	 * session. The handle must not contain personal information, such as an
	 * email or username.
	 *
	 * @default a random handle for every registration
	 * @see https://www.w3.org/TR/webauthn-3/#dom-publickeycredentialuserentity-id
	 */
	getUserHandle?:
		| ((args: {
				ctx: GenericEndpointContext;
				user: PasskeyRegistrationUser;
		  }) => Awaitable<string>)
		| undefined;
}

export interface PasskeyAuthenticationOptions {
	/**
	 * User verification (biometric or PIN) to request when signing in with a
	 * passkey. With `"required"`, sign-in rejects an assertion made without user
	 * verification.
	 *
	 * @default authenticatorSelection.userVerification, or `"preferred"`
	 */
	userVerification?: UserVerificationRequirement | undefined;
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

type AuthorizeFirstPasskey = (args: {
	ctx: GenericEndpointContext;
	user: PasskeyRegistrationUser;
	/**
	 * The `context` passed to `passkey.addPasskey`, if any.
	 */
	context: string | null;
}) => Awaitable<boolean>;

interface PasskeyStepUpSettings {
	/**
	 * Let signed-in users confirm actions with a passkey. Requires
	 * `authorizeFirstPasskey`. A user who already has a passkey must confirm
	 * with one of them before adding or deleting a passkey, and a signed-in
	 * user's first passkey needs `authorizeFirstPasskey` to approve it. A user
	 * who loses every passkey cannot change them while this is on, so give
	 * them a recovery path, such as deleting their passkeys after they verify
	 * another way.
	 *
	 * @default false
	 */
	enabled?: boolean | undefined;
	/**
	 * Decides whether a signed-in user may add their first passkey. Required
	 * when `enabled` is `true`.
	 *
	 * A session alone must not add the passkey that later confirms actions,
	 * because a stolen session would then pass every confirmation. Return
	 * `true` only after the user proved something the session does not, such
	 * as entering their password or a one-time code in this browser moments
	 * ago. Pass that proof as a short-lived signed cookie, or as a signed,
	 * short-lived token bound to the user in `context` on `passkey.addPasskey`,
	 * and verify it here: `context` is sent by the client, so a raw value
	 * proves nothing. Return `false` to refuse with
	 * `FIRST_PASSKEY_AUTHORIZATION_REQUIRED`, or throw an `APIError` to refuse
	 * with that error instead.
	 *
	 * It runs when the registration options are issued, before the browser
	 * prompt. Registrations authorized by `registration.resolveUser` instead
	 * of a session skip it. Adding later passkeys needs a confirmation with an
	 * existing passkey instead.
	 *
	 * Return `true` unconditionally to accept that a session younger than
	 * `session.freshAge` can add the first passkey.
	 */
	authorizeFirstPasskey?: AuthorizeFirstPasskey | undefined;
	/**
	 * User verification (biometric or PIN) to request and enforce when a
	 * signed-in user confirms an action with a passkey. With `"preferred"` or
	 * `"discouraged"`, a security key without a PIN can confirm, which proves
	 * only that the key is present.
	 *
	 * @default "required"
	 */
	userVerification?: UserVerificationRequirement | undefined;
	/**
	 * Optional WebAuthn extensions to include in step-up options.
	 */
	extensions?: PasskeyExtensionsResolver | undefined;
	/**
	 * Called after a passkey confirms an action and before its signature
	 * counter is saved. Throw an `APIError` to reject the confirmation.
	 * Confirmations to add or delete a passkey use the actions `"add-passkey"`
	 * and `"delete-passkey"`.
	 */
	afterVerification?:
		| ((args: {
				ctx: GenericEndpointContext;
				verification: VerifiedAuthenticationResponse;
				passkey: Passkey;
				clientData: AuthenticationResponseJSON;
				/**
				 * The action the options were requested for, if any.
				 */
				action: string | undefined;
		  }) => Awaitable<void>)
		| undefined;
}

type PasskeyStepUpOptions = PasskeyStepUpSettings &
	(
		| { enabled: true; authorizeFirstPasskey: AuthorizeFirstPasskey }
		| { enabled?: false | undefined }
	);

export interface PasskeyOptions {
	/**
	 * A unique identifier for your website. 'localhost' is okay for
	 * local dev
	 *
	 * To choose it for each options request, pass `passkey()` a function as
	 * `rpID` together with `allowedRPIDs`.
	 *
	 * @default the hostname of `baseURL`, or "localhost"
	 */
	rpID?: string | undefined;
	/** Only a per-request `rpID` function accepts an allowlist. */
	allowedRPIDs?: undefined;
	/**
	 * The RP ID, or list of RP IDs, that a registration or authentication
	 * response may be bound to. Set it when the RP ID hash in the
	 * authenticator data differs from the `rpID` sent in the options: a
	 * Chrome extension page sends its bare extension ID as `rpID`, but the
	 * hash is of `chrome-extension://<id>`. An empty list, or a string or
	 * entry that is empty or only whitespace, throws when the plugin is
	 * created.
	 *
	 * @default the `rpID` sent in the options
	 */
	expectedRPID?: string | readonly string[] | undefined;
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
	 * `trustedOrigins`. When a wildcard in `baseURL.allowedHosts` covers a set
	 * `rpID`, any `expectedRPID`, or any of `allowedRPIDs`, the default is the
	 * origin the credential reports, if an exact `allowedHosts` entry, the
	 * `fallback`, or `trustedOrigins` lists it exactly.
	 */
	origin?: (string | string[] | null) | undefined;
	/**
	 * Allow customization of the authenticatorSelection options
	 * during passkey registration. Its `userVerification` also applies to
	 * sign-in. `registration.userVerification` overrides it for registration
	 * only. To change it for sign-in, set `authentication.userVerification`.
	 */
	authenticatorSelection?: AuthenticatorSelectionCriteria | undefined;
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
	/**
	 * Behavior when a signed-in user confirms a sensitive action with a passkey
	 */
	stepUp?: PasskeyStepUpOptions | undefined;
}

/** Passkey settings that choose a relying party per request. */
export interface DynamicPasskeyOptions
	extends Omit<PasskeyOptions, "rpID" | "allowedRPIDs"> {
	/**
	 * Chooses the RP ID for each options request, for example from a
	 * header the client sends, when one server serves a website and a
	 * Chrome extension. The chosen RP ID is stored with the challenge, so
	 * the verify request cannot choose another one, and verification
	 * checks it unless `expectedRPID` is set.
	 */
	rpID: (args: { ctx: GenericEndpointContext }) => Awaitable<string>;
	/**
	 * Every RP ID that the `rpID` function may return. The plugin rejects
	 * an options request when the function returns a value this list does
	 * not include, and a verification when the list no longer includes
	 * the RP ID stored with the challenge. To accept responses bound to
	 * other RP IDs, use `expectedRPID`. An empty list, or an entry that is
	 * empty or only whitespace, throws when the plugin is created.
	 */
	allowedRPIDs: readonly string[];
}

/** @internal */
export type PasskeyPluginOptions = PasskeyOptions | DynamicPasskeyOptions;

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
