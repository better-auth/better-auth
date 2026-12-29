import type { GenericEndpointContext } from "@better-auth/core";
import type { OAuthOptions, Scope } from "./types";
import { getAuthEndpointUrl } from "./utils";

type DpopOptions = Pick<OAuthOptions<Scope[]>, "dpop">;

/**
 * The configured proof validation settings. Tokens bound before `dpop: false`
 * was set are still verified, with the default settings.
 */
export function getDpopProofSettings(opts: DpopOptions) {
	return opts.dpop === false ? undefined : opts.dpop;
}

/**
 * The `dpop_bound_access_tokens` value to store for a client. With
 * `dpop: false` a request for bound tokens is registered as `false`, which
 * RFC 7591 §3.2.1 allows and the registration response reports.
 */
export function resolveDpopBoundAccessTokens(
	opts: DpopOptions,
	requested: boolean | undefined,
): boolean | undefined {
	return opts.dpop === false && requested ? false : requested;
}

export function getDpopProofJwt(
	ctx: Pick<GenericEndpointContext, "headers">,
): string | undefined {
	return ctx.headers?.get("dpop") ?? undefined;
}

/**
 * The endpoint's public URL, which clients use as the DPoP `htu`: the origin
 * and base path of `baseURL` (not `request.url`, whose host proxies and dev
 * servers can rewrite) plus the request's own path below the base path, so
 * route params and a trailing slash match what the client called. `path` is
 * used when there is no HTTP request, such as an `auth.api` call.
 */
export function getEndpointUrl(
	ctx: Pick<GenericEndpointContext, "context" | "request">,
	path: string,
): string {
	const base = getAuthEndpointUrl(ctx, "");
	// `baseURL` stays empty when nothing configures it and no request set it.
	if (!ctx.request || !base) return `${base}${path}`;
	const basePath = new URL(base).pathname.replace(/\/$/, "");
	const requestPath = new URL(ctx.request.url).pathname;
	const endpointPath = requestPath.startsWith(`${basePath}/`)
		? requestPath.slice(basePath.length)
		: path;
	return `${base}${endpointPath}`;
}

/**
 * Adds `headers` to a comma-separated `Access-Control-Expose-Headers` value,
 * keeping the names already listed.
 */
export function withExposedHeaders(
	exposed: string | null | undefined,
	...headers: string[]
): string {
	const names = (exposed ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	for (const header of headers) {
		if (!names.some((name) => name.toLowerCase() === header.toLowerCase())) {
			names.push(header);
		}
	}
	return names.join(", ");
}
