import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import { logger } from "@better-auth/core/env";
import { APIError } from "better-auth/api";
import type { JWSAlgorithms } from "better-auth/plugins";
import type {
	AccessTokenFormat,
	OAuthClientResource,
	OAuthOptions,
	OAuthResource,
	OAuthResourceInput,
	Scope,
} from "./types";
import { ResourceUriSchema } from "./types/zod";

/**
 * Source-of-truth list of asymmetric JWS algorithms supported by the JWT
 * plugin. Mirrors the {@link JWSAlgorithms} literal-union type from
 * `packages/better-auth/src/plugins/jwt/types.ts`. Kept as a runtime const
 * so the admin-CRUD zod schema AND the seed-config validator can reject
 * bad values up-front rather than surfacing opaque jose errors at issuance.
 *
 * MUST stay in sync with `JWSAlgorithms`. The type-level guard immediately
 * below fails the typecheck if the two drift.
 */
export const JWS_ALGORITHMS = [
	"EdDSA",
	"ES256",
	"ES512",
	"PS256",
	"RS256",
] as const;
// Type-level guard: fails the typecheck if `JWS_ALGORITHMS` drifts from the
// `JWSAlgorithms` union in the jwt plugin. Two-way assignment ensures the
// const covers every member AND introduces no extras.
type _JwsAlgorithmsCoverage = [
	Exclude<JWSAlgorithms, (typeof JWS_ALGORITHMS)[number]>,
	Exclude<(typeof JWS_ALGORITHMS)[number], JWSAlgorithms>,
] extends [never, never]
	? true
	: never;
const _jwsAlgorithmsCoverageOk: _JwsAlgorithmsCoverage = true;
void _jwsAlgorithmsCoverageOk;

const JWS_ALGORITHM_SET = new Set<string>(JWS_ALGORITHMS);

/**
 * Access-token formats a resource can request.
 *
 * @internal
 */
export const ACCESS_TOKEN_FORMATS = [
	"jwt",
	"opaque",
] as const satisfies readonly AccessTokenFormat[];

const ACCESS_TOKEN_FORMAT_SET = new Set<string>(ACCESS_TOKEN_FORMATS);

/** @internal */
export function isAccessTokenFormat(
	value: unknown,
): value is AccessTokenFormat {
	return typeof value === "string" && ACCESS_TOKEN_FORMAT_SET.has(value);
}

/**
 * Upper bound on how many entries are accepted in a JWT's `aud` claim during
 * introspection / revocation validation. Without a cap, a hostile or replayed
 * token can supply hundreds of fake resource identifiers and amplify load on
 * the resource table (one DB lookup per unique unrecognized entry). Real-world
 * deployments use single-digit resource lists; 64 is a generous ceiling that
 * stays well clear of any legitimate use and bounds the per-request DB fan-out.
 *
 * RFC 7519 §4.1.3 does not specify a maximum, so this is a defensive limit,
 * not a spec one. Tokens that exceed it are treated as invalid (introspect →
 * `active: false`, revoke → no-op) rather than triggering the lookup path.
 *
 * @internal
 */
const MAX_AUD_VALUES = 64;

/**
 * Result of {@link assertIdentifierValid}/{@link checkIdentifier}. When
 * `ok: false`, `reason` is a human-readable validation failure suitable for
 * `error_description` (admin endpoints throw `invalid_target`) or a `logger.warn`
 * (seed path skips the entry).
 *
 * @internal
 */
export type IdentifierCheckResult =
	| { ok: true }
	| { ok: false; reason: string };

/**
 * Validates a resource `identifier` per RFC 8707 §2 (absolute URI, no
 * fragment), honoring {@link OAuthOptions.identifierValidator} when provided.
 *
 * Returns a structured result so callers can decide whether to throw
 * (admin CRUD / DCR) or warn-and-skip (config seed path).
 *
 * @internal
 */
async function checkIdentifier(
	opts: Pick<OAuthOptions<Scope[]>, "identifierValidator">,
	identifier: string,
): Promise<IdentifierCheckResult> {
	const customValidator = opts.identifierValidator;
	if (customValidator) {
		const ok = await customValidator(identifier);
		if (!ok) {
			return {
				ok: false,
				reason: `resource identifier ${identifier} failed validation`,
			};
		}
		return { ok: true };
	}
	const parsed = ResourceUriSchema.safeParse(identifier);
	if (!parsed.success) {
		return {
			ok: false,
			reason: `resource identifier ${identifier} is invalid: ${parsed.error.issues[0]?.message ?? "not an absolute URI"}`,
		};
	}
	return { ok: true };
}

/**
 * Variant of {@link checkIdentifier} that throws `invalid_target` on failure.
 * Used by admin CRUD endpoints where validation failure is a client error.
 *
 * @internal
 */
export async function assertIdentifierValid(
	opts: Pick<OAuthOptions<Scope[]>, "identifierValidator">,
	identifier: string,
): Promise<void> {
	const result = await checkIdentifier(opts, identifier);
	if (!result.ok) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_target",
			error_description: result.reason,
		});
	}
}

/**
 * Resolved resource policy for a single `/oauth2/token` (or `/oauth2/authorize`)
 * request. Computed by {@link resolveResourcePolicy} and consumed by the
 * token-issuance pipeline.
 */
export interface ResolvedResourcePolicy {
	/**
	 * The `aud` claim value:
	 * - `undefined` when the request omitted `resource` (legacy behavior)
	 * - a single string when exactly one resource was requested
	 * - an array when multiple were requested
	 *
	 * Includes the implicit `/oauth2/userinfo` audience when `openid` is in
	 * scope — the OIDC userinfo endpoint expects to find itself in `aud`.
	 */
	audienceClaim: string | string[] | undefined;
	/**
	 * Effective access-token TTL in seconds. `null` means "no resource-specific
	 * override — caller should use the plugin default."
	 *
	 * When multiple resources are requested, this is the **minimum** TTL
	 * across all of them (OAuth 2.1 §1.5 bounded-blast-radius rule).
	 */
	accessTokenTtl: number | null;
	/**
	 * Effective refresh-token TTL in seconds. `null` means "no resource-specific
	 * override — caller should use {@link OAuthOptions.refreshTokenExpiresIn}
	 * (or its built-in default)."
	 *
	 * When multiple resources are requested, this is the **minimum** TTL
	 * across all of them (same bounded-blast-radius rule as access tokens).
	 */
	refreshTokenTtl: number | null;
	/**
	 * Effective absolute refresh-token TTL in seconds measured from `authTime`.
	 * `null` means "no resource-specific override; caller should use
	 * {@link OAuthOptions.refreshTokenAbsoluteExpiresIn} when configured."
	 *
	 * When multiple resources are requested, this is the **minimum** TTL
	 * across all of them that declare one.
	 */
	refreshTokenAbsoluteTtl: number | null;
	/**
	 * Effective signing algorithm and key id for the issued token.
	 *
	 * The JWS Protected Header (RFC 7515 §4.1) carries exactly one `alg` and
	 * at most one `kid`, so a single signed token can satisfy a multi-resource
	 * request only when every resource's pins are mutually compatible:
	 * the set of unique non-null `signingAlgorithm` values across requested
	 * resources must be ≤ 1, and the same for `signingKeyId`. When the
	 * compatibility check passes, the single unique pin (if any) is honored;
	 * `null` means "no resource pinned this, fall back to the JWT plugin
	 * default." Conflicts raise `invalid_request`.
	 */
	signingAlgorithm: JWSAlgorithms | null;
	signingKeyId: string | null;
	/**
	 * Format of the issued access token. Every requested resource must resolve
	 * to the same format (its own, else {@link OAuthOptions.resourceDefaults},
	 * else `"jwt"`); a mix raises `invalid_target`. Requests without a resource
	 * get an opaque token regardless, because a JWT access token needs `aud`.
	 */
	accessTokenFormat: AccessTokenFormat;
	/**
	 * Merged custom claims across requested resources, returned RAW: reserved
	 * RFC 9068 names are NOT stripped here. Feed this into
	 * `resolveAccessTokenClaims`, which owns the single strip; do not place it on
	 * a token directly or a resource could override an AS-owned claim.
	 */
	rawCustomClaims: Record<string, unknown>;
	/**
	 * True when at least one requested resource requires DPoP-bound access
	 * tokens.
	 */
	dpopBoundAccessTokensRequired: boolean;
	/**
	 * The intersection of the caller's `requestedScopes` with each requested
	 * resource's `allowedScopes`. When no requested resource defines an
	 * allowlist, equals `requestedScopes` unchanged.
	 *
	 * - A resource with `allowedScopes` set to `null`, `undefined`, or `[]`
	 *   is treated as "no restriction" for that resource (other resources'
	 *   allowlists still apply).
	 * - A resource whose allowlist excludes every requested scope causes
	 *   {@link resolveResourcePolicy} to throw `invalid_scope`.
	 * - Otherwise this is the filtered scope set the token endpoint should
	 *   mint with (RFC 6749 §3.3 narrow-but-don't-widen).
	 */
	effectiveScopes: string[];
}

/**
 * The OIDC userinfo endpoint's resource identifier. Always accepted as an
 * implicit `aud` value when `openid` is in scope — not looked up against
 * `oauthResource` rows.
 */
export const userInfoResource = (baseURL: string) =>
	`${baseURL}/oauth2/userinfo`;

/**
 * Normalizes a `resource` parameter into an array. Accepts the RFC 8707
 * forms: a single string, a string[], or undefined.
 *
 * @internal
 */
function normalizeResourceParam(resource: unknown): string[] | undefined {
	if (resource === undefined || resource === null) return undefined;
	if (typeof resource === "string") return [resource];
	if (Array.isArray(resource)) {
		const result = resource.filter(
			(r): r is string => typeof r === "string" && r.length > 0,
		);
		return result.length > 0 ? result : undefined;
	}
	return undefined;
}

export const EMPTY_ALLOWED_SCOPES_MESSAGE =
	"`allowedScopes` cannot be empty. Omit it (or pass null) to allow every requested scope, or set `disabled: true` to stop issuing tokens for this resource.";

/**
 * Normalizes an `allowedScopes` value so `null`, `undefined`, and `[]` all
 * resolve as "no restriction" (`undefined`).
 *
 * `[]` is the stored form of an unrestricted resource, so keep that case: new
 * rows are written as `[]`, and rows stored before the deny→allow flip
 * (including SQL `NULL` list columns read back as `[]`) resolve the same way.
 * It is rejected as input: both the config seed path and the admin schemas
 * refuse an explicit `[]`.
 *
 * @internal
 */
function normalizeAllowedScopes(
	value: readonly string[] | null | undefined,
): readonly string[] | undefined {
	return Array.isArray(value) && value.length > 0 ? value : undefined;
}

/**
 * Validates a JWT `aud` claim against the OAuth resource model.
 *
 * Every non-implicit audience value must resolve to an `oauthResource` row.
 * Disabled rows still pass because disabling blocks new issuance; deleting the
 * row is the operation that invalidates already-issued tokens.
 *
 * @internal
 */
export async function isAudienceClaimAllowed(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	audienceClaim: string | string[] | undefined,
	implicitAudiences: Iterable<string> = [],
): Promise<boolean> {
	if (audienceClaim === undefined) return true;
	const audienceValues = Array.isArray(audienceClaim)
		? audienceClaim
		: [audienceClaim];
	if (audienceValues.length > MAX_AUD_VALUES) return false;

	const implicitAudienceSet = new Set(implicitAudiences);
	const resourcesToLookup = new Set<string>();
	for (const audienceValue of audienceValues) {
		if (implicitAudienceSet.has(audienceValue)) continue;
		resourcesToLookup.add(audienceValue);
	}
	if (resourcesToLookup.size === 0) return true;

	const rows = await Promise.all(
		Array.from(resourcesToLookup, (resource) =>
			getResource(ctx, opts, resource),
		),
	);
	return rows.every(Boolean);
}

/**
 * Resolves the resource policy for a request.
 *
 * Validation steps (RFC 8707 §3 + per-resource policy):
 *
 * 1. Resolve `resource` parameter to a list of identifiers.
 * 2. For each identifier, look up the {@link OAuthResource} row.
 *    - Missing → `invalid_target`.
 *    - `disabled` → `invalid_target` (no new issuance).
 * 3. If {@link OAuthOptions.enforcePerClientResources} resolves to true,
 *    confirm the client is linked to every requested resource via
 *    `oauthClientResource`. Unlinked → `invalid_target`.
 * 4. Intersect `requestedScopes` with each resource's `allowedScopes`.
 *    Empty intersection → `invalid_scope`. Resources with a null, undefined,
 *    or empty allowlist contribute no narrowing.
 * 5. Pick the minimum `accessTokenTtl` across requested resources.
 * 6. Pick signing config — only honored for single-resource requests
 *    (a JWT can only have one signature).
 * 7. Merge per-resource `customClaims` (returned raw; reserved-claim
 *    stripping is owned by `resolveAccessTokenClaims`).
 *
 * When no `resource` param is present, returns an empty policy: no `aud`
 * claim and no resource-specific overrides.
 *
 * @internal
 */
export async function resolveResourcePolicy(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		resource: unknown;
		clientId: string;
		requestedScopes: string[];
	},
): Promise<ResolvedResourcePolicy> {
	const requestedResources = normalizeResourceParam(params.resource);
	const includesOpenid = params.requestedScopes.includes("openid");
	const baseURL = ctx.context.baseURL ?? "";
	const userInfoResourceIdentifier = userInfoResource(baseURL);

	if (!requestedResources) {
		// No resource param — no resource-specific decisions to make. Matches
		// pre-entity behavior: an access token requested without `resource`
		// has no `aud` claim, regardless of `openid` scope membership. The
		// implicit userinfo audience is only added when at least one real
		// RFC 8707 resource is requested (see audClaim construction below).
		return {
			audienceClaim: undefined,
			accessTokenTtl: null,
			refreshTokenTtl: null,
			refreshTokenAbsoluteTtl: null,
			signingAlgorithm: null,
			signingKeyId: null,
			accessTokenFormat: "opaque",
			rawCustomClaims: {},
			dpopBoundAccessTokensRequired: false,
			effectiveScopes: [...params.requestedScopes],
		};
	}

	const uniqueRequestedResources = [...new Set(requestedResources)];

	// For each requested resource:
	//   1. Always attempt `getResource(identifier)` first — DB rows are the
	//      authoritative source. Admins can create rows via the CRUD API without
	//      any config.
	//   2. Row exists & enabled → apply per-resource policy.
	//   3. Row exists & disabled → `invalid_target`.
	//   4. No row → `invalid_target`.
	const resolved: OAuthResource[] = [];
	for (const identifier of uniqueRequestedResources) {
		// `/oauth2/userinfo` is an implicit audience for OIDC userinfo lookups
		// (not a configured resource server). Skip the entity check for it.
		if (identifier === userInfoResourceIdentifier) continue;
		const row = await getResource(ctx, opts, identifier);
		if (row) {
			if (row.disabled) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_target",
					error_description: `requested resource ${identifier} is disabled`,
				});
			}
			resolved.push(row);
			continue;
		}
		throw new APIError("BAD_REQUEST", {
			error: "invalid_target",
			error_description: `requested resource ${identifier} is not configured`,
		});
	}

	// Per-client resource linkage check.
	const { value: enforcePerClient } = resolveEnforcePerClientResources(opts);
	if (enforcePerClient && resolved.length > 0) {
		await assertClientLinkedToResources(ctx, opts, params.clientId, resolved);
	}

	// Scope allowlist enforcement — intersect (not all-or-nothing).
	//
	// RFC 6749 §3.3: an authorization server MAY narrow the granted scope set
	// but MUST NOT widen it. Per-resource allowlists are a narrowing filter,
	// not a gate.
	//
	// Algorithm:
	//   - For each requested resource with a non-null allowlist, retain only
	//     the requested scopes that are members of that resource's allowlist.
	//   - A resource whose allowlist excludes every requested scope still
	//     fails closed with `invalid_scope` for that resource (the caller
	//     would otherwise mint a token with no scopes for a resource that
	//     refuses all of them).
	//   - Resources with a null, undefined, or empty allowlist contribute no
	//     narrowing (treated as "any requested scope is acceptable here").
	let effectiveScopes: string[] = [...params.requestedScopes];
	for (const row of resolved) {
		const allowedScopes = normalizeAllowedScopes(row.allowedScopes);
		if (!allowedScopes) {
			continue;
		}
		const allowed = new Set(allowedScopes);
		const intersection = effectiveScopes.filter((s) => allowed.has(s));
		if (intersection.length === 0) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_scope",
				error_description: `none of the requested scopes are allowed for resource ${row.identifier}`,
			});
		}
		effectiveScopes = intersection;
	}

	// TTL: minimum across resources that declare one. null means "no override".
	let accessTokenTtl: number | null = null;
	let refreshTokenTtl: number | null = null;
	let refreshTokenAbsoluteTtl: number | null = null;
	for (const row of resolved) {
		if (row.accessTokenTtl != null) {
			accessTokenTtl =
				accessTokenTtl === null
					? row.accessTokenTtl
					: Math.min(accessTokenTtl, row.accessTokenTtl);
		}
		if (row.refreshTokenTtl != null) {
			refreshTokenTtl =
				refreshTokenTtl === null
					? row.refreshTokenTtl
					: Math.min(refreshTokenTtl, row.refreshTokenTtl);
		}
		if (row.refreshTokenAbsoluteTtl != null) {
			refreshTokenAbsoluteTtl =
				refreshTokenAbsoluteTtl === null
					? row.refreshTokenAbsoluteTtl
					: Math.min(refreshTokenAbsoluteTtl, row.refreshTokenAbsoluteTtl);
		}
	}

	// Signing config: compatibility check.
	//
	// RFC 7515 §4.1 — a JWS Protected Header carries one `alg` and at most
	// one `kid`. So a single token can satisfy a multi-resource request iff
	// the union of per-resource pins collapses to ≤ 1 algorithm AND ≤ 1
	// key id. All-pins-agree is fine (operators commonly pin the same alg
	// fleet-wide); mixed-but-compatible pins (e.g. only one resource pins
	// `alg`, only another pins a matching `kid`) are also fine — the JWT
	// plugin's `resolveSigningKey()` will reject downstream if the chosen
	// kid's key doesn't actually carry the chosen alg.
	//
	// Single-resource requests fall out of this naturally (a one-element
	// resolved list produces at most one pin in each set).
	const uniqueSigningAlgs = new Set<JWSAlgorithms>();
	const uniqueSigningKids = new Set<string>();
	for (const row of resolved) {
		if (row.signingAlgorithm) uniqueSigningAlgs.add(row.signingAlgorithm);
		if (row.signingKeyId) uniqueSigningKids.add(row.signingKeyId);
	}
	if (uniqueSigningAlgs.size > 1) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description:
				"multi-resource request has conflicting signingAlgorithm pins; a single JWS signature cannot satisfy multiple algorithms",
		});
	}
	if (uniqueSigningKids.size > 1) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description:
				"multi-resource request has conflicting signingKeyId pins; a single JWS signature cannot satisfy multiple key ids",
		});
	}
	const signingAlgorithm: JWSAlgorithms | null =
		uniqueSigningAlgs.values().next().value ?? null;
	const signingKeyId: string | null =
		uniqueSigningKids.values().next().value ?? null;

	// RFC 8707 §2.2: one token cannot be both self-contained and a reference,
	// so a request whose resources disagree on the format is refused. Without
	// the JWT plugin every token is opaque, so the formats cannot disagree.
	const defaultFormat = opts.resourceDefaults?.accessTokenFormat ?? "jwt";
	const formats = new Set<AccessTokenFormat>(
		resolved.map((row) =>
			opts.disableJwtPlugin
				? "opaque"
				: (row.accessTokenFormat ?? defaultFormat),
		),
	);
	if (formats.size > 1) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_target",
			error_description:
				"requested resources need different access token formats; request them separately",
		});
	}
	const accessTokenFormat: AccessTokenFormat =
		formats.values().next().value ?? defaultFormat;

	// Per-resource custom claims: merge in declared order (later resources win
	// on key collisions). Returned raw; `resolveAccessTokenClaims` strips
	// reserved RFC 9068 names from the merged access-token claim set, so the
	// JWT mint and the opaque introspection re-derive can never diverge on
	// which claims are sanitized.
	const mergedClaims: Record<string, unknown> = {};
	for (const row of resolved) {
		if (row.customClaims && typeof row.customClaims === "object") {
			Object.assign(mergedClaims, row.customClaims);
		}
	}
	const dpopBoundAccessTokensRequired = resolved.some(
		(row) => row.dpopBoundAccessTokensRequired === true,
	);

	const audienceIdentifiers = includesOpenid
		? [...uniqueRequestedResources, userInfoResourceIdentifier]
		: uniqueRequestedResources;
	const audClaim = [...new Set(audienceIdentifiers)];

	return {
		audienceClaim: audClaim.length === 1 ? audClaim[0] : audClaim,
		accessTokenTtl,
		refreshTokenTtl,
		refreshTokenAbsoluteTtl,
		signingAlgorithm,
		signingKeyId,
		accessTokenFormat,
		rawCustomClaims: mergedClaims,
		dpopBoundAccessTokensRequired,
		effectiveScopes,
	};
}

/**
 * Throws `invalid_target` if the client isn't linked to every resource via
 * the `oauthClientResource` join table. Issues one `findMany` per call.
 *
 * @internal
 */
async function assertClientLinkedToResources(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
	resources: OAuthResource[],
): Promise<void> {
	if (resources.length === 0) return;
	const modelName =
		opts.schema?.oauthClientResource?.modelName ?? "oauthClientResource";
	const links = await ctx.context.adapter.findMany<OAuthClientResource>({
		model: modelName,
		where: [{ field: "clientId", value: clientId }],
	});
	const linkedSet = new Set(links?.map((l) => l.resourceId) ?? []);
	const unlinked = resources.filter(
		(resource) => !linkedSet.has(resource.identifier),
	);
	if (unlinked.length > 0) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_target",
			error_description: `client ${clientId} is not linked to resource(s) ${unlinked
				.map((resource) => resource.identifier)
				.join(", ")}`,
		});
	}
}

/**
 * Returns `true` when `clientId` is linked, via the `oauthClientResource` join
 * table, to at least one of `resourceIdentifiers`. Authorizes cross-client token
 * introspection (RFC 7662 §2.1/§4): a resource server may introspect a token
 * whose audience it serves, even when a different client issued the token.
 *
 * @internal
 */
export async function isClientLinkedToAnyResource(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
	resourceIdentifiers: string[],
): Promise<boolean> {
	if (resourceIdentifiers.length === 0) return false;
	const modelName =
		opts.schema?.oauthClientResource?.modelName ?? "oauthClientResource";
	const links = await ctx.context.adapter.findMany<OAuthClientResource>({
		model: modelName,
		where: [
			{ field: "clientId", value: clientId },
			{ field: "resourceId", operator: "in", value: resourceIdentifiers },
		],
		limit: 1,
	});
	return (links?.length ?? 0) > 0;
}

/**
 * Resolves the minimum `refreshTokenAbsoluteTtl` across existing resource rows
 * without running new-issuance gates (disabled, scope allowlist, client
 * linkage). Used to preserve strict per-resource absolute refresh deadlines
 * when a token or refresh request narrows `resource` to a subset of the
 * grant's stored `refreshResources`.
 *
 * @internal
 */
export async function getMinimumRefreshTokenAbsoluteTtl(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	resourceIdentifiers: string[],
): Promise<number | null> {
	const userInfoResourceIdentifier = userInfoResource(
		ctx.context.baseURL ?? "",
	);
	const unique = [
		...new Set(
			resourceIdentifiers.filter(
				(id) => id.length > 0 && id !== userInfoResourceIdentifier,
			),
		),
	];
	if (unique.length === 0) return null;

	await seedResourcesOnce(ctx.context, opts);

	const rows: OAuthResource[] = [];
	const uncached: string[] = [];
	for (const identifier of unique) {
		if (opts.cachedResources?.has(identifier)) {
			const cached = resourceCache.get(identifier);
			if (cached) {
				rows.push(cached);
				continue;
			}
		}
		uncached.push(identifier);
	}

	if (uncached.length > 0) {
		const dbRows = await ctx.context.adapter.findMany<OAuthResource>({
			model: opts.schema?.oauthResource?.modelName ?? "oauthResource",
			where: [{ field: "identifier", operator: "in", value: uncached }],
			limit: uncached.length,
		});
		for (const row of dbRows) {
			if (opts.cachedResources?.has(row.identifier)) {
				resourceCache.set(row.identifier, Object.assign({}, row));
			}
			rows.push(row);
		}
	}

	let minTtl: number | null = null;
	for (const row of rows) {
		if (row.refreshTokenAbsoluteTtl != null) {
			minTtl =
				minTtl === null
					? row.refreshTokenAbsoluteTtl
					: Math.min(minTtl, row.refreshTokenAbsoluteTtl);
		}
	}
	return minTtl;
}

/**
 * Merges `customClaims` from the existing rows of `resourceIdentifiers` in
 * order (later resources win on collision). Missing rows are skipped; disabled
 * rows are included, since an already-issued token keeps its claims until it
 * expires. Returned raw; `resolveAccessTokenClaims` strips reserved names.
 *
 * Unlike {@link resolveResourcePolicy}, this applies none of the new-issuance
 * gates (disabled, scope allowlist, client linkage), so it is the right way to
 * re-derive claims for an already-issued token at introspection.
 *
 * @internal
 */
export async function getResourceCustomClaims(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	resourceIdentifiers: string[],
): Promise<Record<string, unknown>> {
	if (resourceIdentifiers.length === 0) return {};
	const rows = await ctx.context.adapter.findMany<OAuthResource>({
		model: opts.schema?.oauthResource?.modelName ?? "oauthResource",
		where: [
			{ field: "identifier", operator: "in", value: resourceIdentifiers },
		],
	});
	const rowByIdentifier = new Map(rows.map((row) => [row.identifier, row]));
	const merged: Record<string, unknown> = {};
	// Merge in the token's resource order so "later resource wins" still holds.
	for (const identifier of resourceIdentifiers) {
		const row = rowByIdentifier.get(identifier);
		if (row?.customClaims && typeof row.customClaims === "object") {
			Object.assign(merged, row.customClaims);
		}
	}
	return merged;
}

/**
 * Resolution sources for `enforcePerClientResources`.
 */
type EnforcePerClientResourcesSource = "explicit" | "default";

interface ResolvedEnforcePerClientResources {
	value: boolean;
	source: EnforcePerClientResourcesSource;
}

/**
 * Resolves the effective {@link OAuthOptions.enforcePerClientResources} value.
 *
 * - Explicit `true | false` always wins (`source: "explicit"`).
 * - Otherwise resolve to `true` (`source: "default"`). RFC 8707 §3 per-client
 *   validation is the secure default.
 *
 * Deterministic and pure — safe to call on every validation pass.
 */
function resolveEnforcePerClientResources(
	opts: Pick<OAuthOptions<Scope[]>, "enforcePerClientResources">,
): ResolvedEnforcePerClientResources {
	if (opts.enforcePerClientResources !== undefined) {
		return { value: opts.enforcePerClientResources, source: "explicit" };
	}
	return { value: true, source: "default" };
}

/**
 * In-process cache of {@link OAuthResource} rows, keyed by `identifier`.
 *
 * Opt-in via {@link OAuthOptions.cachedResources} (same membership-Set pattern
 * as `cachedTrustedClients`). Resources outside the set are looked up from the
 * DB on every request — the safe default for deployments that edit rows
 * through external tooling.
 *
 * Module-scoped so admin CRUD handlers can invalidate from anywhere via
 * {@link invalidateResourceCache}.
 */
const resourceCache = new Map<string, OAuthResource>();

/**
 * Removes an entry from the resource cache. Called by admin CRUD handlers
 * after every write. Pass no argument to clear the entire cache.
 *
 * @internal
 */
export function invalidateResourceCache(identifier?: string): void {
	if (identifier === undefined) {
		resourceCache.clear();
		return;
	}
	resourceCache.delete(identifier);
}

/**
 * Looks up an {@link OAuthResource} by `identifier`, consulting the in-process
 * cache when the identifier is in {@link OAuthOptions.cachedResources}.
 *
 * Triggers the lazy seed via {@link seedResourcesOnce} on first call — the
 * retry path when the startup seed failed (database unreachable, or
 * migrations run after plugin init). The seed is idempotent, so once one
 * call completes, later calls skip it.
 *
 * Returns a defensive copy so callers can't mutate cached state.
 *
 * @internal
 */
export async function getResource(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	identifier: string,
): Promise<OAuthResource | null> {
	// TODO(#11725): merge the configured entry here instead of seeding rows.
	await seedResourcesOnce(ctx.context, opts);

	if (opts.cachedResources?.has(identifier)) {
		const cached = resourceCache.get(identifier);
		if (cached) return Object.assign({}, cached);
	}

	const dbResource = await ctx.context.adapter.findOne<OAuthResource>({
		model: opts.schema?.oauthResource?.modelName ?? "oauthResource",
		where: [{ field: "identifier", value: identifier }],
	});

	if (dbResource && opts.cachedResources?.has(identifier)) {
		resourceCache.set(identifier, Object.assign({}, dbResource));
	}
	return dbResource;
}

/**
 * Default `name` value when an input doesn't provide one. Mirrors what most
 * admin UIs would show.
 */
function defaultName(input: OAuthResourceInput): string {
	return input.name ?? input.identifier;
}

/**
 * Coerces seed-config `resources` entries — string or object form — into a
 * normalized list of {@link OAuthResourceInput}.
 *
 * @internal
 */
export function collectResourceInputs(
	opts: Pick<OAuthOptions<Scope[]>, "resources">,
): OAuthResourceInput[] {
	const inputs: OAuthResourceInput[] = [];
	if (opts.resources?.length) {
		for (const entry of opts.resources) {
			if (typeof entry === "string") {
				inputs.push({ identifier: entry });
			} else {
				inputs.push({
					...entry,
					allowedScopes:
						entry.allowedScopes === null ? null : entry.allowedScopes,
				});
			}
		}
	}
	return inputs;
}

/**
 * Builds the row payload sent to the adapter for a seed insert. All policy
 * columns default to `null` (= inherit plugin default at issuance time)
 * when the input doesn't specify a value, except `allowedScopes` which
 * defaults to `[]` so adapters with non-nullable list columns (like Prisma on
 * PostgreSQL) can persist it.
 */
function buildSeedRow(input: OAuthResourceInput, now: Date) {
	return {
		identifier: input.identifier,
		name: defaultName(input),
		accessTokenTtl: input.accessTokenTtl ?? null,
		refreshTokenTtl: input.refreshTokenTtl ?? null,
		refreshTokenAbsoluteTtl: input.refreshTokenAbsoluteTtl ?? null,
		accessTokenFormat: input.accessTokenFormat ?? null,
		signingAlgorithm: input.signingAlgorithm ?? null,
		signingKeyId: input.signingKeyId ?? null,
		allowedScopes: input.allowedScopes ?? [],
		customClaims: input.customClaims ?? null,
		dpopBoundAccessTokensRequired: input.dpopBoundAccessTokensRequired ?? false,
		disabled: input.disabled ?? false,
		policyVersion: 1,
		metadata: input.metadata ?? null,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Builds the partial update payload when re-seeding an existing row.
 *
 * - `overwrite` mode replaces every policy column with the input value
 *   (omitted fields fall back to `null`, or `[]` for `allowedScopes`, to clear stale state).
 * - `merge` mode updates only fields present in the input — admin edits to
 *   other fields are preserved.
 */
function buildSeedUpdate(
	input: OAuthResourceInput,
	mode: "merge" | "overwrite",
	now: Date,
): Record<string, unknown> {
	if (mode === "overwrite") {
		const row = buildSeedRow(input, now);
		// Don't overwrite identifier (it's the key we matched on) or createdAt
		// (preserves original insertion timestamp).
		const { identifier: _identifier, createdAt: _createdAt, ...rest } = row;
		return rest;
	}
	const update: Record<string, unknown> = { updatedAt: now };
	if (input.name !== undefined) update.name = input.name;
	if (input.accessTokenTtl !== undefined)
		update.accessTokenTtl = input.accessTokenTtl;
	if (input.refreshTokenTtl !== undefined)
		update.refreshTokenTtl = input.refreshTokenTtl;
	if (input.refreshTokenAbsoluteTtl !== undefined)
		update.refreshTokenAbsoluteTtl = input.refreshTokenAbsoluteTtl;
	if (input.accessTokenFormat !== undefined)
		update.accessTokenFormat = input.accessTokenFormat;
	if (input.signingAlgorithm !== undefined)
		update.signingAlgorithm = input.signingAlgorithm;
	if (input.signingKeyId !== undefined)
		update.signingKeyId = input.signingKeyId;
	if (input.allowedScopes !== undefined)
		update.allowedScopes =
			input.allowedScopes === null ? [] : input.allowedScopes;
	if (input.customClaims !== undefined)
		update.customClaims = input.customClaims;
	if (input.dpopBoundAccessTokensRequired !== undefined) {
		update.dpopBoundAccessTokensRequired = input.dpopBoundAccessTokensRequired;
	}
	if (input.disabled !== undefined) update.disabled = input.disabled;
	if (input.metadata !== undefined) update.metadata = input.metadata;
	return update;
}

// TODO(#11725): remove with startup seeding, together with
// logStartupSeedFailure and the seed state below.
/**
 * Pattern matched against adapter errors to detect the "table not yet
 * created" case — i.e. migrations or `auth generate` haven't run. Only
 * used to keep the expected startup seed failure quiet.
 *
 * Covers SQLite ("no such table"), Postgres ("relation X does not exist"),
 * MySQL ("Table X does not exist" / contracted form), and the Drizzle and
 * Prisma adapters' missing-model errors.
 */
// cspell:ignore-next-line doesn
const MISSING_TABLE_PATTERN =
	/no such table|relation.*does not exist|table.*does(?: not|n'?t) exist|model.*(?:does not exist|was not found in the schema)/i;

/**
 * Logs a failed startup seed. Missing tables are expected before migrations
 * and stay quiet; anything else is an error worth seeing.
 *
 * @internal
 */
export function logStartupSeedFailure(ctx: AuthContext, error: unknown): void {
	// Drizzle keeps the driver message on `cause`; its own message is the SQL.
	// The depth bound guards against a `cause` cycle.
	let missingTable = false;
	let current: unknown = error;
	for (let depth = 0; current && !missingTable && depth < 5; depth++) {
		missingTable = MISSING_TABLE_PATTERN.test(
			current instanceof Error ? current.message : String(current),
		);
		current = current instanceof Error ? current.cause : undefined;
	}
	if (missingTable) {
		ctx.logger.debug(
			"oauth-provider: oauthResource table not yet created; deferring resource seed to first access.",
		);
		return;
	}
	ctx.logger.error(
		"oauth-provider: could not seed `resources` at startup; retrying on first resource access.",
		error,
	);
}

/**
 * Plugin options whose seed completed, per adapter. A module-level boolean would
 * let one Better Auth instance suppress seeding for every later instance in the
 * same process. Endpoint `AuthContext` objects are not guaranteed to be stable
 * across requests, so the adapter identifies the backing store, and the options
 * object separates instances that share an adapter but configure different
 * `resources`.
 */
let seededOptions = new WeakMap<object, WeakSet<object>>();

function getSeededOptions(ctx: AuthContext): WeakSet<object> {
	const adapterKey = ctx.adapter as object;
	let seeded = seededOptions.get(adapterKey);
	if (!seeded) {
		seeded = new WeakSet<object>();
		seededOptions.set(adapterKey, seeded);
	}
	return seeded;
}

/**
 * `resources` entries seeded in this process, for
 * {@link OAuthOptions.resourceSeedScope} `"process"`. Keyed per entry by what
 * its seed writes, so instances built per request (each with its own adapter)
 * share the mark, an entry one instance's `identifierValidator` skipped is
 * still seeded by another, and a failed seed retries only what didn't finish.
 * An entry the validator rejects is never marked, so each call checks it again.
 */
let seededEntries = new Set<string>();

/**
 * Resets the lazy-seed state. Used by tests to force re-seeding between
 * cases — should not be called from production code.
 *
 * @internal
 */
export function resetSeedStateForTests(): void {
	seededOptions = new WeakMap<object, WeakSet<object>>();
	seededEntries = new Set<string>();
}

/**
 * Seeds `oauthResource` rows from plugin config.
 *
 * Behavior is controlled by {@link OAuthOptions.resourceSeedMode}:
 *
 * - `"insertOnly"` (default, safe): inserts rows whose `identifier` is not
 *   already present. Existing rows are untouched — admin edits via CRUD
 *   are never reverted on restart.
 * - `"merge"`: inserts missing rows; updates only specified fields for
 *   existing rows. Useful when config holds the "preferred defaults" but
 *   admins customize per-row.
 * - `"overwrite"`: inserts missing rows; replaces every policy column on
 *   existing rows with the config value (omitted fields → null). Use only
 *   when config is the single source of truth.
 *
 * Race-safety: the `identifier` column carries a UNIQUE constraint, so two
 * processes booting simultaneously can each attempt the insert — one wins,
 * the other re-reads the row and treats the failed insert as a no-op.
 *
 * Throws on storage errors, including a missing table. Callers go through
 * {@link seedResourcesOnce}, which stays incomplete after a failure so the
 * next resource access retries (e.g. after migrations run).
 *
 * Idempotent: safe to call multiple times. `isComplete` reports an entry
 * another seed already finished, which is skipped; `onSeeded` hears each
 * entry this call finishes.
 *
 * @internal
 */
export async function seedResources(
	ctx: AuthContext,
	opts: OAuthOptions<Scope[]>,
	isComplete?: (input: OAuthResourceInput) => boolean,
	onSeeded?: (input: OAuthResourceInput) => void,
): Promise<void> {
	const inputs = collectResourceInputs(opts);
	if (inputs.length === 0) return;

	const mode = opts.resourceSeedMode ?? "insertOnly";
	const modelName = opts.schema?.oauthResource?.modelName ?? "oauthResource";

	for (const rawInput of inputs) {
		if (isComplete?.(rawInput)) continue;
		// Apply the same RFC 8707 §2 identifier validation as the admin CRUD
		// path. A typo in `resources` config should not silently produce a row
		// the AS will later refuse to issue against — but it shouldn't brick
		// plugin init either. Warn and skip the offending entry.
		const check = await checkIdentifier(opts, rawInput.identifier);
		if (!check.ok) {
			logger.warn(
				`oauth-provider: skipping resource seed for ${rawInput.identifier} — ${check.reason}`,
			);
			continue;
		}
		// Falling back to the default format would hand self-contained tokens
		// to a resource configured for reference tokens, so skip the entry: a
		// new resource is not created, and an existing row keeps its stored
		// format.
		if (
			rawInput.accessTokenFormat != null &&
			!isAccessTokenFormat(rawInput.accessTokenFormat)
		) {
			logger.warn(
				`oauth-provider: skipping resource seed for ${rawInput.identifier} — unsupported accessTokenFormat "${rawInput.accessTokenFormat}", must be one of ${ACCESS_TOKEN_FORMATS.join(", ")}`,
			);
			continue;
		}
		// Parity with the admin-CRUD zod gate (`z.enum(JWS_ALGORITHMS)`):
		// reject bad `signingAlgorithm` values from config at seed time so
		// they never reach signJWT. Strip-and-warn rather than throw so a
		// single typo doesn't brick init for every other resource entry.
		let input = rawInput;
		if (
			input.signingAlgorithm != null &&
			!JWS_ALGORITHM_SET.has(input.signingAlgorithm)
		) {
			logger.warn(
				`oauth-provider: dropping unsupported signingAlgorithm "${input.signingAlgorithm}" for resource ${input.identifier} — must be one of ${JWS_ALGORITHMS.join(", ")}. Continuing without an algorithm override.`,
			);
			// Strip the bad algorithm so downstream policy treats it as "inherit
			// plugin default." Cast away `null` in the type since the input
			// surface uses optional fields (absent = inherit).
			const { signingAlgorithm: _, ...rest } = input;
			input = rest as typeof input;
		}
		const where = [{ field: "identifier", value: input.identifier }];
		const existing = await ctx.adapter.findOne<OAuthResource>({
			model: modelName,
			where,
		});
		const now = new Date();

		if (!existing) {
			try {
				await ctx.adapter.create({
					model: modelName,
					data: buildSeedRow(input, now),
				});
				onSeeded?.(rawInput);
				continue;
			} catch (err) {
				// A concurrent boot inserted the row between our findOne and create.
				// Re-reading is adapter-agnostic; error shapes differ per driver.
				// Without a row to show, the insert error is the one to report.
				const raced = await ctx.adapter
					.findOne<OAuthResource>({ model: modelName, where })
					.catch(() => null);
				if (!raced) throw err;
			}
		}

		// Reached for existing rows, and for a row a concurrent boot inserted,
		// so `merge` and `overwrite` still apply this config.
		if (mode === "insertOnly") {
			onSeeded?.(rawInput);
			continue;
		}
		// Skip once another seed in this process has finished, so a late write
		// does not undo an edit made since then.
		if (isComplete?.(rawInput)) continue;

		await ctx.adapter.update({
			model: modelName,
			where,
			update: buildSeedUpdate(input, mode, now),
		});
		onSeeded?.(rawInput);
	}
}

/**
 * Idempotent wrapper around {@link seedResources}, called from plugin `init`
 * and from every resource lookup. Each call runs its own seed until one
 * completes, because on Workers a pending seed started by a request that has
 * ended never settles. The seed tolerates a row a concurrent call inserted.
 * A failure leaves the state incomplete, so the next call retries.
 *
 * @internal
 */
export async function seedResourcesOnce(
	ctx: AuthContext,
	opts: OAuthOptions<Scope[]>,
): Promise<void> {
	if (opts.resourceSeedScope === "process") {
		const modelName = opts.schema?.oauthResource?.modelName ?? "oauthResource";
		const mode = opts.resourceSeedMode ?? "insertOnly";
		const key = (input: OAuthResourceInput) =>
			JSON.stringify([modelName, mode, input]);
		await seedResources(
			ctx,
			opts,
			(input) => seededEntries.has(key(input)),
			(input) => seededEntries.add(key(input)),
		);
		return;
	}
	const seeded = getSeededOptions(ctx);
	if (seeded.has(opts)) return;
	await seedResources(ctx, opts, () => seeded.has(opts));
	seeded.add(opts);
}

/**
 * Logs the resolved value of {@link OAuthOptions.enforcePerClientResources}
 * so deployment admins see which default applied at init. Separated from
 * {@link resolveEnforcePerClientResources} so the latter stays pure and
 * cheap to call from validation flow.
 *
 * @internal
 */
export function logEnforcePerClientResourcesResolution(
	opts: Pick<OAuthOptions<Scope[]>, "enforcePerClientResources">,
): void {
	const resolved = resolveEnforcePerClientResources(opts);
	logger.info(
		`oauth-provider: enforcePerClientResources resolved to ${resolved.value} (${resolved.source})`,
	);
}
