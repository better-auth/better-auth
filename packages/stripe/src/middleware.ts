import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import {
	getAuthoritativeSessionFromCtx,
	isSessionOutsideStore,
} from "better-auth/api";
import type { Session, User } from "better-auth/types";
import { STRIPE_ERROR_CODES } from "./error-codes";
import type {
	AuthorizeReferenceAction,
	CustomerType,
	StripeCtxSession,
	StripeOptions,
	SubscriptionOptions,
} from "./types";

/**
 * Resolves the authoritative session for Stripe billing and subscription routes.
 *
 * Sessions explicitly marked outside the session store (such as API-key
 * sessions created by `apiKey({ enableSessionForAPIKeys: true })`) were
 * already verified on this request and have no session-store row to re-read.
 * All other sessions are re-read from the authoritative session source so
 * revoked cookie-cached sessions are rejected immediately.
 */
export async function getAuthoritativeStripeSession<
	U extends Record<string, unknown> = Record<string, unknown>,
	S extends Record<string, unknown> = Record<string, unknown>,
>(ctx: GenericEndpointContext) {
	const requestSession = ctx.context.session;
	if (
		requestSession?.session?.token &&
		(await isSessionOutsideStore(requestSession.session.token))
	) {
		return requestSession as {
			session: S & Session;
			user: U & User;
		};
	}
	return getAuthoritativeSessionFromCtx<U, S>(ctx);
}

export const stripeSessionMiddleware = createAuthMiddleware(async (ctx) => {
	const session = (await getAuthoritativeStripeSession(
		ctx,
	)) as StripeCtxSession | null;
	if (!session?.session) {
		throw APIError.from("UNAUTHORIZED", {
			message: "Unauthorized",
			code: "UNAUTHORIZED",
		});
	}
	return {
		session,
	};
});

export const referenceMiddleware = (
	options: StripeOptions,
	action: AuthorizeReferenceAction,
) =>
	createAuthMiddleware(async (ctx) => {
		const subscriptionOptions = options.subscription as SubscriptionOptions;
		const ctxSession = ctx.context.session as StripeCtxSession;
		if (!ctxSession) {
			throw APIError.from("UNAUTHORIZED", STRIPE_ERROR_CODES.UNAUTHORIZED);
		}

		const customerType: CustomerType =
			ctx.body?.customerType || ctx.query?.customerType;
		const explicitReferenceId: string | undefined =
			ctx.body?.referenceId || ctx.query?.referenceId;

		// Resolve once and expose on the context so the handler reads this exact id instead of re-deriving it.
		if (customerType === "organization") {
			if (!options.organization?.enabled) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.ORGANIZATION_SUBSCRIPTION_NOT_ENABLED,
				);
			}

			// Organization subscriptions always require authorizeReference
			if (!subscriptionOptions.authorizeReference) {
				ctx.context.logger.error(
					`Organization subscriptions require authorizeReference to be defined in your stripe plugin config.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.AUTHORIZE_REFERENCE_REQUIRED,
				);
			}

			const referenceId =
				explicitReferenceId || ctxSession.session.activeOrganizationId;
			if (!referenceId) {
				throw APIError.from(
					"BAD_REQUEST",
					STRIPE_ERROR_CODES.ORGANIZATION_REFERENCE_ID_REQUIRED,
				);
			}
			const isAuthorized = await subscriptionOptions.authorizeReference(
				{
					user: ctxSession.user,
					session: ctxSession.session,
					referenceId,
					action,
				},
				ctx,
			);
			if (!isAuthorized) {
				throw APIError.from("UNAUTHORIZED", STRIPE_ERROR_CODES.UNAUTHORIZED);
			}
			return { referenceId, customerType };
		}

		const referenceId = explicitReferenceId || ctxSession.user.id;

		// User subscriptions - pass for own id or no explicit referenceId
		if (!explicitReferenceId || explicitReferenceId === ctxSession.user.id) {
			return { referenceId, customerType: "user" as CustomerType };
		}

		if (!subscriptionOptions.authorizeReference) {
			ctx.context.logger.error(
				`Passing referenceId into a subscription action isn't allowed if subscription.authorizeReference isn't defined in your stripe plugin config.`,
			);
			throw APIError.from(
				"BAD_REQUEST",
				STRIPE_ERROR_CODES.REFERENCE_ID_NOT_ALLOWED,
			);
		}
		const isAuthorized = await subscriptionOptions.authorizeReference(
			{
				user: ctxSession.user,
				session: ctxSession.session,
				referenceId,
				action,
			},
			ctx,
		);
		if (!isAuthorized) {
			throw APIError.from("UNAUTHORIZED", STRIPE_ERROR_CODES.UNAUTHORIZED);
		}
		return { referenceId, customerType: "user" as CustomerType };
	});
