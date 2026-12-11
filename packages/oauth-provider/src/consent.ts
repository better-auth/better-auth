import type { GenericEndpointContext } from "@better-auth/core";
import { APIError, getSessionFromCtx } from "better-auth/api";
import {
	formatErrorURL,
	getErrorURL,
	getIssuer,
	resolveTrustedRedirectUri,
} from "./authorize";
import {
	filterClaimsRequestUserInfoClaims,
	getRequestedUserInfoClaims,
} from "./claims-request";
import type { AuthorizeEndpointCaller } from "./continue";
import { oAuthState } from "./oauth";
import { getSupportedClaims } from "./standard-claims";
import type { OAuthConsent, OAuthOptions, Scope } from "./types";
import {
	findConsent,
	getConsentReferenceId,
	isSessionFreshForSignedQuery,
	parsePrompt,
	removeMaxAgeFromQuery,
	removePromptFromQuery,
	searchParamsToQuery,
} from "./utils";

export async function consentEndpoint<Result>(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	authorize: AuthorizeEndpointCaller<Result>,
) {
	// Obtain oauth query
	const oauthRequest = await oAuthState.get();
	const _query = oauthRequest?.query as string | undefined;
	if (!_query) {
		throw new APIError("BAD_REQUEST", {
			error_description: "missing oauth query",
			error: "invalid_request",
		});
	}
	const query = new URLSearchParams(_query);
	const originalRequestedScopeSet = new Set(
		query.get("scope")?.split(" ").filter(Boolean) ?? [],
	);
	const supportedClaims = getSupportedClaims(opts);
	const originalRequestedUserInfoClaims = getRequestedUserInfoClaims(
		query.get("claims"),
		supportedClaims,
	);
	const originalRequestedUserInfoClaimSet = new Set(
		originalRequestedUserInfoClaims,
	);
	const clientId = query.get("client_id");
	if (!clientId) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client_id is required",
			error: "invalid_client",
		});
	}

	// Check scopes if received (can only be equal or lesser than originally requested scopes)
	const rawRequestedScopes = (ctx.body.scope as string | undefined)
		?.split(" ")
		.filter(Boolean);
	const requestedScopes = rawRequestedScopes
		? Array.from(new Set(rawRequestedScopes))
		: undefined;
	if (requestedScopes) {
		if (!requestedScopes.every((sc) => originalRequestedScopeSet.has(sc))) {
			throw new APIError("BAD_REQUEST", {
				error_description: "Scope not originally requested",
				error: "invalid_request",
			});
		}
	}
	const acceptedClaims = ctx.body.claims as unknown | undefined;
	const acceptedUserInfoClaims =
		acceptedClaims !== undefined
			? getRequestedUserInfoClaims(acceptedClaims, supportedClaims)
			: originalRequestedUserInfoClaims;
	if (
		acceptedClaims !== undefined &&
		!acceptedUserInfoClaims.every((claim) =>
			originalRequestedUserInfoClaimSet.has(claim),
		)
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: "Claim not originally requested",
			error: "invalid_request",
		});
	}

	// Consent not accepted (ensure it's strictly boolean true)
	const accepted = ctx.body.accept === true;
	if (!accepted) {
		const redirectUri = await resolveTrustedRedirectUri(
			ctx,
			opts,
			clientId,
			query.get("redirect_uri") ?? undefined,
		);
		return {
			redirect: true,
			url: redirectUri
				? formatErrorURL(
						redirectUri,
						"access_denied",
						"User denied access",
						query.get("state") ?? undefined,
						getIssuer(ctx, opts),
					)
				: getErrorURL(ctx, "access_denied", "User denied access"),
		};
	}

	// Consent accepted
	const session = await getSessionFromCtx(ctx);
	const promptSet = parsePrompt(query.get("prompt") ?? "");
	const hasLoginPrompt = promptSet.has("login");
	const hasSatisfiedLoginPrompt =
		hasLoginPrompt &&
		isSessionFreshForSignedQuery(
			session?.session.createdAt,
			oauthRequest?.signedQueryIssuedAt,
		);
	if (hasLoginPrompt && !hasSatisfiedLoginPrompt) {
		ctx?.headers?.set("accept", "application/json");
		ctx.query = searchParamsToQuery(query);
		return await authorize(ctx);
	}

	// Return authorization code after authorize gates pass and consent is stored
	if (requestedScopes) {
		query.set("scope", requestedScopes.join(" "));
	}
	if (acceptedClaims !== undefined) {
		const claimsRequest = filterClaimsRequestUserInfoClaims(
			query.get("claims"),
			acceptedUserInfoClaims,
		);
		if (claimsRequest) {
			query.set("claims", JSON.stringify(claimsRequest));
		} else {
			query.delete("claims");
		}
	}
	ctx?.headers?.set("accept", "application/json");
	let authorizationQuery = removePromptFromQuery(query, "consent");
	if (hasSatisfiedLoginPrompt) {
		authorizationQuery = removePromptFromQuery(authorizationQuery, "login");
		authorizationQuery = removeMaxAgeFromQuery(authorizationQuery);
	}
	ctx.query = searchParamsToQuery(authorizationQuery);
	const postLoginClearedForThisSession =
		oauthRequest?.postLoginClearedForSession !== undefined &&
		oauthRequest.postLoginClearedForSession === session?.session.id;
	const resource = Array.from(new Set(query.getAll("resource")));
	return await authorize(ctx, {
		isPostLoginContinuation: postLoginClearedForThisSession,
		saveConsent: async ({
			user,
			session: activeSession,
			scopes: resolvedScopes,
		}) => {
			const consentScopes = requestedScopes ?? resolvedScopes;
			const referenceId = await getConsentReferenceId(opts, {
				user,
				session: activeSession,
				scopes: consentScopes,
			});
			const foundConsent = await findConsent(
				ctx,
				clientId,
				user.id,
				referenceId,
			);
			const iat = Math.floor(Date.now() / 1000);
			const consent: Omit<OAuthConsent<Scope[]>, "id"> = {
				clientId,
				userId: user.id,
				scopes: consentScopes,
				requestedUserInfoClaims: acceptedUserInfoClaims,
				createdAt: new Date(iat * 1000),
				updatedAt: new Date(iat * 1000),
				resources: resource.length ? resource : undefined,
				referenceId,
			};
			foundConsent?.id
				? await ctx.context.adapter.update({
						model: "oauthConsent",
						where: [
							{
								field: "id",
								value: foundConsent.id,
							},
						],
						update: {
							resources: consent.resources,
							scopes: consent.scopes,
							requestedUserInfoClaims: consent.requestedUserInfoClaims,
							updatedAt: new Date(iat * 1000),
						},
					})
				: await ctx.context.adapter.create({
						model: "oauthConsent",
						data: {
							...consent,
							scopes: consent.scopes,
						},
					});
			return { referenceId };
		},
	});
}
