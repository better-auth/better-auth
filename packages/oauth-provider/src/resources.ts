import type { GenericEndpointContext } from "@better-auth/core";
import { isUniqueViolation } from "@better-auth/core/db/internal";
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
	"ES384",
	"ES512",
	"ML-DSA-44",
	"ML-DSA-65",
	"ML-DSA-87",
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
	 * - A resource without an allowlist contributes no narrowing. An empty
	 *   stored list means no restriction only at policy version 2.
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

export const RESOURCE_POLICY_VERSION = 2;

/**
 * Returns `null` for an unrestricted resource. An empty list means no
 * restriction only at the current policy version. Older empty lists keep
 * denying every scope because the stored value cannot establish intent.
 *
 * @internal
 */
export function getResourceAllowedScopes({
	allowedScopes,
	policyVersion,
}: OAuthResource): string[] | null {
	if (!allowedScopes) return null;
	if (allowedScopes.length === 0 && policyVersion === RESOURCE_POLICY_VERSION) {
		return null;
	}
	return allowedScopes;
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
 *    Empty intersection → `invalid_scope`. Resources with a null or undefined
 *    allowlist, or an empty one at policy version 2, contribute no narrowing.
 *    An empty allowlist at any other policy version denies every scope.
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
	//   - Unrestricted resources contribute no narrowing.
	let effectiveScopes: string[] = [...params.requestedScopes];
	for (const row of resolved) {
		const allowedScopes = getResourceAllowedScopes(row);
		if (allowedScopes === null) {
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
 * Returns `true` when `clientId` is listed in `serverClientIds` of at least one
 * of `resourceIdentifiers`. This authorizes acting on a token issued to another
 * client, such as cross-client introspection (RFC 7662 §2.1/§4) or token
 * exchange. A consumer link in `oauthClientResource` never grants it.
 *
 * Disabled resources still count, because their issued tokens keep verifying
 * until they expire.
 *
 * Reads the rows directly rather than through {@link getResource} so the
 * per-adapter cache is skipped: another instance may have updated or removed a
 * designation while this instance holds a stale row. Each fresh row is still
 * combined with its configured `resources` entry.
 *
 * @internal
 */
export async function isClientResourceServerForAnyAudience(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
	resourceIdentifiers: string[],
): Promise<boolean> {
	const identifiers = [...new Set(resourceIdentifiers)];
	if (identifiers.length === 0 || identifiers.length > MAX_AUD_VALUES) {
		return false;
	}
	const rows = await ctx.context.adapter.findMany<OAuthResource>({
		model: opts.schema?.oauthResource?.modelName ?? "oauthResource",
		where: [{ field: "identifier", operator: "in", value: identifiers }],
		limit: identifiers.length,
	});
	const rowByIdentifier = new Map(
		(rows ?? []).map((row) => [row.identifier, row]),
	);
	for (const identifier of identifiers) {
		const configured = await lookupConfiguredResource(opts, identifier);
		if (configured.status === "invalid") continue;
		const combined = combineResource(
			rowByIdentifier.get(identifier) ?? null,
			configured.status === "valid" ? configured.entry : null,
		);
		if (combined?.serverClientIds?.includes(clientId) === true) {
			return true;
		}
	}
	return false;
}

/**
 * Merges `customClaims` from the resolved resources of `resourceIdentifiers`
 * (combining stored rows with configured entries) in order (later resources
 * win on collision). Missing resources are skipped; disabled resources are
 * included, since an already-issued token keeps its claims until it expires.
 * Returned raw; `resolveAccessTokenClaims` strips reserved names.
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
		const configured = await lookupConfiguredResource(opts, identifier);
		if (configured.status === "invalid") continue;
		const combined = combineResource(
			rowByIdentifier.get(identifier) ?? null,
			configured.status === "valid" ? configured.entry : null,
		);
		if (combined?.customClaims && typeof combined.customClaims === "object") {
			Object.assign(merged, combined.customClaims);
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
 * Per-adapter cache of found {@link OAuthResource} rows, keyed by `identifier`.
 * Misses are not cached so a row created on another instance becomes visible
 * immediately.
 *
 * Opt-in via {@link OAuthOptions.cachedResources} (same membership-Set pattern
 * as `cachedTrustedClients`). Resources outside the set are looked up from the
 * database on every request.
 */
const resourceCacheByAdapter = new WeakMap<
	object,
	Map<string, OAuthResource>
>();

/**
 * Removes cached row lookups for `adapter`. Called by admin CRUD handlers and
 * {@link ensureResourceRow} after writes. Pass no `identifier` to clear all
 * entries for that adapter.
 *
 * @internal
 */
export function invalidateResourceCache(
	adapter: object,
	identifier?: string,
): void {
	if (identifier === undefined) {
		resourceCacheByAdapter.delete(adapter);
		return;
	}
	resourceCacheByAdapter.get(adapter)?.delete(identifier);
}

interface ConfiguredValidationCache {
	/** Memoized `checkIdentifier` results, strictly for configured identifiers. */
	identifierValid: Map<string, boolean>;
	/** Warning keys already emitted for this `opts` object so each bad entry warns once. */
	warned: Set<string>;
}

const configuredValidationCache = new WeakMap<
	object,
	ConfiguredValidationCache
>();

function getConfiguredValidationCache(opts: object): ConfiguredValidationCache {
	let cache = configuredValidationCache.get(opts);
	if (!cache) {
		cache = {
			identifierValid: new Map(),
			warned: new Set(),
		};
		configuredValidationCache.set(opts, cache);
	}
	return cache;
}

function normalizeResourceEntry(
	entry: string | OAuthResourceInput,
): OAuthResourceInput {
	if (typeof entry === "string") {
		return { identifier: entry };
	}
	return { ...entry };
}

async function validateConfiguredEntry(
	opts: Pick<OAuthOptions<Scope[]>, "resources" | "identifierValidator">,
	rawInput: OAuthResourceInput,
): Promise<OAuthResourceInput | null> {
	const cache = getConfiguredValidationCache(opts);
	let idOk = cache.identifierValid.get(rawInput.identifier);
	if (idOk === undefined) {
		const check = await checkIdentifier(opts, rawInput.identifier);
		idOk = check.ok;
		cache.identifierValid.set(rawInput.identifier, idOk);
		if (!check.ok) {
			const warnKey = `id:${rawInput.identifier}`;
			if (!cache.warned.has(warnKey)) {
				cache.warned.add(warnKey);
				logger.warn(
					`oauth-provider: skipping configured resource ${rawInput.identifier}: ${check.reason}`,
				);
			}
		}
	}
	if (!idOk) {
		return null;
	}

	if (
		rawInput.accessTokenFormat != null &&
		!isAccessTokenFormat(rawInput.accessTokenFormat)
	) {
		const warnKey = `format:${rawInput.identifier}:${String(rawInput.accessTokenFormat)}`;
		if (!cache.warned.has(warnKey)) {
			cache.warned.add(warnKey);
			logger.warn(
				`oauth-provider: skipping configured resource ${rawInput.identifier}: unsupported accessTokenFormat "${rawInput.accessTokenFormat}", must be one of ${ACCESS_TOKEN_FORMATS.join(", ")}`,
			);
		}
		return null;
	}

	if (
		rawInput.signingAlgorithm != null &&
		!JWS_ALGORITHM_SET.has(rawInput.signingAlgorithm)
	) {
		const warnKey = `alg:${rawInput.identifier}:${String(rawInput.signingAlgorithm)}`;
		if (!cache.warned.has(warnKey)) {
			cache.warned.add(warnKey);
			logger.warn(
				`oauth-provider: dropping unsupported signingAlgorithm "${rawInput.signingAlgorithm}" for resource ${rawInput.identifier}: must be one of ${JWS_ALGORITHMS.join(", ")}. Continuing without an algorithm override.`,
			);
		}
		const { signingAlgorithm: _dropped, ...rest } = rawInput;
		return rest;
	}

	return rawInput;
}

/**
 * Result of looking up an identifier in `opts.resources`. Distinguishes an
 * absent identifier (`"missing"`) from a configured entry that failed
 * validation (`"invalid"`), so callers never fall back to a stored row when a
 * configured entry is invalid.
 *
 * @internal
 */
export type ConfiguredResourceLookup =
	| { status: "valid"; entry: OAuthResourceInput }
	| { status: "invalid" }
	| { status: "missing" };

/**
 * Scans `opts.resources` for `identifier`, normalizes string entries, and
 * validates the entry with read-time memoization bounded to configured
 * identifiers.
 *
 * @internal
 */
export async function lookupConfiguredResource(
	opts: Pick<OAuthOptions<Scope[]>, "resources" | "identifierValidator">,
	identifier: string,
): Promise<ConfiguredResourceLookup> {
	const resources = opts.resources;
	if (!resources?.length) return { status: "missing" };
	for (const entry of resources) {
		const entryId = typeof entry === "string" ? entry : entry.identifier;
		if (entryId !== identifier) continue;
		const validated = await validateConfiguredEntry(
			opts,
			normalizeResourceEntry(entry),
		);
		return validated
			? { status: "valid", entry: validated }
			: { status: "invalid" };
	}
	return { status: "missing" };
}

/**
 * Partitions deduplicated entries in `opts.resources` into valid entries (in
 * configured order) and invalid identifiers.
 *
 * @internal
 */
export async function listConfiguredResources(
	opts: Pick<OAuthOptions<Scope[]>, "resources" | "identifierValidator">,
): Promise<{ valid: OAuthResourceInput[]; invalid: Set<string> }> {
	const resources = opts.resources;
	if (!resources?.length) return { valid: [], invalid: new Set() };
	const valid: OAuthResourceInput[] = [];
	const invalid = new Set<string>();
	const seen = new Set<string>();
	for (const entry of resources) {
		const entryId = typeof entry === "string" ? entry : entry.identifier;
		if (seen.has(entryId)) continue;
		seen.add(entryId);
		const validated = await validateConfiguredEntry(
			opts,
			normalizeResourceEntry(entry),
		);
		if (validated) {
			valid.push(validated);
		} else {
			invalid.add(entryId);
		}
	}
	return { valid, invalid };
}

/**
 * Combines a stored `oauthResource` row with a configured entry from
 * `opts.resources`. Config fields win when explicitly set (`!== undefined`),
 * and omitted fields inherit from the stored row.
 *
 * @internal
 */
export function combineResource(
	row: OAuthResource | null,
	configured: OAuthResourceInput | null,
): OAuthResource | null {
	if (!row && !configured) return null;
	if (row && !configured) {
		return row.configManaged === true ? { ...row, disabled: true } : { ...row };
	}
	if (!row && configured) {
		return {
			id: configured.identifier,
			...buildResourceRow(configured, new Date(0), { configManaged: true }),
		};
	}

	const combined: OAuthResource = { ...row! };
	const entry = configured!;
	if (entry.name !== undefined) combined.name = entry.name;
	if (entry.accessTokenTtl !== undefined) {
		combined.accessTokenTtl = entry.accessTokenTtl;
	}
	if (entry.refreshTokenTtl !== undefined) {
		combined.refreshTokenTtl = entry.refreshTokenTtl;
	}
	if (entry.accessTokenFormat !== undefined) {
		combined.accessTokenFormat = entry.accessTokenFormat;
	}
	if (entry.signingAlgorithm !== undefined) {
		combined.signingAlgorithm = entry.signingAlgorithm;
	}
	if (entry.signingKeyId !== undefined) {
		combined.signingKeyId = entry.signingKeyId;
	}
	if (entry.allowedScopes !== undefined) {
		combined.allowedScopes = entry.allowedScopes ?? [];
		combined.policyVersion = RESOURCE_POLICY_VERSION;
	}
	if (entry.customClaims !== undefined) {
		combined.customClaims = entry.customClaims;
	}
	if (entry.dpopBoundAccessTokensRequired !== undefined) {
		combined.dpopBoundAccessTokensRequired =
			entry.dpopBoundAccessTokensRequired;
	}
	if (entry.serverClientIds !== undefined) {
		combined.serverClientIds = entry.serverClientIds;
	}
	if (entry.disabled !== undefined) {
		combined.disabled = entry.disabled;
	}
	if (entry.metadata !== undefined) {
		combined.metadata = entry.metadata;
	}
	return combined;
}

/**
 * Looks up an {@link OAuthResource} by `identifier`, consulting the
 * per-adapter raw-row cache when the identifier is in
 * {@link OAuthOptions.cachedResources}, then combining with any configured
 * entry from {@link OAuthOptions.resources}.
 *
 * Returns a defensive copy so callers cannot mutate cached state.
 *
 * @internal
 */
export async function getResource(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	identifier: string,
): Promise<OAuthResource | null> {
	const configured = await lookupConfiguredResource(opts, identifier);
	if (configured.status === "invalid") {
		return null;
	}
	const configuredEntry =
		configured.status === "valid" ? configured.entry : null;
	const cacheable = opts.cachedResources?.has(identifier) ?? false;
	const adapterKey = ctx.context.adapter as object;

	let row: OAuthResource | null;
	const adapterCache = cacheable
		? resourceCacheByAdapter.get(adapterKey)
		: undefined;
	if (cacheable && adapterCache?.has(identifier)) {
		row = adapterCache.get(identifier)!;
	} else {
		row =
			(await ctx.context.adapter.findOne<OAuthResource>({
				model: opts.schema?.oauthResource?.modelName ?? "oauthResource",
				where: [{ field: "identifier", value: identifier }],
			})) ?? null;
		if (cacheable && row) {
			let cache = adapterCache;
			if (!cache) {
				cache = new Map<string, OAuthResource>();
				resourceCacheByAdapter.set(adapterKey, cache);
			}
			cache.set(identifier, { ...row });
		}
	}

	return combineResource(row, configuredEntry);
}

/**
 * Ensures an `oauthResource` row exists for `identifier` so foreign-key links
 * or admin updates can target it. If the row is missing and `identifier` is
 * configured in `opts.resources`, inserts an empty placeholder row with no
 * copied config policy values so later edits to `resources` keep applying.
 *
 * Must not be called inside `runWithTransaction`, because a unique violation
 * aborts an open PostgreSQL transaction.
 *
 * @internal
 */
export async function ensureResourceRow(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	identifier: string,
): Promise<OAuthResource | null> {
	const configured = await lookupConfiguredResource(opts, identifier);
	if (configured.status === "invalid") return null;

	const modelName = opts.schema?.oauthResource?.modelName ?? "oauthResource";
	const where = [{ field: "identifier", value: identifier }];
	const existing = await ctx.context.adapter.findOne<OAuthResource>({
		model: modelName,
		where,
	});
	if (existing) return existing;

	if (configured.status !== "valid") return null;

	try {
		const created = await ctx.context.adapter.create<
			ReturnType<typeof buildResourceRow>,
			OAuthResource
		>({
			model: modelName,
			data: buildResourceRow(
				{ identifier: configured.entry.identifier },
				new Date(),
				{ configManaged: true },
			),
		});
		invalidateResourceCache(ctx.context.adapter, identifier);
		return created;
	} catch (err) {
		if (isUniqueViolation(err)) {
			const winner = await ctx.context.adapter.findOne<OAuthResource>({
				model: modelName,
				where,
			});
			if (winner) {
				invalidateResourceCache(ctx.context.adapter, identifier);
				return winner;
			}
		}
		throw err;
	}
}

/**
 * Coerces `resources` config entries (string or object form) into a normalized
 * list of {@link OAuthResourceInput}.
 *
 * @internal
 */
export function collectResourceInputs(
	opts: Pick<OAuthOptions<Scope[]>, "resources">,
): OAuthResourceInput[] {
	const inputs: OAuthResourceInput[] = [];
	if (opts.resources?.length) {
		for (const entry of opts.resources) {
			inputs.push(normalizeResourceEntry(entry));
		}
	}
	return inputs;
}

/**
 * Builds an `oauthResource` row payload, storing unrestricted scopes as a
 * versioned empty list so adapters with non-nullable list columns can persist
 * them.
 *
 * @internal
 */
export function buildResourceRow(
	input: OAuthResourceInput,
	now: Date,
	options?: { configManaged?: boolean },
) {
	return {
		identifier: input.identifier,
		name: input.name ?? input.identifier,
		accessTokenTtl: input.accessTokenTtl ?? null,
		refreshTokenTtl: input.refreshTokenTtl ?? null,
		accessTokenFormat: input.accessTokenFormat ?? null,
		signingAlgorithm: input.signingAlgorithm ?? null,
		signingKeyId: input.signingKeyId ?? null,
		allowedScopes: input.allowedScopes ?? [],
		customClaims: input.customClaims ?? null,
		dpopBoundAccessTokensRequired: input.dpopBoundAccessTokensRequired ?? false,
		serverClientIds: input.serverClientIds ?? [],
		disabled: input.disabled ?? false,
		configManaged: options?.configManaged ?? false,
		policyVersion: RESOURCE_POLICY_VERSION,
		metadata: input.metadata ?? null,
		createdAt: now,
		updatedAt: now,
	};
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
