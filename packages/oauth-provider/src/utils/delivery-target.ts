import { classifyResolvedHost } from "@better-auth/core/oauth2/internal";
import { classifyHost } from "@better-auth/core/utils/host";
import type { BackchannelDeliveryFetch } from "../types";
import type { Awaitable } from "../types/helpers";

const PRIVATE_HOST_REJECTION = "points to a private or reserved address";

/**
 * Check run immediately before the server POSTs to a URL a client registered,
 * such as a back-channel notification endpoint. Returns why the target must be
 * skipped, or `null` when delivery may proceed.
 *
 * Registration only classifies the host as written, so a public-looking name
 * whose DNS record points at a loopback, private, link-local (including cloud
 * metadata), or other special-purpose address passes it. This checks the
 * stored value again and classifies every address the host name resolves to
 * (CIMD draft-03 section 10.7). A failed lookup rejects the target instead of
 * letting `fetch` retry it, because a name server could fail the first query
 * and answer the second with an internal address.
 *
 * Pass the signal that bounds the delivery and reuse it for the `fetch`, so
 * the lookup and the request share one deadline.
 *
 * Set `skipResolution` for a target the operator vouches for, such as an
 * origin listed in `trustedOrigins`, so a name that resolves to a private
 * address on an internal network still receives the request. Only the lookup
 * is skipped. The host as written is still classified, so a loopback or
 * private IP literal and a name such as `localhost` stay rejected.
 *
 * Residual risk: the global `fetch` cannot be pinned to the checked address,
 * so it resolves the host again and an answer that changes between the two
 * lookups is still possible. On runtimes without a working `node:dns` lookup,
 * only the hostname check applies.
 *
 * Use this for every server-side delivery to a URL a client registered, such
 * as back-channel logout, instead of a second copy of the rule.
 */
export async function getDeliveryTargetRejection(
	uri: string,
	signal: AbortSignal,
	options: { skipResolution?: boolean } = {},
): Promise<string | null> {
	let hostname: string;
	try {
		hostname = new URL(uri).hostname;
	} catch {
		return "is not a valid URL";
	}
	if (options.skipResolution) {
		return classifyHost(hostname).kind === "public"
			? null
			: PRIVATE_HOST_REJECTION;
	}
	const result = await classifyResolvedHost(hostname, { signal });
	switch (result.status) {
		case "public":
		case "no-resolver":
			return null;
		case "non-public":
			return result.address
				? `resolves to a non-public address (${result.address})`
				: PRIVATE_HOST_REJECTION;
		case "unresolved":
			return "could not be resolved";
	}
}

export interface DeliverBackchannelPostOptions {
	url: string;
	signal: AbortSignal;
	/**
	 * Builds the POST headers and body only after the target passes preflight
	 * validation, so rejected targets never sign tokens or decrypt secrets.
	 */
	buildRequest: () => Awaitable<{
		headers: HeadersInit;
		body: BodyInit;
	}>;
	/**
	 * Set when the operator vouches for the target's origin (such as an entry in
	 * `trustedOrigins`). Skips DNS resolution in the default preflight while
	 * still rejecting non-public host literals like `localhost` or `127.0.0.1`.
	 */
	skipResolution?: boolean;
	/**
	 * Custom transport supplied via `oauthProvider({ deliveryFetch })` or
	 * `ciba({ deliveryFetch })`. When provided, DNS resolution is delegated to
	 * the transport (after synchronous URL and host-literal validation). When
	 * omitted, the default portable preflight (`getDeliveryTargetRejection`) and
	 * `globalThis.fetch` are used.
	 */
	deliveryFetch?: BackchannelDeliveryFetch;
}

export type DeliverBackchannelPostResult =
	| { status: "delivered"; response: Response }
	| { status: "skipped"; reason: string };

/**
 * Shared server-to-client back-channel POST delivery helper used by OIDC
 * back-channel logout and CIBA ping notifications.
 *
 * Validates the target before building the request payload, sends a `POST`
 * with `redirect: "manual"`, and returns either the HTTP `Response` or the
 * reason delivery was skipped.
 */
export async function deliverBackchannelPost(
	options: DeliverBackchannelPostOptions,
): Promise<DeliverBackchannelPostResult> {
	const { url, signal, buildRequest, skipResolution, deliveryFetch } = options;
	const rejection = await getDeliveryTargetRejection(url, signal, {
		skipResolution: deliveryFetch ? true : skipResolution,
	});
	if (rejection) {
		return { status: "skipped", reason: rejection };
	}
	const { headers, body } = await buildRequest();
	const transport = deliveryFetch ?? fetch;
	const response = await transport(url, {
		method: "POST",
		headers,
		body,
		signal,
		// Not "error": Workers rejects it. Callers inspect status to reject 3xx and opaque redirects.
		redirect: "manual",
	});
	// Back-channel POST callers inspect only the status; cancel any unread body
	// immediately so Node's IncomingMessage / undici does not retain the socket
	// until garbage collection.
	await response.body?.cancel().catch(() => {});
	return { status: "delivered", response };
}
