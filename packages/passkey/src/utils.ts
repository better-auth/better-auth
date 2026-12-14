import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type { PasskeyPluginOptions } from "./types";

function getRpID(options: PasskeyPluginOptions, baseURL?: string | undefined) {
	return (
		(typeof options.rpID === "string" && options.rpID) ||
		(baseURL ? new URL(baseURL).hostname : "localhost") // default rpID
	);
}

export const getBaseURLString = (ctx: GenericEndpointContext) =>
	typeof ctx.context.options.baseURL === "string"
		? ctx.context.options.baseURL
		: undefined;

const isAllowedRPID = (
	options: PasskeyPluginOptions,
	rpID: string | undefined,
): rpID is string => !!rpID && !!options.allowedRPIDs?.includes(rpID);

/**
 * The RP ID to send in the options, or `null` when an `rpID` function returns
 * a value that `allowedRPIDs` does not list.
 */
export async function resolveRPID(
	options: PasskeyPluginOptions,
	ctx: GenericEndpointContext,
	baseURL: string | undefined,
): Promise<string | null> {
	if (typeof options.rpID !== "function") {
		return getRpID(options, baseURL);
	}
	const rpID = await options.rpID({ ctx });
	return isAllowedRPID(options, rpID) ? rpID : null;
}

/**
 * The RP ID a challenge was issued for. An `rpID` function's choice is stored
 * with the challenge and read back, so the verify request cannot choose
 * another one, and `allowedRPIDs` must still list it. A static or default
 * `rpID` is resolved again.
 */
function getIssuedRPID(
	options: PasskeyPluginOptions,
	baseURL: string | undefined,
	storedRPID: string | undefined,
): string | null {
	if (typeof options.rpID !== "function") {
		return getRpID(options, baseURL);
	}
	return isAllowedRPID(options, storedRPID) ? storedRPID : null;
}

/**
 * The RP IDs a ceremony response may be bound to, or `null` when the RP ID
 * stored with the challenge is missing or `allowedRPIDs` no longer lists it.
 * The plugin rejects an empty `expectedRPID` when it is created, because the
 * verifier skips the RP ID check for an empty value.
 */
export function getExpectedRPID(
	options: PasskeyPluginOptions,
	ctx: GenericEndpointContext,
	storedRPID: string | undefined,
): string | string[] | null {
	const issuedRPID = getIssuedRPID(options, getBaseURLString(ctx), storedRPID);
	const { expectedRPID } = options;
	if (!issuedRPID || expectedRPID === undefined) {
		return issuedRPID;
	}
	return typeof expectedRPID === "string" ? expectedRPID : [...expectedRPID];
}

/**
 * The origins a ceremony may come from, decided by server configuration so the
 * request cannot choose its verification target. Without an explicit `origin`,
 * that is the `baseURL` origin plus the origin the credential reports when
 * `trustedOrigins` lists it exactly, which keeps a frontend on another origin
 * working. A wildcard entry does not count, since it also admits sibling hosts
 * that can produce assertions for the same `rpID`. When a wildcard allowed host
 * covers the `rpID`, the request picks the `baseURL` host, so only the reported
 * origin counts, and only when the resolved trusted origins list it exactly.
 * Without a configured `baseURL` only the request URL is used, never
 * `x-forwarded-host`, which the client can set.
 *
 * @returns the expected origins, empty when the reported origin is not
 * trusted, or `null` when no server-side origin is configured
 *
 * @see https://www.w3.org/TR/webauthn-3/#sctn-validating-origin
 */
export function getExpectedOrigins(
	options: PasskeyPluginOptions,
	ctx: GenericEndpointContext,
	clientDataJSON: unknown,
): string[] | null {
	if (options.origin) {
		const configured = Array.isArray(options.origin)
			? options.origin
			: [options.origin];
		return nonEmpty(configured.filter((origin) => origin.length > 0));
	}
	const reported = getReportedOrigin(clientDataJSON);
	if (isWildcardCoveringRpID(options, ctx)) {
		return reported && ctx.context.trustedOrigins.includes(reported)
			? [reported]
			: [];
	}
	const baseOrigins = getServerOrigins(ctx);
	if (
		!reported ||
		baseOrigins.includes(reported) ||
		!ctx.context.trustedOrigins.includes(reported)
	) {
		return nonEmpty(baseOrigins);
	}
	return [...baseOrigins, reported];
}

function nonEmpty(origins: string[]) {
	return origins.length > 0 ? origins : null;
}

function getServerOrigins(ctx: GenericEndpointContext) {
	// Core rewrites `options.baseURL` per request, so read the flag set at init.
	if (
		"passkeyBaseURLFromRequest" in ctx.context &&
		ctx.context.passkeyBaseURLFromRequest
	) {
		return ctx.request ? [new URL(ctx.request.url).origin] : [];
	}
	return ctx.context.baseURL ? [new URL(ctx.context.baseURL).origin] : [];
}

function getReportedOrigin(clientDataJSON: unknown): string | null {
	if (typeof clientDataJSON !== "string") return null;
	const clientData = safeJSONParse<{ origin?: unknown }>(
		isoBase64URL.toUTF8String(clientDataJSON),
	);
	return typeof clientData?.origin === "string" ? clientData.origin : null;
}

function splitHostAndPort(authority: string): {
	host: string;
	port: string | undefined;
} {
	if (authority.startsWith("[")) {
		const closingBracket = authority.indexOf("]");
		if (closingBracket !== -1) {
			return {
				host: authority.slice(0, closingBracket + 1),
				port:
					authority[closingBracket + 1] === ":"
						? authority.slice(closingBracket + 2)
						: undefined,
			};
		}
		return { host: authority, port: undefined };
	}
	const colonIndex = authority.lastIndexOf(":");
	if (colonIndex === -1) {
		return { host: authority, port: undefined };
	}
	return {
		host: authority.slice(0, colonIndex),
		port: authority.slice(colonIndex + 1),
	};
}

function matchesFixedWildcard(pattern: string, target: string) {
	if (pattern.length !== target.length) {
		return false;
	}
	for (let i = 0; i < pattern.length; i++) {
		if (pattern[i] !== "?" && pattern[i] !== target[i]) {
			return false;
		}
	}
	return true;
}

function isWildcardCoveringRpID(
	options: PasskeyPluginOptions,
	ctx: GenericEndpointContext,
) {
	if (
		"passkeyWildcardCoversRpID" in ctx.context &&
		ctx.context.passkeyWildcardCoversRpID
	) {
		return true;
	}
	if (
		!("passkeyDynamicBaseURL" in ctx.context) ||
		!ctx.context.passkeyDynamicBaseURL ||
		typeof ctx.context.passkeyDynamicBaseURL !== "object"
	) {
		return false;
	}
	if (options.rpID || options.expectedRPID || options.allowedRPIDs) {
		return false;
	}
	return wildcardHostCoversRpID(
		{ rpID: getRpID(options, getBaseURLString(ctx)) },
		ctx.context.passkeyDynamicBaseURL as BetterAuthOptions["baseURL"],
	);
}

/**
 * A wildcard allowed host can resolve to any sibling host or port under a
 * shared RP ID, and each can produce assertions for it, so the request host
 * cannot stand in for the relying party's origin there. Every RP ID the
 * verifier can accept counts: a set `rpID`, each `expectedRPID`, and each of
 * `allowedRPIDs`, which bounds what an `rpID` function returns.
 */
export function wildcardHostCoversRpID(
	options: Pick<PasskeyPluginOptions, "rpID" | "expectedRPID" | "allowedRPIDs">,
	baseURL: BetterAuthOptions["baseURL"],
) {
	if (!baseURL || typeof baseURL !== "object") {
		return false;
	}
	// Host names compare case-insensitively, and a trailing dot names the same host.
	const normalize = (host: string) => host.toLowerCase().replace(/\.$/, "");
	const matchesFixedHostForRpID = (hostPattern: string, rpID: string) => {
		const normalized = normalize(hostPattern);
		if (normalized.length === rpID.length) {
			return matchesFixedWildcard(normalized, rpID);
		}
		if (normalized.length > rpID.length + 1) {
			return matchesFixedWildcard(
				normalized.slice(normalized.length - rpID.length - 1),
				`.${rpID}`,
			);
		}
		return false;
	};
	const rpIDs = [
		typeof options.rpID === "string" ? options.rpID : undefined,
		options.expectedRPID,
		options.allowedRPIDs,
	]
		.flat()
		.filter((rpID): rpID is string => !!rpID)
		.map(normalize);
	return baseURL.allowedHosts.some((pattern) => {
		const authority =
			pattern.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0] ?? "";
		const { host, port } = splitHostAndPort(authority);
		const hostname = normalize(host);
		const hasPortWildcard =
			port !== undefined && (port.includes("*") || port.includes("?"));
		const wildcard = Math.max(
			hostname.lastIndexOf("*"),
			hostname.lastIndexOf("?"),
		);
		if (wildcard === -1) {
			if (!hasPortWildcard) {
				return false;
			}
			return rpIDs.some(
				(rpID) => hostname === rpID || hostname.endsWith(`.${rpID}`),
			);
		}
		const hasStar = hostname.includes("*");
		const atLabelBoundary = hostname[wildcard + 1] === ".";
		const suffix = hostname.slice(wildcard + 1).replace(/^\./, "");
		return rpIDs.some((rpID) => {
			if (!hasStar) {
				if (hostname.length === rpID.length) {
					return hasPortWildcard && matchesFixedWildcard(hostname, rpID);
				}
				if (
					hostname.length > rpID.length + 1 &&
					matchesFixedWildcard(
						hostname.slice(hostname.length - rpID.length - 1),
						`.${rpID}`,
					)
				) {
					return true;
				}
				if (port === undefined) {
					for (
						let i = hostname.indexOf("?", rpID.length);
						i !== -1 && i < hostname.length - 1;
						i = hostname.indexOf("?", i + 1)
					) {
						const portPart = hostname.slice(i + 1);
						if (
							/^[0-9?]+$/.test(portPart) &&
							matchesFixedHostForRpID(hostname.slice(0, i), rpID)
						) {
							return true;
						}
					}
				}
				return false;
			}
			return (
				!suffix ||
				suffix === rpID ||
				suffix.endsWith(`.${rpID}`) ||
				(atLabelBoundary ? rpID.endsWith(`.${suffix}`) : rpID.endsWith(suffix))
			);
		});
	});
}
