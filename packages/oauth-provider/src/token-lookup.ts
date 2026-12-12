import type { GenericEndpointContext } from "@better-auth/core";
import { getJwksWithCache } from "@better-auth/core/oauth2/internal";
import { createHash } from "@better-auth/utils/hash";
import { isAPIError } from "better-auth/api";
import type { JWTPayload } from "jose";
import {
	createLocalJWKSet,
	decodeProtectedHeader,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import { getAcceptedIssuers } from "./issuer";
import type {
	OAuthOpaqueAccessToken,
	OAuthOptions,
	OAuthRefreshToken,
	OAuthTokenRevokedEvent,
	Scope,
} from "./types";
import {
	getJwksSource,
	getOAuthProviderJwksCache,
	getStoredToken,
	JWT_ACCESS_TOKEN_TYPE,
	tokenError,
} from "./utils";

/** Signature, issuer, and `azp` are verified; audience and client are not. */
export type JwtAccessTokenPayload = JWTPayload & { azp: string; sid?: string };
export type OpaqueAccessTokenRecord = OAuthOpaqueAccessToken<Scope[]> & {
	id?: string;
};
export type RefreshTokenRecord = OAuthRefreshToken<Scope[]> & { id: string };

/** An access token issued by this server, identified by its format. */
export type FoundAccessToken =
	| { type: "jwt"; payload: JwtAccessTokenPayload }
	| { type: "opaque"; record: OpaqueAccessTokenRecord };

/** A token presented to revocation or introspection, identified by type. */
export type FoundToken =
	| FoundAccessToken
	| { type: "refresh"; record: RefreshTokenRecord };

const jwksInfrastructureErrorCodes = new Set([
	joseErrors.JWKSTimeout.code,
	joseErrors.JWKSInvalid.code,
	joseErrors.JWKSMultipleMatchingKeys.code,
]);

/**
 * Verifies a JWT access token issued by this server. Returns `"inactive"` for
 * one that is expired or fails claim validation, so the lookup can stop: it
 * cannot be another token type. Returns `null` for anything else (an opaque
 * token, a malformed or forged JWT, a JWT that is not an access token, such as
 * one without `typ: at+jwt`) so the lookup can continue. Key-set failures
 * still throw.
 */
async function verifyJwtAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
): Promise<JwtAccessTokenPayload | "inactive" | null> {
	if (opts.disableJwtPlugin) return null;
	// Only a compact JWS (three segments) can be a JWT access token; a JWE such
	// as an encrypted refresh token has five, and must not wait on the key set.
	if (token.split(".").length !== 3) return null;
	try {
		decodeProtectedHeader(token);
	} catch {
		return null;
	}
	const jwks = await getJwksWithCache(
		token,
		getJwksSource(ctx),
		getOAuthProviderJwksCache(ctx),
	);
	let payload: JWTPayload;
	try {
		// Do not pass jose's `audience` option: access-token audiences are
		// resource identifiers, which each endpoint validates itself.
		({ payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
			issuer: getAcceptedIssuers(ctx.context, opts),
			// RFC 9068 §4: other JWTs signed with these keys, such as session or
			// app JWTs, must not pass as access tokens. jose compares media
			// types, so `application/at+jwt` and any letter case also match.
			typ: JWT_ACCESS_TOKEN_TYPE,
		}));
	} catch (error) {
		if (
			error instanceof joseErrors.JWTClaimValidationFailed &&
			error.claim === "typ"
		) {
			return null;
		}
		// jose checks claims only after the signature verifies. `JWTExpired` is
		// not a subclass of `JWTClaimValidationFailed`, so both are listed.
		if (
			error instanceof joseErrors.JWTExpired ||
			error instanceof joseErrors.JWTClaimValidationFailed
		) {
			return isAccessTokenPayload(error.payload) ? "inactive" : null;
		}
		if (
			error instanceof joseErrors.JOSEError &&
			!jwksInfrastructureErrorCodes.has(error.code)
		) {
			return null;
		}
		throw error;
	}
	return isAccessTokenPayload(payload) ? payload : null;
}

/**
 * The OAuth token endpoint stamps `azp` (the client) on every JWT access token.
 * The JWT plugin signs other JWTs with the same issuer and keys, such as its
 * `/token` session JWT, so one without `azp` is not an access token.
 */
function isAccessTokenPayload(
	payload: JWTPayload,
): payload is JwtAccessTokenPayload {
	return typeof payload.azp === "string" && payload.azp.length > 0;
}

async function findOpaqueAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
) {
	const prefix = opts.prefix?.opaqueAccessToken;
	if (prefix && !token.startsWith(prefix)) return null;
	return ctx.context.adapter.findOne<OpaqueAccessTokenRecord>({
		model: "oauthAccessToken",
		where: [
			{
				field: "token",
				value: await getStoredToken(
					opts.storeTokens,
					prefix ? token.slice(prefix.length) : token,
					"access_token",
				),
			},
		],
	});
}

/**
 * Looks up a refresh token by its presented value, after removing the
 * configured prefix and applying `formatRefreshToken.decrypt`. Returns `null`
 * when the value is not a refresh token this server stored.
 */
export async function findRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
) {
	const prefix = opts.prefix?.refreshToken;
	if (prefix && !token.startsWith(prefix)) return null;
	const value = prefix ? token.slice(prefix.length) : token;
	let decoded: { token: string };
	try {
		decoded = opts.formatRefreshToken?.decrypt
			? await opts.formatRefreshToken.decrypt(value)
			: { token: value };
	} catch (error) {
		// A `decrypt` that rejects the format, with a 400 or a JOSE error such as
		// `compactDecrypt` throws, means this is not a refresh token. A key-set
		// failure and any other error are real.
		if (
			(isAPIError(error) && error.statusCode === 400) ||
			(error instanceof joseErrors.JOSEError &&
				!jwksInfrastructureErrorCodes.has(error.code))
		) {
			return null;
		}
		throw error;
	}
	return ctx.context.adapter.findOne<RefreshTokenRecord>({
		model: "oauthRefreshToken",
		where: [
			{
				field: "token",
				value: await getStoredToken(
					opts.storeTokens,
					decoded.token,
					"refresh_token",
				),
			},
		],
	});
}

/**
 * The verification-store entry that marks a JWT access token as revoked, kept
 * until the token's `exp`. `null` when the token cannot be revoked: the option
 * is off, or the token lacks `jti` or `exp`.
 */
export function jwtRevocationMarker(
	opts: OAuthOptions<Scope[]>,
	payload: JwtAccessTokenPayload,
) {
	if (
		!opts.revocableJwtAccessTokens ||
		typeof payload.jti !== "string" ||
		typeof payload.exp !== "number"
	) {
		return null;
	}
	return {
		identifier: `oauth-revoked-access-token:${payload.jti}`,
		// The token is accepted until `exp` itself, and secondary storage rounds
		// the TTL down to whole seconds, so keep the entry one second longer.
		expiresAt: new Date((payload.exp + 1) * 1000),
	};
}

function grantRevocationIdentifier(grantId: string) {
	return `oauth-revoked-grant:${grantId}`;
}

/**
 * The grant ID of the tokens an authorization code issues. It is derived from
 * the code, so a replay of the code can revoke the grant even while the
 * redemption it raced has not stored any token yet. Hashing keeps the code's
 * stored identifier out of the `grant_id` claim.
 */
export function authorizationCodeGrantId(authorizationCodeId: string) {
	return createHash("SHA-256", "base64urlnopad").digest(
		`oauth-code-grant:${authorizationCodeId}`,
	);
}

export const DEFAULT_ACCESS_TOKEN_EXPIRES_IN = 3600;

/**
 * The longest lifetime, in seconds, of a user access token this configuration
 * can issue: `accessTokenExpiresIn`, or `accessTokenMaxExpiresIn` when that is
 * a function and the resolver's result is bounded by it. A window that has to
 * outlast every token, such as a grant's revocation entry or the record of a
 * redeemed code, sizes itself from this and never from one grant's lifetime.
 */
export function maxAccessTokenExpiresIn(opts: OAuthOptions<Scope[]>): number {
	return typeof opts.accessTokenExpiresIn === "function"
		? (opts.accessTokenMaxExpiresIn ?? DEFAULT_ACCESS_TOKEN_EXPIRES_IN)
		: (opts.accessTokenExpiresIn ?? DEFAULT_ACCESS_TOKEN_EXPIRES_IN);
}

/** How long a grant's revocation mark lasts, before its one-second margin. */
export function grantRevocationWindowMs(opts: OAuthOptions<Scope[]>) {
	return maxAccessTokenExpiresIn(opts) * 1000;
}

/**
 * When the mark of a grant revoked now expires. Every access token the grant
 * issued has expired by then.
 */
export function grantRevocationExpiresAt(opts: OAuthOptions<Scope[]>) {
	return new Date(Date.now() + grantRevocationWindowMs(opts) + 1000);
}

/**
 * Revocation is complete when the callback runs. Log delivery failures so
 * clients receive the response for the revocation that already took effect.
 */
export async function notifyTokenRevoked(
	opts: OAuthOptions<Scope[]>,
	event: OAuthTokenRevokedEvent,
) {
	if (!opts.onTokenRevoked) return;
	try {
		await opts.onTokenRevoked(event);
	} catch (error) {
		event.ctx.context.logger.error("onTokenRevoked callback failed", error);
	}
}

/**
 * Marks a grant revoked, keyed on its grant ID. Token issuance on the grant
 * checks the mark after storing its tokens, so a revocation that writes it
 * before deleting the grant's tokens also catches an issuance in flight: the
 * issuance either sees the mark, or stored its tokens before the delete ran.
 * With `revocableJwtAccessTokens`, the mark also revokes every JWT access token
 * carrying the grant's `grant_id`.
 *
 * The entry lasts the longest access token lifetime (see
 * `maxAccessTokenExpiresIn`): every user access token expires within that of
 * being issued, so the entry outlives every token the grant issued before it
 * was written. One more second covers a token accepted
 * until its `exp` and secondary storage rounding the TTL down. An issuance
 * that reaches its check that long after consuming its grant fails anyway
 * (see `createUserTokens`).
 */
export async function markGrantRevoked(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	grant: { grantId?: string | null; clientId: string },
) {
	if (!grant.grantId) return;
	const stored = await ctx.context.internalAdapter.createVerificationValue({
		identifier: grantRevocationIdentifier(grant.grantId),
		value: grant.clientId,
		expiresAt: grantRevocationExpiresAt(opts),
	});
	if (!stored) revocationNotRecorded();
}

/**
 * Fails a revocation whose record a `verification.create.before` hook vetoed.
 * The token stays usable, so the revocation must not be reported as done
 * (RFC 7009 §2.2). The veto is a policy, not a temporary condition, so this is
 * a server error rather than a retryable 503 (RFC 7009 §2.2.1).
 */
export function revocationNotRecorded(): never {
	tokenError(
		"INTERNAL_SERVER_ERROR",
		"server_error",
		"unable to record the revocation",
	);
}

export async function isGrantRevoked(
	ctx: GenericEndpointContext,
	grantId: string,
) {
	return !!(await ctx.context.internalAdapter.findVerificationValue(
		grantRevocationIdentifier(grantId),
	));
}

async function isRevokedJwtAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	payload: JwtAccessTokenPayload,
) {
	if (!opts.revocableJwtAccessTokens) return false;
	const tokenIdentifier = jwtRevocationMarker(opts, payload)?.identifier;
	const [tokenRevoked, grantRevoked] = await Promise.all([
		tokenIdentifier
			? ctx.context.internalAdapter.findVerificationValue(tokenIdentifier)
			: null,
		typeof payload.grant_id === "string"
			? isGrantRevoked(ctx, payload.grant_id)
			: false,
	]);
	return Boolean(tokenRevoked || grantRevoked);
}

async function identifyAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
): Promise<FoundAccessToken | "inactive" | null> {
	const payload = await verifyJwtAccessToken(ctx, opts, token);
	if (payload === "inactive") return payload;
	if (payload) {
		if (await isRevokedJwtAccessToken(ctx, opts, payload)) return "inactive";
		return { type: "jwt", payload };
	}
	const record = await findOpaqueAccessToken(ctx, opts, token);
	return record ? { type: "opaque", record } : null;
}

/**
 * Identifies an access token as a JWT or an opaque token issued by this
 * server. Returns `null` when it is neither, including an expired JWT.
 */
export async function findAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
): Promise<FoundAccessToken | null> {
	const found = await identifyAccessToken(ctx, opts, token);
	return found === "inactive" ? null : found;
}

/**
 * Identifies a token presented to revocation or introspection. Every token
 * type is searched; `token_type_hint` only decides which one is tried first
 * (RFC 7009 §2.1, RFC 7662 §2.1). Returns `null` when no type matches. Only
 * infrastructure failures (key set, database, refresh-token decryption) throw.
 */
export async function findToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
	tokenTypeHint?: string,
): Promise<FoundToken | null> {
	const asRefreshToken = async (): Promise<FoundToken | null> => {
		const record = await findRefreshToken(ctx, opts, token);
		return record ? { type: "refresh", record } : null;
	};
	if (tokenTypeHint === "refresh_token") {
		return (await asRefreshToken()) ?? findAccessToken(ctx, opts, token);
	}
	const found = await identifyAccessToken(ctx, opts, token);
	if (found === "inactive") return null;
	return found ?? asRefreshToken();
}
