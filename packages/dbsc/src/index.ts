import type {
	AuthContext,
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { defineRequestState } from "@better-auth/core/context";
import type { Session, Verification } from "@better-auth/core/db";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { safeJSONParse } from "@better-auth/core/utils/json";
import {
	expireCookie,
	parseCookies,
	setCookieCache,
} from "better-auth/cookies";
import {
	deriveEncryptionKey,
	generateRandomString,
	symmetricDecrypt,
	symmetricEncrypt,
} from "better-auth/crypto";
import { mergeSchema } from "better-auth/db";
import type { InferOptionSchema } from "better-auth/types";
import { DBSC_ERROR_CODES } from "./error-codes";
import {
	CHALLENGE_HEADER,
	isHostPattern,
	parsePublicKey,
	REGISTRATION_HEADER,
	RESPONSE_HEADER,
	readHeaderString,
	SESSION_ID_HEADER,
	serializeChallengeHeader,
	serializeCookieAttributes,
	serializeRegistrationHeader,
	toRefreshInitiators,
	verifyRefreshProof,
	verifyRegistrationProof,
} from "./protocol";
import { schema } from "./schema";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		dbsc: {
			creator: typeof dbsc;
		};
	}
}

export { DBSC_ERROR_CODES } from "./error-codes";

export interface DbscOptions {
	/**
	 * How long a bound cookie stays valid, in seconds. Chrome replaces it with
	 * a freshly signed one about two minutes before it expires, so this is
	 * also the longest a stolen bound cookie keeps working.
	 *
	 * Must be a whole number of at least 300: shorter values make Chrome sign
	 * on almost every request and run out of its signing quota.
	 *
	 * @default 600
	 */
	boundCookieMaxAge?: number | undefined;
	/**
	 * Hosts whose pages may make Chrome refresh an expired bound cookie, as
	 * hosts (`app.example.com`) or host patterns (`*.example.com`). Pages on
	 * Better Auth's own origin always may.
	 *
	 * A request started from any other site, such as a cross-site navigation
	 * to the OAuth provider's `/oauth2/authorize` from a client app, arrives
	 * without a fresh bound cookie unless its initiator is listed here, so the
	 * session looks signed out for that request.
	 *
	 * @default the hosts of `trustedOrigins` on the same site as Better Auth
	 */
	allowedRefreshInitiators?: string[] | undefined;
	/**
	 * Custom schema for the plugin's session field.
	 */
	schema?: InferOptionSchema<typeof schema> | undefined;
}

/** Whether a session is bound to a device key. See the schema for the states. */
export type DeviceBinding = "pending" | "bound" | "none";

const DEFAULT_BOUND_COOKIE_MAX_AGE = 600;
const MIN_BOUND_COOKIE_MAX_AGE = 300;
/** How long a sign-in may wait for the browser to register its key. */
const REGISTRATION_WINDOW_SECONDS = 5 * 60;
/**
 * How long after the registration window a session is still treated as
 * possibly registering: a registration that passed its window check may
 * still be saving its binding, and server clocks may differ.
 */
const REGISTRATION_CLOSE_MARGIN_SECONDS = 60;
/** When a session can no longer gain a binding, as a timestamp. */
const registrationClosesAt = (createdAt: Date | string) =>
	new Date(createdAt).getTime() +
	(REGISTRATION_WINDOW_SECONDS + REGISTRATION_CLOSE_MARGIN_SECONDS) * 1000;
/** How long a refresh challenge stays valid. */
const CHALLENGE_TTL_SECONDS = 5 * 60;
/**
 * The longest a challenge sent ahead for the next refresh stays valid, since
 * challenges should be short-lived. With a longer `boundCookieMaxAge`, a
 * refresh after it expires first gets a fresh challenge.
 *
 * @see https://w3c.github.io/webappsec-dbsc/#server-considerations
 */
const MAX_NEXT_CHALLENGE_TTL_SECONDS = DEFAULT_BOUND_COOKIE_MAX_AGE;
/**
 * Headers on every protocol response. The refresh endpoint should refuse to
 * be embedded.
 *
 * @see https://w3c.github.io/webappsec-dbsc/#server-considerations
 */
const PROTOCOL_RESPONSE_HEADERS = {
	"cache-control": "no-store",
	"x-frame-options": "DENY",
} as const;

const BOUND_COOKIE_VALUE_PREFIX = "dbsc:";
const BOUND_COOKIE_NAME = "dbsc_";
const PENDING_REGISTRATION_COOKIE_NAME = "dbsc_registration";
const REGISTER_PATH = "/dbsc/register";
const REFRESH_PATH = "/dbsc/refresh";
/** Purpose of the key that encrypts the session token in a binding record. */
const BINDING_TOKEN_PURPOSE = "dbsc-binding-session-token";

/** Chrome calls these endpoints directly; they are not part of the client API. */
const PROTOCOL_ENDPOINT_OPTIONS = {
	method: "POST",
	disableBody: true,
	requireHeaders: true,
	metadata: { scope: "server" },
} as const;

const registrationIdentifier = (challenge: string) =>
	`dbsc-registration:${challenge}`;
const challengeIdentifier = (challenge: string) =>
	`dbsc-challenge:${challenge}`;
const bindingIdentifier = (sessionId: string) => `dbsc-binding:${sessionId}`;

type InternalAdapter = AuthContext["internalAdapter"];

/** What a binding record stores, as JSON in its value. */
type StoredBinding = {
	/** The device's public key as a JSON Web Key. */
	publicKey: unknown;
	/** The session token, encrypted for {@link BINDING_TOKEN_PURPOSE}. */
	token: string;
};

function parseBinding(record: Verification) {
	const stored = safeJSONParse<StoredBinding>(record.value);
	const publicKey = parsePublicKey(stored?.publicKey);
	if (!publicKey || typeof stored?.token !== "string") return null;
	return { publicKey, encryptedToken: stored.token };
}

/**
 * Moves a binding record's expiry to the session's, when the session now
 * lasts longer, so the binding is never gone while its session is valid.
 */
async function extendBinding(
	internalAdapter: InternalAdapter,
	session: Pick<Session, "id" | "expiresAt">,
	binding?: Verification | null,
) {
	const record =
		binding === undefined
			? await internalAdapter.findVerificationValue(
					bindingIdentifier(session.id),
				)
			: binding;
	const expiresAt = new Date(session.expiresAt);
	if (!record || new Date(record.expiresAt) >= expiresAt) return;
	await internalAdapter.updateVerificationByIdentifier(
		bindingIdentifier(session.id),
		{ expiresAt },
	);
}

function authPath(ctx: GenericEndpointContext, path: string) {
	return `${new URL(ctx.context.baseURL).pathname.replace(/\/$/, "")}${path}`;
}

/** Tokens of the sessions created while handling the current request. */
const createdSessionTokens = defineRequestState<Set<string>>(() => new Set());

/** Whether the current request has written a session's `expiresAt`. */
const sessionExpiryWritten = defineRequestState<{ written: boolean }>(() => ({
	written: false,
}));

/**
 * Binds sessions to a key held in the device's secure hardware, using
 * Device Bound Session Credentials. Once the browser registers a key, the
 * session is accepted only together with a short-lived bound cookie that the
 * browser renews by signing a challenge, so a copied session cookie stops
 * working on another device.
 *
 * Browsers without support keep working with ordinary sessions.
 */
export const dbsc = (options?: DbscOptions | undefined) => {
	const boundCookieMaxAge =
		options?.boundCookieMaxAge ?? DEFAULT_BOUND_COOKIE_MAX_AGE;
	if (
		!Number.isSafeInteger(boundCookieMaxAge) ||
		boundCookieMaxAge < MIN_BOUND_COOKIE_MAX_AGE
	) {
		throw new BetterAuthError(
			`dbsc: boundCookieMaxAge must be a whole number of seconds, at least ${MIN_BOUND_COOKIE_MAX_AGE}.`,
		);
	}
	const invalidInitiator = options?.allowedRefreshInitiators?.find(
		(initiator) => !isHostPattern(initiator),
	);
	if (invalidInitiator !== undefined) {
		throw new BetterAuthError(
			`dbsc: allowedRefreshInitiators entries must be hosts or *.host patterns, got "${invalidInitiator}".`,
		);
	}

	function boundCookie(
		ctx: Pick<GenericEndpointContext["context"], "createAuthCookie">,
		sessionId: string,
	) {
		return ctx.createAuthCookie(`${BOUND_COOKIE_NAME}${sessionId}`, {
			maxAge: boundCookieMaxAge,
		});
	}

	function bindingKey(ctx: GenericEndpointContext) {
		return deriveEncryptionKey(ctx.context.secretConfig, BINDING_TOKEN_PURPOSE);
	}

	/**
	 * Finds the live session a binding record belongs to, or why the
	 * browser's bound session has to end.
	 */
	async function findBoundSession(
		ctx: GenericEndpointContext,
		sessionId: string,
	) {
		const record = await ctx.context.internalAdapter.findVerificationValue(
			bindingIdentifier(sessionId),
		);
		if (!record) return { ended: "not-bound" } as const;
		const binding = parseBinding(record);
		const token =
			binding &&
			(await symmetricDecrypt({
				key: bindingKey(ctx),
				data: binding.encryptedToken,
			}).catch(() => null));
		// Usually a secret rotated without keeping the previous one.
		if (!binding || !token) return { ended: "unreadable-binding" } as const;
		// A raw lookup: the refresh proof authenticates this request.
		const found = await ctx.context.internalAdapter.findSession(token);
		if (!found || found.session.id !== sessionId) {
			return { ended: "not-found" } as const;
		}
		if (found.session.expiresAt < new Date()) {
			return { ended: "expired" } as const;
		}
		return { record, publicKey: binding.publicKey, session: found.session };
	}

	async function hasValidBoundCookie(
		ctx: GenericEndpointContext,
		sessionId: string,
	) {
		const value = await ctx.getSignedCookie(
			boundCookie(ctx.context, sessionId).name,
			ctx.context.secret,
		);
		if (
			typeof value !== "string" ||
			!value.startsWith(BOUND_COOKIE_VALUE_PREFIX)
		) {
			return false;
		}
		const separator = value.lastIndexOf(":");
		const boundSessionId = value.slice(
			BOUND_COOKIE_VALUE_PREFIX.length,
			separator,
		);
		const expiresAt = Number(value.slice(separator + 1));
		return boundSessionId === sessionId && expiresAt > Date.now();
	}

	async function setBoundCookie(
		ctx: GenericEndpointContext,
		sessionId: string,
	) {
		const cookie = boundCookie(ctx.context, sessionId);
		const expiresAt = Date.now() + boundCookieMaxAge * 1000;
		await ctx.setSignedCookie(
			cookie.name,
			`${BOUND_COOKIE_VALUE_PREFIX}${sessionId}:${expiresAt}`,
			ctx.context.secret,
			cookie.attributes,
		);
		return cookie;
	}

	/**
	 * Stores a single-use challenge whose row holds `value`. Returns `null`
	 * when a database hook declines the write, since the challenge could not
	 * be verified.
	 */
	async function issueChallenge(
		ctx: GenericEndpointContext,
		toIdentifier: (challenge: string) => string,
		value: string,
		ttlSeconds: number,
	) {
		const challenge = generateRandomString(32);
		const stored = await ctx.context.internalAdapter.createVerificationValue({
			identifier: toIdentifier(challenge),
			value,
			expiresAt: new Date(Date.now() + ttlSeconds * 1000),
		});
		if (!stored) {
			ctx.context.logger.warn("dbsc: a challenge could not be stored", {
				sessionId: value,
			});
			return null;
		}
		return challenge;
	}

	function setProtocolHeaders(ctx: GenericEndpointContext) {
		for (const [name, value] of Object.entries(PROTOCOL_RESPONSE_HEADERS)) {
			ctx.setHeader(name, value);
		}
	}

	/**
	 * Sets a fresh bound cookie and describes the bound session to Chrome.
	 * The session id identifies it to Chrome: it is not secret, and the bound
	 * cookie's name already carries it.
	 */
	async function sessionInstructions(
		ctx: GenericEndpointContext,
		session: Session,
	) {
		const cookie = await setBoundCookie(ctx, session.id);
		// Chrome keeps this challenge for its next refresh, which then needs a
		// single request instead of a request that is answered with a challenge.
		const nextChallenge = await issueChallenge(
			ctx,
			challengeIdentifier,
			session.id,
			Math.min(boundCookieMaxAge, MAX_NEXT_CHALLENGE_TTL_SECONDS),
		);
		if (nextChallenge) {
			ctx.setHeader(
				CHALLENGE_HEADER,
				serializeChallengeHeader({
					challenge: nextChallenge,
					sessionIdentifier: session.id,
				}),
			);
		}
		setProtocolHeaders(ctx);
		return ctx.json({
			session_identifier: session.id,
			// Relative, so refreshes stay on the origin that registered.
			refresh_url: authPath(ctx, REFRESH_PATH),
			scope: { include_site: false },
			credentials: [
				{
					type: "cookie",
					name: cookie.name,
					attributes: serializeCookieAttributes(cookie.name, cookie.attributes),
				},
			],
			allowed_refresh_initiators:
				options?.allowedRefreshInitiators ??
				toRefreshInitiators(
					ctx.context.trustedOrigins,
					new URL(ctx.context.baseURL).origin,
				),
		});
	}

	async function requestProof(ctx: GenericEndpointContext, sessionId: string) {
		const challenge = await issueChallenge(
			ctx,
			challengeIdentifier,
			sessionId,
			CHALLENGE_TTL_SECONDS,
		);
		if (!challenge) {
			// A challenge that was not stored could never be answered. Chrome retries
			// later after a server error.
			return new Response(null, {
				status: 503,
				headers: PROTOCOL_RESPONSE_HEADERS,
			});
		}
		return new Response(null, {
			status: 403,
			headers: {
				[CHALLENGE_HEADER]: serializeChallengeHeader({
					challenge,
					sessionIdentifier: sessionId,
				}),
				...PROTOCOL_RESPONSE_HEADERS,
			},
		});
	}

	function offerRegistration(ctx: GenericEndpointContext, challenge: string) {
		ctx.setHeader(
			REGISTRATION_HEADER,
			serializeRegistrationHeader({
				path: authPath(ctx, REGISTER_PATH),
				challenge,
			}),
		);
	}

	async function hasBinding(ctx: GenericEndpointContext, sessionId: string) {
		return !!(await ctx.context.internalAdapter.findVerificationValue(
			bindingIdentifier(sessionId),
		));
	}

	/** Saves the session's `deviceBinding`, and reports whether it did. */
	async function recordDeviceBinding(
		ctx: GenericEndpointContext,
		session: Session,
		deviceBinding: DeviceBinding,
	) {
		const updated = await ctx.context.internalAdapter
			.updateSession(session.token, { deviceBinding })
			.catch((error: unknown) => {
				ctx.context.logger.warn("dbsc: failed to save a session's binding", {
					sessionId: session.id,
					deviceBinding,
					error,
				});
				return null;
			});
		return !!updated;
	}

	/**
	 * Re-issues the request's cookie-cache copy of `data`, when the cookie
	 * cache is on and `data` is the session of the request's session cookie.
	 * Lookups of other sessions, such as multi-session's, leave it alone.
	 */
	async function replaceCachedSession(
		ctx: GenericEndpointContext,
		data: Parameters<typeof setCookieCache>[1],
	) {
		if (!ctx.context.options.session?.cookieCache?.enabled) return;
		const token = await ctx.getSignedCookie(
			ctx.context.authCookies.sessionToken.name,
			ctx.context.secret,
		);
		if (token !== data.session.token) return;
		const dontRememberMe = await ctx.getSignedCookie(
			ctx.context.authCookies.dontRememberToken.name,
			ctx.context.secret,
		);
		await setCookieCache(ctx, data, !!dontRememberMe);
	}

	/** Like `getSession`, `deferSessionRefresh` leaves only POST requests to write. */
	function canWrite(ctx: GenericEndpointContext) {
		return (
			!ctx.context.options.session?.deferSessionRefresh || ctx.method === "POST"
		);
	}

	return {
		id: "dbsc",
		version: PACKAGE_VERSION,
		init(ctx) {
			const advanced = ctx.options.advanced;
			if (!ctx.options.database && !ctx.options.secondaryStorage) {
				throw new BetterAuthError(
					"dbsc: a database or secondary storage is required, because device bindings are stored in the verification store.",
				);
			}
			if (advanced?.crossSubDomainCookies?.enabled) {
				throw new BetterAuthError(
					"dbsc: crossSubDomainCookies is not supported yet.",
				);
			}
			const { attributes } = boundCookie(ctx, "");
			if (attributes.partitioned) {
				throw new BetterAuthError(
					"dbsc: partitioned cookies cannot be device-bound.",
				);
			}
			if (attributes.domain) {
				throw new BetterAuthError(
					"dbsc: bound cookies cannot have a Domain attribute, because Chrome binds them to Better Auth's host only. Remove advanced.defaultCookieAttributes.domain.",
				);
			}
			const existingSkipPaths = Array.isArray(ctx.skipOriginCheck)
				? ctx.skipOriginCheck
				: [];
			return {
				// Chrome calls the protocol endpoints itself, without an Origin or
				// Referer header in some versions. Each request is authenticated by
				// a signature from the device key, not by its cookies alone.
				...(ctx.skipOriginCheck !== true && {
					context: {
						skipOriginCheck: [
							...existingSkipPaths,
							REGISTER_PATH,
							REFRESH_PATH,
						],
					},
				}),
				options: {
					databaseHooks: {
						session: {
							create: {
								// Set with the record, so no other write can race it. A new
								// session has a new id and token, which a key registered
								// for the session it replaces cannot refresh.
								async before(session) {
									const deviceBinding: DeviceBinding = session.impersonatedBy
										? "none"
										: "pending";
									return { data: { ...session, deviceBinding } };
								},
								async after(session) {
									const tokens = await createdSessionTokens
										.get()
										.catch(() => null);
									tokens?.add(session.token);
								},
							},
							update: {
								async before(data) {
									if (data.expiresAt === undefined) return;
									const state = await sessionExpiryWritten
										.get()
										.catch(() => null);
									if (state) state.written = true;
								},
								async after(session) {
									if (session.deviceBinding === "none") return;
									// Outside a request, the update may have extended it.
									const state = await sessionExpiryWritten
										.get()
										.catch(() => null);
									if (state && !state.written) return;
									await extendBinding(ctx.internalAdapter, session).catch(
										(error: unknown) =>
											ctx.logger.warn(
												"dbsc: failed to extend a device binding",
												{
													sessionId: session.id,
													error,
												},
											),
									);
								},
							},
							delete: {
								async after(session) {
									await ctx.internalAdapter
										.deleteVerificationByIdentifier(
											bindingIdentifier(session.id),
										)
										.catch((error: unknown) =>
											ctx.logger.warn(
												"dbsc: failed to delete a device binding",
												{
													sessionId: session.id,
													error,
												},
											),
										);
								},
							},
						},
					},
				},
			};
		},
		schema: mergeSchema(schema, options?.schema),
		/**
		 * A session is bound while it has a binding record or reads `"bound"`.
		 * Registration succeeds only once both are saved. The field spares
		 * lookups and is safe to trust:
		 *
		 * - A stale session write can only turn `"bound"` or `"none"` back into
		 *   `"pending"`, which costs one lookup and never accepts a bound
		 *   session without its cookie while its binding record exists.
		 * - `"none"` is written only once {@link registrationClosesAt} has passed
		 *   with no binding. Registration removes a binding it saved after that
		 *   time, so no binding can appear later. The binding is still looked up
		 *   again after the write, for servers whose clocks differ: a
		 *   registration that saved it in between marked the session as bound
		 *   before that lookup, so `"bound"` is written back.
		 */
		async validateSession({ session, user }, ctx) {
			const state = session.deviceBinding;
			if (state === "none") return true;
			if (await hasValidBoundCookie(ctx, session.id)) return true;
			if (state !== "bound" && !(await hasBinding(ctx, session.id))) {
				const closedAt = registrationClosesAt(session.createdAt);
				if (Date.now() <= closedAt || !canWrite(ctx)) return true;
				if (!(await recordDeviceBinding(ctx, session, "none"))) return true;
				if (!(await hasBinding(ctx, session.id))) {
					// A cached copy that still reads "pending" would repeat the lookup.
					await replaceCachedSession(ctx, {
						session: { ...session, deviceBinding: "none" },
						user,
					});
					return true;
				}
				await recordDeviceBinding(ctx, session, "bound");
			}
			ctx.context.logger.debug(
				"dbsc: rejected a bound session without a valid bound cookie",
				{ sessionId: session.id },
			);
			return false;
		},
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * POST `/dbsc/register`
			 *
			 * Called by the browser, not by app code, to register the device key
			 * for a session it was offered registration for. The request must
			 * carry that session's cookie.
			 */
			registerDeviceBoundSession: createAuthEndpoint(
				REGISTER_PATH,
				PROTOCOL_ENDPOINT_OPTIONS,
				async (ctx) => {
					const invalid = () =>
						APIError.from("BAD_REQUEST", DBSC_ERROR_CODES.INVALID_REGISTRATION);
					const proof = readHeaderString(ctx.headers.get(RESPONSE_HEADER));
					const registration = proof && (await verifyRegistrationProof(proof));
					if (!registration) throw invalid();
					// Registration binds the session of the browser that sends it.
					const sessionToken = await ctx.getSignedCookie(
						ctx.context.authCookies.sessionToken.name,
						ctx.context.secret,
					);
					const found = sessionToken
						? await ctx.context.internalAdapter.findSession(sessionToken)
						: null;
					if (!found) throw invalid();
					const offer =
						await ctx.context.internalAdapter.consumeVerificationValue(
							registrationIdentifier(registration.jti),
						);
					if (
						offer?.value !== found.session.id ||
						found.session.expiresAt < new Date() ||
						// validateSession relies on registration ending with this window.
						found.session.createdAt.getTime() <
							Date.now() - REGISTRATION_WINDOW_SECONDS * 1000
					) {
						throw invalid();
					}
					const identifier = bindingIdentifier(found.session.id);
					if (
						await ctx.context.internalAdapter.findVerificationValue(identifier)
					) {
						throw APIError.from(
							"BAD_REQUEST",
							DBSC_ERROR_CODES.SESSION_ALREADY_BOUND,
						);
					}
					const stored: StoredBinding = {
						publicKey: registration.publicKey,
						token: await symmetricEncrypt({
							key: bindingKey(ctx),
							data: found.session.token,
						}),
					};
					// Never report a registration whose binding was not saved.
					const binding =
						await ctx.context.internalAdapter.createVerificationValue({
							identifier,
							value: JSON.stringify(stored),
							expiresAt: found.session.expiresAt,
						});
					if (!binding) throw invalid();
					if (Date.now() > registrationClosesAt(found.session.createdAt)) {
						// validateSession may already have marked the session as unbound.
						await ctx.context.internalAdapter
							.deleteVerificationByIdentifier(identifier)
							.catch((error: unknown) =>
								ctx.context.logger.error(
									"dbsc: failed to remove the binding of a late registration",
									{ sessionId: found.session.id, error },
								),
							);
						throw invalid();
					}

					// If the binding is lost while the session still reads "pending",
					// the session is accepted without its cookie, so a registration
					// that cannot mark the session as bound does not keep its binding.
					const updated = await ctx.context.internalAdapter
						.updateSession(found.session.token, {
							deviceBinding: "bound" satisfies DeviceBinding,
						})
						.catch((error: unknown) => {
							ctx.context.logger.warn(
								"dbsc: failed to mark a session as bound",
								{ sessionId: found.session.id, error },
							);
							return null;
						});
					if (!updated) {
						await ctx.context.internalAdapter
							.deleteVerificationByIdentifier(identifier)
							.catch((error: unknown) =>
								ctx.context.logger.error(
									"dbsc: failed to remove the binding of a failed registration",
									{ sessionId: found.session.id, error },
								),
							);
						throw invalid();
					}
					const session = {
						...found.session,
						...updated,
						deviceBinding: "bound" satisfies DeviceBinding,
					};
					// Replace a cached copy that predates the binding.
					await replaceCachedSession(ctx, { session, user: found.user });
					return sessionInstructions(ctx, session);
				},
			),
			/**
			 * ### Endpoint
			 *
			 * POST `/dbsc/refresh`
			 *
			 * Called by the browser, not by app code, to renew the bound cookie
			 * by signing a challenge with the device key.
			 */
			refreshDeviceBoundSession: createAuthEndpoint(
				REFRESH_PATH,
				PROTOCOL_ENDPOINT_OPTIONS,
				async (ctx) => {
					const sessionId = readHeaderString(
						ctx.headers.get(SESSION_ID_HEADER),
					);
					if (!sessionId) {
						throw APIError.fromStatus("BAD_REQUEST");
					}
					const bound = await findBoundSession(ctx, sessionId);
					if ("ended" in bound) {
						ctx.context.logger.debug(
							"dbsc: ended the browser's bound session",
							{ sessionId, reason: bound.ended },
						);
						// Ends the browser's session; Chrome checks the id first.
						setProtocolHeaders(ctx);
						return ctx.json({
							session_identifier: sessionId,
							continue: false,
						});
					}
					const proof = readHeaderString(ctx.headers.get(RESPONSE_HEADER));
					const challenge = proof
						? await verifyRefreshProof(proof, bound.publicKey)
						: null;
					const issued = challenge
						? await ctx.context.internalAdapter.consumeVerificationValue(
								challengeIdentifier(challenge),
							)
						: null;
					if (issued?.value !== sessionId) {
						// Chrome ends the session on any other 4xx except 429.
						return requestProof(ctx, sessionId);
					}
					await extendBinding(
						ctx.context.internalAdapter,
						bound.session,
						bound.record,
					).catch((error: unknown) =>
						ctx.context.logger.warn("dbsc: failed to extend a device binding", {
							sessionId,
							error,
						}),
					);
					return sessionInstructions(ctx, bound.session);
				},
			),
		},
		hooks: {
			after: [
				{
					matcher: (context) =>
						!context.path?.startsWith("/dbsc/") && context.path !== "/sign-out",
					handler: createAuthMiddleware(async (ctx) => {
						const fetchSite = ctx.headers?.get("sec-fetch-site");
						// Requests without it do not come from a browser.
						if (!fetchSite) return;
						const returned = ctx.context.returned;
						const isRedirect =
							(isAPIError(returned) &&
								returned.statusCode >= 300 &&
								returned.statusCode < 400) ||
							(returned instanceof Response &&
								returned.status >= 300 &&
								returned.status < 400);
						const canOfferHere =
							!!ctx.request &&
							(fetchSite === "same-origin" || fetchSite === "same-site") &&
							!isRedirect;
						const pendingCookie = ctx.context.createAuthCookie(
							PENDING_REGISTRATION_COOKIE_NAME,
							{ maxAge: REGISTRATION_WINDOW_SECONDS },
						);

						const newSession = ctx.context.newSession?.session;
						const isSignIn =
							!!newSession &&
							newSession.deviceBinding ===
								("pending" satisfies DeviceBinding) &&
							(await createdSessionTokens.get()).has(newSession.token);
						if (isSignIn) {
							const challenge = await issueChallenge(
								ctx,
								registrationIdentifier,
								newSession.id,
								REGISTRATION_WINDOW_SECONDS,
							);
							if (challenge && !canOfferHere) {
								// Redirects and server-side sign-ins cannot carry the offer to
								// the browser; the next same-site request picks it up.
								await ctx.setSignedCookie(
									pendingCookie.name,
									challenge,
									ctx.context.secret,
									pendingCookie.attributes,
								);
								return;
							}
							// An offer left from an earlier sign-in can no longer register.
							if (ctx.getCookie(pendingCookie.name)) {
								expireCookie(ctx, pendingCookie);
							}
							if (challenge) offerRegistration(ctx, challenge);
							return;
						}

						if (!canOfferHere) return;
						const pending = await ctx.getSignedCookie(
							pendingCookie.name,
							ctx.context.secret,
						);
						if (!pending) return;
						offerRegistration(ctx, pending);
						expireCookie(ctx, pendingCookie);
					}),
				},
				{
					matcher: (context) => context.path === "/sign-out",
					handler: createAuthMiddleware(async (ctx) => {
						if (isAPIError(ctx.context.returned)) return;
						// A signed-out browser needs none of its bound cookies. Chrome
						// gets one back on its next refresh only while its session exists.
						const boundPrefix = boundCookie(ctx.context, "").name;
						const pendingCookie = ctx.context.createAuthCookie(
							PENDING_REGISTRATION_COOKIE_NAME,
						);
						const requestCookies = parseCookies(
							ctx.headers?.get("cookie") ?? "",
						);
						for (const name of requestCookies.keys()) {
							if (name === pendingCookie.name) {
								expireCookie(ctx, pendingCookie);
							} else if (name.startsWith(boundPrefix)) {
								const sessionId = name.slice(boundPrefix.length);
								expireCookie(ctx, boundCookie(ctx.context, sessionId));
							}
						}
					}),
				},
			],
		},
		rateLimit: [
			{
				pathMatcher: (path) => path === REGISTER_PATH,
				window: 60,
				max: 120,
			},
			{
				// A refresh is signed with the device key, and users behind one IP
				// share this limit. Chrome treats a 429 as transient: it keeps the
				// session, backs off, and meanwhile sends requests without a fresh
				// bound cookie (net/device_bound_sessions/registration_fetcher.cc).
				pathMatcher: (path) => path === REFRESH_PATH,
				window: 60,
				max: 600,
			},
		],
		$ERROR_CODES: DBSC_ERROR_CODES,
		options,
	} satisfies BetterAuthPlugin;
};
