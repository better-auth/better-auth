import type { LookupAddress } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { nextTick } from "node:process";
import { Readable } from "node:stream";
import { classifyResolvedHost } from "@better-auth/core/oauth2/internal";
import type { BackchannelDeliveryFetch } from "./types";

const BODY_FORBIDDEN_RESPONSE_STATUSES = new Set([204, 205, 304]);

function responseHeaders(
	headers: Record<string, string | string[] | undefined>,
): Headers {
	const result = new Headers();
	for (const [name, value] of Object.entries(headers)) {
		if (Array.isArray(value)) {
			for (const item of value) result.append(name, item);
		} else if (value !== undefined) {
			result.append(name, value);
		}
	}
	return result;
}

const fetchPinnedDelivery: BackchannelDeliveryFetch = async (input, init) => {
	const webRequest = new Request(input, init);
	const url = new URL(webRequest.url);
	if (url.protocol !== "https:") {
		throw new TypeError("Pinned delivery transport requires an HTTPS URL");
	}
	if (webRequest.method !== "POST") {
		throw new TypeError("Pinned delivery transport supports only POST");
	}

	const signal =
		init?.signal ??
		(input instanceof Request ? input.signal : webRequest.signal);
	signal?.throwIfAborted();

	const resolution = await classifyResolvedHost(url.hostname, { signal });
	let addresses: LookupAddress[];
	switch (resolution.status) {
		case "public":
			addresses = resolution.addresses;
			break;
		case "non-public":
			throw new TypeError(
				resolution.address
					? `delivery hostname resolved to a non-public address (${resolution.address})`
					: "delivery hostname must resolve only to public-routable addresses",
			);
		case "unresolved":
			if (signal?.aborted && resolution.error === signal.reason) {
				throw Object.assign(
					new TypeError("delivery DNS lookup aborted", {
						cause: signal.reason,
					}),
					{ code: "ERR_DELIVERY_DNS_LOOKUP_ABORTED" },
				);
			}
			if (resolution.error instanceof Error) {
				throw resolution.error;
			}
			if (resolution.error !== undefined) {
				throw new TypeError("delivery hostname could not be resolved", {
					cause: resolution.error,
				});
			}
			throw new TypeError("delivery hostname returned no DNS addresses");
		case "no-resolver":
			throw new TypeError(
				"Pinned delivery transport requires a working DNS resolver",
			);
	}
	const pinnedAddress = addresses[0] as LookupAddress;

	const bodyBytes = new Uint8Array(await webRequest.arrayBuffer());
	signal?.throwIfAborted();

	const headers: Record<string, string> = {};
	for (const [key, value] of webRequest.headers.entries()) {
		if (key.toLowerCase() !== "transfer-encoding") {
			headers[key] = value;
		}
	}
	headers.host = url.host;
	headers["content-length"] = String(bodyBytes.byteLength);

	return new Promise<Response>((resolve, reject) => {
		const request = httpsRequest(
			url,
			{
				agent: false,
				headers,
				method: "POST",
				servername:
					isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0
						? url.hostname
						: undefined,
				signal,
				/**
				 * Node requests all lookup results when automatic address-family
				 * selection is enabled. Return the full vetted array for `all: true`
				 * so Node can fall back across families without a second DNS query,
				 * and the first validated address for the legacy callback form.
				 * Like `dns.lookup`, it answers on a later tick, so a connect that
				 * fails at once reaches the request's error listener.
				 *
				 * @see https://nodejs.org/api/net.html#socketconnectoptions-connectlistener
				 * @see https://nodejs.org/api/dns.html#dnslookuphostname-options-callback
				 */
				lookup: (_hostname, options, callback) => {
					if (options.all) {
						nextTick(callback, null, addresses);
					} else {
						nextTick(
							callback,
							null,
							pinnedAddress.address,
							pinnedAddress.family,
						);
					}
				},
			},
			(response) => {
				const status = response.statusCode ?? 500;
				const body = BODY_FORBIDDEN_RESPONSE_STATUSES.has(status)
					? null
					: (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>);
				// Node releases the socket only once the response is consumed.
				if (body === null) response.resume();
				try {
					resolve(
						new Response(body, {
							headers: responseHeaders(response.headers),
							status,
							statusText: response.statusMessage,
						}),
					);
				} catch (error) {
					response.destroy();
					reject(error);
				}
			},
		);
		const requestAborted = (cause: unknown) =>
			Object.assign(new Error("delivery request aborted", { cause }), {
				name: "AbortError",
				code: "ERR_DELIVERY_REQUEST_ABORTED",
			});
		request.once("error", (error) => {
			reject(signal?.aborted ? requestAborted(error) : error);
		});
		// Without an upgrade listener, Node destroys the socket after a 101 and
		// emits neither a response nor an error.
		request.once("upgrade", (response, socket) => {
			response.destroy();
			socket.destroy();
			reject(new TypeError("delivery server answered with a protocol upgrade"));
		});
		request.once("close", () => {
			reject(
				signal?.aborted
					? requestAborted(signal.reason)
					: new TypeError("delivery request closed before a response"),
			);
		});
		if (bodyBytes.byteLength > 0) {
			request.end(bodyBytes);
		} else {
			request.end();
		}
	});
};

/**
 * Create a Node.js `deliveryFetch` transport for server-to-client back-channel
 * POST requests (OIDC back-channel logout and CIBA ping callbacks).
 *
 * Resolves DNS once via `node:dns/promises`, requires every answer to be
 * publicly routable, and pins the `node:https` socket connection to the
 * validated address list while keeping the original hostname for the HTTP
 * `Host` header, TLS SNI, and certificate verification. Redirect responses are
 * returned without being followed and protocol upgrades are refused.
 */
export function createPinnedDeliveryFetch(): BackchannelDeliveryFetch {
	return fetchPinnedDelivery;
}
