import type { GenericEndpointContext } from "@better-auth/core";
import { logger } from "@better-auth/core/env";
import { isAPIError } from "better-auth/api";
import {
	getJwks,
	stripAccessTokenAuthorizationScheme,
} from "better-auth/oauth2";
import { APIError } from "better-call";
import type { JWTPayload } from "jose";
import { createLocalJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { isAudienceClaimAllowed } from "./resources";
import { decodeRefreshTokenForLookup, invalidateRefreshFamily } from "./token";
import type {
	OAuthOpaqueAccessToken,
	OAuthOptions,
	OAuthRefreshToken,
	Scope,
} from "./types";
import {
	BASIC_CHALLENGE,
	challengeHeaders,
	destructureCredentials,
	extractClientCredentials,
	getAuthEndpointUrl,
	getJwksSource,
	getJwtPlugin,
	getStoredToken,
	isInvalidJwtError,
	validateClientCredentials,
} from "./utils";

/**
 * IMPORTANT NOTES:
 * Revocation follows RFC7009
 * https://datatracker.ietf.org/doc/html/rfc7009
 * - APIError: Continue catches (returnable to client)
 * - Error: Should immediately stop catches (internal error)
 */

/**
 * Checks whether the presented token is a JWT access token for this server.
 *
 * A JWT access token is self-contained and never stored, so there is nothing to
 * delete. Once the token is confirmed to be a valid JWT for this server, the
 * endpoint reports `unsupported_token_type` (RFC 7009 §2.2.1) instead of a
 * silent success, so callers can tell that no server-side revocation happened.
 * An expired JWT or a JWT with an audience rejected by the OAuth resource model
 * is already inactive and resolves as a handled no-op. Session-bound tokens
 * (carrying `sid`) are cut off early by the session-liveness check in
 * introspection and userinfo.
 *
 * Returns `true` when the token was handled as a JWT, or `false` when it is not
 * a JWT for this server and lookup should continue.
 */
async function tryRevokeJwtAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
): Promise<boolean> {
	// Without the JWT plugin, this server issues only opaque access tokens.
	if (opts.disableJwtPlugin) {
		return false;
	}
	const jwtPluginOptions = getJwtPlugin(ctx.context).options;

	// Verify signature + issuer first, then validate `aud` against the OAuth
	// resource model. Do not pass jose's `audience` option here: access-token
	// audiences are resource identifiers, not a single global authorization-server
	// audience.
	let jwtPayload: JWTPayload & { azp?: string };
	try {
		const jwks = await getJwks(token, getJwksSource(ctx));
		const verified = await jwtVerify<JWTPayload & { azp?: string }>(
			token,
			createLocalJWKSet(jwks),
			{
				issuer: jwtPluginOptions?.jwt?.issuer ?? ctx.context.baseURL,
			},
		);
		jwtPayload = verified.payload;
	} catch (error) {
		// jose raises these only after the signature verifies: an expired token,
		// or a malformed claims set. Check them before `isInvalidJwtError`, which
		// also matches them.
		if (
			error instanceof joseErrors.JWTExpired ||
			error instanceof joseErrors.JWTInvalid
		) {
			return true;
		}
		// likely an opaque token, or a JWT this server cannot verify (bad
		// signature, unknown key, failed claim checks such as `iss`), which
		// may still be a stored opaque token (`generateOpaqueAccessToken`)
		if (error instanceof TypeError || isInvalidJwtError(error)) {
			return false;
		}
		throw error;
	}

	// Outside the try: a database failure here is a server error, not a sign
	// that the token is opaque.
	const userInfoAudience = `${ctx.context.baseURL}/oauth2/userinfo`;
	if (
		!jwtPayload.azp ||
		!(await isAudienceClaimAllowed(ctx, opts, jwtPayload.aud, [
			userInfoAudience,
		]))
	) {
		return true;
	}

	// Verified: a valid JWT access token for this server. It is self-contained
	// and not stored, so it cannot be revoked. Report that rather than implying
	// success (RFC 7009 §2.2.1).
	throw new APIError("BAD_REQUEST", {
		error_description:
			"JWT access tokens are self-contained and cannot be revoked server-side",
		error: "unsupported_token_type",
	});
}

/**
 * Searches for an opaque access token in the database and revokes it if owned
 * by `clientId`. Returns `false` when no matching opaque access token exists.
 */
async function tryRevokeOpaqueAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
	clientId: string,
): Promise<boolean> {
	let tokenValue = token;
	if (opts.prefix?.opaqueAccessToken) {
		if (tokenValue.startsWith(opts.prefix.opaqueAccessToken)) {
			tokenValue = tokenValue.replace(opts.prefix.opaqueAccessToken, "");
		} else {
			return false;
		}
	}
	const accessToken:
		| (OAuthOpaqueAccessToken<Scope[]> & { id?: string })
		| null = await ctx.context.adapter.findOne<OAuthOpaqueAccessToken<Scope[]>>(
		{
			model: "oauthAccessToken",
			where: [
				{
					field: "token",
					value: await getStoredToken(
						opts.storeTokens,
						tokenValue,
						"access_token",
					),
				},
			],
		},
	);
	if (!accessToken) {
		return false;
	}
	if (!accessToken.clientId || accessToken.clientId !== clientId) {
		return true;
	}

	accessToken.id
		? await ctx.context.adapter.delete({
				model: "oauthAccessToken",
				where: [{ field: "id", value: accessToken.id }],
			})
		: await ctx.context.adapter.delete({
				model: "oauthAccessToken",
				where: [{ field: "token", value: accessToken.token }],
			});
	return true;
}

/**
 * Decodes and revokes a refresh token in storage. Returns `false` when the
 * token is not a stored refresh token so the caller can fall through to other
 * token types per RFC 7009 §2.1.
 */
async function tryRevokeRefreshToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	token: string,
	clientId: string,
): Promise<boolean> {
	let decodedToken: string;
	try {
		decodedToken = (await decodeRefreshTokenForLookup(opts, token)).token;
	} catch (error) {
		if (
			isAPIError(error) &&
			error.status === "BAD_REQUEST" &&
			error.body?.error === "invalid_token"
		) {
			return false;
		}
		throw error;
	}
	const refreshToken = await ctx.context.adapter.findOne<
		OAuthRefreshToken<Scope[]> & { id: string }
	>({
		model: "oauthRefreshToken",
		where: [
			{
				field: "token",
				value: await getStoredToken(
					opts.storeTokens,
					decodedToken,
					"refresh_token",
				),
			},
		],
	});
	if (!refreshToken) {
		return false;
	}
	if (refreshToken.revoked) {
		// Only the owner can replay a token. A token from another client must not
		// delete the presenting client's own grants.
		if (refreshToken.clientId === clientId) {
			await invalidateRefreshFamily(
				ctx,
				clientId,
				refreshToken.userId,
				refreshToken.authorizationCodeId,
			);
		}
		throw new APIError("BAD_REQUEST", {
			error_description: "refresh token revoked",
			error: "invalid_request",
		});
	}
	if (!refreshToken.clientId || refreshToken.clientId !== clientId) {
		return true;
	}

	const iat = Math.floor(Date.now() / 1000);
	// Atomic compare-and-swap. If a concurrent rotation already revoked
	// (and re-minted) this row, fail closed and tear down the whole family
	// so the rotation's offspring cannot be used either.
	const won = await ctx.context.adapter.incrementOne<{ id: string }>({
		model: "oauthRefreshToken",
		where: [
			{
				field: "id",
				value: refreshToken.id,
			},
			{
				field: "revoked",
				operator: "eq",
				value: null,
			},
		],
		increment: {},
		set: {
			revoked: new Date(iat * 1000),
		},
	});
	if (!won) {
		await invalidateRefreshFamily(
			ctx,
			clientId,
			refreshToken.userId,
			refreshToken.authorizationCodeId,
		);
		throw new APIError("BAD_REQUEST", {
			error_description: "refresh token revoked",
			error: "invalid_request",
		});
	}
	await ctx.context.adapter.deleteMany({
		model: "oauthAccessToken",
		where: [{ field: "refreshId", value: refreshToken.id }],
	});
	return true;
}

/**
 * We don't know the access token format so we try to validate it
 * as a JWT first, then as an opaque token.
 */
async function tryRevokeAccessToken(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
	token: string,
): Promise<boolean> {
	if (await tryRevokeJwtAccessToken(ctx, opts, token)) {
		return true;
	}
	return tryRevokeOpaqueAccessToken(ctx, opts, token, clientId);
}

export async function revokeEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	let { token, token_type_hint } = ctx.body as {
		token: string;
		token_type_hint?: string;
	};

	// RFC 7009 §2.2.1: unknown hints are ignored and the server extends its
	// search across all supported token types.
	if (
		token_type_hint !== "access_token" &&
		token_type_hint !== "refresh_token"
	) {
		token_type_hint = undefined;
	}

	const credentials = await extractClientCredentials(
		ctx,
		opts,
		getAuthEndpointUrl(ctx, "/oauth2/revoke"),
	);
	const {
		clientId: client_id,
		clientSecret: client_secret,
		preVerified,
		authMethod,
	} = destructureCredentials(credentials);

	if (!client_id) {
		throw new APIError(
			"UNAUTHORIZED",
			{
				error_description: "missing required credentials",
				error: "invalid_client",
			},
			challengeHeaders(BASIC_CHALLENGE),
		);
	}

	// Check token
	if (typeof token === "string") {
		token = stripAccessTokenAuthorizationScheme(token);
	}
	if (!token?.length) {
		throw new APIError("BAD_REQUEST", {
			error_description: "missing a required token for introspection",
			error: "invalid_request",
		});
	}

	// Validate client credentials
	const client = await validateClientCredentials(
		ctx,
		opts,
		client_id,
		client_secret,
		undefined,
		preVerified,
		undefined,
		authMethod,
	);

	try {
		// RFC 7009 §2.1: `token_type_hint` is an optimization hint for lookup
		// order; if not found under the hinted type, extend the search to the
		// remaining supported token types.
		const searchOrder =
			token_type_hint === "refresh_token"
				? (["refresh_token", "access_token"] as const)
				: (["access_token", "refresh_token"] as const);
		for (const type of searchOrder) {
			const handled =
				type === "access_token"
					? await tryRevokeAccessToken(ctx, opts, client.clientId, token)
					: await tryRevokeRefreshToken(ctx, opts, token, client.clientId);
			if (handled) {
				return null;
			}
		}

		throw new APIError("BAD_REQUEST", {
			error_description: "token not found",
			error: "invalid_request",
		});
	} catch (error) {
		if (isAPIError(error)) {
			// RFC 7009 §2.2.1: an explicit protocol error (unsupported_token_type)
			// must surface; an unknown or already-invalid token still succeeds.
			if (error.body?.error === "unsupported_token_type") {
				throw error;
			}
			if (error.name === "BAD_REQUEST") {
				return null;
			}
			throw error;
		} else if (error instanceof Error) {
			logger.error("Introspection error:", error.message, error.stack);
			throw new APIError("INTERNAL_SERVER_ERROR");
		} else {
			logger.error("Introspection error:", error);
			throw new APIError("INTERNAL_SERVER_ERROR");
		}
	}
}
