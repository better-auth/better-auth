import type { GenericEndpointContext } from "@better-auth/core";
import {
	defineRequestState,
	getCurrentAdapter,
	hasRequestState,
} from "@better-auth/core/context";
import { isBrowserFetchRequest } from "@better-auth/core/utils/fetch-metadata";
import { INSECURE_REDIRECT_URI_MESSAGE } from "@better-auth/core/utils/redirect-uri";
import { appendQueryParams } from "@better-auth/core/utils/url";
import { createHash } from "@better-auth/utils/hash";
import { deleteSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { getJwks } from "better-auth/oauth2";
import type { JWSAlgorithms } from "better-auth/plugins";
import { resolveSigningKey, signJWT } from "better-auth/plugins";
import type { Session } from "better-auth/types";
import { APIError } from "better-call";
import type { JWTPayload } from "jose";
import { compactVerify, createLocalJWKSet, decodeJwt } from "jose";
import type { OAuthRedirectResult } from "./authorize";
import { handleRedirect, signQueryParams } from "./authorize";
import { getAcceptedIssuers, getIssuer } from "./issuer";
import type { OAuthOptions, SchemaClient, Scope } from "./types";
import {
	decryptStoredClientSecret,
	getClient,
	getJwksSource,
	getJwtPlugin,
	isRedirectUriTransportAllowed,
	resolveSubjectIdentifier,
} from "./utils";
import { getDeliveryTargetRejection } from "./utils/delivery-target";

const BACKCHANNEL_LOGOUT_EVENT_URI =
	"http://schemas.openid.net/event/backchannel-logout";

const LOGOUT_TOKEN_JWT_TYP = "logout+jwt";

// Spec §4 recommends at most two minutes into the future to limit replay.
const LOGOUT_TOKEN_LIFETIME_SECONDS = 120;

// Short per-RP ceiling so a slow RP cannot extend a user-facing logout.
// Spec §2.5: "the OP SHOULD NOT retransmit", so a single attempt within the
// window is enough.
const BACKCHANNEL_DISPATCH_TIMEOUT_MS = 5_000;

// OIDC Front-Channel Logout 1.0 gives no normative timeout for the iframe
// fan-out; 3 seconds keeps a hung RP iframe from stalling the user-facing
// redirect while still letting typical logout endpoints complete.
const FRONTCHANNEL_LOGOUT_TIMEOUT_MS = 3_000;

interface TokenRow {
	id: string;
	clientId: string;
	scopes: string[];
	revoked?: Date | null;
}

/**
 * A client with a registered `backchannel_logout_uri` whose session is being
 * terminated. Carries everything the async delivery phase needs so the caller
 * can fire it into the background without a second DB read.
 */
interface BackchannelLogoutTarget {
	client: SchemaClient<Scope[]>;
	sub: string;
}

/**
 * Work captured before a session is deleted, for every client that holds
 * tokens on it. After the deletion commits, the token ids are revoked, one
 * Logout Token is POSTed per back-channel target, and the front-channel URIs
 * are handed to the logout page rendered for this request. `sessionId` is
 * always present because every session-end path that reaches here carries the
 * id of the session being terminated.
 */
export interface SessionLogoutPlan {
	accessTokenIds: string[];
	refreshTokenIds: string[];
	sessionId: string;
	/** The `iss` of each Logout Token. */
	issuer: string;
	backchannelTargets: BackchannelLogoutTarget[];
	/**
	 * Each client's `frontchannel_logout_uri` with `iss` and `sid` appended,
	 * ready to load in an iframe.
	 */
	frontchannelLogoutUris: string[];
}

/**
 * Signs a Back-Channel Logout Token per OIDC Back-Channel Logout 1.0 §2.4.
 *
 * The token reuses the ID Token signing key so any RP that validates ID Tokens
 * from this OP can validate Logout Tokens without extra configuration. The
 * caller resolves that key once and passes it in so a fan-out to many RPs does
 * not re-read it per target.
 *
 * §2.4 mandates `iss`, `aud`, `iat`, `exp`, `jti`, `events`, and at least one
 * of `sub` / `sid` (we send both). A `nonce` claim MUST NOT be present, and
 * `alg: none` is forbidden (§2.6).
 */
async function signLogoutToken(
	ctx: GenericEndpointContext,
	options: Parameters<typeof signJWT>[1]["options"],
	resolvedKey: Awaited<ReturnType<typeof resolveSigningKey>>,
	signingAlgorithm: JWSAlgorithms | undefined,
	claims: {
		iss: string;
		aud: string;
		sub: string;
		sid: string;
		iat: number;
		exp: number;
		jti: string;
	},
): Promise<string> {
	return signJWT(ctx, {
		options,
		payload: {
			...claims,
			events: {
				[BACKCHANNEL_LOGOUT_EVENT_URI]: {},
			},
		},
		header: { typ: LOGOUT_TOKEN_JWT_TYP },
		// A client's registered algorithm selects its own key.
		resolvedKey: signingAlgorithm ? undefined : (resolvedKey ?? undefined),
		signingAlgorithm,
	});
}

/**
 * Build the immutable work plan before a session is deleted. This phase only
 * reads database state because a later delete hook may still veto the mutation.
 * Token identifiers must be captured here because their `sessionId` foreign key
 * is cleared when the session row disappears.
 *
 * Introspection, `/userinfo`, and the refresh grant also check the session at
 * use, but only while a token still names it: a database that enforces the
 * foreign key clears `sessionId` when the session row is deleted, and a JWT
 * access token keeps its `sid` claim. Opaque access tokens and refresh tokens
 * therefore still depend on this cleanup. Access tokens bound to the session
 * are revoked as OP hardening. Refresh tokens follow OIDC Back-Channel Logout
 * 1.0 §2.7: those without `offline_access` are revoked; `offline_access`
 * refresh tokens survive so long-lived API access can outlive the browser
 * session.
 *
 * Token revocation runs regardless of the JWT plugin (refresh-token revocation
 * has no dependency on signing). Only Logout Token delivery needs the JWT
 * plugin, so a plan may contain token identifiers with no delivery targets.
 * Front-channel URIs sign nothing and are planned in either mode.
 *
 * Returns `null` when there is nothing to do, so the caller can skip the
 * background handoff entirely.
 */
async function prepareSessionLogoutPlan(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	input: { sessionId: string; userId: string },
): Promise<SessionLogoutPlan | null> {
	const { sessionId, userId } = input;
	if (!userId) return null;

	const logger = ctx.context.logger;
	try {
		const adapter = await getCurrentAdapter(ctx.context.adapter);
		const where = [{ field: "sessionId", value: sessionId }];

		const [accessTokens, refreshTokens] = await Promise.all([
			adapter.findMany<TokenRow>({
				model: "oauthAccessToken",
				where,
			}),
			adapter.findMany<TokenRow>({
				model: "oauthRefreshToken",
				where,
			}),
		]);

		const affectedClientIds = new Set<string>();
		for (const t of accessTokens) affectedClientIds.add(t.clientId);
		for (const t of refreshTokens) affectedClientIds.add(t.clientId);
		if (affectedClientIds.size === 0) return null;

		const clients = await adapter.findMany<SchemaClient<Scope[]>>({
			model: "oauthClient",
			where: [
				{
					field: "clientId",
					operator: "in",
					value: Array.from(affectedClientIds),
				},
			],
		});

		// Access tokens are always revoked (OP hardening). Refresh tokens follow
		// §2.7: revoke unless `offline_access` was granted. The non-offline_access
		// branch is reachable via refresh-token scope narrowing, so it must stay.
		const accessToRevokeIds = accessTokens
			.filter((t) => !t.revoked)
			.map((t) => t.id);
		const refreshToRevokeIds = refreshTokens
			.filter((t) => !t.revoked && !t.scopes?.includes("offline_access"))
			.map((t) => t.id);

		// Logout Tokens are signed through the JWT plugin's JWKS, so skip the
		// delivery plan when it is disabled. Registration already rejects
		// `backchannel_logout_uri` in that mode; this also guards stale clients.
		const eligibleClients = opts.disableJwtPlugin
			? []
			: clients.filter((c) => Boolean(c.backchannelLogoutUri) && !c.disabled);

		const backchannelTargets = (
			await Promise.all(
				eligibleClients.map(async (client) => {
					try {
						return {
							client,
							sub: await resolveSubjectIdentifier(userId, client, opts),
						} satisfies BackchannelLogoutTarget;
					} catch (error) {
						logger.warn(
							`back-channel logout: unable to resolve subject for client ${client.clientId}`,
							error,
						);
						return null;
					}
				}),
			)
		).filter((target): target is BackchannelLogoutTarget => target !== null);

		// Front-Channel Logout 1.0 §2: `iss` and `sid` are optional unless the
		// client registered `frontchannel_logout_session_required`, but if either
		// is sent both must be. Sending them to every client lets each RP match
		// the request to its session, the same way every Logout Token carries
		// `sid`. They overwrite any registered `iss` or `sid` so the RP never
		// reads a stale value first.
		const issuer = getIssuer(ctx, opts);
		const frontchannelLogoutUris = clients.flatMap((client) => {
			if (!client.frontchannelLogoutUri || client.disabled) return [];
			// A stored URI that bypassed registration validation must not cost
			// every other client its revocation and back-channel delivery.
			try {
				const uri = new URL(client.frontchannelLogoutUri);
				uri.searchParams.set("iss", issuer);
				uri.searchParams.set("sid", sessionId);
				return [uri.toString()];
			} catch (error) {
				logger.warn(
					`front-channel logout: invalid frontchannel_logout_uri for client ${client.clientId}`,
					error,
				);
				return [];
			}
		});

		return {
			accessTokenIds: accessToRevokeIds,
			refreshTokenIds: refreshToRevokeIds,
			sessionId,
			issuer,
			backchannelTargets,
			frontchannelLogoutUris,
		};
	} catch (error) {
		logger.error("logout planning failed", error);
		return null;
	}
}

/**
 * Apply a prepared logout plan after the session deletion succeeds. Core runs
 * `session.delete.after` after the row is consumed and, for transactional
 * callers, only after the transaction commits.
 *
 * `isConfiguredOrigin` reports whether the operator vouches for an origin, as
 * `deliverBackchannelLogoutTokens` describes.
 */
async function applySessionLogoutPlan(
	ctx: GenericEndpointContext,
	plan: SessionLogoutPlan,
	isConfiguredOrigin: (url: string) => boolean,
): Promise<void> {
	const revokedAt = new Date();
	const adapter = await getCurrentAdapter(ctx.context.adapter);
	const revocations = await Promise.allSettled([
		plan.accessTokenIds.length > 0
			? adapter.updateMany({
					model: "oauthAccessToken",
					where: [{ field: "id", operator: "in", value: plan.accessTokenIds }],
					update: { revoked: revokedAt },
				})
			: Promise.resolve(),
		plan.refreshTokenIds.length > 0
			? adapter.updateMany({
					model: "oauthRefreshToken",
					where: [{ field: "id", operator: "in", value: plan.refreshTokenIds }],
					update: { revoked: revokedAt },
				})
			: Promise.resolve(),
	]);
	// The refresh grant and introspection check the session at use, but
	// operators still need a signal when this revocation fails.
	for (const result of revocations) {
		if (result.status === "rejected") {
			ctx.context.logger.error(
				"back-channel logout: token revocation update failed",
				result.reason,
			);
		}
	}

	if (plan.backchannelTargets.length > 0) {
		await deliverBackchannelLogoutTokens(ctx, plan, isConfiguredOrigin);
	}
}

/**
 * Asynchronous phase: sign one Logout Token per target client and POST it to
 * the registered `backchannel_logout_uri`. The caller hands this to
 * `runInBackgroundOrAwait`, so when a background handler is configured (Vercel
 * `waitUntil`, Cloudflare `ctx.waitUntil`) it runs after the response; without
 * one it completes inline so delivery is not lost on request teardown.
 *
 * Spec §2.5: "the OP SHOULD NOT retransmit", so each RP gets a single attempt
 * within `BACKCHANNEL_DISPATCH_TIMEOUT_MS`. Every per-client failure (rejected
 * delivery target, fetch error, non-2xx response, signing error, subject
 * resolution error) is logged; none of them can reject the outer promise.
 *
 * Targets run in parallel without a concurrency limit. The fan-out is bounded
 * by the clients holding a token bound to this one session, and each target
 * adds at most one DNS lookup per logout. `dns.lookup` cannot be cancelled, so
 * the deadline stops the wait and not the lookup, but `fetch` resolves the same
 * name the same way, so the check does not add a kind of work the delivery
 * did not already do. A name that fails to resolve skips the POST, so it costs
 * one lookup. A target whose origin the operator configured in
 * `trustedOrigins` skips the lookup.
 *
 * `isConfiguredOrigin` must decide from the list resolved at initialization,
 * never from the sign-out request. A `trustedOrigins` callback and the base URL
 * can resolve from request input such as the Host header, and that request
 * comes from the party the check defends against.
 */
async function deliverBackchannelLogoutTokens(
	ctx: GenericEndpointContext,
	plan: SessionLogoutPlan,
	isConfiguredOrigin: (url: string) => boolean,
): Promise<void> {
	const logger = ctx.context.logger;
	const jwtPluginOptions = getJwtPlugin(ctx.context)?.options;
	const iat = Math.floor(Date.now() / 1000);
	const exp = iat + LOGOUT_TOKEN_LIFETIME_SECONDS;
	// Resolve the signing key once and reuse it for every RP target. A custom
	// remote signer (`jwt.sign`) owns its own key material, so skip resolution.
	const resolvedKey = jwtPluginOptions?.jwt?.sign
		? null
		: await resolveSigningKey(ctx, jwtPluginOptions);

	await Promise.allSettled(
		plan.backchannelTargets.map(async ({ client, sub }) => {
			try {
				// One deadline covers the target check and the POST, so a slow name
				// server cannot extend the per-RP ceiling.
				const signal = AbortSignal.timeout(BACKCHANNEL_DISPATCH_TIMEOUT_MS);
				// An origin the operator vouches for may resolve to a private address,
				// as a split-horizon name does. Unlike SSO discovery, the host as
				// written is still classified.
				const rejection = await getDeliveryTargetRejection(
					client.backchannelLogoutUri!,
					signal,
					{
						skipResolution: isConfiguredOrigin(client.backchannelLogoutUri!),
					},
				);
				if (rejection) {
					logger.warn(
						`back-channel logout to client ${client.clientId} skipped: backchannel_logout_uri ${rejection}`,
					);
					return;
				}
				const jti = generateRandomString(32, "a-z", "A-Z", "0-9");
				const token = await signLogoutToken(
					ctx,
					jwtPluginOptions,
					resolvedKey,
					client.idTokenSignedResponseAlg === "HS256"
						? undefined
						: (client.idTokenSignedResponseAlg ?? undefined),
					{
						iss: plan.issuer,
						aud: client.clientId,
						sub,
						sid: plan.sessionId,
						iat,
						exp,
						jti,
					},
				);
				const response = await fetch(client.backchannelLogoutUri!, {
					method: "POST",
					headers: {
						"Content-Type": "application/x-www-form-urlencoded",
						Accept: "application/json",
					},
					body: new URLSearchParams({ logout_token: token }),
					signal,
					// Not "error": Workers rejects it. The status check refuses 3xx and opaque redirects.
					redirect: "manual",
				});
				// Spec §2.8: RP MUST return 200; many frameworks normalize empty 200
				// bodies to 204, which is commonly accepted.
				if (response.status !== 200 && response.status !== 204) {
					logger.warn(
						`back-channel logout to client ${client.clientId} returned ${response.status}`,
					);
				}
			} catch (error) {
				logger.warn(
					`back-channel logout to client ${client.clientId} failed`,
					error,
				);
			}
		}),
	);
}

export { applySessionLogoutPlan, prepareSessionLogoutPlan };

/**
 * Front-channel logout URIs collected from sessions deleted during the current
 * request. `session.delete.after` records them only once the deletion has
 * committed, so a vetoed or rolled-back delete never reaches the logout page.
 */
const frontchannelLogoutUrisState = defineRequestState<string[]>(() => []);

/**
 * Records a committed plan's front-channel URIs for the logout page of the
 * current request. Deletions outside a request (no browser to render iframes)
 * have nowhere to deliver them, so they are dropped.
 */
export async function recordFrontchannelLogoutUris(
	uris: string[],
): Promise<void> {
	if (uris.length === 0 || !(await hasRequestState())) return;
	const recorded = await frontchannelLogoutUrisState.get();
	await frontchannelLogoutUrisState.set([...recorded, ...uris]);
}

/**
 * Returns and clears the front-channel URIs recorded during this request.
 */
async function takeFrontchannelLogoutUris(): Promise<string[]> {
	const recorded = await frontchannelLogoutUrisState.get();
	await frontchannelLogoutUrisState.set([]);
	return recorded;
}

const LOGOUT_CONFIRMATION_TTL_SECONDS = 5 * 60;
const LOGOUT_CONFIRMATION_COOKIE_SUFFIX = ".oauth_logout_confirmation";

type RPInitiatedLogoutRequest = {
	id_token_hint?: string;
	client_id?: string;
	post_logout_redirect_uri?: string;
	state?: string;
};

type CurrentBrowserSession = {
	session: Session;
};

type LogoutConfirmationState = {
	sessionId?: string;
	clientId?: string;
	postLogoutRedirectUri?: string;
	state?: string;
	redirectInvalid?: boolean;
	expiresAt: number;
};

type LogoutConfirmationContext = Omit<
	LogoutConfirmationState,
	"sessionId" | "expiresAt"
>;

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (character) => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			case "'":
				return "&#39;";
			default:
				return character;
		}
	});
}

function isBrowserNavigation(ctx: GenericEndpointContext): boolean {
	const headers = ctx.request?.headers ?? ctx.headers;
	if (!headers || isBrowserFetchRequest(headers)) return false;
	const accept = headers.get("accept") ?? "";
	return (
		headers.get("sec-fetch-mode") === "navigate" ||
		accept.includes("text/html") ||
		accept.includes("application/xhtml+xml")
	);
}

const LOGOUT_PAGE_CSP =
	"default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
// Browsers apply form-action to every redirect that follows the confirmation
// POST, so it would block the post-logout redirect to the client and any
// redirect the client makes after it.
const LOGOUT_CONFIRMATION_PAGE_CSP =
	"default-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function logoutPage(
	title: string,
	body: string,
	status = 200,
	page: { head?: string; contentSecurityPolicy?: string } = {},
): Response {
	return new Response(
		`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${page.head ?? ""}</head><body>${body}</body></html>`,
		{
			status,
			headers: {
				"cache-control": "no-store",
				"content-security-policy":
					page.contentSecurityPolicy ?? LOGOUT_PAGE_CSP,
				"content-type": "text/html; charset=utf-8",
				pragma: "no-cache",
				// The end-session URL can carry an id_token_hint; never pass it to
				// relying parties or other origins through Referer.
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			},
		},
	);
}

function logoutConfirmationPath(ctx: GenericEndpointContext): string {
	return `${ctx.context.baseURL.replace(/\/$/, "")}/oauth2/end-session/confirm`;
}

function logoutConfirmationCookiePath(ctx: GenericEndpointContext): string {
	try {
		const url = new URL(logoutConfirmationPath(ctx));
		return url.pathname;
	} catch {
		return "/oauth2/end-session/confirm";
	}
}

async function logoutConfirmationPage(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId?: string,
): Promise<OAuthRedirectResult | Response> {
	if (opts.logoutPage) {
		// The page only needs to know who asked. The redirect target and `state`
		// stay in the confirmation cookie.
		const query = await signQueryParams(
			ctx,
			new URLSearchParams(clientId ? { client_id: clientId } : {}),
			LOGOUT_CONFIRMATION_TTL_SECONDS,
		);
		return handleRedirect(
			ctx,
			appendQueryParams(opts.logoutPage, new URLSearchParams(query)),
		);
	}
	const action = logoutConfirmationPath(ctx);
	return logoutPage(
		"Confirm logout",
		`<main><h1>Confirm logout</h1><p>Do you want to log out of this account?</p><form method="post" data-oidc-logout-confirmation action="${escapeHtml(action)}"><button type="submit" name="action" value="confirm">Confirm logout</button></form></main>`,
		200,
		{
			contentSecurityPolicy: LOGOUT_CONFIRMATION_PAGE_CSP,
		},
	);
}

function logoutSuccessPage(note?: string): Response {
	const message = note ? `Logged out. ${escapeHtml(note)}` : "Logged out.";
	return logoutPage(
		"Logged out",
		`<main><p data-oidc-logout-state="logged-out">${message}</p></main>`,
	);
}

// Static so the page can allow it by hash; per-request values travel in data
// attributes. Redirects once every iframe has loaded, or after the timeout so a
// hung RP cannot stall the user.
const FRONTCHANNEL_LOGOUT_SCRIPT = `(function () {
	var status = document.querySelector("[data-oidc-logout-state]");
	var redirectUri = status.getAttribute("data-post-logout-redirect-uri");
	var frames = document.querySelectorAll("iframe");
	var pending = frames.length;
	var finished = false;
	function finish() {
		if (finished) return;
		finished = true;
		if (redirectUri) {
			window.location.replace(redirectUri);
			return;
		}
		status.setAttribute("data-oidc-logout-state", "logged-out");
		status.textContent = status.getAttribute("data-logged-out-message");
	}
	function settle() {
		pending -= 1;
		if (pending <= 0) finish();
	}
	for (var i = 0; i < frames.length; i++) {
		frames[i].addEventListener("load", settle);
		frames[i].addEventListener("error", settle);
	}
	setTimeout(finish, ${FRONTCHANNEL_LOGOUT_TIMEOUT_MS});
})();`;

let frontchannelLogoutScriptHash: Promise<string> | undefined;

/**
 * OIDC Front-Channel Logout 1.0 §3 logout page: one hidden iframe per relying
 * party, then a redirect to the verified `post_logout_redirect_uri` or a
 * logged-out message. The OP session has already ended when this renders.
 * Without JavaScript the iframes still load, and a meta refresh performs the
 * redirect.
 */
async function frontchannelLogoutPage(
	uris: string[],
	redirect: { uri?: string; note?: string },
): Promise<Response> {
	frontchannelLogoutScriptHash ??= createHash("SHA-256", "base64").digest(
		FRONTCHANNEL_LOGOUT_SCRIPT,
	);
	const scriptHash = await frontchannelLogoutScriptHash;
	const frameOrigins = [...new Set(uris.map((uri) => new URL(uri).origin))];
	const loggedOutMessage = redirect.note
		? `Logged out. ${redirect.note}`
		: "Logged out.";
	const iframes = uris
		.map((uri) => `<iframe hidden src="${escapeHtml(uri)}"></iframe>`)
		.join("");
	const redirectAttribute = redirect.uri
		? ` data-post-logout-redirect-uri="${escapeHtml(redirect.uri)}"`
		: "";
	const noscript = redirect.uri
		? `<noscript><a href="${escapeHtml(redirect.uri)}">Continue</a></noscript>`
		: `<noscript><p>${escapeHtml(loggedOutMessage)}</p></noscript>`;
	return logoutPage(
		"Signing out",
		`<main><p data-oidc-logout-state="pending" data-logged-out-message="${escapeHtml(loggedOutMessage)}"${redirectAttribute}>Signing out of connected applications&hellip;</p>${noscript}</main>${iframes}<script>${FRONTCHANNEL_LOGOUT_SCRIPT}</script>`,
		200,
		{
			head: redirect.uri
				? `<noscript><meta http-equiv="refresh" content="${Math.ceil(FRONTCHANNEL_LOGOUT_TIMEOUT_MS / 1000)};url=${escapeHtml(redirect.uri)}"></noscript>`
				: undefined,
			contentSecurityPolicy: `${LOGOUT_PAGE_CSP}; frame-src ${frameOrigins.join(" ")}; script-src 'sha256-${scriptHash}'`,
		},
	);
}

function logoutErrorPage(description: string, status: number): Response {
	return logoutPage(
		"Logout error",
		`<main><h1>Logout error</h1><p data-oidc-logout-state="error">${escapeHtml(description)}</p></main>`,
		status,
	);
}

function logoutProtocolError(
	ctx: GenericEndpointContext,
	status: "BAD_REQUEST" | "UNAUTHORIZED" | "INTERNAL_SERVER_ERROR",
	error: string,
	description: string,
): Response {
	if (isBrowserNavigation(ctx)) {
		const statusCode =
			status === "BAD_REQUEST" ? 400 : status === "UNAUTHORIZED" ? 401 : 500;
		return logoutErrorPage(description, statusCode);
	}
	throw new APIError(status, {
		error,
		error_description: description,
	});
}

function logoutConfirmationCookieName(ctx: GenericEndpointContext): string {
	return `${ctx.context.authCookies.sessionToken.name}${LOGOUT_CONFIRMATION_COOKIE_SUFFIX}`;
}

function logoutConfirmationCookieOptions(
	ctx: GenericEndpointContext,
	maxAge: number,
) {
	return {
		...ctx.context.authCookies.sessionToken.attributes,
		httpOnly: true,
		maxAge,
		path: logoutConfirmationCookiePath(ctx),
		sameSite: "lax" as const,
	};
}

async function setLogoutConfirmationState(
	ctx: GenericEndpointContext,
	sessionId?: string,
	confirmation: LogoutConfirmationContext = {},
): Promise<void> {
	const state: LogoutConfirmationState = {
		...(sessionId ? { sessionId } : {}),
		...confirmation,
		expiresAt: Date.now() + LOGOUT_CONFIRMATION_TTL_SECONDS * 1000,
	};
	await ctx.setSignedCookie(
		logoutConfirmationCookieName(ctx),
		JSON.stringify(state),
		ctx.context.secret,
		logoutConfirmationCookieOptions(ctx, LOGOUT_CONFIRMATION_TTL_SECONDS),
	);
}

async function getLogoutConfirmationState(
	ctx: GenericEndpointContext,
): Promise<LogoutConfirmationState | null> {
	const value = await ctx.getSignedCookie(
		logoutConfirmationCookieName(ctx),
		ctx.context.secret,
	);
	if (typeof value !== "string") return null;

	try {
		const parsed: unknown = JSON.parse(value);
		if (typeof parsed !== "object" || parsed === null) return null;
		const record = parsed as Record<string, unknown>;
		if (
			(record.sessionId !== undefined &&
				(typeof record.sessionId !== "string" ||
					record.sessionId.length === 0)) ||
			(record.clientId !== undefined &&
				(typeof record.clientId !== "string" ||
					record.clientId.length === 0)) ||
			(record.postLogoutRedirectUri !== undefined &&
				(typeof record.postLogoutRedirectUri !== "string" ||
					record.postLogoutRedirectUri.length === 0)) ||
			(record.state !== undefined && typeof record.state !== "string") ||
			(record.redirectInvalid !== undefined &&
				typeof record.redirectInvalid !== "boolean") ||
			(record.postLogoutRedirectUri !== undefined &&
				record.clientId === undefined) ||
			typeof record.expiresAt !== "number" ||
			!Number.isFinite(record.expiresAt)
		) {
			return null;
		}
		return {
			...(typeof record.sessionId === "string"
				? { sessionId: record.sessionId }
				: {}),
			...(typeof record.clientId === "string"
				? { clientId: record.clientId }
				: {}),
			...(typeof record.postLogoutRedirectUri === "string"
				? { postLogoutRedirectUri: record.postLogoutRedirectUri }
				: {}),
			...(typeof record.state === "string" ? { state: record.state } : {}),
			...(typeof record.redirectInvalid === "boolean"
				? { redirectInvalid: record.redirectInvalid }
				: {}),
			expiresAt: record.expiresAt,
		};
	} catch {
		return null;
	}
}

function clearLogoutConfirmationState(ctx: GenericEndpointContext): void {
	ctx.setCookie(
		logoutConfirmationCookieName(ctx),
		"",
		logoutConfirmationCookieOptions(ctx, 0),
	);
}

async function getCurrentBrowserSession(
	ctx: GenericEndpointContext,
): Promise<CurrentBrowserSession | null> {
	const token = await ctx.getSignedCookie(
		ctx.context.authCookies.sessionToken.name,
		ctx.context.secret,
	);
	if (typeof token !== "string" || token.length === 0) return null;

	try {
		const result = await ctx.context.internalAdapter.findSession(token);
		return result ? { session: result.session } : null;
	} catch (error) {
		ctx.context.logger.error(
			"Failed to read the current logout session",
			error,
		);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "Unable to read the current session",
		});
	}
}

async function findHintedSession(
	ctx: GenericEndpointContext,
	sessionId: string,
): Promise<Session | null> {
	try {
		return await ctx.context.adapter.findOne<Session>({
			model: "session",
			where: [{ field: "id", value: sessionId }],
		});
	} catch (error) {
		ctx.context.logger.error("Failed to read the hinted logout session", error);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "Unable to read the hinted session",
		});
	}
}

async function deleteLogoutSession(
	ctx: GenericEndpointContext,
	session: Session,
): Promise<void> {
	if (typeof session.token !== "string" || session.token.length === 0) {
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "Unable to complete logout",
		});
	}
	try {
		await ctx.context.internalAdapter.deleteSession(session.token);
	} catch (error) {
		ctx.context.logger.error("Failed to delete the logout session", error);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "Unable to complete logout",
		});
	}
}

async function getLogoutClient(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string,
): Promise<SchemaClient<Scope[]> | null> {
	try {
		return await getClient(ctx, opts, clientId);
	} catch (error) {
		ctx.context.logger.error("Failed to resolve the logout client", error);
		throw new APIError("INTERNAL_SERVER_ERROR", {
			error: "server_error",
			error_description: "Unable to resolve the logout client",
		});
	}
}

function normalizeLogoutAudiences(value: unknown): string[] {
	const values = Array.isArray(value) ? value : [value];
	return values.filter(
		(candidate): candidate is string => typeof candidate === "string",
	);
}

function getHintClientId(payload: JWTPayload): string | null {
	if (typeof payload.aud === "string" && payload.aud.length > 0) {
		return payload.aud;
	}
	if (typeof payload.azp === "string" && payload.azp.length > 0) {
		return payload.azp;
	}
	const audiences = normalizeLogoutAudiences(payload.aud);
	return audiences.length === 1 ? audiences[0]! : null;
}

async function resolveHintClient(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	hint: string,
	clientId?: string,
): Promise<SchemaClient<Scope[]> | null> {
	if (clientId) return getLogoutClient(ctx, opts, clientId);

	let decoded: JWTPayload;
	try {
		decoded = decodeJwt(hint);
	} catch {
		return null;
	}
	// The hint is unverified at this point. Resolve at most one client before
	// signature verification so an attacker cannot amplify database lookups
	// with a large audience array. Multi-audience ID Tokens identify the
	// authorized party through azp.
	const candidate = getHintClientId(decoded);
	return candidate ? getLogoutClient(ctx, opts, candidate) : null;
}

async function verifyLogoutHint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	hint: string,
	client: SchemaClient<Scope[]>,
): Promise<JWTPayload | null> {
	try {
		let payload: JWTPayload;
		if (opts.disableJwtPlugin) {
			if (!client.clientSecret) return null;
			const secret = await decryptStoredClientSecret(
				ctx,
				opts.storeClientSecret,
				client.clientSecret,
			);
			const { payload: verifiedPayload } = await compactVerify(
				hint,
				new TextEncoder().encode(secret),
			);
			payload = JSON.parse(
				new TextDecoder().decode(verifiedPayload),
			) as JWTPayload;
		} else {
			const jwks = await getJwks(hint, getJwksSource(ctx));
			const { payload: verifiedPayload } = await compactVerify(
				hint,
				createLocalJWKSet(jwks),
			);
			payload = JSON.parse(
				new TextDecoder().decode(verifiedPayload),
			) as JWTPayload;
		}

		if (
			typeof payload.iss !== "string" ||
			!getAcceptedIssuers(ctx.context, opts).includes(payload.iss)
		) {
			return null;
		}
		if (!normalizeLogoutAudiences(payload.aud).includes(client.clientId)) {
			return null;
		}
		if (
			typeof payload.sid !== "string" ||
			payload.sid.length === 0 ||
			typeof payload.sub !== "string" ||
			payload.sub.length === 0
		) {
			return null;
		}
		return payload;
	} catch {
		return null;
	}
}

function getRegisteredLogoutRedirect(
	client: SchemaClient<Scope[]>,
	requestedURI?: string,
	state?: string,
): { uri?: string; invalid: boolean } {
	if (!requestedURI) return { invalid: false };
	if (!client.postLogoutRedirectUris?.includes(requestedURI)) {
		return { invalid: true };
	}
	if (!state) return { uri: requestedURI, invalid: false };
	try {
		const redirectURI = new URL(requestedURI);
		redirectURI.searchParams.set("state", state);
		return { uri: redirectURI.toString(), invalid: false };
	} catch {
		return { invalid: true };
	}
}

function getLogoutConfirmationContext(
	client: SchemaClient<Scope[]>,
	request: RPInitiatedLogoutRequest,
): LogoutConfirmationContext {
	if (!request.post_logout_redirect_uri) return {};
	const redirect = getRegisteredLogoutRedirect(
		client,
		request.post_logout_redirect_uri,
		request.state,
	);
	if (redirect.invalid) return { redirectInvalid: true };
	return {
		clientId: client.clientId,
		postLogoutRedirectUri: request.post_logout_redirect_uri,
		...(request.state !== undefined ? { state: request.state } : {}),
	};
}

async function getConfirmedLogoutRedirect(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	state: LogoutConfirmationState,
): Promise<{ uri?: string; invalid: boolean }> {
	if (state.redirectInvalid) return { invalid: true };
	if (!state.clientId || !state.postLogoutRedirectUri) {
		return { invalid: false };
	}
	// The policy may have changed since the confirmation state was issued.
	if (!isRedirectUriTransportAllowed(opts, state.postLogoutRedirectUri)) {
		return { invalid: true };
	}
	const client = await getLogoutClient(ctx, opts, state.clientId);
	if (!client || client.disabled || !client.enableEndSession) {
		return { invalid: true };
	}
	return getRegisteredLogoutRedirect(
		client,
		state.postLogoutRedirectUri,
		state.state,
	);
}

async function confirmationRequired(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	currentSession: CurrentBrowserSession | null,
	confirmation: LogoutConfirmationContext = {},
	clientId?: string,
): Promise<OAuthRedirectResult | Response> {
	if (!currentSession) {
		if (isBrowserNavigation(ctx)) {
			await setLogoutConfirmationState(ctx, undefined, confirmation);
			return logoutConfirmationPage(ctx, opts, clientId);
		}
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_request",
			"No active session is available for logout",
		);
	}
	if (!isBrowserNavigation(ctx)) {
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_request",
			"User confirmation is required to complete logout",
		);
	}
	await setLogoutConfirmationState(
		ctx,
		currentSession.session.id,
		confirmation,
	);
	return logoutConfirmationPage(ctx, opts, clientId);
}

const UNREGISTERED_REDIRECT_NOTE =
	"The requested post-logout redirect was not registered.";

/**
 * Response once the session has ended. A browser navigation renders the
 * front-channel logout page when relying parties must be notified; otherwise
 * the caller gets the verified redirect, the success page, or an empty result.
 */
async function loggedOutResponse(
	ctx: GenericEndpointContext,
	redirect: { uri?: string; invalid: boolean },
): Promise<OAuthRedirectResult | Response | null> {
	const note = redirect.invalid ? UNREGISTERED_REDIRECT_NOTE : undefined;
	const frontchannelLogoutUris = await takeFrontchannelLogoutUris();
	if (frontchannelLogoutUris.length > 0 && isBrowserNavigation(ctx)) {
		return frontchannelLogoutPage(frontchannelLogoutUris, {
			uri: redirect.uri,
			note,
		});
	}
	if (redirect.uri) return handleRedirect(ctx, redirect.uri);
	return isBrowserNavigation(ctx) ? logoutSuccessPage(note) : null;
}

async function completeConfirmedLogout(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): Promise<OAuthRedirectResult | Response | null> {
	const state = await getLogoutConfirmationState(ctx);
	const currentSession = await getCurrentBrowserSession(ctx);
	if (!state || state.expiresAt <= Date.now()) {
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_request",
			"The logout confirmation is invalid or expired",
		);
	}
	const redirect = await getConfirmedLogoutRedirect(ctx, opts, state);
	if (!currentSession) {
		clearLogoutConfirmationState(ctx);
		if (redirect.uri) return handleRedirect(ctx, redirect.uri);
		return isBrowserNavigation(ctx)
			? logoutSuccessPage(
					redirect.invalid ? UNREGISTERED_REDIRECT_NOTE : undefined,
				)
			: logoutProtocolError(
					ctx,
					"BAD_REQUEST",
					"invalid_request",
					"No active session is available for logout",
				);
	}
	if (state.sessionId && state.sessionId !== currentSession.session.id) {
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_request",
			"The logout confirmation is invalid or expired",
		);
	}

	await deleteLogoutSession(ctx, currentSession.session);
	deleteSessionCookie(ctx);
	clearLogoutConfirmationState(ctx);
	return loggedOutResponse(ctx, redirect);
}

/**
 * RP-Initiated Logout (OIDC RP-Initiated Logout 1.0). The RP presents a signed
 * `id_token_hint`; after verification, the OP terminates the matching session
 * and optionally redirects to `post_logout_redirect_uri`. Requests without a
 * usable hint, and hints that do not identify the current browser session, use
 * a signed, short-lived OP confirmation state before terminating that session.
 *
 * Session termination goes through `internalAdapter.deleteSession`, which fires
 * `session.delete.after` so the hook drives revocation and back-channel
 * notifications to every RP with tokens on the session. When the browser
 * navigates here, RPs with a `frontchannel_logout_uri` are then notified
 * through hidden iframes before the redirect.
 *
 * @see https://openid.net/specs/openid-connect-rpinitiated-1_0.html
 */
export async function rpInitiatedLogoutEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const query = (ctx.query ?? {}) as RPInitiatedLogoutRequest;
	const body = (ctx.body ?? {}) as RPInitiatedLogoutRequest;
	const request: RPInitiatedLogoutRequest = { ...query, ...body };
	if (
		request.post_logout_redirect_uri &&
		!isRedirectUriTransportAllowed(opts, request.post_logout_redirect_uri)
	) {
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_request",
			INSECURE_REDIRECT_URI_MESSAGE,
		);
	}

	const currentSession = await getCurrentBrowserSession(ctx);
	const hasHint = request.id_token_hint !== undefined;

	if (!hasHint) {
		let confirmation: LogoutConfirmationContext = {};
		if (request.client_id) {
			const client = await getLogoutClient(ctx, opts, request.client_id);
			if (!client) {
				return logoutProtocolError(
					ctx,
					"BAD_REQUEST",
					"invalid_client",
					"The logout client does not exist",
				);
			}
			if (client.disabled) {
				return logoutProtocolError(
					ctx,
					"BAD_REQUEST",
					"invalid_client",
					"The logout client is disabled",
				);
			}
			if (!client.enableEndSession) {
				return logoutProtocolError(
					ctx,
					"UNAUTHORIZED",
					"invalid_client",
					"The client is not allowed to initiate logout",
				);
			}
			confirmation = getLogoutConfirmationContext(client, request);
		}
		return confirmationRequired(
			ctx,
			opts,
			currentSession,
			confirmation,
			request.client_id,
		);
	}

	const client = await resolveHintClient(
		ctx,
		opts,
		request.id_token_hint!,
		request.client_id,
	);
	if (!client) {
		if (currentSession && isBrowserNavigation(ctx)) {
			return confirmationRequired(ctx, opts, currentSession);
		}
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_client",
			"The logout client does not exist",
		);
	}
	if (client.disabled) {
		return logoutProtocolError(
			ctx,
			"BAD_REQUEST",
			"invalid_client",
			"The logout client is disabled",
		);
	}
	if (!client.enableEndSession) {
		return logoutProtocolError(
			ctx,
			"UNAUTHORIZED",
			"invalid_client",
			"The client is not allowed to initiate logout",
		);
	}

	const idTokenPayload = await verifyLogoutHint(
		ctx,
		opts,
		request.id_token_hint!,
		client,
	);
	if (!idTokenPayload) {
		if (currentSession && isBrowserNavigation(ctx)) {
			return confirmationRequired(
				ctx,
				opts,
				currentSession,
				request.client_id ? getLogoutConfirmationContext(client, request) : {},
				client.clientId,
			);
		}
		return logoutProtocolError(
			ctx,
			"UNAUTHORIZED",
			"invalid_token",
			"The id_token_hint is invalid",
		);
	}

	const sessionId = idTokenPayload.sid as string;
	const hintedSession = await findHintedSession(ctx, sessionId);
	const matchesCurrentSession = currentSession?.session.id === sessionId;
	if (currentSession && !matchesCurrentSession) {
		return confirmationRequired(
			ctx,
			opts,
			currentSession,
			getLogoutConfirmationContext(client, request),
			client.clientId,
		);
	}

	const redirect = getRegisteredLogoutRedirect(
		client,
		request.post_logout_redirect_uri,
		request.state,
	);
	const sessionToDelete =
		hintedSession ?? (matchesCurrentSession ? currentSession?.session : null);
	if (sessionToDelete) {
		// internalAdapter.deleteSession triggers the normal before/after session
		// hooks: revocation, back-channel dispatch, and the front-channel URIs
		// the logout page renders.
		await deleteLogoutSession(ctx, sessionToDelete);
	}
	if (matchesCurrentSession) deleteSessionCookie(ctx);
	clearLogoutConfirmationState(ctx);
	return loggedOutResponse(ctx, redirect);
}

/**
 * Completes the browser confirmation flow for RP-Initiated Logout. This route
 * is intentionally scoped to HTTP delivery so it does not become a generated
 * client action; the signed cookie is the only confirmation context it accepts.
 */
export async function rpInitiatedLogoutConfirmationEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	return completeConfirmedLogout(ctx, opts);
}
