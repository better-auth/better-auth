import type { GenericEndpointContext } from "@better-auth/core";
import type { BackchannelDeliveryFetch } from "@better-auth/oauth-provider";
import {
	assertPublicRoutableHttpsUri,
	deliverBackchannelPost,
} from "@better-auth/oauth-provider/internal";
import { symmetricDecrypt } from "better-auth/crypto";
import { oauthError } from "./error-codes";
import type { CibaRequest } from "./schema";
import type { CibaDeliveryMode } from "./types";

/** CIBA §4 client registration metadata, stored in the client's `metadata`. */
export const DELIVERY_MODE_FIELD = "backchannel_token_delivery_mode";
export const NOTIFICATION_ENDPOINT_FIELD =
	"backchannel_client_notification_endpoint";

// Matches the back-channel logout dispatch timeout.
const PING_TIMEOUT_MS = 5_000;

/**
 * Reports whether the operator of the auth instance handling the request
 * vouches for the origin of a URL.
 */
export type IsConfiguredOrigin = (
	ctx: GenericEndpointContext,
	url: string,
) => boolean;

export type CibaDelivery =
	| { mode: "poll" }
	| { mode: "ping"; notificationEndpoint: string };

/**
 * Reads a client's CIBA delivery settings (CIBA §4) and throws
 * `invalid_client_metadata` unless this server supports the mode and, for
 * ping, may POST to the notification endpoint: absolute https, no credentials
 * or fragment, and a public host, the same rules as `backchannel_logout_uri`.
 */
export function resolveCibaDelivery(
	metadata: Record<string, unknown> | undefined,
	deliveryModes: CibaDeliveryMode[],
): CibaDelivery {
	const mode = metadata?.[DELIVERY_MODE_FIELD];
	if (mode === "poll" && deliveryModes.includes(mode)) return { mode };
	if (mode === "ping" && deliveryModes.includes(mode)) {
		const notificationEndpoint = metadata?.[NOTIFICATION_ENDPOINT_FIELD];
		if (typeof notificationEndpoint !== "string") {
			oauthError(
				"invalid_client_metadata",
				`${NOTIFICATION_ENDPOINT_FIELD} is required for ping delivery`,
			);
		}
		assertPublicRoutableHttpsUri(
			NOTIFICATION_ENDPOINT_FIELD,
			notificationEndpoint,
		);
		return { mode, notificationEndpoint };
	}
	return oauthError(
		"invalid_client_metadata",
		`${DELIVERY_MODE_FIELD} must be one of: ${deliveryModes.join(", ")}`,
	);
}

/**
 * Ping callback (CIBA §10.2): tells a ping-mode client that the user decided,
 * so it polls the token endpoint. One attempt, off the response path when a
 * background handler is configured. The stored endpoint is checked again and
 * its host resolved first, and a ping to a non-public address is skipped. An
 * endpoint whose origin `isConfiguredOrigin` vouches for skips only the
 * lookup. The decision is already recorded, so a skip or failure is only
 * logged, and the client can still poll.
 */
export async function pingClient(
	ctx: GenericEndpointContext,
	request: CibaRequest,
	isConfiguredOrigin: IsConfiguredOrigin,
	deliveryFetch?: BackchannelDeliveryFetch,
): Promise<void> {
	const {
		clientNotificationEndpoint: endpoint,
		encryptedClientNotificationToken,
		encryptedAuthReqId,
	} = request;
	if (!endpoint || !encryptedClientNotificationToken || !encryptedAuthReqId) {
		return;
	}
	const effectiveDeliveryFetch =
		deliveryFetch ??
		ctx.context.getPlugin("oauth-provider")?.options.deliveryFetch;
	const decrypt = (data: string) =>
		symmetricDecrypt({ key: ctx.context.secretConfig, data });
	// One deadline covers the address check and the POST.
	const signal = AbortSignal.timeout(PING_TIMEOUT_MS);
	const ping = (async () => {
		const result = await deliverBackchannelPost({
			url: endpoint,
			signal,
			skipResolution: isConfiguredOrigin(ctx, endpoint),
			deliveryFetch: effectiveDeliveryFetch,
			buildRequest: async () => ({
				headers: {
					authorization: `Bearer ${await decrypt(encryptedClientNotificationToken)}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					auth_req_id: await decrypt(encryptedAuthReqId),
				}),
			}),
		});
		if (result.status === "skipped") {
			ctx.context.logger.warn(
				`CIBA ping to client ${request.clientId} skipped: ${NOTIFICATION_ENDPOINT_FIELD} ${result.reason}`,
			);
			return;
		}
		if (!result.response.ok) {
			ctx.context.logger.warn(
				`CIBA ping to client ${request.clientId} returned ${result.response.status}`,
			);
		}
	})().catch((error: unknown) => {
		ctx.context.logger.warn(
			`CIBA ping to client ${request.clientId} failed`,
			error,
		);
	});
	await ctx.context.runInBackgroundOrAwait(ping);
}
