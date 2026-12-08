import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type { PasskeyOptions } from "./types";

function getRpID(options: PasskeyOptions, baseURL?: string | undefined) {
	return (
		(typeof options.rpID === "string" && options.rpID) ||
		(baseURL ? new URL(baseURL).hostname : "localhost") // default rpID
	);
}

const isAllowedRPID = (
	options: PasskeyOptions,
	rpID: string | undefined,
): rpID is string => !!rpID && !!options.allowedRPIDs?.includes(rpID);

/**
 * The RP ID to send in the options, or `null` when an `rpID` function returns
 * a value that `allowedRPIDs` does not list.
 */
export async function resolveRpID(
	options: PasskeyOptions,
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
 * Whether a challenge records the RP ID issued with its options. An `rpID`
 * function can choose another RP ID for the verify request, and an
 * `expectedRPID` function must receive the issued one, which a default `rpID`
 * resolved from the verify request's host may not be.
 */
export const storesIssuedRPID = (options: PasskeyOptions) =>
	typeof options.rpID === "function" ||
	typeof options.expectedRPID === "function";

/**
 * The RP ID a challenge was issued for. When the challenge records it, it is
 * read back, so the verify request cannot change it, and a challenge without
 * one is rejected (`null`). Otherwise the static or default `rpID` is
 * resolved again, as before.
 */
export function getIssuedRPID(
	options: PasskeyOptions,
	baseURL: string | undefined,
	storedRPID: string | undefined,
): string | null {
	if (!storesIssuedRPID(options)) {
		return getRpID(options, baseURL);
	}
	if (typeof options.rpID === "function") {
		return isAllowedRPID(options, storedRPID) ? storedRPID : null;
	}
	return storedRPID || null;
}

/**
 * The RP IDs a ceremony response may be bound to, or `null` when an
 * `expectedRPID` function returns no value or one that `allowedRPIDs` does not
 * list. The verifier skips the RP ID check for an empty value, which is also
 * why the plugin rejects an empty static `expectedRPID` when it is created.
 */
export async function getExpectedRPID(
	options: PasskeyOptions,
	issuedRPID: string,
): Promise<string | string[] | null> {
	const { expectedRPID } = options;
	if (expectedRPID === undefined) {
		return issuedRPID;
	}
	if (typeof expectedRPID === "string") {
		return expectedRPID;
	}
	if (typeof expectedRPID !== "function") {
		return [...expectedRPID];
	}
	// Callers without type checking can return nothing, which is rejected.
	const resolved: string | readonly string[] | undefined = await expectedRPID({
		rpID: issuedRPID,
	});
	const rpIDs =
		typeof resolved === "string" ? [resolved] : [...(resolved ?? [])];
	return rpIDs.length > 0 && rpIDs.every((rpID) => isAllowedRPID(options, rpID))
		? rpIDs
		: null;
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
	options: PasskeyOptions,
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
	if (
		"passkeyWildcardCoversRpID" in ctx.context &&
		ctx.context.passkeyWildcardCoversRpID
	) {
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

/**
 * A wildcard allowed host can resolve to any sibling under a shared RP ID,
 * and every sibling can produce assertions for it, so the request host cannot
 * stand in for the relying party's origin there. Every RP ID the verifier
 * can accept counts: a set `rpID`, each static `expectedRPID`, and each of
 * `allowedRPIDs`, which bounds what an `rpID` or `expectedRPID` function
 * returns.
 */
export function wildcardHostCoversRpID(
	options: Pick<PasskeyOptions, "rpID" | "expectedRPID" | "allowedRPIDs">,
	baseURL: BetterAuthOptions["baseURL"],
) {
	if (typeof baseURL !== "object") {
		return false;
	}
	// Host names compare case-insensitively, and a trailing dot names the same host.
	const normalize = (host: string) => host.toLowerCase().replace(/\.$/, "");
	const rpIDs = [
		typeof options.rpID === "string" ? options.rpID : undefined,
		typeof options.expectedRPID === "function" ? [] : options.expectedRPID,
		options.allowedRPIDs,
	]
		.flat()
		.filter((rpID): rpID is string => !!rpID)
		.map(normalize);
	return baseURL.allowedHosts.some((pattern) => {
		const hostname = normalize(
			pattern.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[:/]/)[0] ?? "",
		);
		const wildcard = Math.max(
			hostname.lastIndexOf("*"),
			hostname.lastIndexOf("?"),
		);
		if (wildcard === -1) {
			return false;
		}
		const suffix = hostname.slice(wildcard + 1).replace(/^\./, "");
		return rpIDs.some(
			(rpID) =>
				!suffix ||
				suffix === rpID ||
				suffix.endsWith(`.${rpID}`) ||
				rpID.endsWith(`.${suffix}`),
		);
	});
}
