import type { OAuthProviderExtension } from "@better-auth/oauth-provider";
import { extendOAuthProvider } from "@better-auth/oauth-provider";
import { getAuthEndpointUrl } from "@better-auth/oauth-provider/internal";
import type { BetterAuthPlugin } from "better-auth";
import { mergeSchema } from "better-auth/db";
import {
	cibaApprovalRequest,
	createCompleteCibaRequest,
	createGetCibaRequest,
} from "./approval";
import {
	DETAILS_TYPES_FIELD,
	validateRegisteredDetailsTypes,
} from "./authorization-details";
import { createBcAuthorize } from "./bc-authorize";
import {
	APPROVAL_PARAMETER,
	BC_AUTHORIZE_PATH,
	CIBA_GRANT_TYPE,
} from "./constants";
import type { IsConfiguredOrigin } from "./delivery";
import {
	DELIVERY_MODE_FIELD,
	NOTIFICATION_ENDPOINT_FIELD,
	resolveCibaDelivery,
} from "./delivery";
import { CIBA_ERROR_CODES } from "./error-codes";
import { createCibaGrantHandler } from "./grant-handler";
import { schema } from "./schema";
import type { CibaOptions, ResolvedCibaOptions } from "./types";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		ciba: {
			creator: typeof ciba;
		};
	}
}

/**
 * OpenID Connect Client-Initiated Backchannel Authentication (CIBA) for
 * `oauthProvider()`. A client names a user with `login_hint` at
 * `/oauth2/bc-authorize`, the user approves on their own device, and the
 * client collects tokens at the token endpoint, by polling or after a ping
 * callback (`deliveryModes`). The user approves through the provider's
 * sign-in and consent pages, or only through your own path with
 * `approvalPage` and `completeCibaRequest`.
 *
 * Requires the `oauth-provider` and `jwt` plugins.
 *
 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html
 */
export const ciba = (options: CibaOptions) => {
	const resolvedOptions: ResolvedCibaOptions = {
		...options,
		deliveryModes: options.deliveryModes ?? ["poll"],
		expiresIn: options.expiresIn ?? 300,
		interval: options.interval ?? 5,
	};
	// The origins resolved at initialization, per auth instance (keyed by its
	// schema, which request-scoped contexts share) so one plugin
	// object can serve several. Ping delivery trusts only these, never the list
	// a request resolves, which can come from request input such as the Host
	// header and so from the party the delivery check defends against.
	const configuredOrigins = new WeakMap<object, (url: string) => boolean>();
	const isConfiguredOrigin: IsConfiguredOrigin = (ctx, url) =>
		configuredOrigins.get(ctx.context.tables)?.(url) ?? false;
	// Keyed by the provider options object, not by auth instance tables. Two
	// auth instances that share one oauthProvider() share those options, so they
	// must reuse one CIBA extension; otherwise extendOAuthProvider rejects the
	// duplicate CIBA grant. Distinct oauthProvider() instances keep separate
	// extensions, which keeps each provider's authorization detail types apart.
	const extensionsByProvider = new WeakMap<object, OAuthProviderExtension>();
	const createExtension = (
		providerAuthorizationDetailsTypes: Record<string, unknown> | undefined,
	): OAuthProviderExtension => ({
		name: "ciba",
		grants: {
			[CIBA_GRANT_TYPE]: createCibaGrantHandler(resolvedOptions),
		},
		// Another approval path turns off the provider's, so its consent page
		// cannot approve a request and skip that path's checks.
		...(options.approvalPage === undefined
			? {
					interactionRequests: {
						[APPROVAL_PARAMETER]: cibaApprovalRequest(
							options.resultPage,
							isConfiguredOrigin,
						),
					},
				}
			: {}),
		clientMetadata: {
			// CIBA §4 and RFC 9396 §10: clients register these through dynamic
			// registration or a client metadata document too; they are stored in
			// `metadata`.
			fields: [
				DELIVERY_MODE_FIELD,
				NOTIFICATION_ENDPOINT_FIELD,
				DETAILS_TYPES_FIELD,
			],
			validate: ({ client, metadata }) => {
				validateRegisteredDetailsTypes(
					metadata,
					resolvedOptions,
					Object.keys(providerAuthorizationDetailsTypes ?? {}),
				);
				if (client.grant_types?.includes(CIBA_GRANT_TYPE)) {
					resolveCibaDelivery(metadata, resolvedOptions.deliveryModes);
				}
			},
		},
		metadata: ({ ctx }) => ({
			backchannel_authentication_endpoint: getAuthEndpointUrl(
				ctx,
				BC_AUTHORIZE_PATH,
			),
			backchannel_token_delivery_modes_supported: resolvedOptions.deliveryModes,
			backchannel_user_code_parameter_supported: false,
			...(resolvedOptions.authorizationDetailsTypes
				? {
						authorization_details_types_supported: Object.keys(
							resolvedOptions.authorizationDetailsTypes,
						),
					}
				: {}),
		}),
	});

	return {
		id: "ciba",
		version: PACKAGE_VERSION,
		// `mergeSchema` applies overrides in place, so merge into a copy.
		schema: mergeSchema(structuredClone(schema), options.schema),
		init(ctx) {
			configuredOrigins.set(ctx.tables, (url) => ctx.isTrustedOrigin(url));
			const providerOptions = ctx.getPlugin("oauth-provider")?.options;
			const providerKey = providerOptions ?? ctx.tables;
			let extension = extensionsByProvider.get(providerKey);
			if (!extension) {
				extension = createExtension(providerOptions?.authorizationDetailsTypes);
				extensionsByProvider.set(providerKey, extension);
			}
			extendOAuthProvider(ctx, extension);
		},
		endpoints: {
			bcAuthorize: createBcAuthorize(resolvedOptions),
			getCibaRequest: createGetCibaRequest(),
			completeCibaRequest: createCompleteCibaRequest(
				resolvedOptions,
				isConfiguredOrigin,
			),
		},
		// Each request notifies a user, so it gets a tighter limit than the
		// generic per-IP default.
		rateLimit: [
			{
				pathMatcher: (path: string) => path === BC_AUTHORIZE_PATH,
				window: 60,
				max: 10,
			},
		],
		$ERROR_CODES: CIBA_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};

export { CIBA_GRANT_TYPE } from "./constants";
export { CIBA_ERROR_CODES } from "./error-codes";
export type {
	CibaAuthorizationDetailsType,
	CibaDeliveryMode,
	CibaNotification,
	CibaOptions,
	CibaPendingRequest,
} from "./types";
