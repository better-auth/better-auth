import type { GenericEndpointContext } from "@better-auth/core";
import type { OAuthOptions, Scope } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import {
	SAML_TRANSIENT_NAMEID_FORMAT,
	XAA_SAML_NAMEID_FORMAT,
} from "./constants";
import type {
	XaaAuthorizationDetail,
	XaaSamlNameIdSubjectIdentifier,
} from "./types";

const DANGEROUS_RESOURCE_SCHEMES = new Set([
	"javascript:",
	"data:",
	"vbscript:",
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

/**
 * Returns `true` when a JWT `typ` header explicitly identifies a token type
 * other than an OIDC ID Token. Per RFC 8725 §3.11 and XAA §4.3.3, an ID Token
 * either omits `typ` or uses the generic `"JWT"` / `"application/jwt"` media
 * type; any other explicit `typ` (such as `at+jwt`, `oauth-id-jag+jwt`,
 * `logout+jwt`, `dpop+jwt`, `secevent+jwt`, etc.) MUST be rejected.
 */
export function isNonIdTokenJwtType(typ: unknown): boolean {
	if (typ === undefined || typ === null) return false;
	if (typeof typ !== "string") return true;
	const normalized = typ.trim().toLowerCase();
	if (!normalized || normalized === "jwt" || normalized === "application/jwt") {
		return false;
	}
	return true;
}

export function isValidResourceUri(value: string): boolean {
	if (!value || value.includes("#")) return false;
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return false;
	}
	return !DANGEROUS_RESOURCE_SCHEMES.has(parsed.protocol);
}

export function getConfirmationX5tS256(
	confirmation: unknown,
): string | undefined {
	if (
		!confirmation ||
		typeof confirmation !== "object" ||
		Array.isArray(confirmation)
	) {
		return undefined;
	}
	const thumbprint = (confirmation as Record<string, unknown>)["x5t#S256"];
	return typeof thumbprint === "string" && thumbprint.length > 0
		? thumbprint
		: undefined;
}

export function parseScopeString(scope: unknown): string[] {
	if (typeof scope !== "string") return [];
	const trimmed = scope.trim();
	if (!trimmed) return [];
	return Array.from(new Set(trimmed.split(/\s+/).filter(Boolean)));
}

export function normalizeResourceInput(
	value: unknown,
	errorCode:
		| "invalid_grant"
		| "invalid_target"
		| "invalid_request" = "invalid_grant",
): string[] {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") {
		if (value.length === 0) return [];
		if (!isValidResourceUri(value)) {
			oauthError(
				"BAD_REQUEST",
				errorCode,
				"resource must be a valid RFC 8707 absolute URI without a fragment",
			);
		}
		return [value];
	}
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string" || item.length === 0) {
				oauthError(
					"BAD_REQUEST",
					errorCode,
					"resource must contain only non-empty strings",
				);
			}
			if (!isValidResourceUri(item)) {
				oauthError(
					"BAD_REQUEST",
					errorCode,
					"resource must be a valid RFC 8707 absolute URI without a fragment",
				);
			}
			out.push(item);
		}
		return out;
	}
	oauthError(
		"BAD_REQUEST",
		errorCode,
		"resource must be a string or non-empty array of strings",
	);
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		return a.every((item, idx) => stableJsonEqual(item, b[idx]));
	}
	if (typeof a === "object" && typeof b === "object") {
		const aObj = a as Record<string, unknown>;
		const bObj = b as Record<string, unknown>;
		const aKeys = Object.keys(aObj);
		const bKeys = Object.keys(bObj);
		if (aKeys.length !== bKeys.length) return false;
		return aKeys.every(
			(key) =>
				Object.prototype.hasOwnProperty.call(bObj, key) &&
				stableJsonEqual(aObj[key], bObj[key]),
		);
	}
	return false;
}

const RAR_ARRAY_SUBSET_FIELDS = new Set([
	"locations",
	"actions",
	"datatypes",
	"privileges",
]);

function detailIsCoveredBy(
	requested: XaaAuthorizationDetail,
	granted: XaaAuthorizationDetail,
): boolean {
	if (requested.type !== granted.type) return false;
	for (const [key, reqVal] of Object.entries(requested)) {
		if (key === "type" || reqVal === undefined) continue;
		const grantVal = granted[key];
		if (grantVal === undefined) return false;
		if (
			RAR_ARRAY_SUBSET_FIELDS.has(key) &&
			Array.isArray(reqVal) &&
			Array.isArray(grantVal)
		) {
			if (
				!reqVal.every((item) =>
					grantVal.some((allowed) => stableJsonEqual(item, allowed)),
				)
			) {
				return false;
			}
			continue;
		}
		if (!stableJsonEqual(reqVal, grantVal)) {
			return false;
		}
	}
	// Any narrowing constraint present on the granted detail (e.g. identifier)
	// must not be dropped by the requested detail.
	for (const [key, grantVal] of Object.entries(granted)) {
		if (key === "type" || grantVal === undefined) continue;
		if (requested[key] === undefined) {
			return false;
		}
	}
	return true;
}

export function isAuthorizationDetailSubset(
	requested: XaaAuthorizationDetail[],
	granted: XaaAuthorizationDetail[],
): boolean {
	return requested.every((req) =>
		granted.some((allowed) => detailIsCoveredBy(req, allowed)),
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
