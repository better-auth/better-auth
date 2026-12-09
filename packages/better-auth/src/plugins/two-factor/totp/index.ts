import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	APIError,
	BASE_ERROR_CODES,
	BetterAuthError,
} from "@better-auth/core/error";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import * as z from "zod";
import { sessionMiddleware } from "../../../api";
import { symmetricDecrypt, symmetricEncrypt } from "../../../crypto";
import { shouldRequirePassword } from "../../../utils/password";
import { PACKAGE_VERSION } from "../../../version";
import type { BackupCodeOptions } from "../backup-codes";
import { DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS } from "../constant";
import { TWO_FACTOR_ERROR_CODES } from "../error-code";
import { replaceSession } from "../session";
import type {
	TwoFactorProvider,
	TwoFactorTable,
	UserWithTwoFactor,
} from "../types";
import {
	assertTwoFactorNotLocked,
	recordTwoFactorFailure,
	resetTwoFactorFailures,
	verifyTwoFactor,
} from "../verify-two-factor";
import { claimTOTPStep, findTOTPSteps } from "./single-use";

export type TOTPAlgorithm = "SHA-1" | "SHA-256" | "SHA-512";

export type TOTPOptions = {
	/**
	 * Issuer
	 */
	issuer?: string | undefined;
	/**
	 * How many digits the otp to be
	 *
	 * @default 6
	 */
	digits?: (6 | 8) | undefined;
	/**
	 * Period for otp in seconds.
	 * @default 30
	 */
	period?: number | undefined;
	/**
	 * Hash algorithm for HMAC-based TOTP generation (RFC 6238).
	 *
	 * Applies to every stored secret. Changing it stops existing
	 * authenticator enrollments from producing valid codes, so users must
	 * enroll again. Some authenticator apps support only SHA-1.
	 * @default "SHA-1"
	 */
	algorithm?: TOTPAlgorithm | undefined;
	/**
	 * Backup codes configuration
	 */
	backupCodes?: BackupCodeOptions | undefined;
	/**
	 * Allow retrieving the TOTP URI without a password when the user does not
	 * have a credential account.
	 * When enabled, password is still required if a credential account exists.
	 * @default false
	 */
	allowPasswordless?: boolean | undefined;
	/**
	 * How the TOTP secret is stored in the database.
	 *
	 * - `"encrypted"`: encrypt it with the built-in cipher and the auth secret.
	 * - `{ encrypt, decrypt }`: encrypt it with your own functions, for example
	 *   to use a KMS or a FIPS 140-3 validated module.
	 *
	 * There is no plain or hashed mode, because the secret must stay readable
	 * to verify codes. Secrets stored before you set custom functions are not
	 * re-encrypted, so `decrypt` must also read values the built-in cipher
	 * wrote, until every user has enrolled again.
	 *
	 * @default "encrypted"
	 */
	storeSecret?:
		| (
				| "encrypted"
				| {
						encrypt: (secret: string) => Promise<string>;
						decrypt: (storedSecret: string) => Promise<string>;
				  }
		  )
		| undefined;
	/**
	 * Disable totp
	 */
	disable?: boolean | undefined;
};

type TOTPSecretCipher = {
	encrypt: (secret: string) => Promise<string>;
	decrypt: (storedSecret: string) => Promise<string>;
};

/**
 * Returns the custom cipher from `storeSecret`, or `null` for the built-in one.
 * Throws when the option has neither form, so a typo or a missing `decrypt`
 * fails at startup instead of writing secrets the app cannot read back.
 */
function resolveTOTPSecretCipher(
	storeSecret: TOTPOptions["storeSecret"],
): TOTPSecretCipher | null {
	if (storeSecret === undefined || storeSecret === "encrypted") {
		return null;
	}
	if (
		typeof storeSecret !== "object" ||
		storeSecret === null ||
		typeof storeSecret.encrypt !== "function" ||
		typeof storeSecret.decrypt !== "function"
	) {
		throw new BetterAuthError(
			'two-factor `totpOptions.storeSecret` must be "encrypted" or an object with both `encrypt` and `decrypt` functions.',
		);
	}
	return storeSecret;
}

/**
 * Encrypts a new TOTP secret for the `twoFactor.secret` column, using
 * `totpOptions.storeSecret` when it is set.
 */
export async function encodeTOTPSecret(
	ctx: GenericEndpointContext,
	secret: string,
	options?: Pick<TOTPOptions, "storeSecret"> | undefined,
): Promise<string> {
	const cipher = resolveTOTPSecretCipher(options?.storeSecret);
	if (cipher) {
		return cipher.encrypt(secret);
	}
	return symmetricEncrypt({ key: ctx.context.secretConfig, data: secret });
}

const BASE32_PREFIX = "base32:";

/**
 * Decrypts a stored TOTP secret. Secrets imported from other providers are
 * stored as `base32:<secret>` under either cipher. Generated secrets never
 * contain `:`, so they are used as-is.
 */
async function decryptTOTPSecret(
	ctx: GenericEndpointContext,
	storedSecret: string,
	cipher: TOTPSecretCipher | null,
) {
	const secret = cipher
		? await cipher.decrypt(storedSecret)
		: await symmetricDecrypt({
				key: ctx.context.secretConfig,
				data: storedSecret,
			});
	if (!secret.startsWith(BASE32_PREFIX)) {
		return secret;
	}
	return base32.decode(secret.slice(BASE32_PREFIX.length).toUpperCase());
}

const generateTOTPBodySchema = z.object({
	secret: z.string().meta({
		description: "The secret to generate the TOTP code",
	}),
});

const verifyTOTPBodySchema = z.object({
	code: z.string().meta({
		description: 'The otp code to verify. Eg: "012345"',
	}),
	/**
	 * if true, the device will be trusted
	 * for 30 days. It'll be refreshed on
	 * every sign in request within this time.
	 */
	trustDevice: z
		.boolean()
		.meta({
			description:
				"If true, the device will be trusted for 30 days. It'll be refreshed on every sign in request within this time. Eg: true",
		})
		.optional(),
});

export function resolveTOTPOptions(options?: TOTPOptions | undefined): {
	digits: 6 | 8;
	period: number;
	hash: TOTPAlgorithm;
} {
	return {
		digits: options?.digits || 6,
		period: options?.period || 30,
		hash: options?.algorithm || "SHA-1",
	};
}

export const totp2fa = (options?: TOTPOptions | undefined) => {
	const otpOptions = resolveTOTPOptions(options);
	const secretCipher = resolveTOTPSecretCipher(options?.storeSecret);
	const passwordSchema = z.string().meta({
		description: "User password",
	});
	const getTOTPURIBodySchema = options?.allowPasswordless
		? z.object({
				password: passwordSchema.optional(),
			})
		: z.object({
				password: passwordSchema,
			});

	const twoFactorTable = "twoFactor";

	const generateTOTP = createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: generateTOTPBodySchema,
			metadata: {
				openapi: {
					summary: "Generate TOTP code",
					description: "Use this endpoint to generate a TOTP code",
					responses: {
						200: {
							description: "Successful response",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											code: {
												type: "string",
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
			if (options?.disable) {
				ctx.context.logger.error(
					"totp isn't configured. please pass totp option on two factor plugin to enable totp",
				);
				throw APIError.from("BAD_REQUEST", {
					message: "totp isn't configured",
					code: "TOTP_NOT_CONFIGURED",
				});
			}
			const code = await createOTP(ctx.body.secret, otpOptions).totp();
			return { code };
		},
	);

	const getTOTPURI = createAuthEndpoint(
		"/two-factor/get-totp-uri",
		{
			method: "POST",
			use: [sessionMiddleware],
			body: getTOTPURIBodySchema,
			metadata: {
				openapi: {
					summary: "Get TOTP URI",
					description: "Use this endpoint to get the TOTP URI",
					responses: {
						200: {
							description: "Successful response",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											totpURI: {
												type: "string",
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
			if (options?.disable) {
				ctx.context.logger.error(
					"totp isn't configured. please pass totp option on two factor plugin to enable totp",
				);
				throw APIError.from("BAD_REQUEST", {
					message: "totp isn't configured",
					code: "TOTP_NOT_CONFIGURED",
				});
			}
			const user = ctx.context.session.user as UserWithTwoFactor;
			const twoFactor = await ctx.context.adapter.findOne<TwoFactorTable>({
				model: twoFactorTable,
				where: [
					{
						field: "userId",
						value: user.id,
					},
				],
			});
			if (!twoFactor) {
				throw APIError.from(
					"BAD_REQUEST",
					TWO_FACTOR_ERROR_CODES.TOTP_NOT_ENABLED,
				);
			}
			const requirePassword = await shouldRequirePassword(
				ctx,
				user.id,
				options?.allowPasswordless,
			);
			if (requirePassword) {
				if (!ctx.body.password) {
					throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
				}
				await ctx.context.password.checkPassword(user.id, ctx);
			}
			// Decrypt only after the password check, so a rejected request never
			// reaches a custom `storeSecret` cipher such as a KMS call.
			const secret = await decryptTOTPSecret(
				ctx,
				twoFactor.secret,
				secretCipher,
			);
			const totpURI = createOTP(secret, otpOptions).url(
				options?.issuer || ctx.context.appName,
				user.email,
			);
			return {
				totpURI,
			};
		},
	);

	const verifyTOTP = createAuthEndpoint(
		"/two-factor/verify-totp",
		{
			method: "POST",
			body: verifyTOTPBodySchema,
			metadata: {
				openapi: {
					summary: "Verify two factor TOTP",
					description: "Verify two factor TOTP",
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
			if (options?.disable) {
				ctx.context.logger.error(
					"totp isn't configured. please pass totp option on two factor plugin to enable totp",
				);
				throw APIError.from("BAD_REQUEST", {
					message: "totp isn't configured",
					code: "TOTP_NOT_CONFIGURED",
				});
			}
			const { session, valid, invalid, beginAttempt } =
				await verifyTwoFactor(ctx);
			const user = session.user as UserWithTwoFactor;
			const isSignIn = !session.session;
			const twoFactor = await ctx.context.adapter.findOne<TwoFactorTable>({
				model: twoFactorTable,
				where: [{ field: "userId", value: user.id }],
			});

			if (!twoFactor) {
				throw APIError.from(
					"BAD_REQUEST",
					TWO_FACTOR_ERROR_CODES.TOTP_NOT_ENABLED,
				);
			}
			// During sign-in, reject explicitly unverified rows (abandoned enrollments).
			// Using === false instead of !twoFactor.verified so that pre-migration rows
			// where the field is absent/null are treated as verified (legacy-safe).
			if (isSignIn && twoFactor.verified === false) {
				throw APIError.from(
					"BAD_REQUEST",
					TWO_FACTOR_ERROR_CODES.TOTP_NOT_ENABLED,
				);
			}
			if (isSignIn) {
				await assertTwoFactorNotLocked(ctx, twoFactorTable, twoFactor);
			}
			// Enforce the per-challenge attempt budget on the sign-in path. The
			// re-verify branch (already authenticated) is not gated.
			const attempt = isSignIn
				? await beginAttempt(DEFAULT_TWO_FACTOR_ALLOWED_ATTEMPTS)
				: null;
			let status: boolean;
			let usesSHA1 = false;
			try {
				const decrypted = await decryptTOTPSecret(
					ctx,
					twoFactor.secret,
					secretCipher,
				);
				const steps = await findTOTPSteps(
					createOTP(decrypted, otpOptions),
					ctx.body.code,
					otpOptions.period,
				);
				// Some authenticator apps ignore the algorithm in the TOTP URI and
				// generate SHA-1 codes. Checking failed codes while the enrollment is
				// pending tells that user why setup fails. The SHA-1 match never
				// verifies or spends a step, since step records omit the algorithm.
				usesSHA1 =
					steps.length === 0 &&
					!isSignIn &&
					twoFactor.verified === false &&
					otpOptions.hash !== "SHA-1" &&
					(
						await findTOTPSteps(
							createOTP(decrypted, { ...otpOptions, hash: "SHA-1" }),
							ctx.body.code,
							otpOptions.period,
						)
					).length > 0;
				// A code whose step was already used fails like a wrong code.
				status = steps.length > 0;
				for (const step of steps) {
					status =
						status &&
						(await claimTOTPStep(ctx, {
							twoFactorId: twoFactor.id,
							userId: user.id,
							step,
							period: otpOptions.period,
						}));
				}
			} catch (error) {
				// A server error before the code is checked must not spend the slot.
				await attempt?.restore();
				throw error;
			}
			if (!status) {
				await attempt?.recordFailure();
				if (isSignIn) {
					await recordTwoFactorFailure(ctx, twoFactorTable, twoFactor);
				}
				return invalid(usesSHA1 ? "TOTP_ALGORITHM_MISMATCH" : "INVALID_CODE");
			}
			if (isSignIn) {
				await resetTwoFactorFailures(ctx, twoFactorTable, twoFactor);
			}

			// Enrollment mode: TOTP row exists but hasn't been verified yet.
			// This covers fresh TOTP setup (twoFactorEnabled=false),
			// adding TOTP to an OTP-only account (twoFactorEnabled=true),
			// and pre-migration rows where verified is null/undefined.
			if (twoFactor.verified !== true) {
				if (!user.twoFactorEnabled) {
					// session.session is guaranteed non-null here: the sign-in guard
					// above already rejected isSignIn && verified === false.
					const activeSession = session.session!;
					const updatedUser = await ctx.context.internalAdapter.updateUser(
						user.id,
						{
							twoFactorEnabled: true,
						},
					);
					await replaceSession(ctx, activeSession, updatedUser);
				}
				// Mark verified only after all session operations succeed.
				// This keeps the gate on twoFactorEnabled (retry-safe) and ensures
				// a partial failure cannot leave verified=true with twoFactorEnabled=false.
				await ctx.context.adapter.update({
					model: twoFactorTable,
					update: { verified: true },
					where: [{ field: "id", value: twoFactor.id }],
				});
			}
			return valid(ctx);
		},
	);

	return {
		id: "totp",
		version: PACKAGE_VERSION,
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * POST `/totp/generate`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.generateTOTP`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/2fa#totp)
			 */
			generateTOTP: generateTOTP,
			/**
			 * ### Endpoint
			 *
			 * POST `/two-factor/get-totp-uri`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.getTOTPURI`
			 *
			 * **client:**
			 * `authClient.twoFactor.getTotpUri`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/2fa#getting-totp-uri)
			 */
			getTOTPURI: getTOTPURI,
			/**
			 * ### Endpoint
			 *
			 * POST `/two-factor/verify-totp`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.verifyTOTP`
			 *
			 * **client:**
			 * `authClient.twoFactor.verifyTotp`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/2fa#verifying-totp)
			 */
			verifyTOTP,
		},
	} satisfies TwoFactorProvider;
};
