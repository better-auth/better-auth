import type { GenericEndpointContext } from "@better-auth/core";
import { appendQueryParams } from "@better-auth/core/utils/url";
import type {
	BackchannelDeliveryFetch,
	OAuthInteractionRequestHandler,
	SchemaClient,
	Scope,
} from "@better-auth/oauth-provider";
import { getOAuthProviderApi } from "@better-auth/oauth-provider";
import {
	getAcrValuesSupported,
	LEVEL_0_ACR,
	parseScopes,
} from "@better-auth/oauth-provider/internal";
import { createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import * as z from "zod";
import {
	readAuthorizationDetails,
	storeAuthorizationDetails,
	validateAuthorizationDetails,
} from "./authorization-details";
import { APPROVAL_PARAMETER } from "./constants";
import type { IsConfiguredOrigin } from "./delivery";
import { pingClient } from "./delivery";
import { CIBA_ERROR_CODES, oauthError } from "./error-codes";
import type { CibaRequest } from "./schema";
import type { CibaPendingRequest, ResolvedCibaOptions } from "./types";

/** What the user sees of a pending request, from its stored row. */
export function toPendingRequest(
	request: CibaRequest,
	client: SchemaClient<Scope[]>,
): CibaPendingRequest {
	return {
		requestId: request.id,
		clientId: request.clientId,
		clientName: client.name ?? undefined,
		scopes: parseScopes(request.scope),
		resources: request.resources?.length ? request.resources : undefined,
		bindingMessage: request.bindingMessage ?? undefined,
		acrValues: request.acrValues?.length ? request.acrValues : undefined,
		authorizationDetails: readAuthorizationDetails(
			request.authorizationDetails,
		),
		actor: request.actor ?? undefined,
		expiresAt: request.expiresAt,
	};
}

/** Whether `userId` may still decide `request`, as completion checks it. */
function isPendingFor(
	request: CibaRequest | null,
	userId: string,
): request is CibaRequest {
	return (
		!!request &&
		request.userId === userId &&
		request.status === "pending" &&
		request.expiresAt > new Date()
	);
}

// A missing, decided, or expired request and another user's request fail the
// same way, so the link reveals nothing to anyone but the user it was sent to.
const unknownRequest = () =>
	oauthError("invalid_request", CIBA_ERROR_CODES.UNKNOWN_REQUEST.message);

/**
 * Records `userId`'s decision on a request, then pings a ping-mode client. The
 * guard binds it to the hinted user and makes it one-way, so a second decision
 * or one that outlasts the request fails.
 */
async function recordDecision(
	ctx: GenericEndpointContext,
	isConfiguredOrigin: IsConfiguredOrigin,
	id: string,
	userId: string,
	fields: Partial<CibaRequest>,
	deliveryFetch?: BackchannelDeliveryFetch,
) {
	const decided = await ctx.context.adapter.incrementOne<CibaRequest>({
		model: "cibaRequest",
		where: [
			{ field: "id", value: id },
			{ field: "userId", value: userId },
			{ field: "status", value: "pending" },
			{ field: "expiresAt", operator: "gt", value: new Date() },
		],
		increment: {},
		set: fields,
	});
	if (!decided) return unknownRequest();
	await pingClient(ctx, decided, isConfiguredOrigin, deliveryFetch);
}

/**
 * Lets the user approve a backchannel request from the link they were sent,
 * through the provider's sign-in, post-login, and consent pages. Consent is
 * always shown, and only the user the `login_hint` identified can decide.
 */
export function cibaApprovalRequest(
	resultPage: string,
	isConfiguredOrigin: IsConfiguredOrigin,
	deliveryFetch?: BackchannelDeliveryFetch,
): OAuthInteractionRequestHandler {
	const resultURL = (ctx: GenericEndpointContext, status?: string) => {
		const url = new URL(resultPage, ctx.context.baseURL).toString();
		return status
			? appendQueryParams(url, new URLSearchParams({ status }))
			: url;
	};

	return {
		load: async ({ ctx, opts, value, signedQuery }) => {
			const session = await getSessionFromCtx(ctx);
			const request = await ctx.context.adapter.findOne<CibaRequest>({
				model: "cibaRequest",
				where: [{ field: "id", value }],
			});
			if (!session || !isPendingFor(request, session.user.id)) {
				return unknownRequest();
			}
			const client = await getOAuthProviderApi(ctx, opts).getClient(
				request.clientId,
			);
			if (!client) return unknownRequest();
			const query = {
				[APPROVAL_PARAMETER]: request.id,
				client_id: client.clientId,
				// The consent page may have narrowed the scopes of a signed query.
				scope: signedQuery?.scope ?? request.scope,
				resource: request.resources ?? [],
				binding_message: request.bindingMessage ?? undefined,
				// The provider passes these to `authenticationContext.resolve`.
				acr_values: request.acrValues?.join(" ") || undefined,
				// For the consent page to show; approval grants the stored details.
				authorization_details: request.authorizationDetails ?? undefined,
				// JSON, for the consent page to show who will act for the user.
				actor: request.actor ? JSON.stringify(request.actor) : undefined,
			};
			return {
				query,
				client,
				requireConsent: true,
				approve: async (approval) => {
					const scope = approval.query.scope ?? request.scope;
					// CIBA authenticates the user, so the approved scope keeps `openid`;
					// the request stays pending for another try.
					if (!parseScopes(scope).includes("openid")) {
						oauthError("invalid_scope", CIBA_ERROR_CODES.INVALID_SCOPE.message);
					}
					await recordDecision(
						ctx,
						isConfiguredOrigin,
						request.id,
						approval.userId,
						{
							status: "approved",
							scope,
							referenceId: approval.referenceId ?? null,
							approvedViaConsent: true,
							authTime: new Date(approval.authTime),
							acr: approval.acr ?? null,
							...(approval.amr?.length ? { amr: approval.amr } : {}),
						},
						deliveryFetch,
					);
					return resultURL(ctx, "approved");
				},
			};
		},
		deny: async ({ ctx, value, userId }) => {
			if (!userId) unknownRequest();
			await recordDecision(
				ctx,
				isConfiguredOrigin,
				value,
				userId,
				{
					status: "denied",
				},
				deliveryFetch,
			);
			return resultURL(ctx, "denied");
		},
		errorPage: ({ ctx }) => resultURL(ctx),
	};
}

/**
 * Records a decision the deployment obtained itself, such as a one-tap
 * approval in its own app, instead of through the link. The caller states who
 * decided and how they authenticated; the provider checks that it is the
 * hinted user and that the scopes stay within the request.
 */
export const createCompleteCibaRequest = (
	options: ResolvedCibaOptions,
	isConfiguredOrigin: IsConfiguredOrigin,
) =>
	createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: z.object({
				/** `requestId` from `sendNotification`. */
				requestId: z.string().min(1),
				/** The user who decided; must be the user the `login_hint` identified. */
				userId: z.string().min(1),
				decision: z.enum(["approved", "denied"]),
				/** Approved scopes, a subset of the request's that keeps `openid`. */
				scopes: z.array(z.string()).optional(),
				/** When the user authenticated, issued as `auth_time`. */
				authTime: z.date().optional(),
				/** Issued as the ID token `acr`; must be in `acrValuesSupported`. */
				acr: z.string().optional(),
				/** Issued as the ID token `amr`. */
				amr: z.array(z.string()).optional(),
				/**
				 * RFC 9396 details the user approved, issued with the tokens. Each
				 * must be of a type the request carried and pass that type's
				 * `validate`. Defaults to the requested details; `[]` grants none.
				 */
				authorizationDetails: z
					.array(z.looseObject({ type: z.string() }))
					.optional(),
			}),
		},
		async (ctx) => {
			const { requestId, userId, decision, acr, amr } = ctx.body;
			if (decision === "denied") {
				await recordDecision(
					ctx,
					isConfiguredOrigin,
					requestId,
					userId,
					{
						status: "denied",
					},
					options.deliveryFetch,
				);
				return ctx.json({ status: true });
			}
			const request = await ctx.context.adapter.findOne<CibaRequest>({
				model: "cibaRequest",
				where: [{ field: "id", value: requestId }],
			});
			// Another user's, a decided, or an expired request fails as an unknown one,
			// before its scopes are read. recordDecision still guards the write.
			if (!isPendingFor(request, userId)) return unknownRequest();
			const requested = parseScopes(request.scope);
			const scopes = ctx.body.scopes ?? requested;
			if (scopes.some((scope) => !requested.includes(scope))) {
				oauthError(
					"invalid_scope",
					CIBA_ERROR_CODES.SCOPE_NOT_REQUESTED.message,
				);
			}
			if (!scopes.includes("openid")) {
				oauthError("invalid_scope", CIBA_ERROR_CODES.INVALID_SCOPE.message);
			}
			const oauthOptions = ctx.context.getPlugin("oauth-provider")!.options;
			// Without an acr the ID token claims "0", which must be supported too.
			if (!getAcrValuesSupported(oauthOptions).includes(acr ?? LEVEL_0_ACR)) {
				oauthError("invalid_request", CIBA_ERROR_CODES.UNSUPPORTED_ACR.message);
			}
			let authorizationDetails = request.authorizationDetails ?? null;
			if (ctx.body.authorizationDetails) {
				const requestedTypes = (
					readAuthorizationDetails(request.authorizationDetails) ?? []
				).map((detail) => detail.type);
				const client = await getOAuthProviderApi(ctx, oauthOptions).getClient(
					request.clientId,
				);
				if (!client) return unknownRequest();
				const granted = await validateAuthorizationDetails(
					ctx.body.authorizationDetails,
					{
						options,
						client,
						ctx,
						allowedTypes: requestedTypes,
					},
				);
				authorizationDetails = storeAuthorizationDetails(granted);
			}
			await recordDecision(
				ctx,
				isConfiguredOrigin,
				requestId,
				userId,
				{
					status: "approved",
					scope: scopes.join(" "),
					authTime: ctx.body.authTime ?? null,
					acr: acr ?? null,
					...(amr?.length ? { amr } : {}),
					authorizationDetails,
				},
				options.deliveryFetch,
			);
			return ctx.json({ status: true });
		},
	);

/**
 * Reads a pending request for your own approval page, so it can show the user
 * what they are asked to approve. Returns `null` when `completeCibaRequest`
 * would refuse the request as unknown: unknown, already decided, expired, or
 * for another user. It also returns `null` when the client no longer exists.
 */
export const createGetCibaRequest = () =>
	createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: z.object({
				/** `requestId` from `sendNotification`, or `ciba_request_id` from the link. */
				requestId: z.string().min(1),
				/** The user your page authenticated; must be the user the `login_hint` identified. */
				userId: z.string().min(1),
			}),
		},
		async (ctx): Promise<CibaPendingRequest | null> => {
			const { requestId, userId } = ctx.body;
			const request = await ctx.context.adapter.findOne<CibaRequest>({
				model: "cibaRequest",
				where: [{ field: "id", value: requestId }],
			});
			if (!isPendingFor(request, userId)) return null;
			const oauthOptions = ctx.context.getPlugin("oauth-provider")!.options;
			const client = await getOAuthProviderApi(ctx, oauthOptions).getClient(
				request.clientId,
			);
			if (!client) return null;
			return toPendingRequest(request, client);
		},
	);
