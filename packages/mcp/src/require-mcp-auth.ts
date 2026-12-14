import type { AuthContext, Awaitable } from "@better-auth/core";
import { getLocalJwksSource } from "@better-auth/oauth-provider/internal";
import type {
	DpopReplayAuthContext,
	DpopReplayStore,
} from "better-auth/oauth2";
import { createDpopReplayStore } from "better-auth/oauth2";
import type { BetterAuthOptions } from "better-auth/types";
import type { JWTPayload } from "jose";
import { createProtectedRequestHandler, validateMcpResource } from "./handler";

export interface RequireMcpAuthOptions {
	/**
	 * The protected resource identifier the access token must be bound to.
	 * Defaults to the server's resolved base URL.
	 */
	resource?: string;
	/**
	 * Expected token issuer. Defaults to the server's resolved base URL. Override
	 * when the JWT plugin is configured with a custom `jwt.issuer`.
	 */
	issuer?: string;
	/**
	 * URL of the authorization server's JWKS. When unset, the signing keys are
	 * read from the auth instance in-process, without an HTTP request, or
	 * fetched from the JWT plugin's `jwks.remoteUrl` when it sets one.
	 */
	jwksUrl?: string;
	/**
	 * Scopes to advertise in the `WWW-Authenticate` challenge (RFC 6750),
	 * hinting which scopes the client should request. Defaults to the enforced
	 * `requiredScopes` when those are set.
	 */
	challengeScopes?: readonly string[];
	/**
	 * Scopes the access token must include, enforced against the token's
	 * `scope` claim. A token missing any of them is rejected with a 403 and an
	 * RFC 6750 `insufficient_scope` challenge naming every missing scope, so MCP
	 * clients can step up their authorization in one round-trip.
	 */
	requiredScopes?: readonly string[];
	/** Custom required-scope matcher. Defaults to exact membership. */
	isScopeSatisfied?: (
		requiredScope: string,
		grantedScopes: ReadonlySet<string>,
	) => boolean;
	/**
	 * DPoP proof validation settings. By default the replay store is backed by
	 * the auth instance's database adapter, so anti-replay holds across multiple
	 * server instances. Override `replayStore` only to point at a different store.
	 */
	dpop?: {
		proofMaxAgeSeconds?: number;
		signingAlgorithms?: readonly string[];
		replayStore?: DpopReplayStore;
		/**
		 * Require DPoP-bound access tokens and reject unbound bearer tokens.
		 * Defaults to `true` when the matching entry in static
		 * `oauthProvider({ resources })` or `mcp({ resources })` config sets
		 * `dpopBoundAccessTokensRequired: true` (matching RFC 9728 metadata), and
		 * `false` otherwise. Pass `required: true` explicitly if the flag is
		 * enabled only on the persisted `oauthResource` database row.
		 */
		required?: boolean;
	};
}

function isConfiguredResourceDpopRequired(
	plugin: unknown,
	resource: string,
): boolean {
	const provider = plugin as
		| {
				options?: {
					resources?: Array<
						| string
						| {
								identifier: string;
								dpopBoundAccessTokensRequired?: boolean;
						  }
					>;
				};
		  }
		| null
		| undefined;
	const configuredResource = provider?.options?.resources?.find((entry) =>
		typeof entry === "string"
			? entry === resource
			: entry.identifier === resource,
	);
	return (
		typeof configuredResource === "object" &&
		configuredResource.dpopBoundAccessTokensRequired === true
	);
}

/**
 * Protects an MCP server route handler. Verifies the bearer access token
 * against the authorization server's JWKS (checking signature, issuer,
 * audience, and expiry) and forwards the verified JWT payload to the handler.
 * Unauthenticated requests receive a JSON-RPC 401 with the RFC 9728
 * `WWW-Authenticate` header so MCP clients can start the authorization flow.
 * Tokens missing a required scope receive a 403 with an RFC 6750
 * `insufficient_scope` challenge naming the missing scopes, so clients can step
 * up their authorization; a handler can raise the same challenge for scopes only
 * it knows about by throwing `createInsufficientScopeError`.
 *
 * For a resource server that runs separately from the authorization server, or
 * a server using a dynamic `baseURL`, use
 * {@link createMcpProtectedRequestHandler} with explicit verification options
 * instead.
 *
 * @external
 */
export const requireMcpAuth = <
	Auth extends {
		options: BetterAuthOptions;
		$context: Promise<
			Pick<AuthContext, "baseURL" | "getPlugin"> & DpopReplayAuthContext
		>;
	},
>(
	auth: Auth,
	handler: (
		request: Request,
		accessTokenClaims: JWTPayload,
	) => Awaitable<Response>,
	opts?: RequireMcpAuthOptions,
) => {
	if (opts?.resource !== undefined) {
		validateMcpResource(opts.resource);
	}
	return async (req: Request): Promise<Response> => {
		// The provider stamps tokens with its resolved base URL (which includes
		// the base path) as both issuer and default resource. Read that value from
		// the auth context so the verified issuer and audience match what the
		// provider issued. Override via `opts` for a custom `jwt.issuer`, a
		// distinct resource, or a non-default JWKS location.
		const authContext = await auth.$context;
		const { baseURL } = authContext;
		if (!baseURL) {
			throw new Error(
				"requireMcpAuth requires a resolvable base URL. For dynamic base URLs use `createMcpProtectedRequestHandler` with explicit verification options.",
			);
		}
		const issuer = opts?.issuer ?? baseURL;
		const resource = opts?.resource ?? baseURL;
		// A JWT plugin that serves its own keys lets this process verify without
		// requesting its own `/jwks`, which fails on runtimes that block
		// requests to their own hostname.
		const jwtPlugin = authContext.getPlugin("jwt");
		const localJwks = opts?.jwksUrl
			? undefined
			: getLocalJwksSource(
					authContext as Parameters<typeof getLocalJwksSource>[0],
					req,
				);
		// The JWT plugin disables its `/jwks` endpoint when keys are published at
		// `jwks.remoteUrl`.
		const jwksUrl =
			opts?.jwksUrl ?? jwtPlugin?.options?.jwks?.remoteUrl ?? `${baseURL}/jwks`;
		const oauthProviderPlugin =
			authContext.getPlugin("oauth-provider") ??
			auth.options.plugins?.find((plugin) => plugin.id === "oauth-provider");
		const dpopRequired =
			opts?.dpop?.required ??
			isConfiguredResourceDpopRequired(oauthProviderPlugin, resource);
		return createProtectedRequestHandler(
			{
				...localJwks,
				issuer,
				audience: resource,
				// Every access token the provider issues names its client in `azp`.
				// Session JWTs signed with the same keys do not.
				jwtVerifyOptions: { requiredClaims: ["azp"] },
				requiredScopes: opts?.requiredScopes,
				challengeScopes: opts?.challengeScopes,
				isScopeSatisfied: opts?.isScopeSatisfied,
				jwksUrl,
				dpop: {
					proofMaxAgeSeconds: opts?.dpop?.proofMaxAgeSeconds,
					signingAlgorithms: opts?.dpop?.signingAlgorithms,
					// Default to the auth instance's shared store so proof replay is
					// rejected across instances, not just within one process.
					replayStore:
						opts?.dpop?.replayStore ?? createDpopReplayStore(authContext),
					required: dpopRequired,
				},
			},
			handler,
		)(req);
	};
};
