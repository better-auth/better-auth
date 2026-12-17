import type { GenericEndpointContext } from "@better-auth/core";
import type { OAuthOptions, Scope } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import {
	SAML_TRANSIENT_NAMEID_FORMAT,
	XAA_ID_JAG_JWT_TYP,
	XAA_SAML_NAMEID_FORMAT,
} from "./constants";
import type {
	XaaAuthorizationDetail,
	XaaSamlNameIdSubjectIdentifier,
} from "./types";

/**
 * Known explicit JWT `typ` values that identify tokens other than an OIDC ID
 * Token. An IdP MUST reject these as `subject_token` when `subject_token_type`
 * is `urn:ietf:params:oauth:token-type:id_token` (§4.3.3).
 */
const NON_ID_TOKEN_JWT_TYPES = new Set([
	"at+jwt",
	"application/at+jwt",
	XAA_ID_JAG_JWT_TYP,
	`application/${XAA_ID_JAG_JWT_TYP}`,
	"logout+jwt",
	"application/logout+jwt",
	"dpop+jwt",
	"application/dpop+jwt",
	"secevent+jwt",
	"application/secevent+jwt",
	"client-authentication+jwt",
	"application/client-authentication+jwt",
]);

export function oauthError(
	status: "BAD_REQUEST" | "UNAUTHORIZED" | "INTERNAL_SERVER_ERROR",
	error: string,
	errorDescription: string,
	extra?: Record<string, unknown>,
): never {
	throw new APIError(status, {
		error,
		error_description: errorDescription,
		...(extra ?? {}),
	});
}

export function isNonIdTokenJwtType(typ: unknown): boolean {
	if (typeof typ !== "string") return false;
	const normalized = typ.trim().toLowerCase();
	if (!normalized || normalized === "jwt" || normalized === "application/jwt") {
		return false;
	}
	return NON_ID_TOKEN_JWT_TYPES.has(normalized);
}

export function parseScopeString(scope: unknown): string[] {
	if (typeof scope !== "string") return [];
	const trimmed = scope.trim();
	if (!trimmed) return [];
	return Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)));
}

export function normalizeResourceInput(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") {
		return value.length > 0 ? [value] : [];
	}
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string" || item.length === 0) {
				oauthError(
					"BAD_REQUEST",
					"invalid_grant",
					"resource claim must contain only non-empty strings",
				);
			}
			out.push(item);
		}
		return out;
	}
	oauthError(
		"BAD_REQUEST",
		"invalid_grant",
		"resource claim must be a string or non-empty array of strings",
	);
}

export function formatResourceClaim(
	resources: string[],
): string | string[] | undefined {
	if (resources.length === 0) return undefined;
	const unique = Array.from(new Set(resources));
	return unique.length === 1 ? unique[0] : unique;
}

export function parseAuthorizationDetails(
	value: unknown,
	errorCode: "invalid_request" | "invalid_grant" = "invalid_request",
): XaaAuthorizationDetail[] | undefined {
	if (value === undefined || value === null) return undefined;
	let parsed: unknown = value;
	if (typeof value === "string") {
		if (!value.trim()) {
			oauthError(
				"BAD_REQUEST",
				errorCode,
				"authorization_details must be a valid JSON array",
			);
		}
		try {
			parsed = JSON.parse(value);
		} catch {
			oauthError(
				"BAD_REQUEST",
				errorCode,
				"authorization_details must be valid JSON",
			);
		}
	}
	if (!Array.isArray(parsed)) {
		oauthError(
			"BAD_REQUEST",
			errorCode,
			"authorization_details must be a JSON array",
		);
	}
	const details: XaaAuthorizationDetail[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			oauthError(
				"BAD_REQUEST",
				errorCode,
				"each authorization_details element must be a JSON object",
			);
		}
		const detail = item as Record<string, unknown>;
		if (typeof detail.type !== "string" || detail.type.trim().length === 0) {
			oauthError(
				"BAD_REQUEST",
				errorCode,
				"each authorization_details object must include a non-empty string type",
			);
		}
		details.push(detail as XaaAuthorizationDetail);
	}
	return details;
}

export function validateSamlNameIdSubjectIdentifier(
	value: unknown,
): XaaSamlNameIdSubjectIdentifier | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	if (record.format !== XAA_SAML_NAMEID_FORMAT) {
		return null;
	}
	if (
		typeof record.issuer !== "string" ||
		record.issuer.trim().length === 0 ||
		typeof record.nameid !== "string" ||
		record.nameid.trim().length === 0
	) {
		return null;
	}
	const optionalStringFields = [
		"nameid_format",
		"name_qualifier",
		"sp_name_qualifier",
		"sp_provided_id",
	] as const;
	for (const field of optionalStringFields) {
		if (record[field] !== undefined && typeof record[field] !== "string") {
			return null;
		}
	}
	// §3.2.2: Transient NameID Formats MUST NOT be used.
	if (record.nameid_format === SAML_TRANSIENT_NAMEID_FORMAT) {
		return null;
	}
	return record as unknown as XaaSamlNameIdSubjectIdentifier;
}

export function getDpopProofHeader(
	ctx: Pick<GenericEndpointContext, "headers">,
): string | undefined {
	return ctx.headers?.get("dpop") ?? undefined;
}

/**
 * Resolves the public URL of the current token endpoint for DPoP `htu` checks.
 */
export function getTokenEndpointUrl(
	ctx: Pick<GenericEndpointContext, "context" | "request" | "path">,
): string {
	const base = ctx.context.baseURL.replace(/\/$/, "");
	const fallbackPath = ctx.path ?? "/oauth2/token";
	if (!ctx.request || !base) {
		return `${base}${fallbackPath}`;
	}
	const basePath = new URL(base).pathname.replace(/\/$/, "");
	const requestPath = new URL(ctx.request.url).pathname;
	const endpointPath = requestPath.startsWith(`${basePath}/`)
		? requestPath.slice(basePath.length)
		: fallbackPath;
	return `${base}${endpointPath}`;
}

/**
 * Extracts all occurrences of a form parameter from a cloned `x-www-form-urlencoded`
 * request body so cardinality rules (such as single `audience` in §4.3.3) are
 * enforced even when a body parser collapses repeated keys.
 */
export async function extractFormParamValues(
	request: Request | undefined,
	paramName: string,
): Promise<string[] | undefined> {
	if (!request) return undefined;
	const contentType = request.headers.get("content-type") ?? "";
	if (
		!contentType.toLowerCase().includes("application/x-www-form-urlencoded")
	) {
		return undefined;
	}
	try {
		const rawBody = await request.clone().text();
		const params = new URLSearchParams(rawBody);
		const values = params.getAll(paramName);
		return values.length > 0 ? values : undefined;
	} catch {
		return undefined;
	}
}

export function getConfiguredOAuthResources(
	opts: OAuthOptions<Scope[]>,
): string[] {
	return (opts.resources ?? []).map((resource) =>
		typeof resource === "string" ? resource : resource.identifier,
	);
}

export function hasClientCredentialsInRequest(
	ctx: Pick<GenericEndpointContext, "headers" | "body">,
): boolean {
	const authHeader = ctx.headers?.get("authorization");
	if (authHeader && /^basic\s+/i.test(authHeader.trim())) {
		return true;
	}
	const body = ctx.body as Record<string, unknown> | undefined;
	if (!body) return false;
	return (
		(typeof body.client_secret === "string" && body.client_secret.length > 0) ||
		(typeof body.client_assertion === "string" &&
			body.client_assertion.length > 0) ||
		(typeof body.client_assertion_type === "string" &&
			body.client_assertion_type.length > 0)
	);
}
