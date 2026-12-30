import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "better-auth/api";
import { parseAccessTokenAuthorization } from "better-auth/oauth2";
import type { User } from "better-auth/types";
import { pickClaims } from "./claims";
import {
	collectExtensionUserInfoClaims,
	hasUserInfoClaimExtension,
} from "./extensions";
import { verifyResourceRequest } from "./resource-request";
import { STANDARD_CLAIMS } from "./standard-claims";
import type { OAuthOptions, Scope } from "./types";
import { getClient, resolveOidcSubjectIdentifier } from "./utils";

/**
 * Builds the standard OIDC claims (OIDC Core §5.1) for the UserInfo response.
 *
 * A claim is included when its backing scope was granted, or when it was named
 * individually through the `claims.userinfo` request parameter (§5.4, §5.5).
 * `sub` is always present. Values come from the one claim registry, so the
 * advertisement, the scope mapping, and the resolution cannot drift apart.
 *
 * @see https://openid.net/specs/openid-connect-core-1_0.html#NormalClaims
 */
function userNormalClaims(
	user: User,
	scopes: string[],
	requestedClaims: string[] = [],
) {
	const requested = new Set(requestedClaims);
	const claims: Record<string, unknown> = { sub: user.id ?? undefined };
	for (const [name, definition] of Object.entries(STANDARD_CLAIMS)) {
		if (scopes.includes(definition.scope) || requested.has(name)) {
			claims[name] = definition.resolve(user);
		}
	}
	return claims;
}

function getUserInfoAccessToken(ctx: GenericEndpointContext) {
	// RFC 6750 §3.1: a header without the `Bearer` or `DPoP` scheme carries no
	// usable credentials, so it is answered like a request without a token.
	const parsedAuthorization = parseAccessTokenAuthorization(
		ctx.headers?.get("authorization"),
	);
	const headerAccessTokenAuthorization =
		parsedAuthorization?.scheme === "Unknown" ? undefined : parsedAuthorization;
	const bodyToken =
		ctx.request?.method === "POST"
			? ((ctx.body as { access_token?: string } | undefined)?.access_token ??
				undefined)
			: undefined;

	if (headerAccessTokenAuthorization && bodyToken) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"Multiple access token transport methods are not allowed",
			error: "invalid_request",
		});
	}

	const bodyAccessTokenAuthorization = bodyToken
		? { scheme: "Bearer" as const, token: bodyToken }
		: undefined;
	const accessTokenAuthorization =
		headerAccessTokenAuthorization ?? bodyAccessTokenAuthorization;

	return {
		authorization: accessTokenAuthorization,
		token: accessTokenAuthorization?.token,
	};
}

/**
 * Handles the /oauth2/userinfo endpoint.
 *
 * Every 401 and 403 carries a challenge (RFC 7235 §3.1): `DPoP` with the accepted
 * proof algorithms (RFC 9449 §7.1) when the token is DPoP-bound or the request
 * used the DPoP scheme, otherwise `Bearer` (RFC 6750 §3). A request without a
 * token is offered both schemes.
 */
export async function userInfoEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const { authorization } = getUserInfoAccessToken(ctx);
	// OIDC Core §5.3.3 reports UserInfo errors as RFC 6750 §3.1 does: a token
	// without `openid` gets 403 `insufficient_scope`.
	const {
		payload: jwt,
		requestedUserInfoClaims: requestedClaims,
		grantId,
	} = await verifyResourceRequest(
		ctx,
		opts,
		{ scopes: ["openid"] },
		authorization ?? null,
	);

	const scopes = (jwt.scope as string | undefined)?.split(" ");

	if (!jwt.sub) {
		throw new APIError("BAD_REQUEST", {
			error_description: "user not found",
			error: "invalid_request",
		});
	}

	const user = await ctx.context.internalAdapter.findUserById(jwt.sub);
	if (!user) {
		throw new APIError("BAD_REQUEST", {
			error_description: "user not found",
			error: "invalid_request",
		});
	}

	const baseUserClaims = userNormalClaims(user, scopes ?? [], requestedClaims);
	const clientId = (jwt.client_id ?? jwt.azp) as string | undefined;
	const rewritesSubject = Boolean(
		opts.pairwiseSecret || opts.resolveSubjectIdentifier,
	);
	// Load the client only when something needs it: subject resolution or a
	// UserInfo claim extension. The token was already validated against its
	// issuing client, so an unconditional lookup here would be redundant.
	const client =
		clientId && (rewritesSubject || hasUserInfoClaimExtension(opts))
			? await getClient(ctx, opts, clientId)
			: undefined;

	if (rewritesSubject && client) {
		baseUserClaims.sub = await resolveOidcSubjectIdentifier(
			user.id,
			client,
			opts,
		);
	}
	const extensionUserClaims = scopes?.length
		? await collectExtensionUserInfoClaims(opts, {
				ctx,
				opts,
				user,
				scopes,
				jwt,
				client: client ?? undefined,
				requestedClaims,
				grantId,
			})
		: {};
	const additionalInfoUserClaims =
		opts.customUserInfoClaims && scopes?.length
			? await opts.customUserInfoClaims({
					user,
					scopes,
					jwt,
					requestedClaims,
					grantId,
				})
			: {};
	return {
		...baseUserClaims,
		...pickClaims(extensionUserClaims, baseUserClaims),
		...pickClaims(additionalInfoUserClaims),
		sub: baseUserClaims.sub,
	};
}
