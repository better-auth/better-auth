import type { Awaitable, GenericEndpointContext } from "@better-auth/core";
import { APIError } from "@better-auth/core/error";
import { defineErrorCodes } from "@better-auth/core/utils/error-codes";
import * as z from "zod";
import type { Session, User } from "../types";
import { getAuthoritativeSessionFromCtx } from "./routes/session";

export const REAUTHENTICATION_ERROR_CODES = defineErrorCodes({
	REAUTHENTICATION_SESSION_REQUIRED:
		"Sign in before confirming your identity again",
	REAUTHENTICATION_SESSION_MISMATCH:
		"Finish confirming your identity in the browser where you started",
	REAUTHENTICATION_EXPIRED: "The request to confirm your identity has expired",
	REAUTHENTICATION_INVALID: "The request to confirm your identity is not valid",
	REAUTHENTICATION_EMAIL_MISMATCH:
		"The email address does not belong to the signed-in user",
	REAUTHENTICATION_ACCOUNT_MISMATCH:
		"The provider account does not belong to the signed-in user",
	REAUTHENTICATION_NOT_FRESH:
		"The identity provider did not report a new authentication",
	REAUTHENTICATION_NOT_SUPPORTED:
		"The identity provider configuration does not support reauthentication",
});

/** Sign-in methods that can confirm an existing session. */
export type ReauthenticationMethod = "magic-link" | "oidc" | "saml";

/** Marks a sign-in request as a reauthentication of the caller's session. */
export interface ReauthenticationContext {
	/**
	 * When the user can no longer complete this reauthentication. The magic
	 * link, OAuth state, or SAML request can expire earlier.
	 */
	expiresAt?: Date | undefined;
	/**
	 * JSON-serializable application data, such as the action to confirm. It is
	 * stored on the server and passed to `onVerified`.
	 */
	data?: Record<string, unknown> | undefined;
}

/** Proof that the user of an existing session authenticated again. */
export interface VerifiedReauthentication {
	method: ReauthenticationMethod;
	/** The session that started the reauthentication. It is still live. */
	session: Session & Record<string, unknown>;
	user: User & Record<string, unknown>;
	/**
	 * When the user authenticated: the time the link was opened, the ID token's
	 * `auth_time`, or the SAML assertion's `AuthnInstant`.
	 */
	authenticatedAt: Date;
	/** The SSO account that was used. Not set for magic links. */
	account?: { providerId: string; accountId: string } | undefined;
	/** The `data` returned by `getContext`. */
	data?: Record<string, unknown> | undefined;
}

export interface ReauthenticationOptions {
	/**
	 * Decides whether a sign-in request reauthenticates the caller's current
	 * session. Return `null` for a normal sign-in.
	 */
	getContext: (
		ctx: GenericEndpointContext,
	) => Awaitable<ReauthenticationContext | null | undefined>;
	/**
	 * Runs instead of creating a session. Record the proof here, for example on
	 * the session. Throw an `APIError` with a `code` to reject it.
	 */
	onVerified: (
		input: VerifiedReauthentication,
		ctx: GenericEndpointContext,
	) => Awaitable<void>;
}

/**
 * The server-side half of a started reauthentication.
 *
 * @internal
 */
export const reauthenticationRecordSchema = z
	.object({
		userId: z.string(),
		sessionId: z.string(),
		startedAt: z.number(),
		expiresAt: z.number().optional(),
		data: z.record(z.string(), z.unknown()).optional(),
	})
	.strict();

/** @internal */
export type ReauthenticationRecord = z.infer<
	typeof reauthenticationRecordSchema
>;

/**
 * Binds a sign-in request to the caller's live session when the application
 * marks it as a reauthentication. Returns `null` for a normal sign-in.
 *
 * @internal
 */
export async function startReauthentication(
	ctx: GenericEndpointContext,
	options: ReauthenticationOptions | undefined,
) {
	const context = await options?.getContext(ctx);
	if (!context) return null;
	const current = await getAuthoritativeSessionFromCtx(ctx);
	if (!current) {
		throw APIError.from(
			"UNAUTHORIZED",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_SESSION_REQUIRED,
		);
	}
	const startedAt = Date.now();
	const expiresAt = context.expiresAt?.getTime();
	// Written so that an invalid date is refused too.
	if (expiresAt !== undefined && !(expiresAt > startedAt)) {
		throw APIError.from(
			"BAD_REQUEST",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_EXPIRED,
		);
	}
	const record: ReauthenticationRecord = {
		userId: String(current.user.id),
		sessionId: String(current.session.id),
		startedAt,
		expiresAt,
		data: context.data,
	};
	return { record, user: current.user };
}

/**
 * Returns the session that started the reauthentication. Throws unless this
 * request carries that session and it is still live, so completing the flow in
 * another browser cannot confirm someone else's session.
 *
 * @internal
 */
export async function requireReauthenticationSession(
	ctx: GenericEndpointContext,
	record: ReauthenticationRecord,
) {
	if (record.expiresAt !== undefined && record.expiresAt <= Date.now()) {
		throw APIError.from(
			"BAD_REQUEST",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_EXPIRED,
		);
	}
	const current = await getAuthoritativeSessionFromCtx(ctx);
	if (
		!current ||
		String(current.session.id) !== record.sessionId ||
		String(current.user.id) !== record.userId
	) {
		throw APIError.from(
			"FORBIDDEN",
			REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_SESSION_MISMATCH,
		);
	}
	return current;
}
