import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { findAllPages, isUniqueViolation } from "@better-auth/core/db/internal";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { base64 } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import type {
	AuthenticationExtensionsClientInputs,
	AuthenticationResponseJSON,
	AuthenticatorTransportFuture,
	VerifiedAuthenticationResponse,
} from "@simplewebauthn/server";
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import {
	freshSessionMiddleware,
	getAuthoritativeSessionFromCtx,
	getSessionFromCtx,
	isStateful,
	requireResourceOwnership,
	sensitiveSessionMiddleware,
	sessionMiddleware,
} from "better-auth/api";
import { getSignedCookie, setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import type { OpenAPIParameter } from "better-call";
import * as z from "zod";
import { PASSKEY_ERROR_CODES } from "./error-codes";
import type {
	Passkey,
	PasskeyExtensionsResolver,
	PasskeyPluginOptions,
	PasskeyRegistrationUser,
	WebAuthnChallengeValue,
} from "./types";
import { getExpectedOrigins, getExpectedRPID, resolveRPID } from "./utils";

type PasskeyCeremony = "registration" | "authentication" | "step-up";

/**
 * The stored challenge value tagged with the ceremony that minted it.
 * Every ceremony shares one cookie and one challenge row, so each verifier
 * must reject a challenge minted by another ceremony.
 */
type StoredChallengeValue = WebAuthnChallengeValue & {
	type?: PasskeyCeremony;
	registrationSource?:
		| { type: "session"; tokenHash: string }
		| { type: "resolver" };
	/**
	 * The RP ID an `rpID` function chose for the options, so the verify request
	 * cannot choose another one.
	 */
	rpID?: string;
	/**
	 * For step-up, a digest of the session token the options were issued to.
	 */
	sessionTokenHash?: string;
	/**
	 * For step-up, the action the options were requested for.
	 */
	action?: string;
	/**
	 * For a registration with `stepUp.enabled`, the
	 * challenge an existing passkey of the user must sign first.
	 */
	stepUpChallenge?: string;
};

/**
 * Challenge rows are readable by hooks and exports, so they hold a digest of
 * the session token rather than the token itself.
 */
const hashSessionToken = (token: string) =>
	createHash("SHA-256", "base64urlnopad").digest(token);

const listUserPasskeys = (
	context: Pick<AuthContext, "adapter" | "options">,
	userId: string,
) =>
	findAllPages<Passkey>(
		context.adapter,
		{
			model: "passkey",
			where: [{ field: "userId", value: userId }],
		},
		{
			defaultPageSize: context.options.advanced?.database?.defaultFindManyLimit,
		},
	);

async function registrationSourceMatches(
	source: StoredChallengeValue["registrationSource"],
	sessionToken: string | undefined,
) {
	if (source?.type === "resolver") return true;
	if (source?.type !== "session" || !sessionToken) return false;
	return source.tokenHash === (await hashSessionToken(sessionToken));
}

/**
 * How a registration that does not require a session started: from a
 * session, bound by its digest, or through `resolveUser`. Nothing is recorded
 * when a session is required or sessions are not stored.
 */
async function registrationSourceFor(
	recordSource: boolean,
	sessionToken: string | undefined,
): Promise<StoredChallengeValue["registrationSource"]> {
	if (!recordSource) return undefined;
	if (!sessionToken) return { type: "resolver" };
	return {
		type: "session",
		tokenHash: await hashSessionToken(sessionToken),
	};
}

type WithRequired<T, K extends keyof T> = T & { [P in K]-?: T[P] };

type RequiredPassKeyOptions = WithRequired<PasskeyPluginOptions, "advanced"> & {
	advanced: Required<PasskeyPluginOptions["advanced"]>;
};

const expectedOriginUnavailable = (ctx: GenericEndpointContext) => {
	ctx.context.logger.error(PASSKEY_ERROR_CODES.ORIGIN_NOT_CONFIGURED.message);
	return APIError.from(
		"INTERNAL_SERVER_ERROR",
		PASSKEY_ERROR_CODES.ORIGIN_NOT_CONFIGURED,
	);
};

const rpIDNotAllowed = (ctx: GenericEndpointContext) => {
	ctx.context.logger.error(PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED.message);
	return APIError.from("BAD_REQUEST", PASSKEY_ERROR_CODES.RP_ID_NOT_ALLOWED);
};

/**
 * The user verification requirement for one ceremony, both requested in its
 * options and enforced by its verifier.
 */
const getUserVerification = (
	opts: PasskeyPluginOptions,
	ceremony: PasskeyCeremony,
) =>
	ceremony === "step-up"
		? (opts.stepUp?.userVerification ?? "required")
		: (opts[ceremony]?.userVerification ??
			opts.authenticatorSelection?.userVerification ??
			"preferred");

const toAllowCredentials = (passkeys: Passkey[]) =>
	passkeys.map((passkey) => ({
		id: passkey.credentialID,
		transports: passkey.transports?.split(
			",",
		) as AuthenticatorTransportFuture[],
	}));

/**
 * Stores a challenge for a later verify request and points the signed
 * challenge cookie at it.
 */
async function storeChallenge(
	ctx: GenericEndpointContext,
	opts: RequiredPassKeyOptions,
	maxAgeInSeconds: number,
	data: StoredChallengeValue,
) {
	const verificationToken = generateRandomString(32);
	const webAuthnCookie = ctx.context.createAuthCookie(
		opts.advanced.webAuthnChallengeCookie,
	);
	const verification =
		await ctx.context.internalAdapter.createVerificationValue({
			identifier: verificationToken,
			value: JSON.stringify(data),
			expiresAt: new Date(Date.now() + maxAgeInSeconds * 1000),
		});
	if (!verification) {
		throw APIError.from(
			"INTERNAL_SERVER_ERROR",
			BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
		);
	}
	await ctx.setSignedCookie(
		webAuthnCookie.name,
		verificationToken,
		ctx.context.secret,
		{
			...webAuthnCookie.attributes,
			maxAge: maxAgeInSeconds,
		},
	);
}

async function hasOtherPasskeyWithCredentialId(
	adapter: Pick<DBAdapter, "findMany">,
	credentialID: string,
	passkeyId: string,
): Promise<boolean> {
	const rows = await adapter.findMany<Passkey>({
		model: "passkey",
		where: [{ field: "credentialID", value: credentialID }],
		limit: 2,
	});
	return rows.some((row) => String(row.id) !== String(passkeyId));
}

/**
 * Resolves a single passkey by `credentialID` globally across all users.
 * Rejects ambiguous duplicate `credentialID` rows rather than silently picking
 * an arbitrary record.
 */
async function findUniquePasskeyByCredentialId(
	ctx: GenericEndpointContext,
	credentialID: string,
	expectedUserId?: string,
): Promise<Passkey | null> {
	const adapter = await getCurrentAdapter(ctx.context.adapter);
	const passkeys = await adapter.findMany<Passkey>({
		model: "passkey",
		where: [{ field: "credentialID", value: credentialID }],
		limit: 2,
	});
	if (passkeys.length > 1) {
		ctx.context.logger.error(
			"Rejected passkey assertion due to duplicate credentialID records",
			{ credentialID },
		);
		throw APIError.from(
			"UNAUTHORIZED",
			PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
		);
	}
	const passkey = passkeys[0] ?? null;
	if (!passkey) {
		return null;
	}
	if (expectedUserId !== undefined && passkey.userId !== expectedUserId) {
		return null;
	}
	return passkey;
}

/**
 * Saves a verified signature counter. Only a larger value is written, so a
 * concurrent verification that finishes later cannot move it back.
 */
const saveCounter = (
	ctx: GenericEndpointContext,
	passkey: Passkey,
	newCounter: number,
) =>
	ctx.context.adapter.updateMany({
		model: "passkey",
		where: [
			{ field: "id", value: passkey.id },
			{ field: "counter", operator: "lt", value: newCounter },
		],
		update: { counter: newCounter },
	});

/**
 * Verifies a passkey assertion against the challenge in the signed cookie,
 * which it consumes. `findPasskey` decides which credentials can answer, and
 * `checkChallenge` rejects a challenge before any passkey is read.
 */
async function verifyAssertion(
	ctx: GenericEndpointContext,
	options: RequiredPassKeyOptions,
	{
		ceremony,
		response,
		findPasskey,
		checkChallenge,
	}: {
		ceremony: "authentication" | "step-up";
		response: AuthenticationResponseJSON;
		findPasskey: (credentialID: string) => Promise<Passkey | null>;
		checkChallenge?: (challenge: StoredChallengeValue) => Promise<void>;
	},
) {
	const expectedOrigin = getExpectedOrigins(
		options,
		ctx,
		response?.response?.clientDataJSON,
	);
	if (!expectedOrigin) {
		throw expectedOriginUnavailable(ctx);
	}
	if (expectedOrigin.length === 0) {
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
		);
	}
	const webAuthnCookie = ctx.context.createAuthCookie(
		options.advanced.webAuthnChallengeCookie,
	);
	const verificationToken = await getSignedCookie(ctx, webAuthnCookie.name);
	if (!verificationToken) {
		throw APIError.from("BAD_REQUEST", PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND);
	}
	const data =
		await ctx.context.internalAdapter.consumeVerificationValue(
			verificationToken,
		);
	if (!data) {
		throw APIError.from("BAD_REQUEST", PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND);
	}
	const challenge = JSON.parse(data.value) as StoredChallengeValue;
	if (challenge.type !== ceremony) {
		throw APIError.from("BAD_REQUEST", PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND);
	}
	await checkChallenge?.(challenge);
	const passkey = await findPasskey(response.id);
	if (!passkey) {
		throw APIError.from("UNAUTHORIZED", PASSKEY_ERROR_CODES.PASSKEY_NOT_FOUND);
	}
	const verification = await checkAssertion(ctx, options, {
		ceremony,
		response,
		expectedChallenge: challenge.expectedChallenge,
		expectedOrigin,
		storedRPID: challenge.rpID,
		passkey,
	});
	return { challenge, passkey, verification };
}

/**
 * Runs `stepUp.afterVerification`, then saves the passkey's signature counter.
 */
async function finishStepUp(
	ctx: GenericEndpointContext,
	options: RequiredPassKeyOptions,
	{
		passkey,
		verification,
		response,
		action,
	}: {
		passkey: Passkey;
		verification: VerifiedAuthenticationResponse;
		response: AuthenticationResponseJSON;
		action: string | undefined;
	},
) {
	try {
		await options.stepUp?.afterVerification?.({
			ctx,
			verification,
			passkey,
			clientData: response,
			action,
		});
		await saveCounter(ctx, passkey, verification.authenticationInfo.newCounter);
	} catch (e) {
		if (isAPIError(e)) throw e;
		ctx.context.logger.error("Failed to verify passkey step-up", e);
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
		);
	}
}

/**
 * Confirmations count only while passkey changes require one, or a session
 * alone could add a passkey and confirm with it.
 */
function assertStepUpEnabled(options: RequiredPassKeyOptions) {
	if (!options.stepUp?.enabled) {
		throw APIError.from("BAD_REQUEST", PASSKEY_ERROR_CODES.STEP_UP_NOT_ENABLED);
	}
}

/**
 * Verifies a step-up confirmation requested by the current session through
 * `/passkey/generate-step-up-options`. When `action` is set, the confirmation
 * must have been requested for it.
 */
async function verifySessionStepUp(
	ctx: GenericEndpointContext,
	options: RequiredPassKeyOptions,
	{
		response,
		action,
	}: {
		response: AuthenticationResponseJSON;
		action: string | undefined;
	},
) {
	const session = ctx.context.session;
	if (!session) {
		throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.SESSION_EXPIRED);
	}
	const { challenge, passkey, verification } = await verifyAssertion(
		ctx,
		options,
		{
			ceremony: "step-up",
			response,
			checkChallenge: async (challenge) => {
				if (
					challenge.userData.id !== session.user.id ||
					challenge.sessionTokenHash !==
						(await hashSessionToken(session.session.token))
				) {
					throw APIError.from(
						"BAD_REQUEST",
						PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND,
					);
				}
				if (action !== undefined && challenge.action !== action) {
					throw APIError.from(
						"BAD_REQUEST",
						PASSKEY_ERROR_CODES.STEP_UP_ACTION_MISMATCH,
					);
				}
			},
			findPasskey: (credentialID) =>
				findUniquePasskeyByCredentialId(ctx, credentialID, session.user.id),
		},
	);
	await finishStepUp(ctx, options, {
		passkey,
		verification,
		response,
		action: challenge.action,
	});
	return { passkey, verification };
}

/**
 * With `stepUp.enabled`, checks that one of the user's
 * existing passkeys signed the challenge issued with the registration options.
 */
async function verifyRegistrationStepUp(
	ctx: GenericEndpointContext,
	options: RequiredPassKeyOptions,
	{
		response,
		expectedChallenge,
		storedRPID,
		userId,
	}: {
		response: AuthenticationResponseJSON | undefined;
		expectedChallenge: string;
		storedRPID: string | undefined;
		userId: string;
	},
) {
	if (!response?.id) {
		throw APIError.from("FORBIDDEN", PASSKEY_ERROR_CODES.STEP_UP_REQUIRED);
	}
	const expectedOrigin = getExpectedOrigins(
		options,
		ctx,
		response.response?.clientDataJSON,
	);
	if (!expectedOrigin) {
		throw expectedOriginUnavailable(ctx);
	}
	if (expectedOrigin.length === 0) {
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
		);
	}
	const passkey = await findUniquePasskeyByCredentialId(
		ctx,
		response.id,
		userId,
	);
	if (!passkey) {
		throw APIError.from("UNAUTHORIZED", PASSKEY_ERROR_CODES.PASSKEY_NOT_FOUND);
	}
	const verification = await checkAssertion(ctx, options, {
		ceremony: "step-up",
		response,
		expectedChallenge,
		expectedOrigin,
		storedRPID,
		passkey,
	});
	await finishStepUp(ctx, options, {
		passkey,
		verification,
		response,
		action: "add-passkey",
	});
}

/**
 * Checks a passkey assertion signed by `passkey` against an issued challenge.
 */
async function checkAssertion(
	ctx: GenericEndpointContext,
	options: RequiredPassKeyOptions,
	{
		ceremony,
		response,
		expectedChallenge,
		expectedOrigin,
		storedRPID,
		passkey,
	}: {
		ceremony: "authentication" | "step-up";
		response: AuthenticationResponseJSON;
		expectedChallenge: string;
		expectedOrigin: string[];
		storedRPID: string | undefined;
		passkey: Passkey;
	},
) {
	try {
		const authBaseURL =
			typeof ctx.context.options.baseURL === "string"
				? ctx.context.options.baseURL
				: undefined;
		const expectedRPID = getExpectedRPID(options, authBaseURL, storedRPID);
		if (!expectedRPID) {
			throw rpIDNotAllowed(ctx);
		}
		const verification = await verifyAuthenticationResponse({
			response,
			expectedChallenge,
			expectedOrigin,
			expectedRPID,
			credential: {
				id: passkey.credentialID,
				publicKey: base64.decode(passkey.publicKey),
				counter: passkey.counter,
				transports: passkey.transports?.split(
					",",
				) as AuthenticatorTransportFuture[],
			},
			requireUserVerification:
				getUserVerification(options, ceremony) === "required",
		});
		if (!verification.verified) {
			throw APIError.from(
				"UNAUTHORIZED",
				PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
			);
		}
		return verification;
	} catch (e) {
		if (isAPIError(e)) throw e;
		ctx.context.logger.error("Failed to verify authentication", e);
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
		);
	}
}

const resolveExtensions = async (
	extensions: PasskeyExtensionsResolver | undefined,
	ctx: GenericEndpointContext,
): Promise<AuthenticationExtensionsClientInputs | undefined> => {
	if (!extensions) {
		return undefined;
	}
	if (typeof extensions === "function") {
		return await extensions({ ctx });
	}
	return extensions;
};

/**
 * Resolves who the passkey is registered for, and whether a session (rather
 * than `registration.resolveUser`) authorized the registration.
 */
const resolveRegistrationUser = async (
	opts: RequiredPassKeyOptions,
	ctx: GenericEndpointContext,
): Promise<{ user: PasskeyRegistrationUser; fromSession: boolean }> => {
	const requireSession = opts.registration?.requireSession ?? true;
	if (requireSession) {
		const session = ctx.context?.session;
		if (!session?.user?.id) {
			throw APIError.from("UNAUTHORIZED", PASSKEY_ERROR_CODES.SESSION_REQUIRED);
		}
		const sessionName = session.user.email || session.user.id;
		return {
			user: {
				id: session.user.id,
				name: sessionName,
				displayName: sessionName,
			},
			fromSession: true,
		};
	}

	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (session?.user?.id) {
		const sessionName = session.user.email || session.user.id;
		return {
			user: {
				id: session.user.id,
				name: sessionName,
				displayName: sessionName,
			},
			fromSession: true,
		};
	}

	if (!opts.registration?.resolveUser) {
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.RESOLVE_USER_REQUIRED,
		);
	}

	const resolvedUser = await opts.registration.resolveUser({
		ctx,
		context: ctx.query?.context ?? null,
	});

	if (!resolvedUser?.id || !resolvedUser?.name) {
		throw APIError.from(
			"BAD_REQUEST",
			PASSKEY_ERROR_CODES.RESOLVED_USER_INVALID,
		);
	}

	return { user: resolvedUser, fromSession: false };
};

// WebAuthn caps the user handle at 64 bytes.
const MAX_USER_HANDLE_BYTES = 64;

const resolveUserHandle = async (
	opts: RequiredPassKeyOptions,
	ctx: GenericEndpointContext,
	user: PasskeyRegistrationUser,
) => {
	const getUserHandle = opts.registration?.getUserHandle;
	if (!getUserHandle) {
		return new TextEncoder().encode(generateRandomString(32, "a-z", "0-9"));
	}
	const value: unknown = await getUserHandle({ ctx, user });
	// Callers without type checking can return a non-string, which would
	// otherwise be stringified into a handle such as "null".
	const userHandle =
		typeof value === "string" ? new TextEncoder().encode(value) : null;
	if (
		!userHandle ||
		userHandle.byteLength === 0 ||
		userHandle.byteLength > MAX_USER_HANDLE_BYTES
	) {
		// Only the server's callback produces the handle.
		ctx.context.logger.error(PASSKEY_ERROR_CODES.INVALID_USER_HANDLE.message);
		throw APIError.from(
			"INTERNAL_SERVER_ERROR",
			PASSKEY_ERROR_CODES.INVALID_USER_HANDLE,
		);
	}
	return userHandle;
};

const generatePasskeyQuerySchema = z
	.object({
		authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
		/**
		 * Overrides the WebAuthn user name, which is the account name an
		 * authenticator shows for the passkey.
		 *
		 * @deprecated `addPasskey({ name })` no longer sends this. The
		 * account name defaults to the user's email, or the user ID.
		 */
		name: z.string().optional(),
		context: z.string().optional(),
	})
	.optional();

const generatePasskeyRegistrationOptionsOpenAPIParameters: OpenAPIParameter[] =
	[
		{
			name: "authenticatorAttachment",
			in: "query",
			required: false,
			description: `Type of authenticator to use for registration.
                          "platform" for device-specific authenticators,
                          "cross-platform" for authenticators that can be used across devices.`,
			schema: {
				type: "string",
				enum: ["platform", "cross-platform"],
			},
		},
		{
			name: "name",
			in: "query",
			required: false,
			description: `Deprecated. Overrides the WebAuthn user name, which is the account name an authenticator shows for the passkey.
                          Defaults to the user's email, or the user ID. This does not set the passkey label.`,
			schema: {
				type: "string",
			},
		},
		{
			name: "context",
			in: "query",
			required: false,
			description: "Optional context for passkey-first registration flows.",
			schema: {
				type: "string",
			},
		},
	];

export const generatePasskeyRegistrationOptions = (
	opts: RequiredPassKeyOptions,
	{ maxAgeInSeconds }: { maxAgeInSeconds: number },
) => {
	const requireSession = opts.registration?.requireSession ?? true;
	return createAuthEndpoint(
		"/passkey/generate-register-options",
		{
			method: "GET",
			use: requireSession
				? [sensitiveSessionMiddleware, freshSessionMiddleware]
				: [],
			query: generatePasskeyQuerySchema,
			metadata: {
				openapi: {
					operationId: "generatePasskeyRegistrationOptions",
					description: "Generate registration options for a new passkey",
					parameters: generatePasskeyRegistrationOptionsOpenAPIParameters,
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											challenge: {
												type: "string",
											},
											rp: {
												type: "object",
												properties: {
													name: {
														type: "string",
													},
													id: {
														type: "string",
													},
												},
											},
											user: {
												type: "object",
												properties: {
													id: {
														type: "string",
													},
													name: {
														type: "string",
													},
													displayName: {
														type: "string",
													},
												},
											},
											pubKeyCredParams: {
												type: "array",
												items: {
													type: "object",
													properties: {
														type: {
															type: "string",
														},
														alg: {
															type: "number",
														},
													},
												},
											},
											timeout: {
												type: "number",
											},
											excludeCredentials: {
												type: "array",
												items: {
													type: "object",
													properties: {
														id: {
															type: "string",
														},
														type: {
															type: "string",
														},
														transports: {
															type: "array",
															items: {
																type: "string",
															},
														},
													},
												},
											},
											authenticatorSelection: {
												type: "object",
												properties: {
													authenticatorAttachment: {
														type: "string",
													},
													requireResidentKey: {
														type: "boolean",
													},
													userVerification: {
														type: "string",
													},
												},
											},
											attestation: {
												type: "string",
											},

											extensions: {
												type: "object",
											},
											stepUp: {
												type: "object",
												description:
													"Authentication options an existing passkey must sign before this one is added. Present only when `stepUp.enabled` is `true` and the user already has a passkey.",
												properties: {
													challenge: { type: "string" },
													rpId: { type: "string" },
													timeout: { type: "number" },
													userVerification: { type: "string" },
													allowCredentials: {
														type: "array",
														items: {
															type: "object",
															properties: {
																id: { type: "string" },
																type: { type: "string" },
																transports: {
																	type: "array",
																	items: { type: "string" },
																},
															},
														},
													},
													extensions: { type: "object" },
												},
											},
										},
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const { user, fromSession } = await resolveRegistrationUser(opts, ctx);
			const sessionToken = ctx.context.session?.session?.token;
			const userPasskeys = await listUserPasskeys(ctx.context, user.id);
			// A session alone must not add the passkey that later confirms
			// actions, so the first one needs the app's own check. Existing
			// passkeys confirm later ones through the `stepUp` options below.
			if (
				opts.stepUp?.enabled &&
				fromSession &&
				!userPasskeys.length &&
				(await opts.stepUp.authorizeFirstPasskey?.({
					ctx,
					user,
					context: ctx.query?.context ?? null,
				})) !== true
			) {
				throw APIError.from(
					"FORBIDDEN",
					PASSKEY_ERROR_CODES.FIRST_PASSKEY_AUTHORIZATION_REQUIRED,
				);
			}
			const registrationExtensions = await resolveExtensions(
				opts.registration?.extensions,
				ctx,
			);
			const userID = await resolveUserHandle(opts, ctx, user);
			const baseURLString =
				typeof ctx.context.options.baseURL === "string"
					? ctx.context.options.baseURL
					: undefined;
			const rpID = await resolveRPID(opts, ctx, baseURLString);
			if (!rpID) {
				throw rpIDNotAllowed(ctx);
			}
			const options = await generateRegistrationOptions({
				supportedAlgorithmIDs: opts.registration?.supportedAlgorithmIDs && [
					...opts.registration.supportedAlgorithmIDs,
				],
				rpName: opts.rpName || ctx.context.appName,
				rpID,
				userID,
				userName: ctx.query?.name || user.name || user.id,
				userDisplayName: user.displayName || user.name || user.id,
				attestationType: "none",
				excludeCredentials: userPasskeys.map((passkey) => ({
					id: passkey.credentialID,
					transports: passkey.transports?.split(
						",",
					) as AuthenticatorTransportFuture[],
				})),
				authenticatorSelection: {
					residentKey: "preferred",
					...(opts.authenticatorSelection || {}),
					...(ctx.query?.authenticatorAttachment
						? {
								authenticatorAttachment: ctx.query.authenticatorAttachment,
							}
						: {}),
					userVerification: getUserVerification(opts, "registration"),
				},
				extensions: registrationExtensions,
			});
			const stepUp =
				opts.stepUp?.enabled && userPasskeys.length
					? await generateAuthenticationOptions({
							rpID,
							userVerification: getUserVerification(opts, "step-up"),
							allowCredentials: toAllowCredentials(userPasskeys),
							extensions: await resolveExtensions(opts.stepUp?.extensions, ctx),
						})
					: undefined;
			const verificationToken = generateRandomString(32);
			const webAuthnCookie = ctx.context.createAuthCookie(
				opts.advanced.webAuthnChallengeCookie,
			);
			const expirationTime = new Date(Date.now() + maxAgeInSeconds * 1000);
			const verification =
				await ctx.context.internalAdapter.createVerificationValue({
					identifier: verificationToken,
					value: JSON.stringify({
						type: "registration",
						registrationSource: await registrationSourceFor(
							!requireSession && isStateful(ctx),
							sessionToken,
						),
						expectedChallenge: options.challenge,
						rpID: typeof opts.rpID === "function" ? rpID : undefined,
						userData: {
							id: user.id,
							name: user.name,
							displayName: user.displayName,
						},
						context: ctx.query?.context ?? null,
						stepUpChallenge: stepUp?.challenge,
					} satisfies StoredChallengeValue),
					expiresAt: expirationTime,
				});
			if (!verification) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
				);
			}
			await ctx.setSignedCookie(
				webAuthnCookie.name,
				verificationToken,
				ctx.context.secret,
				{
					...webAuthnCookie.attributes,
					maxAge: maxAgeInSeconds,
				},
			);
			return ctx.json(stepUp ? { ...options, stepUp } : options, {
				status: 200,
			});
		},
	);
};

export const generatePasskeyAuthenticationOptions = (
	opts: RequiredPassKeyOptions,
	{ maxAgeInSeconds }: { maxAgeInSeconds: number },
) =>
	createAuthEndpoint(
		"/passkey/generate-authenticate-options",
		{
			method: "GET",
			metadata: {
				openapi: {
					operationId: "passkeyGenerateAuthenticateOptions",
					description: "Generate authentication options for a passkey",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											challenge: {
												type: "string",
											},
											rp: {
												type: "object",
												properties: {
													name: {
														type: "string",
													},
													id: {
														type: "string",
													},
												},
											},
											user: {
												type: "object",
												properties: {
													id: {
														type: "string",
													},
													name: {
														type: "string",
													},
													displayName: {
														type: "string",
													},
												},
											},
											timeout: {
												type: "number",
											},
											allowCredentials: {
												type: "array",
												items: {
													type: "object",
													properties: {
														id: {
															type: "string",
														},
														type: {
															type: "string",
														},
														transports: {
															type: "array",
															items: {
																type: "string",
															},
														},
													},
												},
											},
											userVerification: {
												type: "string",
											},
											authenticatorSelection: {
												type: "object",
												properties: {
													authenticatorAttachment: {
														type: "string",
													},
													requireResidentKey: {
														type: "boolean",
													},
													userVerification: {
														type: "string",
													},
												},
											},
											extensions: {
												type: "object",
											},
										},
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = await getSessionFromCtx(ctx);
			let userPasskeys: Passkey[] = [];
			if (session) {
				userPasskeys = await listUserPasskeys(ctx.context, session.user.id);
			}
			const baseURLString =
				typeof ctx.context.options.baseURL === "string"
					? ctx.context.options.baseURL
					: undefined;
			const authenticationExtensions = await resolveExtensions(
				opts.authentication?.extensions,
				ctx,
			);
			const rpID = await resolveRPID(opts, ctx, baseURLString);
			if (!rpID) {
				throw rpIDNotAllowed(ctx);
			}
			const options = await generateAuthenticationOptions({
				rpID,
				userVerification: getUserVerification(opts, "authentication"),
				extensions: authenticationExtensions,
				...(userPasskeys.length
					? { allowCredentials: toAllowCredentials(userPasskeys) }
					: {}),
			});
			await storeChallenge(ctx, opts, maxAgeInSeconds, {
				type: "authentication",
				expectedChallenge: options.challenge,
				rpID: typeof opts.rpID === "function" ? rpID : undefined,
				userData: {
					id: session?.user.id || "",
				},
			});
			return ctx.json(options, {
				status: 200,
			});
		},
	);

const verifyPasskeyRegistrationBodySchema = z.object({
	response: z.any(),
	name: z
		.string()
		.trim()
		.meta({
			description: "Name of the passkey",
		})
		.optional(),
	createSession: z
		.boolean()
		.meta({
			description: "Create a session after registering the passkey",
		})
		.optional(),
	stepUp: z
		.record(z.any(), z.any())
		.meta({
			description:
				"The response from an existing passkey to the `stepUp` options, required when the registration options include them",
		})
		.optional(),
});

const passkeyRegistrationResponseSchema = {
	type: "object",
	allOf: [
		{ $ref: "#/components/schemas/Passkey" },
		{
			type: "object",
			properties: {
				session: { $ref: "#/components/schemas/Session" },
				user: { $ref: "#/components/schemas/User" },
			},
		},
	],
} as const;

export const verifyPasskeyRegistration = (options: RequiredPassKeyOptions) => {
	const requireSession = options.registration?.requireSession ?? true;
	return createAuthEndpoint(
		"/passkey/verify-registration",
		{
			method: "POST",
			body: verifyPasskeyRegistrationBodySchema,
			use: requireSession
				? [sensitiveSessionMiddleware, freshSessionMiddleware]
				: [],
			metadata: {
				openapi: {
					operationId: "passkeyVerifyRegistration",
					description: "Verify registration of a new passkey",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: passkeyRegistrationResponseSchema,
								},
							},
						},
						400: {
							description: "Bad request",
						},
					},
				},
			},
		},
		async (ctx) => {
			const resp = ctx.body.response;
			const expectedOrigin = getExpectedOrigins(
				options,
				ctx,
				resp?.response?.clientDataJSON,
			);
			if (!expectedOrigin) {
				throw expectedOriginUnavailable(ctx);
			}
			if (expectedOrigin.length === 0) {
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.FAILED_TO_VERIFY_REGISTRATION,
				);
			}
			const webAuthnCookie = ctx.context.createAuthCookie(
				options.advanced.webAuthnChallengeCookie,
			);
			const verificationToken = await getSignedCookie(ctx, webAuthnCookie.name);
			if (!verificationToken) {
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND,
				);
			}

			const data =
				await ctx.context.internalAdapter.consumeVerificationValue(
					verificationToken,
				);
			if (!data) {
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND,
				);
			}
			const {
				type: ceremony,
				registrationSource,
				expectedChallenge,
				userData,
				context,
				rpID: storedRPID,
				stepUpChallenge,
			} = JSON.parse(data.value) as StoredChallengeValue;
			if (ceremony !== "registration") {
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.CHALLENGE_NOT_FOUND,
				);
			}

			const session = requireSession
				? ctx.context.session
				: await getAuthoritativeSessionFromCtx(ctx);
			if (
				!requireSession &&
				isStateful(ctx) &&
				!(await registrationSourceMatches(
					registrationSource,
					session?.session.token,
				))
			) {
				throw APIError.from(
					"UNAUTHORIZED",
					PASSKEY_ERROR_CODES.SESSION_REQUIRED,
				);
			}
			if (session?.user?.id && userData.id !== session.user.id) {
				throw APIError.from(
					"UNAUTHORIZED",
					PASSKEY_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY,
				);
			}
			if (stepUpChallenge) {
				await verifyRegistrationStepUp(ctx, options, {
					response: ctx.body.stepUp as AuthenticationResponseJSON | undefined,
					expectedChallenge: stepUpChallenge,
					storedRPID,
					userId: userData.id,
				});
			}

			try {
				const verifyBaseURL =
					typeof ctx.context.options.baseURL === "string"
						? ctx.context.options.baseURL
						: undefined;
				const expectedRPID = getExpectedRPID(
					options,
					verifyBaseURL,
					storedRPID,
				);
				if (!expectedRPID) {
					throw rpIDNotAllowed(ctx);
				}
				// The verifier throws on a rejected response (origin, user verification),
				// which is a client error, not a server failure.
				const verification = await verifyRegistrationResponse({
					supportedAlgorithmIDs: options.registration
						?.supportedAlgorithmIDs && [
						...options.registration.supportedAlgorithmIDs,
					],
					response: resp,
					expectedChallenge,
					expectedOrigin,
					expectedRPID,
					requireUserVerification:
						getUserVerification(options, "registration") === "required",
				}).catch((e) => {
					ctx.context.logger.error("Failed to verify registration", e);
					return null;
				});
				const registrationInfo = verification?.registrationInfo;
				if (!verification?.verified || !registrationInfo) {
					throw APIError.from(
						"BAD_REQUEST",
						PASSKEY_ERROR_CODES.FAILED_TO_VERIFY_REGISTRATION,
					);
				}
				const { aaguid, credentialDeviceType, credentialBackedUp, credential } =
					registrationInfo;
				// Check global credentialID uniqueness before running afterVerification
				// callbacks (which may create a new user in passkey-first flows).
				const preCheckAdapter = await getCurrentAdapter(ctx.context.adapter);
				const existingCredential = await preCheckAdapter.findMany<Passkey>({
					model: "passkey",
					where: [{ field: "credentialID", value: credential.id }],
					limit: 1,
				});
				if (existingCredential.length > 0) {
					throw APIError.from(
						"BAD_REQUEST",
						PASSKEY_ERROR_CODES.PREVIOUSLY_REGISTERED,
					);
				}

				const reconcileInsertedPasskey = async (
					targetAdapter: Pick<DBAdapter, "findMany" | "deleteMany">,
					createdPasskeyId: string,
					createdSessionToken?: string,
				) => {
					if (
						await hasOtherPasskeyWithCredentialId(
							targetAdapter,
							credential.id,
							createdPasskeyId,
						)
					) {
						await targetAdapter.deleteMany({
							model: "passkey",
							where: [{ field: "id", value: createdPasskeyId }],
						});
						if (createdSessionToken) {
							await ctx.context.internalAdapter.deleteSession(
								createdSessionToken,
							);
						}
						throw APIError.from(
							"BAD_REQUEST",
							PASSKEY_ERROR_CODES.PREVIOUSLY_REGISTERED,
						);
					}
				};

				let passkeyInsertUniqueViolation = false;
				const persistRegistration = async () => {
					passkeyInsertUniqueViolation = false;
					const resolvedUser: PasskeyRegistrationUser = {
						id: userData.id,
						name: userData.name || userData.id,
						displayName: userData.displayName,
					};
					let targetUserId = resolvedUser.id;
					let resolvedName = ctx.body.name || undefined;
					if (options.registration?.afterVerification) {
						const result = await options.registration.afterVerification({
							ctx,
							verification,
							user: resolvedUser,
							clientData: resp,
							context,
						});
						if (result?.userId) {
							if (typeof result.userId !== "string" || !result.userId) {
								throw APIError.from(
									"BAD_REQUEST",
									PASSKEY_ERROR_CODES.RESOLVED_USER_INVALID,
								);
							}
							if (session?.user?.id && result.userId !== session.user.id) {
								throw APIError.from(
									"UNAUTHORIZED",
									PASSKEY_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY,
								);
							}
							targetUserId = result.userId;
						}
						if (!resolvedName) {
							resolvedName = result?.name?.trim() || undefined;
						}
					}
					if (!targetUserId) {
						throw APIError.from(
							"BAD_REQUEST",
							PASSKEY_ERROR_CODES.RESOLVED_USER_INVALID,
						);
					}

					const user = ctx.body.createSession
						? await ctx.context.internalAdapter.findUserById(targetUserId)
						: null;
					if (ctx.body.createSession && !user) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							PASSKEY_ERROR_CODES.USER_NOT_FOUND,
						);
					}

					const baseAdapter = ctx.context.adapter;
					const adapter = await getCurrentAdapter(baseAdapter);
					// The confirmation covers the user the options were issued for. A
					// passkey going to another user, or options issued before the user
					// had a passkey, needs the owner to have no passkeys yet.
					if (
						options.stepUp?.enabled &&
						!(stepUpChallenge && targetUserId === userData.id) &&
						(await adapter.findOne<Passkey>({
							model: "passkey",
							where: [{ field: "userId", value: targetUserId }],
						}))
					) {
						throw APIError.from(
							"FORBIDDEN",
							PASSKEY_ERROR_CODES.STEP_UP_REQUIRED,
						);
					}
					// Re-check immediately before insert after hooks/callbacks so
					// interleaved registrations fail before creating a row.
					const existingBeforeInsert = await adapter.findMany<Passkey>({
						model: "passkey",
						where: [{ field: "credentialID", value: credential.id }],
						limit: 1,
					});
					if (existingBeforeInsert.length > 0) {
						throw APIError.from(
							"BAD_REQUEST",
							PASSKEY_ERROR_CODES.PREVIOUSLY_REGISTERED,
						);
					}
					const pubKey = base64.encode(credential.publicKey);
					let passkey: Passkey;
					try {
						passkey = await adapter.create<Omit<Passkey, "id">, Passkey>({
							model: "passkey",
							data: {
								name: resolvedName,
								userId: targetUserId,
								credentialID: credential.id,
								publicKey: pubKey,
								counter: credential.counter,
								deviceType: credentialDeviceType,
								transports: resp.response.transports?.join(",") ?? "",
								backedUp: credentialBackedUp,
								createdAt: new Date(),
								aaguid,
							},
						});
					} catch (error) {
						if (isUniqueViolation(error)) {
							passkeyInsertUniqueViolation = true;
						}
						throw error;
					}
					if (!passkey) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							PASSKEY_ERROR_CODES.FAILED_TO_VERIFY_REGISTRATION,
						);
					}
					await reconcileInsertedPasskey(adapter, passkey.id);
					if (!user) {
						if (adapter !== baseAdapter) {
							await queueAfterTransactionHook(
								async () => {
									await reconcileInsertedPasskey(baseAdapter, passkey.id);
								},
								{
									onError: (error) => {
										throw error;
									},
								},
							);
						}
						return { passkey };
					}

					const createdSession =
						await ctx.context.internalAdapter.createSession(
							targetUserId,
							undefined,
							undefined,
							undefined,
							{ deferSecondaryStorageWrites: true },
						);
					if (!createdSession) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							PASSKEY_ERROR_CODES.UNABLE_TO_CREATE_SESSION,
						);
					}
					if (adapter !== baseAdapter) {
						await queueAfterTransactionHook(
							async () => {
								await reconcileInsertedPasskey(
									baseAdapter,
									passkey.id,
									createdSession.token,
								);
							},
							{
								onError: (error) => {
									throw error;
								},
							},
						);
					}
					return { passkey, session: createdSession, user };
				};
				let registration: Awaited<ReturnType<typeof persistRegistration>>;
				try {
					registration = ctx.body.createSession
						? await runWithTransaction(ctx.context.adapter, persistRegistration)
						: await persistRegistration();
				} catch (error) {
					if (passkeyInsertUniqueViolation && isUniqueViolation(error)) {
						// Run the conflict lookup after any transaction opened here has
						// rolled back and released its connection; if still inside a
						// caller's outer transaction, query that transaction adapter only.
						const currentAdapter = await getCurrentAdapter(ctx.context.adapter);
						let hasConflict = false;
						try {
							const conflicting = await currentAdapter.findMany<Passkey>({
								model: "passkey",
								where: [{ field: "credentialID", value: credential.id }],
								limit: 1,
							});
							hasConflict = conflicting.length > 0;
						} catch {}
						if (hasConflict) {
							throw APIError.from(
								"BAD_REQUEST",
								PASSKEY_ERROR_CODES.PREVIOUSLY_REGISTERED,
							);
						}
					}
					throw error;
				}

				if (registration.session && registration.user) {
					await setSessionCookie(ctx, {
						session: registration.session,
						user: registration.user,
					});
					return ctx.json(
						{
							...registration.passkey,
							session: registration.session,
							user: registration.user,
						},
						{
							status: 200,
						},
					);
				}
				return ctx.json(registration.passkey, {
					status: 200,
				});
			} catch (e) {
				if (isAPIError(e)) throw e;
				ctx.context.logger.error("Failed to verify registration", e);
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					PASSKEY_ERROR_CODES.FAILED_TO_VERIFY_REGISTRATION,
				);
			}
		},
	);
};

const verifyPasskeyAuthenticationBodySchema = z.object({
	response: z.record(z.any(), z.any()),
});

export const verifyPasskeyAuthentication = (options: RequiredPassKeyOptions) =>
	createAuthEndpoint(
		"/passkey/verify-authentication",
		{
			method: "POST",
			body: verifyPasskeyAuthenticationBodySchema,
			metadata: {
				openapi: {
					operationId: "passkeyVerifyAuthentication",
					description: "Verify authentication of a passkey",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											session: {
												$ref: "#/components/schemas/Session",
											},
											user: {
												$ref: "#/components/schemas/User",
											},
										},
									},
								},
							},
						},
					},
				},
				$Infer: {
					body: {} as {
						response: AuthenticationResponseJSON;
					},
				},
			},
		},
		async (ctx) => {
			const resp = ctx.body.response as AuthenticationResponseJSON;
			const { passkey, verification } = await verifyAssertion(ctx, options, {
				ceremony: "authentication",
				response: resp,
				findPasskey: (credentialID) =>
					findUniquePasskeyByCredentialId(ctx, credentialID),
			});
			try {
				if (options.authentication?.afterVerification) {
					await options.authentication.afterVerification({
						ctx,
						verification,
						clientData: resp,
					});
				}

				await saveCounter(
					ctx,
					passkey,
					verification.authenticationInfo.newCounter,
				);
				const s = await ctx.context.internalAdapter.createSession(
					passkey.userId,
				);
				if (!s) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						PASSKEY_ERROR_CODES.UNABLE_TO_CREATE_SESSION,
					);
				}
				const user = await ctx.context.internalAdapter.findUserById(
					passkey.userId,
				);
				if (!user) {
					throw new APIError("INTERNAL_SERVER_ERROR", {
						message: "User not found",
					});
				}
				await setSessionCookie(ctx, {
					session: s,
					user,
				});

				return ctx.json(
					{
						session: s,
						user,
					},
					{
						status: 200,
					},
				);
			} catch (e) {
				if (isAPIError(e)) throw e;
				ctx.context.logger.error("Failed to verify authentication", e);
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.AUTHENTICATION_FAILED,
				);
			}
		},
	);

const stepUpActionSchema = z.string().min(1).max(256).meta({
	description:
		"The action the user is confirming, such as `close-account`. When the verifier passes an action, it must match.",
});

/**
 * ### Endpoint
 *
 * POST `/passkey/generate-step-up-options`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.generatePasskeyStepUpOptions`
 *
 * **client:**
 * `authClient.passkey.stepUp` runs the browser prompt with these options.
 *
 * Issues a challenge for the signed-in user to confirm an action with one of
 * their passkeys. Verify the result with `auth.api.verifyPasskeyStepUp` in the
 * server route that performs the action.
 */
export const generatePasskeyStepUpOptions = (
	opts: RequiredPassKeyOptions,
	{ maxAgeInSeconds }: { maxAgeInSeconds: number },
) =>
	createAuthEndpoint(
		"/passkey/generate-step-up-options",
		{
			method: "POST",
			body: z.object({ action: stepUpActionSchema.optional() }).optional(),
			use: [sensitiveSessionMiddleware],
			metadata: {
				openapi: {
					operationId: "passkeyGenerateStepUpOptions",
					description:
						"Generate options for the signed-in user to confirm an action with a passkey",
					responses: {
						200: {
							description:
								"WebAuthn request options listing the user's passkeys",
							content: {
								"application/json": {
									schema: { type: "object" },
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			assertStepUpEnabled(opts);
			const { session, user } = ctx.context.session;
			const userPasskeys = await listUserPasskeys(ctx.context, user.id);
			if (!userPasskeys.length) {
				throw APIError.from(
					"BAD_REQUEST",
					PASSKEY_ERROR_CODES.NO_PASSKEYS_REGISTERED,
				);
			}
			const baseURLString =
				typeof ctx.context.options.baseURL === "string"
					? ctx.context.options.baseURL
					: undefined;
			const rpID = await resolveRPID(opts, ctx, baseURLString);
			if (!rpID) {
				throw rpIDNotAllowed(ctx);
			}
			const options = await generateAuthenticationOptions({
				rpID,
				userVerification: getUserVerification(opts, "step-up"),
				extensions: await resolveExtensions(opts.stepUp?.extensions, ctx),
				allowCredentials: toAllowCredentials(userPasskeys),
			});
			await storeChallenge(ctx, opts, maxAgeInSeconds, {
				type: "step-up",
				expectedChallenge: options.challenge,
				rpID: typeof opts.rpID === "function" ? rpID : undefined,
				userData: { id: user.id },
				sessionTokenHash: await hashSessionToken(session.token),
				action: ctx.body?.action,
			});
			return ctx.json(options);
		},
	);

/**
 * ### API Methods
 *
 * **server:**
 * `auth.api.verifyPasskeyStepUp`
 *
 * Verifies that the signed-in user confirmed an action with one of their
 * passkeys, without creating a session. Call it from the server
 * route that performs the action, with the request headers and the response
 * from `authClient.passkey.stepUp`. It throws an `APIError` when the
 * confirmation fails, and each confirmation can be verified once.
 */
export const verifyPasskeyStepUp = (options: RequiredPassKeyOptions) =>
	createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: z.object({
				response: z.record(z.any(), z.any()),
				action: stepUpActionSchema.optional(),
			}),
			use: [sensitiveSessionMiddleware],
			metadata: {
				$Infer: {
					body: {} as {
						/**
						 * The passkey response from `authClient.passkey.stepUp`.
						 */
						response: AuthenticationResponseJSON;
						/**
						 * The action this route performs. When set, the options
						 * must have been requested for the same action.
						 */
						action?: string | undefined;
					},
				},
			},
		},
		async (ctx) => {
			assertStepUpEnabled(options);
			const { passkey, verification } = await verifySessionStepUp(
				ctx,
				options,
				{
					response: ctx.body.response as AuthenticationResponseJSON,
					action: ctx.body.action,
				},
			);
			return ctx.json({
				userId: ctx.context.session.user.id,
				passkeyId: passkey.id,
				userVerified: verification.authenticationInfo.userVerified,
			});
		},
	);

/**
 * ### Endpoint
 *
 * GET `/passkey/list-user-passkeys`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.listPasskeys`
 *
 * **client:**
 * `authClient.passkey.listUserPasskeys`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/passkey#api-method-passkey-list-user-passkeys)
 */
export const listPasskeys = createAuthEndpoint(
	"/passkey/list-user-passkeys",
	{
		method: "GET",
		use: [sessionMiddleware],
		metadata: {
			openapi: {
				description: "List all passkeys for the authenticated user",
				responses: {
					"200": {
						description: "Passkeys retrieved successfully",
						content: {
							"application/json": {
								schema: {
									type: "array",
									items: {
										$ref: "#/components/schemas/Passkey",
										required: [
											"id",
											"userId",
											"publicKey",
											"createdAt",
											"updatedAt",
										],
									},
									description:
										"Array of passkey objects associated with the user",
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		const passkeys = await listUserPasskeys(
			ctx.context,
			ctx.context.session.user.id,
		);
		return ctx.json(passkeys, {
			status: 200,
		});
	},
);

const deletePasskeyBodySchema = z.object({
	id: z.string().meta({
		description: 'The ID of the passkey to delete. Eg: "some-passkey-id"',
	}),
	stepUp: z
		.record(z.any(), z.any())
		.meta({
			description:
				'The response from `passkey.stepUp({ action: "delete-passkey" })`, required when `stepUp.enabled` is set',
		})
		.optional(),
});

/**
 * ### Endpoint
 *
 * POST `/passkey/delete-passkey`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.deletePasskey`
 *
 * **client:**
 * `authClient.passkey.deletePasskey`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/passkey#api-method-passkey-delete-passkey)
 */
export const deletePasskey = (options: RequiredPassKeyOptions) =>
	createAuthEndpoint(
		"/passkey/delete-passkey",
		{
			method: "POST",
			body: deletePasskeyBodySchema,
			use: [
				sessionMiddleware,
				requireResourceOwnership({
					model: "passkey",
					idParam: "id",
					idSource: "body",
					notFoundError: PASSKEY_ERROR_CODES.PASSKEY_NOT_FOUND,
					forbiddenStatus: "UNAUTHORIZED",
				}),
			],
			metadata: {
				openapi: {
					description: "Delete a specific passkey",
					responses: {
						"200": {
							description: "Passkey deleted successfully",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											status: {
												type: "boolean",
												description:
													"Indicates whether the deletion was successful",
											},
										},
										required: ["status"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			if (options.stepUp?.enabled) {
				const stepUp = ctx.body.stepUp as
					| AuthenticationResponseJSON
					| undefined;
				if (!stepUp?.id) {
					throw APIError.from(
						"FORBIDDEN",
						PASSKEY_ERROR_CODES.STEP_UP_REQUIRED,
					);
				}
				await verifySessionStepUp(ctx, options, {
					response: stepUp,
					action: "delete-passkey",
				});
			}
			await ctx.context.adapter.delete({
				model: "passkey",
				where: [{ field: "id", value: ctx.body.id }],
			});
			return ctx.json({
				status: true,
			});
		},
	);

const updatePassKeyBodySchema = z.object({
	id: z.string().meta({
		description: `The ID of the passkey which will be updated. Eg: \"passkey-id\"`,
	}),
	name: z.string().trim().min(1).meta({
		description: `The new name which the passkey will be updated to. Eg: \"my-new-passkey-name\"`,
	}),
});

/**
 * ### Endpoint
 *
 * POST `/passkey/update-passkey`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.updatePasskey`
 *
 * **client:**
 * `authClient.passkey.updatePasskey`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/passkey#api-method-passkey-update-passkey)
 */
export const updatePasskey = createAuthEndpoint(
	"/passkey/update-passkey",
	{
		method: "POST",
		body: updatePassKeyBodySchema,
		use: [
			sessionMiddleware,
			requireResourceOwnership({
				model: "passkey",
				idParam: "id",
				idSource: "body",
				notFoundError: PASSKEY_ERROR_CODES.PASSKEY_NOT_FOUND,
				forbiddenError:
					PASSKEY_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY,
				forbiddenStatus: "UNAUTHORIZED",
			}),
		],
		metadata: {
			openapi: {
				description: "Update a specific passkey's name",
				responses: {
					"200": {
						description: "Passkey updated successfully",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										passkey: {
											$ref: "#/components/schemas/Passkey",
										},
									},
									required: ["passkey"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		const updatedPasskey = await ctx.context.adapter.update<Passkey>({
			model: "passkey",
			where: [
				{
					field: "id",
					value: ctx.body.id,
				},
			],
			update: {
				name: ctx.body.name,
			},
		});

		if (!updatedPasskey) {
			throw APIError.from(
				"INTERNAL_SERVER_ERROR",
				PASSKEY_ERROR_CODES.FAILED_TO_UPDATE_PASSKEY,
			);
		}
		return ctx.json(
			{
				passkey: updatedPasskey,
			},
			{
				status: 200,
			},
		);
	},
);
