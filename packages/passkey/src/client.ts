import type {
	BetterAuthClientPlugin,
	ClientFetchOption,
	ClientStore,
} from "@better-auth/core";
import type { BetterFetch } from "@better-fetch/fetch";
import type {
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import {
	startAuthentication,
	startRegistration,
	WebAuthnError,
} from "@simplewebauthn/browser";
import type {
	AuthenticationExtensionsClientInputs,
	AuthenticationExtensionsClientOutputs,
	AuthenticationResponseJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { useAuthQuery } from "better-auth/client";
import type { Session, User } from "better-auth/types";
import { atom } from "nanostores";
import type { passkey } from ".";
import { PASSKEY_ERROR_CODES } from "./error-codes";
import type { Passkey } from "./types";
import { PACKAGE_VERSION } from "./version";
import { mapAuthenticationError } from "./webauthn-error";

type AddPasskeyResponse = Passkey & {
	session?: Session;
	user?: User;
};

type SignInPasskeyOptions = {
	extensions?: AuthenticationExtensionsClientInputs;
	returnWebAuthnResponse?: boolean;
	fetchOptions?: ClientFetchOption;
} & (
	| {
			autoFill?: false | undefined;
			/**
			 * Narrows the browser's credential picker to these credentials. Each
			 * `id` is a base64url credential ID without padding, for example one captured from a
			 * previous sign-in with `returnWebAuthnResponse`.
			 *
			 * This is a client-side hint. The server does not enforce it: any
			 * passkey registered for your app can still complete the sign-in, and
			 * the server signs in the owner of the credential the user selects.
			 *
			 * The list can only narrow the server's `allowCredentials`, never
			 * widen it. An empty array applies no filter.
			 */
			allowCredentials?: PublicKeyCredentialRequestOptionsJSON["allowCredentials"];
	  }
	| {
			/** Conditional UI. Cannot be combined with `allowCredentials`. */
			autoFill: true;
			allowCredentials?: never;
	  }
);

type StepUpPasskeyOptions = {
	/**
	 * The action the user is confirming, such as `"close-account"`. Pass the
	 * same action to `auth.api.verifyPasskeyStepUp` so the confirmation cannot
	 * be spent on another action.
	 */
	action?: string;
	extensions?: AuthenticationExtensionsClientInputs;
	fetchOptions?: ClientFetchOption;
};

/**
 * The error result for a failed browser passkey prompt.
 */
const authenticationErrorResult = (err: unknown) => {
	const code = mapAuthenticationError(err);
	if (!code && err instanceof WebAuthnError) {
		return {
			data: null,
			error: {
				code: err.code,
				message: err.message,
				status: 400,
				statusText: "BAD_REQUEST",
			},
		};
	}
	return {
		data: null,
		error: {
			code: "AUTH_CANCELLED",
			message: PASSKEY_ERROR_CODES.AUTH_CANCELLED.message,
			status: 400,
			statusText: "BAD_REQUEST",
		},
	};
};

const mergeExtensions = (
	server: AuthenticationExtensionsClientInputs | undefined,
	client: AuthenticationExtensionsClientInputs | undefined,
) => (server || client ? { ...(server || {}), ...(client || {}) } : undefined);

export const getPasskeyActions = (
	$fetch: BetterFetch,
	{
		$listPasskeys,
		$store,
	}: {
		$listPasskeys: ReturnType<typeof atom<any>>;
		$store: ClientStore;
	},
) => {
	const signInPasskey = async (
		opts?: SignInPasskeyOptions | undefined,
		options?: ClientFetchOption | undefined,
	) => {
		const response = await $fetch<PublicKeyCredentialRequestOptionsJSON>(
			"/passkey/generate-authenticate-options",
			{
				method: "GET",
				throw: false,
			},
		);
		if (!response.data) {
			return response;
		}
		const mergedExtensions = mergeExtensions(
			response.data.extensions,
			opts?.extensions,
		);
		let allowCredentials = response.data.allowCredentials;
		const requested = opts?.autoFill ? undefined : opts?.allowCredentials;
		if (requested?.length) {
			if (allowCredentials?.length) {
				const requestedIds = new Set(requested.map((c) => c.id));
				allowCredentials = allowCredentials.filter((c) =>
					requestedIds.has(c.id),
				);
				if (!allowCredentials.length) {
					return {
						data: null,
						error: {
							code: "NO_MATCHING_CREDENTIAL",
							message: PASSKEY_ERROR_CODES.NO_MATCHING_CREDENTIAL.message,
							status: 400,
							statusText: "BAD_REQUEST",
						},
					};
				}
			} else {
				allowCredentials = requested;
			}
		}
		let res: AuthenticationResponseJSON;
		try {
			res = await startAuthentication({
				optionsJSON: {
					...response.data,
					extensions: mergedExtensions,
					allowCredentials,
				},
				useBrowserAutofill: opts?.autoFill,
			});
		} catch (err) {
			return authenticationErrorResult(err);
		}
		try {
			const { clientExtensionResults, ...responseBody } = res;
			const verified = await $fetch<{
				session: Session;
				user: User;
			}>("/passkey/verify-authentication", {
				body: {
					response: responseBody,
				},
				...opts?.fetchOptions,
				...options,
				method: "POST",
				throw: false,
			});
			$listPasskeys.set(Math.random());
			$store.notify("$sessionSignal");

			if (opts?.returnWebAuthnResponse) {
				return {
					...verified,
					webauthn: {
						response: res,
						clientExtensionResults:
							clientExtensionResults as AuthenticationExtensionsClientOutputs,
					},
				};
			}

			return verified;
		} catch (err) {
			// Error logs ran on the front-end
			console.error(`[Better Auth] Error verifying passkey`, err);
			return {
				data: null,
				error: {
					code: "AUTH_CANCELLED",
					message: PASSKEY_ERROR_CODES.AUTH_CANCELLED.message,
					status: 400,
					statusText: "BAD_REQUEST",
				},
			};
		}
	};

	const stepUpPasskey = async (opts?: StepUpPasskeyOptions | undefined) => {
		const options = await $fetch<PublicKeyCredentialRequestOptionsJSON>(
			"/passkey/generate-step-up-options",
			{
				...opts?.fetchOptions,
				method: "POST",
				body: opts?.action === undefined ? {} : { action: opts.action },
				throw: false,
			},
		);
		if (!options.data) {
			return options;
		}
		try {
			const response = await startAuthentication({
				optionsJSON: {
					...options.data,
					extensions: mergeExtensions(
						options.data.extensions,
						opts?.extensions,
					),
				},
			});
			return { data: { response }, error: null };
		} catch (err) {
			return authenticationErrorResult(err);
		}
	};

	const registerPasskey = async (
		opts?:
			| {
					fetchOptions?: ClientFetchOption;
					/**
					 * Account name shown by the authenticator. Also used as the stored
					 * passkey label unless you provide `label`.
					 */
					name?: string | undefined;
					/**
					 * Label shown when users manage their passkeys in your app.
					 * Leaves the authenticator's account name unchanged.
					 */
					label?: string | undefined;

					/**
					 * The type of attachment for the passkey. Defaults to both
					 * platform and cross-platform allowed, with platform preferred.
					 */
					authenticatorAttachment?: "platform" | "cross-platform";
					/**
					 * Optional context for passkey-first registration flows.
					 */
					context?: string | null;
					/**
					 * Create a session after successfully registering the passkey.
					 */
					createSession?: boolean;
					/**
					 * Optional WebAuthn extensions to include during registration.
					 */
					extensions?: AuthenticationExtensionsClientInputs;

					/**
					 * Try to silently create a passkey with the password manager that the user just signed
					 * in with.
					 * @default false
					 */
					useAutoRegister?: boolean;
					/**
					 * Return WebAuthn response and extension results.
					 */
					returnWebAuthnResponse?: boolean;
			  }
			| undefined,
		fetchOpts?: ClientFetchOption | undefined,
	) => {
		const options = await $fetch<
			PublicKeyCredentialCreationOptionsJSON & {
				stepUp?: PublicKeyCredentialRequestOptionsJSON;
			}
		>("/passkey/generate-register-options", {
			method: "GET",
			query: {
				...(opts?.authenticatorAttachment && {
					authenticatorAttachment: opts.authenticatorAttachment,
				}),
				...(opts?.name && {
					name: opts.name,
				}),
				...(opts?.context && {
					context: opts.context,
				}),
			},
			throw: false,
		});

		if (!options.data) {
			return options;
		}
		const { stepUp: stepUpOptions, ...creationOptions } = options.data;
		let stepUp: AuthenticationResponseJSON | undefined;
		if (stepUpOptions) {
			try {
				stepUp = await startAuthentication({ optionsJSON: stepUpOptions });
			} catch (err) {
				return authenticationErrorResult(err);
			}
		}
		try {
			const mergedExtensions =
				creationOptions.extensions || opts?.extensions
					? {
							...(creationOptions.extensions || {}),
							...(opts?.extensions || {}),
						}
					: undefined;
			const res = await startRegistration({
				optionsJSON: {
					...creationOptions,
					extensions: mergedExtensions,
				},
				useAutoRegister: opts?.useAutoRegister,
			});
			const { clientExtensionResults, ...responseBody } = res;
			const verified = await $fetch<AddPasskeyResponse>(
				"/passkey/verify-registration",
				{
					...opts?.fetchOptions,
					...fetchOpts,
					body: {
						response: responseBody,
						name: opts?.label ?? opts?.name,
						...(opts?.createSession && {
							createSession: true,
						}),
						...(stepUp && { stepUp }),
					},
					method: "POST",
					throw: false,
				},
			);

			if (!verified.data) {
				return verified;
			}
			$listPasskeys.set(Math.random());
			if (verified.data.session) {
				$store.notify("$sessionSignal");
			}
			if (opts?.returnWebAuthnResponse) {
				return {
					...verified,
					webauthn: {
						response: res as RegistrationResponseJSON,
						clientExtensionResults:
							clientExtensionResults as AuthenticationExtensionsClientOutputs,
					},
				};
			}
			return verified;
		} catch (e) {
			if (e instanceof WebAuthnError) {
				if (e.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") {
					return {
						data: null,
						error: {
							code: e.code,
							message: PASSKEY_ERROR_CODES.PREVIOUSLY_REGISTERED.message,
							status: 400,
							statusText: "BAD_REQUEST",
						},
					};
				}
				if (e.code === "ERROR_CEREMONY_ABORTED") {
					return {
						data: null,
						error: {
							code: e.code,
							message: PASSKEY_ERROR_CODES.REGISTRATION_CANCELLED.message,
							status: 400,
							statusText: "BAD_REQUEST",
						},
					};
				}
				return {
					data: null,
					error: {
						code: e.code,
						message: e.message,
						status: 400,
						statusText: "BAD_REQUEST",
					},
				};
			}
			return {
				data: null,
				error: {
					code: "UNKNOWN_ERROR",
					message:
						e instanceof Error
							? e.message
							: PASSKEY_ERROR_CODES.UNKNOWN_ERROR.message,
					status: 500,
					statusText: "INTERNAL_SERVER_ERROR",
				},
			};
		}
	};

	return {
		signIn: {
			/**
			 * Sign in with a registered passkey
			 */
			passkey: signInPasskey,
		},
		passkey: {
			/**
			 * Add a passkey to the user account
			 */
			addPasskey: registerPasskey,
			/**
			 * Ask the signed-in user to confirm an action with one of their
			 * passkeys. Send `data.response` to the server route that performs
			 * the action, and verify it there with `auth.api.verifyPasskeyStepUp`.
			 */
			stepUp: stepUpPasskey,
		},
		/**
		 * Inferred Internal Types
		 */
		$Infer: {} as {
			Passkey: Passkey;
		},
	};
};

export const passkeyClient = () => {
	const $listPasskeys = atom<any>();
	return {
		id: "passkey",
		version: PACKAGE_VERSION,
		$InferServerPlugin: {} as ReturnType<typeof passkey>,
		getActions: ($fetch, $store) =>
			getPasskeyActions($fetch, {
				$listPasskeys,
				$store,
			}),
		getAtoms($fetch) {
			const listPasskeys = useAuthQuery<Passkey[]>(
				$listPasskeys,
				"/passkey/list-user-passkeys",
				$fetch,
				{
					method: "GET",
				},
			);
			return {
				listPasskeys,
				$listPasskeys,
			};
		},
		pathMethods: {
			"/passkey/register": "POST",
			"/passkey/authenticate": "POST",
		},
		atomListeners: [
			{
				matcher(path) {
					return (
						path === "/passkey/verify-registration" ||
						path === "/passkey/delete-passkey" ||
						path === "/passkey/update-passkey" ||
						path === "/sign-out"
					);
				},
				signal: "$listPasskeys",
			},
			{
				matcher: (path) => path === "/passkey/verify-authentication",
				signal: "$sessionSignal",
			},
		],
		$ERROR_CODES: PASSKEY_ERROR_CODES,
	} satisfies BetterAuthClientPlugin;
};

export type * from "@simplewebauthn/server";
export * from "./error-codes";
export type {
	Passkey,
	PasskeyAuthenticationOptions,
	PasskeyExtensionsResolver,
	PasskeyOptions,
	PasskeyRegistrationOptions,
	PasskeyRegistrationUser,
	WebAuthnChallengeValue,
} from "./types";
