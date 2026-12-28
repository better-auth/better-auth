import type {
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { createHash } from "@better-auth/utils/hash";
import { createHMAC } from "@better-auth/utils/hmac";
import { createOTP } from "@better-auth/utils/otp";
import * as z from "zod";
import {
	getAuthoritativeSessionFromCtx,
	sensitiveSessionMiddleware,
	sessionMiddleware,
} from "../../api";
import { isSessionOutsideStore } from "../../api/state/session-source";
import { deleteSessionCookie, expireCookie } from "../../cookies";
import { symmetricEncrypt } from "../../crypto";
import { generateRandomString } from "../../crypto/random";
import { mergeSchema } from "../../db/schema";
import { shouldRequirePassword, validatePassword } from "../../utils/password";
import { PACKAGE_VERSION } from "../../version";
import type { BackupCodeOptions } from "./backup-codes";
import { backupCode2fa, generateBackupCodes } from "./backup-codes";
import {
	TRUST_DEVICE_COOKIE_MAX_AGE,
	TRUST_DEVICE_COOKIE_NAME,
	TWO_FACTOR_COOKIE_NAME,
} from "./constant";
import { TWO_FACTOR_ERROR_CODES } from "./error-code";
import { otp2fa } from "./otp";
import { schema } from "./schema";
import { replaceSession } from "./session";
import { totp2fa } from "./totp";
import type {
	TwoFactorOptions,
	TwoFactorTable,
	UserWithTwoFactor,
} from "./types";

export * from "./error-code";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"two-factor": {
			creator: typeof twoFactor;
		};
	}
}
const signInPaths = new Set([
	"/sign-in/email",
	"/sign-in/username",
	"/sign-in/phone-number",
]);

const signInTwoFactorStates = new WeakMap<
	GenericEndpointContext["context"],
	ReturnType<typeof readSignInTwoFactorState>
>();

/**
 * Identifier of the record that marks when two-factor was last disabled for a
 * user. A trusted device whose trust record is older than this was trusted
 * under a factor that has since been removed, so it has to pass 2FA again.
 *
 * A marker is used instead of deleting every trust record of the user,
 * because trust records may live in secondary storage or have hashed
 * identifiers, where they can't be listed by user.
 */
const trustRevokedIdentifier = async (userId: string) =>
	// Hash the user id so the identifier stays short for long custom ids.
	`trust-device-revoked-${await createHash("SHA-256", "base64urlnopad").digest(userId)}`;

/**
 * How long a revocation marker lives at least. Trust records keep the expiry
 * they were issued with, so after `trustDeviceMaxAge` is lowered, records from
 * the old setting can outlive a marker that uses only the new one.
 */
const TRUST_REVOCATION_MIN_AGE = 365 * 24 * 60 * 60;

async function revokeTrustedDevices(
	ctx: GenericEndpointContext,
	userId: string,
	trustDeviceMaxAge: number,
) {
	const identifier = await trustRevokedIdentifier(userId);
	const data = {
		value: String(Date.now()),
		expiresAt: new Date(
			Date.now() + Math.max(trustDeviceMaxAge, TRUST_REVOCATION_MIN_AGE) * 1000,
		),
	};
	// Update an existing marker in place, so a vetoed write leaves it as it was.
	const existing =
		await ctx.context.internalAdapter.findVerificationValue(identifier);
	const marker = existing
		? await ctx.context.internalAdapter.updateVerificationByIdentifier(
				identifier,
				data,
			)
		: await ctx.context.internalAdapter.createVerificationValue({
				identifier,
				...data,
			});
	if (!marker) {
		throw APIError.from(
			"INTERNAL_SERVER_ERROR",
			BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
		);
	}
}

async function isTrustRevoked(
	ctx: GenericEndpointContext,
	userId: string,
	trustCreatedAt: Date | string,
) {
	const marker = await ctx.context.internalAdapter.findVerificationValue(
		await trustRevokedIdentifier(userId),
	);
	if (!marker || !(new Date(marker.expiresAt) > new Date())) {
		return false;
	}
	return new Date(trustCreatedAt).getTime() <= Number(marker.value);
}

async function readSignInTwoFactorState(
	ctx: GenericEndpointContext,
	trustDeviceMaxAge: number,
) {
	const data = ctx.context.newSession;
	if (!data?.user.twoFactorEnabled) {
		return {
			requiresTwoFactor: false,
			trustDeviceCookie: null,
		};
	}
	const cookie = ctx.context.createAuthCookie(TRUST_DEVICE_COOKIE_NAME, {
		maxAge: trustDeviceMaxAge,
	});
	// Check for trust device cookie
	const trustDeviceCookie = await ctx.getSignedCookie(
		cookie.name,
		ctx.context.secret,
	);
	if (!trustDeviceCookie) {
		return {
			requiresTwoFactor: true,
			trustDeviceCookie,
		};
	}
	const [token, trustIdentifier] = trustDeviceCookie.split("!");
	if (!token || !trustIdentifier) {
		return {
			requiresTwoFactor: true,
			trustDeviceCookie,
		};
	}
	const expectedToken = await createHMAC("SHA-256", "base64urlnopad").sign(
		ctx.context.secret,
		`${data.user.id}!${trustIdentifier}`,
	);
	if (token !== expectedToken) {
		return {
			requiresTwoFactor: true,
			trustDeviceCookie,
		};
	}
	// HMAC is valid; verify the server-side record
	const verificationRecord =
		await ctx.context.internalAdapter.findVerificationValue(trustIdentifier);
	return {
		requiresTwoFactor:
			!verificationRecord ||
			verificationRecord.value !== data.user.id ||
			!(verificationRecord.expiresAt > new Date()) ||
			(await isTrustRevoked(ctx, data.user.id, verificationRecord.createdAt)),
		trustDeviceCookie,
		// When the device was first trusted. A renewed record keeps this time,
		// so a renewal that overlaps a disable can't carry old trust past it.
		trustedSince: verificationRecord?.createdAt,
	};
}

export const twoFactor = <O extends TwoFactorOptions>(options?: O) => {
	const opts = {
		twoFactorTable: "twoFactor",
	};
	const trustDeviceMaxAge =
		options?.trustDeviceMaxAge ?? TRUST_DEVICE_COOKIE_MAX_AGE;
	const allowPasswordless = options?.allowPasswordless;
	const backupCodeOptions = {
		storeBackupCodes: "encrypted",
		...options?.backupCodeOptions,
	} satisfies BackupCodeOptions;
	const totp = totp2fa({
		...options?.totpOptions,
		issuer: options?.issuer,
		allowPasswordless:
			options?.totpOptions?.allowPasswordless ?? allowPasswordless,
	});
	const backupCode = backupCode2fa({
		...backupCodeOptions,
		allowPasswordless:
			options?.backupCodeOptions?.allowPasswordless ?? allowPasswordless,
	});
	const otp = otp2fa(options?.otpOptions);
	const passwordSchema = z.string().meta({
		description: "User password",
	});
	const methodField = z.enum(["otp", "totp"]).default("totp").meta({
		description:
			"The 2FA method to enable. 'totp' generates an authenticator app secret (requires verification). 'otp' enables email/SMS-based codes immediately.",
	});
	const issuerField = z
		.string()
		.meta({
			description: "Custom issuer for the TOTP URI",
		})
		.optional();
	const enableTwoFactorBodySchema = allowPasswordless
		? z.object({
				password: passwordSchema.optional(),
				method: methodField,
				issuer: issuerField,
			})
		: z.object({
				password: passwordSchema,
				method: methodField,
				issuer: issuerField,
			});
	const disableTwoFactorBodySchema = allowPasswordless
		? z.object({
				password: passwordSchema.optional(),
			})
		: z.object({
				password: passwordSchema,
			});

	function getSignInTwoFactorState(ctx: GenericEndpointContext) {
		const remembered = signInTwoFactorStates.get(ctx.context);
		if (remembered) {
			return remembered;
		}
		const state = readSignInTwoFactorState(ctx, trustDeviceMaxAge);
		signInTwoFactorStates.set(ctx.context, state);
		return state;
	}

	async function shouldRequireTwoFactor(ctx: GenericEndpointContext) {
		// Only the built-in sign-in paths are gated by the after hook
		if (!signInPaths.has(ctx.path)) {
			return false;
		}
		return (await getSignInTwoFactorState(ctx)).requiresTwoFactor;
	}

	return {
		id: "two-factor",
		version: PACKAGE_VERSION,
		/**
		 * Whether this sign-in still requires a second factor.
		 *
		 * @internal
		 */
		shouldRequireTwoFactor,
		endpoints: {
			...totp.endpoints,
			...otp.endpoints,
			...backupCode.endpoints,
			/**
			 * ### Endpoint
			 *
			 * POST `/two-factor/enable`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.enableTwoFactor`
			 *
			 * **client:**
			 * `authClient.twoFactor.enable`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/2fa#api-method-two-factor-enable)
			 */
			enableTwoFactor: createAuthEndpoint(
				"/two-factor/enable",
				{
					method: "POST",
					body: enableTwoFactorBodySchema,
					use: [sessionMiddleware],
					metadata: {
						openapi: {
							summary: "Enable two factor authentication",
							description:
								"Enable two factor authentication. Pass method 'totp' (default) to set up an authenticator app (returns TOTP URI and backup codes), or 'otp' to enable email/SMS-based codes immediately.",
							responses: {
								200: {
									description: "Successful response",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													method: {
														type: "string",
														enum: ["otp", "totp"],
														description: "The 2FA method that was enabled.",
													},
													totpURI: {
														type: "string",
														description:
															"TOTP URI for authenticator app setup. Only present when method is 'totp'.",
													},
													backupCodes: {
														type: "array",
														items: {
															type: "string",
														},
														description:
															"Recovery backup codes. Only present when method is 'totp'.",
													},
												},
												required: ["method"],
											},
										},
									},
								},
							},
						},
					},
				},
				async (ctx) => {
					// Enabling replaces the session, so a cached cookie must not outlive a
					// revocation. Sessions built outside the store have no row to re-read.
					const session = (await isSessionOutsideStore(
						ctx.context.session.session.token,
					))
						? ctx.context.session
						: await getAuthoritativeSessionFromCtx(ctx);
					if (!session) {
						throw APIError.from("UNAUTHORIZED", {
							message: "Unauthorized",
							code: "UNAUTHORIZED",
						});
					}
					const user = session.user as UserWithTwoFactor;
					const { password, issuer, method } = ctx.body;
					const requirePassword = await shouldRequirePassword(
						ctx,
						user.id,
						allowPasswordless,
					);
					if (requirePassword) {
						if (!password) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.INVALID_PASSWORD,
							);
						}
						const isPasswordValid = await validatePassword(ctx, {
							password,
							userId: user.id,
						});
						if (!isPasswordValid) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.INVALID_PASSWORD,
							);
						}
					}

					if (method === "otp" && !options?.otpOptions?.sendOTP) {
						throw APIError.from(
							"BAD_REQUEST",
							TWO_FACTOR_ERROR_CODES.OTP_NOT_CONFIGURED,
						);
					}
					if (method === "totp" && options?.totpOptions?.disable) {
						throw APIError.from(
							"BAD_REQUEST",
							TWO_FACTOR_ERROR_CODES.TOTP_NOT_CONFIGURED,
						);
					}

					if (method === "otp") {
						const updatedUser = await ctx.context.internalAdapter.updateUser(
							user.id,
							{
								twoFactorEnabled: true,
							},
						);
						await replaceSession(ctx, ctx.context.session.session, updatedUser);
						return ctx.json({ method: "otp" as const });
					}

					const existingTwoFactor =
						await ctx.context.adapter.findOne<TwoFactorTable>({
							model: opts.twoFactorTable,
							where: [{ field: "userId", value: user.id }],
						});
					if (existingTwoFactor && existingTwoFactor.verified !== false) {
						throw APIError.from(
							"BAD_REQUEST",
							TWO_FACTOR_ERROR_CODES.TOTP_ALREADY_ENABLED,
						);
					}
					const backupCodes = await generateBackupCodes(
						ctx.context.secretConfig,
						backupCodeOptions,
					);
					const secret = generateRandomString(32);
					const encryptedSecret = await symmetricEncrypt({
						key: ctx.context.secretConfig,
						data: secret,
					});
					if (options?.skipVerificationOnEnable) {
						const updatedUser = await ctx.context.internalAdapter.updateUser(
							user.id,
							{
								twoFactorEnabled: true,
							},
						);
						await replaceSession(ctx, ctx.context.session.session, updatedUser);
					}
					const totpData = {
						secret: encryptedSecret,
						backupCodes: backupCodes.encryptedBackupCodes,
						verified: !!options?.skipVerificationOnEnable,
					};
					if (existingTwoFactor) {
						await ctx.context.adapter.update({
							model: opts.twoFactorTable,
							update: totpData,
							where: [{ field: "id", value: existingTwoFactor.id }],
						});
					} else {
						await ctx.context.adapter.create({
							model: opts.twoFactorTable,
							data: { ...totpData, userId: user.id },
						});
					}
					const totpURI = createOTP(secret, {
						digits: options?.totpOptions?.digits || 6,
						period: options?.totpOptions?.period,
					}).url(issuer || options?.issuer || ctx.context.appName, user.email);
					return ctx.json({
						method: "totp" as const,
						totpURI,
						backupCodes: backupCodes.backupCodes,
					});
				},
			),
			/**
			 * ### Endpoint
			 *
			 * POST `/two-factor/disable`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.disableTwoFactor`
			 *
			 * **client:**
			 * `authClient.twoFactor.disable`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/2fa#api-method-two-factor-disable)
			 */
			disableTwoFactor: createAuthEndpoint(
				"/two-factor/disable",
				{
					method: "POST",
					body: disableTwoFactorBodySchema,
					// Disabling 2FA is a sensitive operation; require a DB-backed
					// session so a stale or replayed cookie-cache payload cannot
					// authorize it (defense in depth against the duplicate
					// Set-Cookie leak fixed in cookies/expireCookie).
					use: [sensitiveSessionMiddleware],
					metadata: {
						openapi: {
							summary: "Disable two factor authentication",
							description:
								"Use this endpoint to disable two factor authentication.",
							responses: {
								200: {
									description: "Successful response",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													status: {
														type: "boolean",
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
					const user = ctx.context.session.user as UserWithTwoFactor;
					const { password } = ctx.body;
					const requirePassword = await shouldRequirePassword(
						ctx,
						user.id,
						allowPasswordless,
					);
					if (requirePassword) {
						if (!password) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.INVALID_PASSWORD,
							);
						}
						const isPasswordValid = await validatePassword(ctx, {
							password,
							userId: user.id,
						});
						if (!isPasswordValid) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.INVALID_PASSWORD,
							);
						}
					}
					// Revoke the trust of every device, not only this one, so each
					// device has to pass the next factor once before it is trusted.
					// This runs first, so 2FA stays on if the revocation can't be stored.
					await revokeTrustedDevices(ctx, user.id, trustDeviceMaxAge);
					const updatedUser = await ctx.context.internalAdapter.updateUser(
						user.id,
						{
							twoFactorEnabled: false,
						},
					);
					await ctx.context.adapter.delete({
						model: opts.twoFactorTable,
						where: [
							{
								field: "userId",
								value: updatedUser.id,
							},
						],
					});
					await replaceSession(ctx, ctx.context.session.session, updatedUser);
					const disableTrustCookie = ctx.context.createAuthCookie(
						TRUST_DEVICE_COOKIE_NAME,
						{
							maxAge: trustDeviceMaxAge,
						},
					);
					const disableTrustValue = await ctx.getSignedCookie(
						disableTrustCookie.name,
						ctx.context.secret,
					);
					if (disableTrustValue) {
						const [, trustId] = disableTrustValue.split("!");
						if (trustId) {
							await ctx.context.internalAdapter.deleteVerificationByIdentifier(
								trustId,
							);
						}
						expireCookie(ctx, disableTrustCookie);
					}
					return ctx.json({ status: true });
				},
			),
		},
		options: options as NoInfer<O>,
		hooks: {
			after: [
				{
					matcher(context) {
						return signInPaths.has(context.path ?? "");
					},
					handler: createAuthMiddleware(async (ctx) => {
						const data = ctx.context.newSession;
						if (!data?.user.twoFactorEnabled) {
							return;
						}
						const { requiresTwoFactor, trustDeviceCookie, trustedSince } =
							await getSignInTwoFactorState(ctx);
						const trustDeviceCookieAttrs = ctx.context.createAuthCookie(
							TRUST_DEVICE_COOKIE_NAME,
							{
								maxAge: trustDeviceMaxAge,
							},
						);
						if (!requiresTwoFactor && trustDeviceCookie) {
							const trustIdentifier = trustDeviceCookie.split("!")[1]!;
							await ctx.context.internalAdapter.deleteVerificationByIdentifier(
								trustIdentifier,
							);
							const newTrustIdentifier = `trust-device-${generateRandomString(32)}`;
							const newToken = await createHMAC(
								"SHA-256",
								"base64urlnopad",
							).sign(
								ctx.context.secret,
								`${data.user.id}!${newTrustIdentifier}`,
							);
							const trustRecord =
								await ctx.context.internalAdapter.createVerificationValue({
									value: data.user.id,
									identifier: newTrustIdentifier,
									expiresAt: new Date(Date.now() + trustDeviceMaxAge * 1000),
									...(trustedSince
										? { createdAt: new Date(trustedSince) }
										: {}),
								});
							// A vetoed record leaves the device untrusted from now on.
							if (!trustRecord) {
								expireCookie(ctx, trustDeviceCookieAttrs);
								return;
							}
							const newTrustDeviceCookie = ctx.context.createAuthCookie(
								TRUST_DEVICE_COOKIE_NAME,
								{
									maxAge: trustDeviceMaxAge,
								},
							);
							await ctx.setSignedCookie(
								newTrustDeviceCookie.name,
								`${newToken}!${newTrustIdentifier}`,
								ctx.context.secret,
								trustDeviceCookieAttrs.attributes,
							);
							return;
						}
						if (trustDeviceCookie) {
							expireCookie(ctx, trustDeviceCookieAttrs);
						}

						/**
						 * Remove the session cookie set by the credential sign-in.
						 *
						 * The credential handler already created a session and set
						 * `ctx.context.newSession`. Since 2FA is still pending, that
						 * session is deleted here and `newSession` is reset to `null`
						 * so downstream hooks don't observe a session that no longer
						 * exists. Hooks that read `ctx.context.newSession` after a
						 * sign-in must therefore null-check it: it is `null` while a
						 * 2FA challenge is in flight (no authenticated session yet).
						 */
						deleteSessionCookie(ctx, true);
						await ctx.context.internalAdapter.deleteSession(data.session.token);
						ctx.context.setNewSession(null);
						const maxAge = options?.twoFactorCookieMaxAge ?? 10 * 60; // 10 minutes
						const twoFactorCookie = ctx.context.createAuthCookie(
							TWO_FACTOR_COOKIE_NAME,
							{
								maxAge,
							},
						);
						const identifier = `2fa-${generateRandomString(20)}`;
						const expiresAt = new Date(Date.now() + maxAge * 1000);
						const challenge =
							await ctx.context.internalAdapter.createVerificationValue({
								value: data.user.id,
								identifier,
								expiresAt,
							});
						if (!challenge) {
							throw APIError.from(
								"INTERNAL_SERVER_ERROR",
								BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
							);
						}
						const userTwoFactor =
							await ctx.context.adapter.findOne<TwoFactorTable>({
								model: opts.twoFactorTable,
								where: [
									{
										field: "userId",
										value: data.user.id,
									},
								],
							});
						// Per-challenge attempt counter, consumed atomically by
						// verify-totp and verify-backup-code as the race gate so a
						// concurrent burst cannot exceed the budget.
						const attemptCounter =
							await ctx.context.internalAdapter.createVerificationValue({
								value: "0",
								identifier: `2fa-attempts-${identifier}`,
								expiresAt,
							});
						// Only TOTP and backup codes, which need a twoFactor row, use the
						// counter. OTP tracks attempts in its own record.
						if (!attemptCounter && userTwoFactor) {
							await ctx.context.internalAdapter.deleteVerificationByIdentifier(
								identifier,
							);
							throw APIError.from(
								"INTERNAL_SERVER_ERROR",
								BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
							);
						}
						await ctx.setSignedCookie(
							twoFactorCookie.name,
							identifier,
							ctx.context.secret,
							twoFactorCookie.attributes,
						);
						const twoFactorMethods: string[] = [];

						/**
						 * totp requires per-user setup, so we check
						 * that the user actually has a secret stored.
						 */
						if (
							!options?.totpOptions?.disable &&
							userTwoFactor &&
							userTwoFactor.verified !== false
						) {
							twoFactorMethods.push("totp");
						}

						/**
						 * otp is server-level — if sendOTP is configured,
						 * any user with 2fa enabled can receive a code.
						 */
						if (options?.otpOptions?.sendOTP) {
							twoFactorMethods.push("otp");
						}

						return ctx.json({
							twoFactorRedirect: true,
							twoFactorMethods,
						});
					}),
				},
			],
		},
		schema: mergeSchema(schema, {
			...options?.schema,
			twoFactor: {
				...options?.schema?.twoFactor,
				...(options?.twoFactorTable
					? { modelName: options.twoFactorTable }
					: {}),
			},
		}),
		rateLimit: [
			{
				pathMatcher(path) {
					return path.startsWith("/two-factor/");
				},
				window: 10,
				max: 3,
			},
		],
		$ERROR_CODES: TWO_FACTOR_ERROR_CODES,
	} satisfies BetterAuthPlugin & {
		shouldRequireTwoFactor: typeof shouldRequireTwoFactor;
	};
};

export * from "./client";
export * from "./types";
