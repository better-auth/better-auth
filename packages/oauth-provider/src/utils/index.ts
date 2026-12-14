import type {
	AuthContext,
	GenericEndpointContext,
	SecretConfig,
} from "@better-auth/core";
import { BetterAuthError } from "@better-auth/core/error";
import { decodeBasicCredentials } from "@better-auth/core/oauth2";
import { isLoopbackHost } from "@better-auth/core/utils/host";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import {
	constantTimeEqual,
	makeSignature,
	symmetricDecrypt,
	symmetricEncrypt,
	verifyWithSecrets,
} from "better-auth/crypto";
import type { jwt } from "better-auth/plugins";
import type { Session } from "better-auth/types";
import { APIError } from "better-call";
import type { JSONWebKeySet } from "jose";
import { errors as joseErrors } from "jose";
import {
	getClientDiscoveries,
	getExtensionClientAuthenticationStrategy,
	isExtensionTokenEndpointAuthMethod,
} from "../extensions";
import type { oauthProvider } from "../oauth";
import { canonicalizeOAuthQueryParams, toBase64Url } from "../signed-query";
import type {
	ClientDiscovery,
	Confirmation,
	GrantType,
	OAuthConsent,
	OAuthOptions,
	OAuthRefreshToken,
	Prompt,
	SchemaClient,
	Scope,
	StoreTokenType,
	TokenEndpointAuthMethod,
} from "../types";

export {
	getSignedQueryIssuedAt,
	postLoginClearedParam,
	signedQueryIssuedAtParam,
} from "../signed-query";

/**
 * Extracts the credentials from an `Authorization: Bearer <token>` header.
 *
 * Returns `undefined` when the header is absent or carries a non-Bearer scheme,
 * leaving the caller to decide whether that is an error. Throws an
 * `invalid_request` `APIError` when the Bearer scheme is present but the
 * credentials are missing or the header carries extra parts. The scheme match
 * is case-insensitive and the credentials are the single token after it.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc6750#section-2.1
 * @see https://datatracker.ietf.org/doc/html/rfc7235#section-2.1
 */
export function parseBearerToken(
	authorization: string | null | undefined,
): string | undefined {
	if (!authorization) return undefined;
	const [scheme, credentials, ...extraParts] = authorization
		.trim()
		.split(/\s+/);
	if (scheme?.toLowerCase() !== "bearer") return undefined;
	if (!credentials || extraParts.length > 0) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: "Malformed Bearer Authorization header",
		});
	}
	return credentials;
}

interface TTLCache<K, V> {
	get(key: K): V | undefined;
	set(key: K, value: V): void;
}

function createTTLCache<K, V extends { expiresAt?: Date }>(): TTLCache<K, V> {
	const cache = new Map<K, V>();
	return {
		get(key) {
			const entry = cache.get(key);
			if (!entry) return undefined;
			if (entry.expiresAt && entry.expiresAt < new Date()) {
				cache.delete(key);
				return undefined;
			}
			return entry;
		},
		set(key, value) {
			cache.set(key, value);
		},
	};
}

/**
 * Gets the oAuth Provider Plugin
 * @internal
 */
export const getOAuthProviderPlugin = (ctx: AuthContext) => {
	return ctx.getPlugin("oauth-provider") satisfies ReturnType<
		typeof oauthProvider
	> | null;
};

const findJwtPlugin = (ctx: AuthContext) =>
	ctx.getPlugin("jwt") satisfies ReturnType<typeof jwt> | null;

/**
 * Gets the JWT Plugin
 * @internal
 */
export const getJwtPlugin = (ctx: AuthContext) => {
	const plugin = findJwtPlugin(ctx);
	if (!plugin) {
		throw new BetterAuthError("jwt_config");
	}
	return plugin;
};

type JwksReadContext = Pick<GenericEndpointContext, "context"> &
	Partial<Pick<GenericEndpointContext, "request" | "headers" | "path">>;

function readJwksInProcess(
	{ context, request, headers, path }: JwksReadContext,
	jwtPlugin: ReturnType<typeof jwt>,
) {
	const jwksFetch = async (): Promise<JSONWebKeySet | undefined> =>
		jwtPlugin.endpoints.getJwks({ context, request, headers, path });
	// A custom `adapter.getJwks` receives this request and may return different
	// keys for each one, such as per tenant, so its keys are read on every
	// verification instead of being shared across requests.
	if (jwtPlugin.options?.adapter?.getJwks) {
		return { jwksFetch };
	}
	return {
		jwksFetch,
		// Endpoints receive a per-request copy of the context, and one `jwt()`
		// object can serve several auth instances. The adapter is the instance's
		// key store, so the cached keys are scoped to it.
		jwksCacheKey: context.adapter,
	};
}

/**
 * Source of this server's signing keys, for verifying tokens it issued in an
 * endpoint. Keys published at `jwks.remoteUrl` are fetched from there;
 * otherwise they are read in-process with the endpoint's request, so no
 * request goes to this server's own `/jwks`. That read skips the router, so
 * hooks and the rate limiter on `/jwks` do not run for it.
 */
export const getJwksSource = (ctx: GenericEndpointContext) => {
	const jwtPlugin = getJwtPlugin(ctx.context);
	const remoteUrl = jwtPlugin.options?.jwks?.remoteUrl;
	return remoteUrl
		? { jwksFetch: remoteUrl }
		: readJwksInProcess(ctx, jwtPlugin);
};

/**
 * In-process source of this server's signing keys for a verifier in the same
 * process, or `undefined` without a JWT plugin or when the keys are published
 * at `jwks.remoteUrl`. Pass the request being verified when there is one, so
 * a custom key store can read it. See {@link getJwksSource}.
 */
export const getLocalJwksSource = (
	context: AuthContext,
	request?: Request | undefined,
) => {
	const jwtPlugin = findJwtPlugin(context);
	return jwtPlugin && !jwtPlugin.options?.jwks?.remoteUrl
		? readJwksInProcess(
				{ context, request, headers: request?.headers },
				jwtPlugin,
			)
		: undefined;
};

const joseInfrastructureErrorCodes = new Set([
	joseErrors.JWKSTimeout.code,
	joseErrors.JWKSInvalid.code,
	joseErrors.JWKSMultipleMatchingKeys.code,
]);

/**
 * Whether a JWT verification error comes from the token itself (malformed,
 * bad signature, unsupported alg, unknown kid, failed claim checks), as
 * opposed to a key set failure that should still surface as a server error.
 *
 * @internal
 */
export function isInvalidJwtError(error: unknown) {
	return (
		error instanceof joseErrors.JOSEError &&
		!joseInfrastructureErrorCodes.has(error.code)
	);
}

/**
 * Normalizes timestamp-like values returned by adapters.
 *
 * Accepts Date instances, epoch milliseconds as numbers, and strings that are
 * either ISO dates or numeric millisecond values such as "1774295570569.0".
 */
export function normalizeTimestampValue(value: unknown): Date | undefined {
	if (value == null) {
		return undefined;
	}

	if (value instanceof Date) {
		return Number.isFinite(value.getTime()) ? value : undefined;
	}

	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			return undefined;
		}

		const parsed = new Date(value);
		return Number.isFinite(parsed.getTime()) ? parsed : undefined;
	}

	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed.length) {
			return undefined;
		}

		const numeric = Number(trimmed);
		if (Number.isFinite(numeric)) {
			const parsed = new Date(numeric);
			return Number.isFinite(parsed.getTime()) ? parsed : undefined;
		}

		const parsed = new Date(trimmed);
		return Number.isFinite(parsed.getTime()) ? parsed : undefined;
	}

	return undefined;
}

/**
 * Resolves a session auth time from common adapter return shapes.
 */
export function resolveSessionAuthTime(value: unknown): Date | undefined {
	if (value instanceof Date) {
		return normalizeTimestampValue(value);
	}

	if (!value || typeof value !== "object") {
		return normalizeTimestampValue(value);
	}

	const direct =
		normalizeTimestampValue((value as Record<string, unknown>).createdAt) ??
		normalizeTimestampValue((value as Record<string, unknown>).created_at);

	if (direct) {
		return direct;
	}

	const nested = (value as Record<string, unknown>).session;
	if (!nested || typeof nested !== "object") {
		return undefined;
	}

	return (
		normalizeTimestampValue((nested as Record<string, unknown>).createdAt) ??
		normalizeTimestampValue((nested as Record<string, unknown>).created_at)
	);
}

/**
 * The session a refresh token was issued in, while it is still active.
 * Refresh tokens outlive the session, so the tokens they mint must not name
 * one that has ended.
 */
export async function findActiveSessionId(
	ctx: GenericEndpointContext,
	sessionId: string | null | undefined,
): Promise<string | undefined> {
	if (!sessionId) return undefined;
	const session = await ctx.context.adapter.findOne<Session>({
		model: "session",
		where: [{ field: "id", value: sessionId }],
	});
	return session && session.expiresAt >= new Date() ? sessionId : undefined;
}

/**
 * Whether a grant with these scopes, derived from this refresh token, belongs
 * to the session that issued the token.
 *
 * Without `offline_access`, a grant issued in a session ends with it (OIDC
 * Back-Channel Logout 1.0 §2.7). Authorization codes are redeemed only in a
 * live session, so a code-issued row with no `sessionId` lost it to the
 * foreign key when the session row was deleted. Device-code rows never had a
 * session.
 */
export function isSessionBoundRefreshToken(
	refreshToken: Pick<
		OAuthRefreshToken<Scope[]>,
		"sessionId" | "authorizationCodeId"
	>,
	scopes: readonly string[] | undefined,
): boolean {
	return (
		!scopes?.includes("offline_access") &&
		Boolean(refreshToken.sessionId || refreshToken.authorizationCodeId)
	);
}

/**
 * Resolves the session of a refresh token at the moment it is used.
 *
 * A session-bound refresh token ends once its session has expired or been
 * deleted. Checking here, rather than relying only on the cleanup at sign-out,
 * covers a refresh that races the sign-out. An `offline_access` refresh token
 * outlives its session and only loses `sid`.
 */
export async function resolveRefreshTokenSession(
	ctx: GenericEndpointContext,
	refreshToken: Pick<
		OAuthRefreshToken<Scope[]>,
		"scopes" | "sessionId" | "authorizationCodeId"
	>,
): Promise<{ sessionId: string | undefined; ended: boolean }> {
	const sessionId = await findActiveSessionId(ctx, refreshToken.sessionId);
	return {
		sessionId,
		ended:
			!sessionId &&
			isSessionBoundRefreshToken(refreshToken, refreshToken.scopes),
	};
}

/**
 * Normalizes OAuth resource values into a non-empty string array.
 */
export function toResourceList(
	value: string | string[] | undefined,
): string[] | undefined {
	if (typeof value === "string") return [value];
	if (!value?.length) return undefined;
	return value;
}

/**
 * Normalizes audience values for JWT claims.
 */
export function toAudienceClaim(
	audience: string | string[] | undefined,
): string | string[] | undefined {
	if (typeof audience === "string") return audience;
	if (!audience?.length) return undefined;
	return audience.length === 1 ? audience.at(0) : audience;
}

const trustedClientCaches = new WeakMap<
	OAuthOptions<Scope[]>,
	TTLCache<string, SchemaClient<Scope[]>>
>();

function getTrustedClientCache(
	options: OAuthOptions<Scope[]>,
): TTLCache<string, SchemaClient<Scope[]>> {
	const existingCache = trustedClientCaches.get(options);
	if (existingCache) return existingCache;
	const cache = createTTLCache<string, SchemaClient<Scope[]>>();
	trustedClientCaches.set(options, cache);
	return cache;
}

/**
 * Verify the signature and expiration of an OAuth query issued by this provider.
 * Call it on the server before displaying a consent page. A valid signature
 * does not replace client or session checks.
 *
 * Pass `ctx.context.secretConfig` (or `(await auth.$context).secretConfig`) so
 * a query signed before a `secrets` rotation still verifies while the earlier
 * secret stays configured. A plain secret string checks that secret only.
 */
export async function verifyOAuthQueryParams(
	oauth_query: string,
	secret: string | SecretConfig,
) {
	const queryParams = new URLSearchParams(oauth_query);
	const sig = queryParams.get("sig");
	const sigs = queryParams.getAll("sig");
	const exp = Number(queryParams.get("exp"));
	queryParams.delete("sig");
	if (sigs.length !== 1 || !sig || !(new Date(exp * 1000) >= new Date())) {
		return false;
	}
	const canonicalQuery = canonicalizeOAuthQueryParams(queryParams).toString();
	// A standard base64 `sig` can carry `+`, which reads back as a space once
	// something in front of the server decodes the query. Restore it, then
	// compare both sides in base64url so either alphabet matches.
	const providedSig = toBase64Url(sig.replace(/ /g, "+"));
	const verified = await verifyWithSecrets(secret, async (candidate) =>
		constantTimeEqual(
			providedSig,
			toBase64Url(await makeSignature(canonicalQuery, candidate)),
		),
	);
	return verified !== null;
}

/**
 * Rejects changes to a client listed in `cachedTrustedClients`. Cached trusted
 * clients are immutable through the client management endpoints.
 */
export function assertNotTrustedClient(
	opts: OAuthOptions<Scope[]>,
	clientId: string,
) {
	if (opts.cachedTrustedClients?.has(clientId)) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client",
			error_description: "trusted clients must be updated manually",
		});
	}
}

// RFC 6749 A.1
const CLIENT_ID = /^[\x20-\x7E]+$/;
export const MAX_CLIENT_ID_LENGTH = 255;

/**
 * Get a client by ID, checking trusted clients first, then database
 */
export async function getClient(
	ctx: GenericEndpointContext,
	options: OAuthOptions<Scope[]>,
	clientId: string,
) {
	if (
		typeof clientId !== "string" ||
		clientId.length === 0 ||
		!CLIENT_ID.test(clientId)
	) {
		return null;
	}
	const trustedClientCache = getTrustedClientCache(options);
	const trustedClient = trustedClientCache.get(clientId);
	if (trustedClient && !trustedClient.clientDiscoveryId) {
		return Object.assign({}, trustedClient);
	}

	let dbClient = await ctx.context.adapter.findOne<SchemaClient<Scope[]>>({
		model: options.schema?.oauthClient?.modelName ?? "oauthClient",
		where: [{ field: "clientId", value: clientId }],
	});

	const discoveries = getClientDiscoveries(options);
	if (dbClient?.clientDiscoveryId) {
		const clientDiscoveryId = dbClient.clientDiscoveryId;
		const discovery = discoveries.find(
			(candidate) => candidate.id === clientDiscoveryId,
		);
		if (!discovery?.matches(clientId)) return null;
		dbClient = await discovery.resolve(ctx, clientId, dbClient);
		if (!dbClient) return null;
	} else if (dbClient) {
		if (options.cachedTrustedClients?.has(clientId)) {
			trustedClientCache.set(clientId, Object.assign({}, dbClient));
		}
		return dbClient;
	} else {
		for (const discovery of discoveries) {
			if (!discovery.matches(clientId)) continue;
			const resolved = await discovery.resolve(ctx, clientId, null);
			if (resolved) {
				dbClient = resolved;
				break;
			}
		}
	}

	return dbClient;
}

/**
 * Merge `discoveryMetadata` from every contributed {@link ClientDiscovery}
 * into a single object. Entries are spread in order; later entries override
 * earlier ones on key collisions.
 *
 * @internal
 */
export function mergeDiscoveryMetadata(
	discoveries: ClientDiscovery[],
): Record<string, unknown> {
	return discoveries.reduce<Record<string, unknown>>(
		(acc, d) => ({ ...acc, ...(d.discoveryMetadata ?? {}) }),
		{},
	);
}

/**
 * Default client secret hasher using SHA-256
 *
 * @internal
 */
const defaultHasher = async (value: string) => {
	const hash = await createHash("SHA-256").digest(
		new TextEncoder().encode(value),
	);
	const hashed = base64Url.encode(new Uint8Array(hash), {
		padding: false,
	});
	return hashed;
};

/**
 * The client secret storage in effect, including the default when the option
 * is unset.
 *
 * @internal
 */
export function getClientSecretStorage(opts: OAuthOptions<Scope[]>) {
	return (
		opts.storeClientSecret ?? (opts.disableJwtPlugin ? "encrypted" : "hashed")
	);
}

/**
 * Whether the configured storage can return the original client secret, which
 * HS256 ID tokens and their logout hints need when the JWT plugin is disabled.
 *
 * @internal
 */
function isClientSecretRecoverable(opts: OAuthOptions<Scope[]>) {
	const storageMethod = getClientSecretStorage(opts);
	return (
		storageMethod === "encrypted" ||
		(typeof storageMethod === "object" && "decrypt" in storageMethod)
	);
}

/**
 * Whether the provider can sign ID tokens, either with the JWT plugin or with
 * a recoverable client secret when the JWT plugin is disabled.
 *
 * @internal
 */
export function canSignIdTokens(opts: OAuthOptions<Scope[]>) {
	return !opts.disableJwtPlugin || isClientSecretRecoverable(opts);
}

/**
 * Decrypts a storedClientSecret for signing
 *
 * @internal
 */
export async function decryptStoredClientSecret(
	ctx: GenericEndpointContext,
	storageMethod: OAuthOptions<Scope[]>["storeClientSecret"],
	storedClientSecret: string,
) {
	if (storageMethod === "encrypted") {
		return await symmetricDecrypt({
			key: ctx.context.secretConfig,
			data: storedClientSecret,
		});
	} else if (typeof storageMethod === "object" && "decrypt" in storageMethod) {
		return await storageMethod.decrypt(storedClientSecret);
	}

	throw new BetterAuthError(
		`Unsupported decryption storageMethod type '${storageMethod}'`,
	);
}

/**
 * Verify stored client secret against provided client secret
 *
 * @internal
 */
async function verifyStoredClientSecret(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	storedClientSecret: string,
	clientSecret?: string,
): Promise<boolean> {
	const storageMethod = getClientSecretStorage(opts);

	if (clientSecret && opts.prefix?.clientSecret) {
		if (!clientSecret.startsWith(opts.prefix.clientSecret)) {
			return false;
		}
		clientSecret = clientSecret.replace(opts.prefix.clientSecret, "");
	}

	if (storageMethod === "hashed") {
		const hashedClientSecret = clientSecret
			? await defaultHasher(clientSecret)
			: undefined;
		return (
			!!hashedClientSecret &&
			constantTimeEqual(hashedClientSecret, storedClientSecret)
		);
	} else if (typeof storageMethod === "object" && "hash" in storageMethod) {
		if (storageMethod.verify) {
			return (
				!!clientSecret &&
				(await storageMethod.verify(clientSecret, storedClientSecret))
			);
		} else {
			const hashedClientSecret = clientSecret
				? await storageMethod.hash(clientSecret)
				: undefined;
			return (
				!!hashedClientSecret &&
				constantTimeEqual(hashedClientSecret, storedClientSecret)
			);
		}
	} else if (storageMethod === "encrypted") {
		try {
			const decryptedClientSecret = await decryptStoredClientSecret(
				ctx,
				storageMethod,
				storedClientSecret,
			);
			return (
				!!clientSecret && constantTimeEqual(decryptedClientSecret, clientSecret)
			);
		} catch {
			return false;
		}
	} else if (typeof storageMethod === "object" && "decrypt" in storageMethod) {
		const decryptedClientSecret = await decryptStoredClientSecret(
			ctx,
			storageMethod,
			storedClientSecret,
		);
		return (
			!!clientSecret && constantTimeEqual(decryptedClientSecret, clientSecret)
		);
	}

	throw new BetterAuthError(
		`Unsupported verify storageMethod type '${storageMethod}'`,
	);
}

/**
 * Store client secret according to the configured storage method
 *
 * @internal
 */
export async function storeClientSecret(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientSecret: string,
) {
	const storageMethod = getClientSecretStorage(opts);

	if (storageMethod === "encrypted") {
		return await symmetricEncrypt({
			key: ctx.context.secretConfig,
			data: clientSecret,
		});
	} else if (storageMethod === "hashed") {
		return await defaultHasher(clientSecret);
	} else if (typeof storageMethod === "object" && "hash" in storageMethod) {
		return await storageMethod.hash(clientSecret);
	} else if (typeof storageMethod === "object" && "encrypt" in storageMethod) {
		return await storageMethod.encrypt(clientSecret);
	}

	throw new BetterAuthError(
		`Unsupported storeClientSecret type '${storageMethod}'`,
	);
}

/**
 * Stores a token value (ie opaque tokens, refresh tokens, transaction tokens, verification codes)
 * on the database in a secure hashed format.
 *
 * @internal
 */
export async function storeToken(
	storageMethod: OAuthOptions<Scope[]>["storeTokens"] = "hashed",
	token: string,
	type: StoreTokenType,
) {
	if (storageMethod === "hashed") {
		return await defaultHasher(token);
	} else if (typeof storageMethod === "object" && "hash" in storageMethod) {
		return await storageMethod.hash(token, type);
	}

	throw new BetterAuthError(
		`storeToken: unsupported storageMethod type '${storageMethod}'`,
	);
}

/**
 * Gets a hashed token value to find on the database.
 *
 * @internal
 */
export async function getStoredToken(
	storageMethod: OAuthOptions<Scope[]>["storeTokens"] = "hashed",
	token: string,
	type: StoreTokenType,
) {
	if (storageMethod === "hashed") {
		const hashedToken = await defaultHasher(token);
		return hashedToken;
	} else if (typeof storageMethod === "object" && "hash" in storageMethod) {
		const hashedToken = await storageMethod.hash(token, type);
		return hashedToken;
	}

	throw new BetterAuthError(
		`getStoredToken: unsupported storageMethod type '${storageMethod}'`,
	);
}

/**
 * Converts a BASIC authorization header
 * into its client_id and client_secret representation
 *
 * @internal
 */
// RFC 7235 §2.1: the auth scheme is case-insensitive and is followed by
// one or more SP. Match liberally so requests using `basic` or extra
// spaces aren't rejected before reaching the spec-correct decoder.
const BASIC_SCHEME_PREFIX = /^Basic +/i;
const AUTH_SCHEME_TOKEN = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?=\s|$)/;

function parseAuthorizationScheme(authorization: string) {
	return authorization.match(AUTH_SCHEME_TOKEN)?.[1];
}

const CLIENT_AUTHENTICATION_FIELDS = [
	"client_secret",
	"client_assertion",
	"client_assertion_type",
] as const;

export type ClientAuthenticationField =
	(typeof CLIENT_AUTHENTICATION_FIELDS)[number];

function throwInvalidAuthenticationRequest(errorDescription: string): never {
	throw new APIError("BAD_REQUEST", {
		error: "invalid_request",
		error_description: errorDescription,
	});
}

/**
 * Normalizes client identification and authentication parameters while
 * enforcing RFC 6749 §2.3 and RFC 8628 §3.1 cardinality. Empty values are
 * omitted. Client identification remains separate from authentication-method
 * detection so a public `client_id` does not count as an authentication attempt.
 * Repeated `resource` parameters are intentionally outside this parser because
 * RFC 8707 §2 explicitly permits them.
 *
 * Credential and assertion verification remain the responsibility of
 * `extractClientCredentials`.
 *
 * @internal
 */
export async function normalizeClientAuthenticationParameters(
	request: Request | undefined,
	body: Record<string, unknown> = {},
) {
	let clientId: string | undefined;
	if (body.client_id !== undefined && body.client_id !== "") {
		if (typeof body.client_id !== "string") {
			throwInvalidAuthenticationRequest("client_id must be a string");
		}
		clientId = body.client_id;
	}
	const fields: Partial<Record<ClientAuthenticationField, string>> = {};
	const setEffectiveField = (
		field: ClientAuthenticationField,
		value: unknown,
	) => {
		if (value === undefined || value === "") return;
		if (typeof value !== "string") {
			throwInvalidAuthenticationRequest(`${field} must be a string`);
		}
		fields[field] = value;
	};
	for (const field of CLIENT_AUTHENTICATION_FIELDS) {
		if (Object.hasOwn(body, field)) {
			setEffectiveField(field, body[field]);
		}
	}

	const authorization = request?.headers.get("authorization");
	const hasAuthorizationHeader = Boolean(authorization);

	if (request) {
		const contentType =
			request.headers.get("content-type")?.toLowerCase() ?? "";
		if (contentType.includes("application/x-www-form-urlencoded")) {
			const params = new URLSearchParams(await request.clone().text());
			const clientIds = params
				.getAll("client_id")
				.filter((value) => value.length > 0);
			if (clientIds.length > 1) {
				throwInvalidAuthenticationRequest("client_id must not be repeated");
			}
			clientId = clientIds[0];

			for (const field of CLIENT_AUTHENTICATION_FIELDS) {
				const values = params.getAll(field).filter((value) => value.length > 0);
				if (values.length > 1) {
					throwInvalidAuthenticationRequest(`${field} must not be repeated`);
				}
				if (values.length === 1) setEffectiveField(field, values[0]);
			}
		}
	}

	const hasClientSecret = fields.client_secret !== undefined;
	const hasClientAssertion =
		fields.client_assertion !== undefined ||
		fields.client_assertion_type !== undefined;
	if (
		(hasAuthorizationHeader && (hasClientSecret || hasClientAssertion)) ||
		(hasClientSecret && hasClientAssertion)
	) {
		throwInvalidAuthenticationRequest(
			"A request must use only one client authentication method",
		);
	}
	body.client_id = clientId;
	for (const field of CLIENT_AUTHENTICATION_FIELDS) {
		body[field] = fields[field];
	}

	return {
		detected: hasAuthorizationHeader || Object.keys(fields).length > 0,
	};
}

/**
 * The `WWW-Authenticate` challenge for a failed `Basic` client authentication.
 * RFC 7617 §2 requires the `realm` parameter, and RFC 6749 §5.2 requires the
 * challenge on a 401 `invalid_client` for a client that authenticated through
 * the `Authorization` header.
 */
export const BASIC_CHALLENGE = 'Basic realm="oauth"';

/**
 * Headers for a response that carries an authentication challenge.
 * `WWW-Authenticate` is not a CORS-safelisted response header, so browsers
 * hide it from cross-origin clients, such as a browser MCP client registering
 * itself, unless the response exposes it.
 */
export function challengeHeaders(challenge: string) {
	return {
		"WWW-Authenticate": challenge,
		"Access-Control-Expose-Headers": "WWW-Authenticate",
	};
}

function basicToClientCredentials(authorization: string) {
	if (!BASIC_SCHEME_PREFIX.test(authorization)) {
		return undefined;
	}
	try {
		const { clientId, clientSecret } = decodeBasicCredentials(authorization);
		return { client_id: clientId, client_secret: clientSecret };
	} catch {
		throw new APIError(
			"UNAUTHORIZED",
			{
				error_description: "invalid authorization header format",
				error: "invalid_client",
			},
			challengeHeaders(BASIC_CHALLENGE),
		);
	}
}

/**
 * Whether a client is allowed to use a given grant type.
 *
 * A client's registered `grantTypes` defaults to the documented default
 * `["authorization_code"]` when unset (see client registration). Refresh tokens
 * are only ever issued through the authorization_code flow, so a client allowed
 * to use `authorization_code` is implicitly allowed to use `refresh_token`.
 *
 * @internal
 */
export function clientAllowsGrant(
	client: Pick<SchemaClient<Scope[]>, "grantTypes">,
	grantType: GrantType,
) {
	const allowedGrants =
		client.grantTypes && client.grantTypes.length > 0
			? client.grantTypes
			: (["authorization_code"] as GrantType[]);
	if (
		grantType === "refresh_token" &&
		allowedGrants.includes("authorization_code")
	) {
		return true;
	}
	return allowedGrants.includes(grantType);
}

/**
 * Validates requested scopes against a registered client's allowed scopes.
 *
 * @internal
 */
export function validateClientScopes(
	client: Pick<SchemaClient<Scope[]>, "scopes">,
	scopes?: string[],
) {
	if (!scopes || !client.scopes) return;
	const validScopes = new Set(client.scopes);
	for (const scope of scopes) {
		if (!validScopes.has(scope)) {
			throw new APIError("BAD_REQUEST", {
				error_description: `client does not allow scope ${scope}`,
				error: "invalid_scope",
			});
		}
	}
}

function throwInvalidClient(
	errorDescription: string,
	authentication?: {
		method?: TokenEndpointAuthMethod;
		scheme?: string;
	},
): never {
	const scheme = authentication?.scheme;
	const attemptedBasicAuthentication =
		scheme?.toLowerCase() === "basic" ||
		authentication?.method === "client_secret_basic";
	const challengeScheme = attemptedBasicAuthentication
		? BASIC_CHALLENGE
		: scheme;
	throw new APIError(
		challengeScheme ? "UNAUTHORIZED" : "BAD_REQUEST",
		{
			error_description: errorDescription,
			error: "invalid_client",
		},
		challengeScheme ? challengeHeaders(challengeScheme) : undefined,
	);
}

/**
 * Resolves the registered client by id and authorizes it: existence, disabled
 * state, registered auth method, requested scopes, and grant type. The record is
 * always resolved here via `getClient`, so a client-auth strategy proves the
 * caller controls `clientId` but never supplies the record. `preVerified` marks
 * that an assertion already proved control, so the client-secret check is skipped.
 *
 * @internal
 */
export async function validateClientCredentials(
	ctx: GenericEndpointContext,
	options: OAuthOptions<Scope[]>,
	clientId: string,
	clientSecret?: string, // optional because required if client is confidential or this value is defined
	scopes?: string[], // checks requested scopes against allowed scopes
	preVerified?: boolean, // an assertion already proved control of clientId; skip the secret check
	grantType?: GrantType, // if set, enforces the client is registered for this grant type
	authMethod?: TokenEndpointAuthMethod,
) {
	const client = await getClient(ctx, options, clientId);
	if (!client) {
		throwInvalidClient("client not found", { method: authMethod });
	}
	if (client.disabled) {
		throwInvalidClient("client is disabled", { method: authMethod });
	}

	const registeredAuthMethod =
		client.tokenEndpointAuthMethod ?? "client_secret_basic";
	if (authMethod && registeredAuthMethod !== authMethod) {
		throwInvalidClient(
			`client registered for ${registeredAuthMethod} cannot use ${authMethod}`,
			{ method: authMethod },
		);
	}
	if (
		(client.tokenEndpointAuthMethod === "private_key_jwt" ||
			isExtensionTokenEndpointAuthMethod(
				options,
				client.tokenEndpointAuthMethod,
			)) &&
		!preVerified
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: `client registered for ${client.tokenEndpointAuthMethod} must use client_assertion`,
			error: "invalid_client",
		});
	}

	// Skip secret checks for pre-verified clients (already authenticated via assertion)
	if (!preVerified) {
		// Only token_endpoint_auth_method=none identifies a public client.
		if (client.tokenEndpointAuthMethod !== "none" && !clientSecret) {
			throwInvalidClient("client secret must be provided", {
				method: authMethod,
			});
		}

		// Secret should not be received
		if (clientSecret && !client.clientSecret) {
			throwInvalidClient(
				"public client, client secret should not be received",
				{ method: authMethod },
			);
		}

		// Compare Secrets when secret is provided
		if (
			clientSecret &&
			!(await verifyStoredClientSecret(
				ctx,
				options,
				client.clientSecret!,
				clientSecret,
			))
		) {
			throwInvalidClient("invalid client_secret", { method: authMethod });
		}
	}

	validateClientScopes(client, scopes);

	// Enforce the client is registered for the requested grant type
	if (grantType && !clientAllowsGrant(client, grantType)) {
		throw new APIError("BAD_REQUEST", {
			error_description: `client is not authorized to use grant type ${grantType}`,
			error: "unauthorized_client",
		});
	}

	return client;
}

/**
 * Parse client metadata that may be stored as JSON string or already parsed object.
 * Handles database adapters that auto-parse JSON columns.
 *
 * @internal
 */
export function parseClientMetadata(
	metadata: string | object | undefined,
): Record<string, unknown> | undefined {
	if (!metadata) return undefined;
	return typeof metadata === "string"
		? JSON.parse(metadata)
		: (metadata as Record<string, unknown>);
}

export type ExtractedCredentials =
	| {
			kind: "client_secret";
			method: "client_secret_basic" | "client_secret_post";
			clientId: string;
			clientSecret: string;
	  }
	| {
			kind: "pre_verified";
			method: TokenEndpointAuthMethod;
			clientId: string;
			/** Sender-constraint the auth strategy proved, forwarded to issuance. */
			confirmation?: Confirmation;
	  }
	| {
			kind: "public";
			method: "none";
			clientId: string;
	  };

/** Unwraps ExtractedCredentials into the fields each grant handler needs. */
export function destructureCredentials(
	credentials: ExtractedCredentials | null,
) {
	return {
		clientId: credentials?.clientId,
		clientSecret:
			credentials?.kind === "client_secret"
				? credentials.clientSecret
				: undefined,
		preVerified: credentials?.kind === "pre_verified",
		authMethod: credentials?.method,
		confirmation:
			credentials?.kind === "pre_verified"
				? credentials.confirmation
				: undefined,
	};
}

/**
 * Extracts and resolves client credentials from the request.
 * Supports: client_secret_basic, client_secret_post, private_key_jwt, and none (public).
 */
export async function extractClientCredentials(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	expectedAudience?: string,
): Promise<ExtractedCredentials | null> {
	const body = { ...((ctx.body ?? {}) as Record<string, unknown>) };
	await normalizeClientAuthenticationParameters(ctx.request, body);
	const authorization = ctx.request?.headers.get("authorization") ?? undefined;

	// 1. Check for assertion-based client authentication.
	if (body.client_assertion_type || body.client_assertion) {
		if (!body.client_assertion || !body.client_assertion_type) {
			throw new APIError("BAD_REQUEST", {
				error_description:
					"client_assertion and client_assertion_type must both be provided",
				error: "invalid_client",
			});
		}
		const assertion = body.client_assertion as string;
		const assertionType = body.client_assertion_type as string;
		const extensionStrategy = getExtensionClientAuthenticationStrategy(
			opts,
			assertionType,
		);
		if (extensionStrategy) {
			const result = await extensionStrategy.strategy.authenticate({
				ctx,
				opts,
				assertion,
				assertionType,
				clientId: body.client_id as string | undefined,
				expectedAudience,
			});
			if (typeof result.clientId !== "string" || result.clientId.length === 0) {
				throw new APIError("BAD_REQUEST", {
					error_description: "client assertion must identify a valid client_id",
					error: "invalid_client",
				});
			}
			if (body.client_id !== undefined && body.client_id !== result.clientId) {
				throw new APIError("BAD_REQUEST", {
					error_description: "client_id in body does not match assertion",
					error: "invalid_client",
				});
			}
			return {
				kind: "pre_verified",
				method: extensionStrategy.method,
				clientId: result.clientId,
				confirmation: result.confirmation,
			};
		}
		const { verifyClientAssertion: verify } = await import(
			"./client-assertion"
		);
		const result = await verify(
			ctx,
			opts,
			assertion,
			assertionType,
			body.client_id as string | undefined,
			expectedAudience,
		);
		return {
			kind: "pre_verified",
			method: "private_key_jwt",
			clientId: result.clientId,
		};
	}

	if (authorization && !BASIC_SCHEME_PREFIX.test(authorization)) {
		const authorizationScheme = parseAuthorizationScheme(authorization);
		if (!authorizationScheme) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_request",
				error_description: "Invalid authorization header format",
			});
		}
		throwInvalidClient("unsupported authorization scheme", {
			scheme: authorizationScheme,
		});
	}

	// 2. Check for Basic auth header
	if (authorization && BASIC_SCHEME_PREFIX.test(authorization)) {
		const res = basicToClientCredentials(authorization);
		if (res) {
			return {
				kind: "client_secret",
				method: "client_secret_basic",
				clientId: res.client_id,
				clientSecret: res.client_secret,
			};
		}
	}

	// 3. Check body params
	if (body.client_id && body.client_secret) {
		return {
			kind: "client_secret",
			method: "client_secret_post",
			clientId: body.client_id as string,
			clientSecret: body.client_secret as string,
		};
	}

	// 4. client_id only (public client)
	if (body.client_id) {
		return {
			kind: "public",
			method: "none",
			clientId: body.client_id as string,
		};
	}

	return null;
}

/**
 * Parse space-separated prompt string into a set of prompts
 *
 * @param prompt
 */
export function parsePrompt(prompt: string) {
	const prompts = prompt.split(" ").map((p) => p.trim());
	const set = new Set<Prompt>();
	for (const p of prompts) {
		if (
			p === "login" ||
			p === "consent" ||
			p === "create" ||
			p === "select_account" ||
			p === "none"
		) {
			set.add(p);
		}
	}
	return new Set(set);
}

export const PAIRWISE_SECTOR_ERROR =
	"A pairwise client's first registered redirect URI must have a host.";

/**
 * Keep the original host and port for existing clients, including loopback clients.
 *
 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
 * @internal
 */
export function getSectorIdentifier(client: SchemaClient<Scope[]>) {
	const uri = client.redirectUris?.[0];
	if (!uri) return undefined;
	try {
		return new URL(uri).host || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Computes a pairwise subject identifier using HMAC-SHA256.
 *
 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
 * @internal
 */
async function computePairwiseSub(
	userId: string,
	client: SchemaClient<Scope[]>,
	secret: string,
): Promise<string> {
	const sectorId = getSectorIdentifier(client);
	if (!sectorId) throwInvalidAuthenticationRequest(PAIRWISE_SECTOR_ERROR);
	return makeSignature(`${sectorId}.${userId}`, secret);
}

/**
 * Returns the appropriate subject identifier for a user+client pair.
 * Uses pairwise when the client opts in and the server has a secret configured.
 *
 * @internal
 */
export async function resolveSubjectIdentifier(
	userId: string,
	client: SchemaClient<Scope[]>,
	opts: OAuthOptions<Scope[]>,
): Promise<string> {
	if (client.subjectType === "pairwise" && opts.pairwiseSecret) {
		return computePairwiseSub(userId, client, opts.pairwiseSecret);
	}
	return userId;
}

/**
 * Resolves `postLogin.consentReferenceId`, treating an empty value as no reference.
 *
 * @internal
 */
export async function getConsentReferenceId(
	opts: OAuthOptions<Scope[]>,
	context: Parameters<
		NonNullable<OAuthOptions<Scope[]>["postLogin"]>["consentReferenceId"]
	>[0],
): Promise<string | undefined> {
	return (await opts.postLogin?.consentReferenceId?.(context)) || undefined;
}

/**
 * Finds the consent stored for exactly this reference. Without a reference,
 * only consent stored without one (missing, null, or empty) matches.
 *
 * @internal
 */
export async function findConsent(
	ctx: GenericEndpointContext,
	clientId: string,
	userId: string,
	referenceId: string | undefined,
): Promise<OAuthConsent<Scope[]> | null> {
	const findByReference = (value: string | null) =>
		ctx.context.adapter.findOne<OAuthConsent<Scope[]>>({
			model: "oauthConsent",
			where: [
				{ field: "clientId", value: clientId },
				{ field: "userId", value: userId },
				{ field: "referenceId", value },
			],
		});
	if (referenceId) return findByReference(referenceId);
	return (await findByReference(null)) ?? findByReference("");
}

/**
 * Converts URLSearchParams to a plain object, preserving
 * multi-valued keys as arrays instead of discarding duplicates.
 */
export function searchParamsToQuery(
	params: URLSearchParams,
): Record<string, string | string[]> {
	const result: Record<string, string | string[]> = Object.create(null);
	for (const key of new Set(params.keys())) {
		const values = params.getAll(key);
		result[key] = values.length === 1 ? values[0]! : values;
	}
	return result;
}

export function isSessionFreshForSignedQuery(
	sessionCreatedAt: Date | string | undefined,
	signedQueryIssuedAt: Date | undefined,
) {
	if (!signedQueryIssuedAt) return false;
	const normalized = normalizeTimestampValue(sessionCreatedAt);
	if (!normalized) return false;
	return normalized.getTime() >= signedQueryIssuedAt.getTime();
}

export function removePromptFromQuery(query: URLSearchParams, prompt: Prompt) {
	const nextQuery = new URLSearchParams(query);
	const prompts = nextQuery.get("prompt")?.split(" ");
	const foundPrompt = prompts?.findIndex((v) => v === prompt) ?? -1;
	if (foundPrompt >= 0) {
		prompts?.splice(foundPrompt, 1);
		prompts?.length
			? nextQuery.set("prompt", prompts.join(" "))
			: nextQuery.delete("prompt");
	}
	return nextQuery;
}

export function removeMaxAgeFromQuery(query: URLSearchParams) {
	const nextQuery = new URLSearchParams(query);
	nextQuery.delete("max_age");
	return nextQuery;
}

enum PKCERequirementErrors {
	PUBLIC_CLIENT = "pkce is required for public clients",
	OFFLINE_ACCESS_SCOPE = "pkce or OIDC nonce is required when requesting offline_access scope",
	CLIENT_REQUIRE_PKCE = "pkce is required for this client",
}

interface AuthorizationPKCEContext {
	scopes?: string[];
	nonce?: string;
}

/**
 * Determines if PKCE is required for a given client and authorization request.
 *
 * PKCE is always required for:
 * 1. Public clients (cannot securely store client_secret)
 * 2. Requests with offline_access scope unless a confidential OIDC request
 *    already uses nonce as its authorization-code injection countermeasure.
 *
 * For confidential clients:
 * - Uses client.requirePKCE if set (defaults to true)
 *
 * Returns false if PKCE is not required, or the reason it is required.
 *
 * @internal
 */
export function isPKCERequired(
	client: SchemaClient<Scope[]>,
	request?: AuthorizationPKCEContext,
): false | PKCERequirementErrors {
	// Determine if client is public
	const isPublicClient = client.tokenEndpointAuthMethod === "none";

	// PKCE always required for public clients
	if (isPublicClient) {
		return PKCERequirementErrors.PUBLIC_CLIENT;
	}

	const requestScopes = request?.scopes ?? [];
	const isOpenIdRequest = requestScopes.includes("openid");
	const hasNonce =
		typeof request?.nonce === "string" && request.nonce.length > 0;
	const hasOidcNonce = isOpenIdRequest && hasNonce;

	if (requestScopes.includes("offline_access") && !hasOidcNonce) {
		return PKCERequirementErrors.OFFLINE_ACCESS_SCOPE;
	}

	if (client.requirePKCE ?? true) {
		return PKCERequirementErrors.CLIENT_REQUIRE_PKCE;
	}

	return false;
}

/**
 * Applies the redirect URI HTTPS policy: `http:` is allowed on loopback hosts
 * for clients that are not `web`, or when `allowInsecureRedirectUri` accepts
 * the URL. A throwing callback rejects the URI.
 */
export function isRedirectUriTransportAllowed(
	opts: OAuthOptions<Scope[]>,
	uri: string,
	isWebClient = false,
): boolean {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return false;
	}
	if (url.protocol !== "http:") return true;
	if (!isWebClient && isLoopbackHost(url.host)) return true;
	return isInsecureRedirectUriAllowed(opts, url);
}

/**
 * Runs `allowInsecureRedirectUri` for an `http:` URL, failing closed. URLs
 * with credentials are never accepted.
 */
export function isInsecureRedirectUriAllowed(
	opts: OAuthOptions<Scope[]>,
	url: URL,
): boolean {
	if (url.username || url.password) return false;
	try {
		return opts.allowInsecureRedirectUri?.(url) === true;
	} catch {
		return false;
	}
}

/**
 * The public URL of an endpoint of this server: `baseURL` without trailing
 * slashes, then `path`. A `baseURL` such as `https://example.com/api/auth/`
 * would otherwise yield a double slash, which does not route.
 */
export function getAuthEndpointUrl(
	ctx: Pick<GenericEndpointContext, "context">,
	path: string,
): string {
	const { baseURL } = ctx.context;
	let end = baseURL.length;
	// A loop, not `/\/+$/`, which backtracks quadratically on runs of slashes.
	while (end > 0 && baseURL[end - 1] === "/") end--;
	return `${baseURL.slice(0, end)}${path}`;
}
