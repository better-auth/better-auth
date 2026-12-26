import type { GenericEndpointContext } from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { getAuthStateVerificationIdentifier } from "@better-auth/core/utils/state";
import * as z from "zod";
import { expireCookie } from "./cookies";
import {
	generateRandomString,
	symmetricDecrypt,
	symmetricEncrypt,
} from "./crypto";
import { derivePurposeKey } from "./crypto/purpose";

const stateDataSchema = z.looseObject({
	callbackURL: z.string(),
	codeVerifier: z.string(),
	errorURL: z.string().optional(),
	newUserURL: z.string().optional(),
	expiresAt: z.number(),
	/**
	 * CSRF nonce returned to the OAuth provider. When using cookie state storage,
	 * this must match the callback `state` query parameter.
	 */
	oauthState: z.string().optional(),
	link: z
		.object({
			email: z.string(),
			userId: z.coerce.string(),
			encryptedSessionToken: z.string().optional(),
		})
		.optional(),
	requestSignUp: z.boolean().optional(),
	/**
	 * OIDC nonce sent as the authorization request `nonce` parameter when the
	 * provider requires an ID token to be bound to this redirect flow.
	 */
	idTokenNonce: z.string().optional(),
	/**
	 * Server-controlled values that ride the state across the provider redirect.
	 * Populated only by `generateState` from `addOAuthServerContext`, never from
	 * the request body, so it is safe to trust on the callback.
	 */
	serverContext: z.record(z.string(), z.unknown()).optional(),
});

export type StateData = z.infer<typeof stateDataSchema>;

// Re-exported for backward compatibility: `better-auth` has exported this from its root.
export { getAuthStateVerificationIdentifier };

export const INTERNAL_STATE_KEYS: ReadonlySet<string> = new Set(
	Object.keys(stateDataSchema.shape),
);

export type StateErrorCode =
	| "state_generation_error"
	| "state_not_found"
	| "state_invalid"
	| "state_mismatch"
	| "state_security_mismatch";

export class StateError extends BetterAuthError {
	code: string;
	details?: Record<string, any>;
	/**
	 * The per-flow `errorCallbackURL` recovered from the parsed state, when the
	 * failure happened after the state was successfully parsed (for example a
	 * nonce or state-cookie mismatch). It was origin-validated at sign-in, so
	 * the callback can safely redirect there instead of the default error page.
	 * Absent when the state could not be parsed at all.
	 */
	errorURL?: string;

	constructor(
		message: string,
		options: ErrorOptions & {
			code: StateErrorCode;
			details?: Record<string, any>;
			errorURL?: string;
		},
	) {
		super(message, options);
		this.code = options.code;
		this.details = options.details;
		this.errorURL = options.errorURL;
	}
}

export async function generateGenericState(
	c: GenericEndpointContext,
	stateData: StateData,
	settings?: { cookieName: string },
) {
	const state = generateRandomString(32);
	const storeStateStrategy = c.context.oauthConfig.storeStateStrategy;

	// Cookie strategy:
	//
	// State data is encrypted into the cookie
	// no verification record created
	if (storeStateStrategy === "cookie") {
		const payload: StateData = { ...stateData, oauthState: state };
		const encryptedData = await symmetricEncrypt({
			key: derivePurposeKey(c.context.secretConfig, "oauth-state-cookie"),
			data: JSON.stringify(payload),
		});

		const stateCookie = c.context.createAuthCookie(
			settings?.cookieName ?? "oauth_state",
			{
				maxAge: 10 * 60, // 10 minutes
			},
		);

		c.setCookie(stateCookie.name, encryptedData, stateCookie.attributes);

		return {
			state,
			codeVerifier: stateData.codeVerifier,
		};
	}

	// Database strategy:
	//
	// state is stored in a signed cookie and sent via OAuth URL
	// the adapter hashes it at rest when storeIdentifier is set
	const stateCookie = c.context.createAuthCookie(
		settings?.cookieName ?? "state",
		{
			maxAge: 5 * 60, // 5 minutes
		},
	);

	await c.setSignedCookie(
		stateCookie.name,
		state,
		c.context.secret,
		stateCookie.attributes,
	);

	const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

	const verification = await c.context.internalAdapter.createVerificationValue({
		value: JSON.stringify({
			...stateData,
			oauthState: state,
		} satisfies StateData),
		identifier: getAuthStateVerificationIdentifier(state),
		expiresAt,
	});

	if (!verification) {
		throw new StateError(
			"Unable to create verification. Make sure the database adapter is properly working and there is a verification table in the database",
			{
				code: "state_generation_error",
			},
		);
	}

	// Return the plain state, not verification.identifier.
	// The adapter hashes it for DB storage when storeIdentifier is "hashed",
	// so returning verification.identifier would cause double-hashing on lookup.
	return {
		state,
		codeVerifier: stateData.codeVerifier,
	};
}

/**
 * Expiry gate shared by both state strategies.
 *
 * `consumeVerificationValue` treats a row past its `expiresAt` as already
 * invalid and returns `null`, so the database strategy has to check expiry
 * before consuming: otherwise an expired state would be reported as a generic
 * "verification not found" mismatch instead of `Invalid state: request expired`.
 */
function assertStateNotExpired(parsedData: StateData) {
	if (parsedData.expiresAt < Date.now()) {
		throw new StateError("Invalid state: request expired", {
			code: "state_mismatch",
			details: {
				expiresAt: parsedData.expiresAt,
			},
			errorURL: parsedData.errorURL,
		});
	}
}

export async function parseGenericState(
	c: GenericEndpointContext,
	state: string | undefined,
	settings?: { cookieName?: string; skipStateCookieCheck?: boolean },
) {
	if (!state) {
		throw new StateError("State not found in OAuth callback", {
			code: "state_not_found",
		});
	}

	const storeStateStrategy = c.context.oauthConfig.storeStateStrategy;
	let parsedData: StateData;

	if (storeStateStrategy === "cookie") {
		// Retrieve state data from encrypted cookie
		const stateCookie = c.context.createAuthCookie(
			settings?.cookieName ?? "oauth_state",
		);
		const encryptedData = c.getCookie(stateCookie.name);

		if (!encryptedData) {
			throw new StateError("State mismatch: auth state cookie not found", {
				code: "state_mismatch",
				details: { state },
			});
		}

		try {
			const decryptedData = await symmetricDecrypt({
				key: derivePurposeKey(c.context.secretConfig, "oauth-state-cookie"),
				data: encryptedData,
			});

			parsedData = stateDataSchema.parse(JSON.parse(decryptedData));
		} catch (error) {
			throw new StateError(
				"State invalid: Failed to decrypt or parse auth state",
				{
					code: "state_invalid",
					details: { state },
					cause: error,
				},
			);
		}

		if (!parsedData.oauthState || parsedData.oauthState !== state) {
			throw new StateError(
				"State mismatch: OAuth state parameter does not match stored state",
				{
					code: "state_security_mismatch",
					details: { state },
					errorURL: parsedData.errorURL,
				},
			);
		}

		// Clear the cookie after successful parsing
		expireCookie(c, stateCookie);

		assertStateNotExpired(parsedData);
	} else {
		// Default: database strategy
		const data = await c.context.internalAdapter.findVerificationValue(
			getAuthStateVerificationIdentifier(state),
		);
		if (!data) {
			throw new StateError("State mismatch: verification not found", {
				code: "state_mismatch",
				details: { state },
			});
		}

		parsedData = stateDataSchema.parse(JSON.parse(data.value));

		if (
			parsedData.oauthState !== undefined &&
			parsedData.oauthState !== state
		) {
			throw new StateError(
				"State mismatch: OAuth state parameter does not match stored state",
				{
					code: "state_security_mismatch",
					details: { state },
					errorURL: parsedData.errorURL,
				},
			);
		}

		const stateCookie = c.context.createAuthCookie(
			settings?.cookieName ?? "state",
		);

		const stateCookieValue = await c.getSignedCookie(
			stateCookie.name,
			c.context.secret,
		);

		/**
		 * This is generally cause security issue and should only be used in
		 * dev or staging environments. It's currently used by the oauth-proxy
		 * plugin
		 *
		 * Also used by SAML relay state parsing via settings.skipStateCookieCheck,
		 * where the IdP POST is typically cross-origin and SameSite=Lax cookies
		 * are not sent.
		 */
		const skipStateCookieCheck =
			settings?.skipStateCookieCheck ??
			c.context.oauthConfig.skipStateCookieCheck;
		if (
			!skipStateCookieCheck &&
			(!stateCookieValue || stateCookieValue !== state)
		) {
			throw new StateError("State mismatch: State not persisted correctly", {
				code: "state_security_mismatch",
				details: { state },
				errorURL: parsedData.errorURL,
			});
		}

		expireCookie(c, stateCookie);

		assertStateNotExpired(parsedData);

		// Consume the row atomically instead of reading it above and deleting it
		// here: two callbacks that pass every check above would otherwise both
		// complete the flow, because neither `findVerificationValue` nor
		// `deleteVerificationByIdentifier` gates the other.
		const consumed = await c.context.internalAdapter.consumeVerificationValue(
			getAuthStateVerificationIdentifier(state),
		);
		if (!consumed) {
			assertStateNotExpired(parsedData);
			throw new StateError("State mismatch: verification not found", {
				code: "state_mismatch",
				details: { state },
				errorURL: parsedData.errorURL,
			});
		}
	}

	return parsedData;
}
