import type {
	Awaitable,
	BetterAuthCookie,
	BetterAuthCookies,
	BetterAuthOptions,
	CookieCachePayload,
	GenericEndpointContext,
	SecretConfig,
} from "@better-auth/core";
import { env, isProduction } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import { base64Url } from "@better-auth/utils/base64";
import { createHMAC } from "@better-auth/utils/hmac";
import type { CookieOptions } from "better-call";
import type { JSONWebKeySet, JWTPayload } from "jose";
import { isSessionOutsideStore } from "../api/state/session-source";
import { buildSecretConfig, parseSecretsEnv } from "../context/secret-utils";
import { shouldBindAccountCookieToSessionUser } from "../context/store-capabilities";
import { getHmacKey } from "../crypto/hmac-key";
import {
	signJWT as signSecretJWT,
	symmetricDecodeJWT,
	symmetricEncodeJWT,
	verifyJWT as verifySecretJWT,
} from "../crypto/jwt";
import { getVerificationSecrets, verifyWithSecrets } from "../crypto/secrets";
import { parseUserOutput } from "../db/schema";
import type { Session, User } from "../types";
import { getDate } from "../utils/date";
import { isPromise } from "../utils/is-promise";
import { sec } from "../utils/time";
import {
	getHostFromSource,
	getProtocolFromSource,
	isDynamicBaseURLConfig,
	isRequestLike,
} from "../utils/url";
import { decodeCompactCookieCache, parseCookieCachePayload } from "./cache";
import {
	parseCookies,
	SECURE_COOKIE_PREFIX,
	splitSetCookieHeader,
} from "./cookie-utils";
import { verifySessionCookieJwtWithJwks } from "./jwt";
import {
	createAccountStore,
	createSessionStore,
	getAccountCookie,
	setAccountCookie,
} from "./session-store";

/**
 * Whether `Secure` and the `__Secure-` prefix have to be decided per request
 * instead of once when the instance is created.
 *
 * True for `advanced.useSecureCookies: "auto"` and for the function form.
 */
export function isPerRequestSecureCookies(options: BetterAuthOptions) {
	const configured = options.advanced?.useSecureCookies;
	return configured === "auto" || typeof configured === "function";
}

/**
 * The `Secure` decision taken when no request is being answered: the dynamic
 * config's own protocol, then `baseURL`'s scheme, then `isProduction`.
 */
function getStaticSecureCookies(options: BetterAuthOptions): boolean {
	const configured = options.advanced?.useSecureCookies;
	if (typeof configured === "boolean") return configured;
	const baseURLString =
		typeof options.baseURL === "string" ? options.baseURL : undefined;
	const dynamicProtocol =
		typeof options.baseURL === "object" && options.baseURL !== null
			? options.baseURL.protocol
			: undefined;
	if (dynamicProtocol === "https") return true;
	if (dynamicProtocol === "http") return false;
	if (baseURLString) return baseURLString.startsWith("https://");
	return isProduction;
}

/**
 * A hostname or IP the `Request` constructor accepts: a bracketed IPv6
 * address, a dotted-decimal IPv4 address whose octets are in range, or a DNS
 * name of ordinary labels.
 */
function isSaneHostname(hostname: string): boolean {
	if (!hostname || hostname.length > 253) return false;
	if (hostname.startsWith("[")) {
		return /^\[[0-9a-fA-F:.]+\]$/.test(hostname);
	}
	if (/^\d+(\.\d+){3}$/.test(hostname)) {
		return hostname.split(".").every((octet) => Number(octet) <= 255);
	}
	return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
		hostname,
	);
}

/**
 * The URL for a headers-only call, or `undefined` when the header's host is
 * not one the `Request` constructor accepts, such as `example.com:99999` or
 * `999.999.999.999`. Callers fall back to the configured `baseURL`.
 */
function buildRequestURL(protocol: string, host: string): string | undefined {
	const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
	if (!match) return undefined;
	const hostname = match[1] as string;
	const port = match[2];
	if (!isSaneHostname(hostname)) return undefined;
	if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
		return undefined;
	}
	try {
		return new URL(
			`${protocol}://${hostname}${port ? `:${port}` : ""}/`,
		).toString();
	} catch {
		return undefined;
	}
}

function getFallbackRequestURL(options: BetterAuthOptions): string {
	return typeof options.baseURL === "string"
		? options.baseURL
		: "http://localhost";
}

/**
 * A `Request` for a call that only brought headers, built from the same host
 * and proxy headers the rest of the request pipeline reads.
 */
function requestFromSource(
	options: BetterAuthOptions,
	source: Request | Headers,
): Request {
	if (isRequestLike(source)) {
		return source;
	}
	// Build the URL from the headers themselves, the way the rest of the
	// request pipeline reads them: `getBaseURL` takes a Request, so a
	// headers-only call would otherwise fall back to the configured baseURL
	// and hand the callback the wrong scheme and host.
	const trustedProxyHeaders = options.advanced?.trustedProxyHeaders;
	const dynamicProtocol =
		typeof options.baseURL === "object" && options.baseURL !== null
			? options.baseURL.protocol
			: undefined;
	const protocol = getProtocolFromSource(
		source,
		dynamicProtocol,
		trustedProxyHeaders,
	);
	const host = getHostFromSource(source, trustedProxyHeaders) ?? "localhost";
	const url = buildRequestURL(protocol, host) ?? getFallbackRequestURL(options);
	try {
		return new Request(url, { headers: source });
	} catch {
		// A header value must never throw inside the cookie path.
		return new Request(getFallbackRequestURL(options), { headers: source });
	}
}

/**
 * The `Secure` decision for one call, or `undefined` when the option does not
 * ask for a per-request decision or the call brought no request or headers.
 *
 * Callers resolve it once per call and hand the boolean to the cookie
 * builders, so a function form runs exactly once per call instead of once per
 * cookie built.
 */
export function resolvePerRequestSecureCookies(
	options: BetterAuthOptions,
	source: Request | Headers | undefined,
): boolean | undefined {
	if (!isPerRequestSecureCookies(options) || !source) {
		return undefined;
	}
	const configured = options.advanced?.useSecureCookies;
	if (configured === "auto") {
		const dynamicProtocol =
			typeof options.baseURL === "object" && options.baseURL !== null
				? options.baseURL.protocol
				: undefined;
		return (
			getProtocolFromSource(
				source,
				dynamicProtocol,
				options.advanced?.trustedProxyHeaders,
			) === "https"
		);
	}
	if (typeof configured === "function") {
		return configured(requestFromSource(options, source));
	}
	return undefined;
}

export function createCookieGetter(
	options: BetterAuthOptions,
	source?: Request | Headers | undefined,
) {
	const baseURLString =
		typeof options.baseURL === "string" ? options.baseURL : undefined;
	const dynamicProtocol =
		typeof options.baseURL === "object" && options.baseURL !== null
			? options.baseURL.protocol
			: undefined;

	const secure =
		resolvePerRequestSecureCookies(options, source) ??
		getStaticSecureCookies(options);
	const secureCookiePrefix = secure ? SECURE_COOKIE_PREFIX : "";
	const crossSubdomainEnabled =
		!!options.advanced?.crossSubDomainCookies?.enabled;
	const domain = crossSubdomainEnabled
		? options.advanced?.crossSubDomainCookies?.domain ||
			(baseURLString ? new URL(baseURLString).hostname : undefined)
		: undefined;
	if (
		crossSubdomainEnabled &&
		!domain &&
		!isDynamicBaseURLConfig(options.baseURL)
	) {
		throw new BetterAuthError(
			"baseURL is required when crossSubdomainCookies are enabled.",
		);
	}
	function createCookie(
		cookieName: string,
		overrideAttributes: Partial<CookieOptions> = {},
	) {
		const prefix = options.advanced?.cookiePrefix || "better-auth";
		const name =
			options.advanced?.cookies?.[cookieName]?.name ||
			`${prefix}.${cookieName}`;
		const attributes =
			options.advanced?.cookies?.[cookieName]?.attributes ?? {};

		return {
			name: `${secureCookiePrefix}${name}`,
			attributes: {
				secure: !!secureCookiePrefix,
				sameSite: "lax",
				path: "/",
				httpOnly: true,
				...(crossSubdomainEnabled ? { domain } : {}),
				...options.advanced?.defaultCookieAttributes,
				...overrideAttributes,
				...attributes,
			},
		} satisfies BetterAuthCookie;
	}
	return createCookie;
}

export function getCookies(
	options: BetterAuthOptions,
	source?: Request | Headers | undefined,
) {
	const createCookie = createCookieGetter(options, source);
	const sessionMaxAge = options.session?.expiresIn || sec("7d");
	const sessionToken = createCookie("session_token", {
		maxAge: sessionMaxAge,
	});
	const sessionData = createCookie("session_data", {
		maxAge: options.session?.cookieCache?.maxAge || 60 * 5,
	});
	const accountData = createCookie("account_data", {
		maxAge: options.session?.cookieCache?.maxAge || 60 * 5,
	});
	const dontRememberToken = createCookie("dont_remember");
	return {
		sessionToken: {
			name: sessionToken.name,
			attributes: sessionToken.attributes,
		},
		/**
		 * This cookie is used to store the session data in the cookie
		 * This is useful for when you want to cache the session in the cookie
		 */
		sessionData: {
			name: sessionData.name,
			attributes: sessionData.attributes,
		},
		dontRememberToken: {
			name: dontRememberToken.name,
			attributes: dontRememberToken.attributes,
		},
		accountData: {
			name: accountData.name,
			attributes: accountData.attributes,
		},
	};
}

/**
 * Read a signed cookie and verify it against every configured secret, the
 * current secret first.
 *
 * @internal
 *
 * @returns The value and whether the current secret signed it, `false` when
 * no configured secret signed it, or `null` when the cookie is missing or
 * malformed.
 */
export async function readSignedCookie(
	ctx: GenericEndpointContext,
	name: string,
): Promise<{ value: string; current: boolean } | false | null> {
	let malformed = false;
	const verified = await verifyWithSecrets(
		ctx.context.secretConfig,
		async (secret) => {
			const value = await ctx.getSignedCookie(name, secret);
			if (value === null) {
				malformed = true;
			}
			return value;
		},
	);
	if (verified) {
		return verified;
	}
	return malformed ? null : false;
}

/**
 * Read a signed cookie and verify it against every configured secret. Use it
 * in place of `ctx.getSignedCookie(name, ctx.context.secret)`, which only
 * accepts the current secret.
 *
 * @returns The value, `false` when no configured secret signed it, or `null`
 * when the cookie is missing or malformed.
 */
export async function getSignedCookie(
	ctx: GenericEndpointContext,
	name: string,
): Promise<string | false | null> {
	const cookie = await readSignedCookie(ctx, name);
	return cookie && cookie.value;
}

export async function setCookieCache(
	ctx: GenericEndpointContext,
	session: {
		session: Session & Record<string, unknown>;
		user: User;
	},
	dontRememberMe: boolean,
) {
	if (!ctx.context.options.session?.cookieCache?.enabled) {
		return;
	}
	// A session built outside the store is authenticated on every request, and
	// a cached copy would outlive its credential.
	if (await isSessionOutsideStore(session.session.token)) {
		return;
	}

	const filteredSession = filterOutputFields(
		session.session,
		ctx.context.options.session?.additionalFields,
	);

	const filteredUser = parseUserOutput(ctx.context.options, session.user);

	const versionConfig = ctx.context.options.session?.cookieCache?.version;
	let version = "1";
	if (versionConfig) {
		if (typeof versionConfig === "string") {
			version = versionConfig;
		} else if (typeof versionConfig === "function") {
			const result = versionConfig(session.session, session.user);
			version = isPromise(result) ? await result : result;
		}
	}

	const sessionData = {
		session: filteredSession,
		user: filteredUser,
		updatedAt: Date.now(),
		version,
	} satisfies CookieCachePayload;

	const { attributes } = ctx.context.authCookies.sessionData;
	const options = {
		...attributes,
		maxAge: dontRememberMe ? undefined : attributes.maxAge,
	};
	// A browser-session cookie has no Max-Age, but the cache inside it still
	// expires after the configured cache lifetime.
	await writeCookieCache(
		ctx,
		sessionData,
		options,
		getDate(attributes.maxAge || 60 * 5, "sec").getTime(),
	);

	// Keep the account cookie in sync, unless this response already set a
	// fresh one that the stale request copy would downgrade or expire.
	if (
		ctx.context.options.account?.storeAccountCookie &&
		!hasPendingSetCookie(ctx, ctx.context.authCookies.accountData.name)
	) {
		const accountData = await getAccountCookie(ctx);
		if (accountData) {
			if (
				!shouldBindAccountCookieToSessionUser(ctx.context.options) ||
				accountData.userId === session.user.id
			) {
				await setAccountCookie(ctx, accountData);
			} else {
				expireCookie(ctx, ctx.context.authCookies.accountData);
				const accountStore = createAccountStore(
					ctx.context.authCookies.accountData.name,
					ctx.context.authCookies.accountData.attributes,
					ctx,
				);
				accountStore.setCookies(accountStore.clean());
			}
		}
	}
}

/**
 * Sign or encrypt the cookie cache payload with the current secret and write
 * it. Without `expiresAt`, the cache expires after the cookie's `maxAge`.
 */
async function writeCookieCache(
	ctx: GenericEndpointContext,
	sessionData: CookieCachePayload,
	options: CookieOptions,
	expiresAt?: number | undefined,
) {
	const expiresAtDate =
		expiresAt ?? getDate(options.maxAge || 60, "sec").getTime();
	const tokenExpiresIn =
		expiresAt !== undefined
			? Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000))
			: options.maxAge || 60 * 5;
	const strategy =
		ctx.context.options.session?.cookieCache?.strategy || "compact";

	let data: string;

	if (strategy === "jwe") {
		// Use JWE strategy (JSON Web Encryption) with A256CBC-HS512 + HKDF
		data = await symmetricEncodeJWT(
			sessionData,
			ctx.context.secretConfig,
			"better-auth-session",
			tokenExpiresIn,
		);
	} else if (strategy === "jwt") {
		const cookieCacheSigner = ctx.context.sessionConfig.cookieCacheSigner;
		data = cookieCacheSigner
			? await cookieCacheSigner.sign(ctx, sessionData, tokenExpiresIn)
			: await signSecretJWT(sessionData, ctx.context.secret, tokenExpiresIn);
	} else {
		// Use compact strategy (base64url + HMAC, no JWT spec overhead)
		// Also handles legacy "base64-hmac" for backward compatibility
		data = base64Url.encode(
			JSON.stringify({
				session: sessionData,
				expiresAt: expiresAtDate,
				signature: await createHMAC("SHA-256", "base64urlnopad").sign(
					await getHmacKey(ctx.context.secret),
					JSON.stringify({
						...sessionData,
						expiresAt: expiresAtDate,
					}),
				),
			}),
			{
				padding: false,
			},
		);
	}

	const sessionStore = createSessionStore(
		ctx.context.authCookies.sessionData.name,
		options,
		ctx,
	);
	sessionStore.setCookies(sessionStore.chunk(data, options));
}

/**
 * Re-sign the session cookies that an earlier configured secret signed, so
 * the earlier secret can be removed without signing the user out. Call it
 * only after the session is validated. Cookies this response already sets
 * are left alone, and lifetimes are not extended.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export async function renewRotatedSessionCookies(
	ctx: GenericEndpointContext,
	{
		sessionToken,
		dontRememberMe,
		cookieCache,
		expiresAt,
	}: {
		sessionToken: { value: string; current: boolean };
		dontRememberMe: { value: string; current: boolean } | false | null;
		cookieCache?:
			| { session: CookieCachePayload; expiresAt: number; current: boolean }
			| null
			| undefined;
		/** When the session itself expires. */
		expiresAt: Date | string | number;
	},
) {
	const { authCookies } = ctx.context;
	const remaining = Math.floor(
		(new Date(expiresAt).getTime() - Date.now()) / 1000,
	);
	if (!(remaining > 0)) {
		return;
	}
	if (
		!sessionToken.current &&
		!hasPendingSetCookie(ctx, authCookies.sessionToken.name)
	) {
		await ctx.setSignedCookie(
			authCookies.sessionToken.name,
			sessionToken.value,
			ctx.context.secret,
			{
				...authCookies.sessionToken.attributes,
				maxAge: dontRememberMe
					? undefined
					: Math.min(ctx.context.sessionConfig.expiresIn, remaining),
			},
		);
	}
	if (
		dontRememberMe &&
		!dontRememberMe.current &&
		!hasPendingSetCookie(ctx, authCookies.dontRememberToken.name)
	) {
		await ctx.setSignedCookie(
			authCookies.dontRememberToken.name,
			dontRememberMe.value,
			ctx.context.secret,
			authCookies.dontRememberToken.attributes,
		);
	}
	if (
		cookieCache &&
		!cookieCache.current &&
		!hasPendingSetCookie(ctx, authCookies.sessionData.name)
	) {
		const cacheRemaining = Math.ceil(
			(cookieCache.expiresAt - Date.now()) / 1000,
		);
		if (cacheRemaining > 0) {
			await writeCookieCache(
				ctx,
				cookieCache.session,
				{
					...authCookies.sessionData.attributes,
					maxAge: dontRememberMe ? undefined : cacheRemaining,
				},
				cookieCache.expiresAt,
			);
		}
	}
}

async function verifyCompactCookieCache(
	value: string,
	secret: string | SecretConfig,
) {
	const parsed = decodeCompactCookieCache(value);
	if (!parsed) {
		return null;
	}
	const signedPayload = JSON.stringify({
		...parsed.session,
		expiresAt: parsed.expiresAt,
	});
	const verified = await verifyWithSecrets(secret, async (candidate) =>
		(await createHMAC("SHA-256", "base64urlnopad").verify(
			await getHmacKey(candidate),
			signedPayload,
			parsed.signature,
		))
			? parsed
			: false,
	);
	return verified && { ...verified.value, current: verified.current };
}

async function decodeCookieCacheJWE(
	value: string,
	secret: string | SecretConfig,
) {
	const current = getVerificationSecrets(secret)[0]!;
	const decoded = await symmetricDecodeJWT<JWTPayload>(
		value,
		current,
		"better-auth-session",
	);
	if (decoded || typeof secret === "string") {
		return decoded && { decoded, current: true };
	}
	const rotated = await symmetricDecodeJWT<JWTPayload>(
		value,
		secret,
		"better-auth-session",
	);
	return rotated && { decoded: rotated, current: false };
}

/**
 * Verify and decode the cookie cache. `current` is `false` when an earlier
 * configured secret signed it.
 */
export async function decodeCookieCache(
	ctx: GenericEndpointContext,
	value: string,
): Promise<{
	session: CookieCachePayload;
	expiresAt: number;
	current: boolean;
} | null> {
	const strategy =
		ctx.context.options.session?.cookieCache?.strategy || "compact";

	if (strategy === "jwe") {
		const result = await decodeCookieCacheJWE(value, ctx.context.secretConfig);
		const payload = parseCookieCachePayload(result?.decoded);
		if (!result || !payload) {
			return null;
		}
		return {
			session: payload,
			expiresAt: result.decoded.exp ? result.decoded.exp * 1000 : Date.now(),
			current: result.current,
		};
	}

	if (strategy === "jwt") {
		const cookieCacheSigner = ctx.context.sessionConfig.cookieCacheSigner;
		if (cookieCacheSigner) {
			const verified = await cookieCacheSigner.verify(ctx, value);
			if (!verified) {
				return null;
			}
			// The signer manages its own keys.
			return {
				session: verified.payload,
				expiresAt: verified.expiresAt,
				current: true,
			};
		}

		const verified = await verifyWithSecrets(
			ctx.context.secretConfig,
			async (candidate) =>
				(await verifySecretJWT<JWTPayload>(value, candidate)) ?? false,
		);
		const payload = parseCookieCachePayload(verified?.value);
		if (!verified || !payload) {
			return null;
		}
		return {
			session: payload,
			expiresAt: verified.value.exp ? verified.value.exp * 1000 : Date.now(),
			current: verified.current,
		};
	}

	const parsed = await verifyCompactCookieCache(
		value,
		ctx.context.secretConfig,
	);
	if (!parsed) {
		return null;
	}

	const payload = parseCookieCachePayload(parsed.session);
	return payload
		? {
				session: payload,
				expiresAt: parsed.expiresAt,
				current: parsed.current,
			}
		: null;
}

export async function setSessionCookie(
	ctx: GenericEndpointContext,
	session: {
		session: Session & Record<string, unknown>;
		user: User;
	},
	dontRememberMe?: boolean | undefined,
	overrides?: Partial<CookieOptions> | undefined,
) {
	// A session built outside the store, such as one from an API key, lasts
	// only for the request that authenticated it.
	if (await isSessionOutsideStore(session.session.token)) {
		return;
	}
	const dontRememberMeCookie = await getSignedCookie(
		ctx,
		ctx.context.authCookies.dontRememberToken.name,
	);
	// if dontRememberMe is not set, use the cookie value
	dontRememberMe =
		dontRememberMe !== undefined ? dontRememberMe : !!dontRememberMeCookie;

	const options = ctx.context.authCookies.sessionToken.attributes;
	const maxAge = dontRememberMe
		? undefined
		: ctx.context.sessionConfig.expiresIn;
	await ctx.setSignedCookie(
		ctx.context.authCookies.sessionToken.name,
		session.session.token,
		ctx.context.secret,
		{
			...options,
			maxAge,
			...overrides,
		},
	);

	if (dontRememberMe) {
		await ctx.setSignedCookie(
			ctx.context.authCookies.dontRememberToken.name,
			"true",
			ctx.context.secret,
			ctx.context.authCookies.dontRememberToken.attributes,
		);
	} else if (dontRememberMeCookie) {
		// A marker left by an earlier non-remembered session would otherwise
		// keep this persistent session from being refreshed.
		expireCookie(ctx, ctx.context.authCookies.dontRememberToken);
	}
	await setCookieCache(ctx, session, dontRememberMe);
	ctx.context.setNewSession(session);
}

type CookieScrubView = GenericEndpointContext & {
	responseHeaders?: Headers;
	context: GenericEndpointContext["context"] & { responseHeaders?: Headers };
};

/**
 * Remove any prior `Set-Cookie` entries on the current response whose cookie
 * name matches `cookieName` or any chunked variant (`${cookieName}.0`, etc.).
 *
 * Prevents a valid cookie value from leaking on the wire when the same cookie
 * is set and then expired within a single request (e.g. `/sign-in/email`
 * writes credential session cookies and the 2FA after-hook expires them).
 * Browsers honor the expiring entry, but anything reading the raw response
 * headers — proxy/LB logs, server-side SDK consumers, observability tools —
 * sees the earlier valid value and could replay it (bypassing the 2FA gate
 * when the cookie cache is enabled).
 *
 * Scrubs both the local middleware scope's `responseHeaders` and the outer
 * endpoint scope's `ctx.context.responseHeaders`, because plugin after-hooks
 * run in a fresh local scope while accumulated response headers live on the
 * outer one. `scoped.context` is required by {@link GenericEndpointContext}
 * but unit-test mocks pass a minimal object via `as any`, so we use optional
 * chaining defensively. The `Set` collapses the case where both scopes
 * reference the same `Headers`.
 */
function removeSetCookieEntries(
	ctx: GenericEndpointContext,
	cookieName: string,
) {
	const scoped = ctx as CookieScrubView;
	const targets = new Set<Headers>();
	if (scoped.responseHeaders) targets.add(scoped.responseHeaders);
	if (scoped.context?.responseHeaders)
		targets.add(scoped.context.responseHeaders);

	const exact = `${cookieName}=`;
	const chunk = `${cookieName}.`;

	for (const headers of targets) {
		// `Headers.getSetCookie()` is standard on Node ≥18.14, Bun, Deno, and
		// Cloudflare Workers, but older Node and some polyfilled Headers shims
		// expose Set-Cookie as a collapsed string. Parse that fallback before
		// rewriting the header so stale session cookies don't survive there.
		const existing =
			typeof headers.getSetCookie === "function"
				? headers.getSetCookie()
				: splitSetCookieHeader(headers.get("set-cookie") || "");
		if (!existing.length) continue;
		const survivors = existing.filter(
			(entry) => !entry.startsWith(exact) && !entry.startsWith(chunk),
		);
		if (survivors.length === existing.length) continue;
		headers.delete("set-cookie");
		for (const entry of survivors) {
			headers.append("set-cookie", entry);
		}
	}
}

/**
 * Whether the response already has a pending `Set-Cookie` for `cookieName`
 * or a chunked variant.
 */
function hasPendingSetCookie(
	ctx: GenericEndpointContext,
	cookieName: string,
): boolean {
	const scoped = ctx as CookieScrubView;
	const targets = new Set<Headers>();
	if (scoped.responseHeaders) targets.add(scoped.responseHeaders);
	if (scoped.context?.responseHeaders)
		targets.add(scoped.context.responseHeaders);

	const exact = `${cookieName}=`;
	const chunk = `${cookieName}.`;

	for (const headers of targets) {
		const existing =
			typeof headers.getSetCookie === "function"
				? headers.getSetCookie()
				: splitSetCookieHeader(headers.get("set-cookie") || "");
		if (
			existing.some(
				(entry) => entry.startsWith(exact) || entry.startsWith(chunk),
			)
		) {
			return true;
		}
	}
	return false;
}

/**
 * Expires a cookie by setting `maxAge: 0` while preserving its attributes
 */
export function expireCookie(
	ctx: GenericEndpointContext,
	cookie: BetterAuthCookie,
) {
	removeSetCookieEntries(ctx, cookie.name);
	ctx.setCookie(cookie.name, "", {
		...cookie.attributes,
		maxAge: 0,
	});
}

export function deleteSessionCookie(
	ctx: GenericEndpointContext,
	skipDontRememberMe?: boolean | undefined,
) {
	expireCookie(ctx, ctx.context.authCookies.sessionToken);
	expireCookie(ctx, ctx.context.authCookies.sessionData);

	if (ctx.context.options.account?.storeAccountCookie) {
		expireCookie(ctx, ctx.context.authCookies.accountData);

		//clean up the account data chunks
		const accountStore = createAccountStore(
			ctx.context.authCookies.accountData.name,
			ctx.context.authCookies.accountData.attributes,
			ctx,
		);
		const cleanCookies = accountStore.clean();
		accountStore.setCookies(cleanCookies);
	}

	if (ctx.context.oauthConfig.storeStateStrategy === "cookie") {
		expireCookie(ctx, ctx.context.createAuthCookie("oauth_state"));
	}

	// Use createSessionStore to clean up all session data chunks
	const sessionStore = createSessionStore(
		ctx.context.authCookies.sessionData.name,
		ctx.context.authCookies.sessionData.attributes,
		ctx,
	);
	const cleanCookies = sessionStore.clean();
	sessionStore.setCookies(cleanCookies);

	if (!skipDontRememberMe) {
		expireCookie(ctx, ctx.context.authCookies.dontRememberToken);
	}
}

function isEmbeddedSessionExpired(
	session: { expiresAt?: unknown } | undefined,
) {
	if (!session?.expiresAt) {
		return false;
	}

	const expiresAt = new Date(
		session.expiresAt as string | number | Date,
	).getTime();
	return Number.isFinite(expiresAt) && expiresAt < Date.now();
}

export type EligibleCookies = (string & {}) | (keyof BetterAuthCookies & {});

export const getSessionCookie = (
	request: Request | Headers,
	config?:
		| {
				cookiePrefix?: string;
				cookieName?: string;
				path?: string;
		  }
		| undefined,
) => {
	const headers =
		request instanceof Headers || !("headers" in request)
			? request
			: request.headers;
	const cookies = headers.get("cookie");
	if (!cookies) {
		return null;
	}
	const { cookieName = "session_token", cookiePrefix = "better-auth" } =
		config || {};
	const parsedCookie = parseCookies(cookies);
	// Prefer __Secure- (HTTPS-only) over a non-secure leftover.
	const getCookie = (name: string) =>
		parsedCookie.get(`${SECURE_COOKIE_PREFIX}${name}`) ??
		parsedCookie.get(name);

	const sessionToken =
		getCookie(`${cookiePrefix}.${cookieName}`) ||
		getCookie(`${cookiePrefix}-${cookieName}`);
	if (sessionToken) {
		return sessionToken;
	}

	return null;
};

type CookieCacheVersion =
	| string
	| ((
			session: CookieCachePayload["session"],
			user: CookieCachePayload["user"],
	  ) => Awaitable<string>);

async function matchesVersion(
	payload: CookieCachePayload,
	version: CookieCacheVersion,
) {
	const expectedVersion =
		typeof version === "string"
			? version
			: await version(payload.session, payload.user);
	return (payload.version || "1") === expectedVersion;
}

/**
 * Resolve the secrets `getCookieCache` verifies with, the same way
 * `betterAuth()` does: explicit options first, then environment variables.
 */
function resolveCookieCacheSecret(
	config:
		| {
				secret?: string | undefined;
				secrets?: Array<{ version: number; value: string }> | undefined;
		  }
		| undefined,
): string | SecretConfig {
	const legacySecret =
		config?.secret || env.BETTER_AUTH_SECRET || env.AUTH_SECRET || "";
	const secrets =
		config?.secrets ??
		(config?.secret ? null : parseSecretsEnv(env.BETTER_AUTH_SECRETS));
	if (secrets?.length) {
		return buildSecretConfig(secrets, legacySecret);
	}
	if (!legacySecret) {
		throw new BetterAuthError(
			"getCookieCache requires a secret to be provided. Pass `secret` or `secrets`, or set the BETTER_AUTH_SECRETS or BETTER_AUTH_SECRET environment variable",
		);
	}
	return legacySecret;
}

export const getCookieCache = async <
	S extends CookieCachePayload = CookieCachePayload,
>(
	request: Request | Headers,
	config?:
		| {
				cookiePrefix?: string;
				cookieName?: string;
				isSecure?: boolean;
				secret?: string;
				/**
				 * Versioned secrets, as passed to `betterAuth({ secrets })`. The cache
				 * verifies against every entry. Defaults to `BETTER_AUTH_SECRETS`.
				 */
				secrets?: Array<{ version: number; value: string }>;
				strategy?: "compact" | "jwt" | "jwe"; // base64-hmac for backward compatibility
				jwt?:
					| {
							jwks?: JSONWebKeySet;
							issuer?: string;
							audience?: string;
					  }
					| undefined;
				version?: CookieCacheVersion;
		  }
		| undefined,
) => {
	const headers =
		request instanceof Headers || !("headers" in request)
			? request
			: request.headers;
	const cookies = headers.get("cookie");
	if (!cookies) {
		return null;
	}
	const { cookieName = "session_data", cookiePrefix = "better-auth" } =
		config || {};
	const name =
		config?.isSecure !== undefined
			? config.isSecure
				? `${SECURE_COOKIE_PREFIX}${cookiePrefix}.${cookieName}`
				: `${cookiePrefix}.${cookieName}`
			: isProduction
				? `${SECURE_COOKIE_PREFIX}${cookiePrefix}.${cookieName}`
				: `${cookiePrefix}.${cookieName}`;
	const parsedCookie = parseCookies(cookies);

	// Check for chunked cookies
	let sessionData = parsedCookie.get(name);
	if (!sessionData) {
		// Try to reconstruct from chunks
		const chunks: Array<{ index: number; value: string }> = [];
		for (const [cookieName, value] of parsedCookie.entries()) {
			if (cookieName.startsWith(name + ".")) {
				const parts = cookieName.split(".");
				const indexStr = parts[parts.length - 1];
				const index = parseInt(indexStr || "0", 10);
				if (!isNaN(index)) {
					chunks.push({ index, value });
				}
			}
		}

		if (chunks.length > 0) {
			// Sort by index and join
			chunks.sort((a, b) => a.index - b.index);
			sessionData = chunks.map((c) => c.value).join("");
		}
	}

	if (sessionData) {
		const strategy = config?.strategy || "compact";

		if (strategy === "jwe") {
			const secret = resolveCookieCacheSecret(config);
			// Use JWE strategy (encrypted)
			const decoded = await symmetricDecodeJWT<unknown>(
				sessionData,
				secret,
				"better-auth-session",
			);
			const payload = parseCookieCachePayload(decoded);
			if (!payload) return null;

			if (config?.version) {
				const versionMatches = await matchesVersion(payload, config.version);
				if (!versionMatches) return null;
			}
			if (isEmbeddedSessionExpired(payload.session)) return null;

			return payload as S;
		} else if (strategy === "jwt") {
			const jwks = config?.jwt?.jwks;
			let payload: CookieCachePayload | null;
			if (jwks) {
				payload = await verifySessionCookieJwtWithJwks(sessionData, jwks, {
					issuer: config?.jwt?.issuer,
					audience: config?.jwt?.audience,
				});
			} else {
				const verified = await verifyWithSecrets(
					resolveCookieCacheSecret(config),
					async (secret) =>
						(await verifySecretJWT<unknown>(sessionData, secret)) ?? false,
				);
				payload = parseCookieCachePayload(verified?.value);
			}
			if (!payload) return null;

			if (config?.version) {
				const versionMatches = await matchesVersion(payload, config.version);
				if (!versionMatches) return null;
			}
			if (isEmbeddedSessionExpired(payload.session)) return null;

			return payload as S;
		} else {
			const secret = resolveCookieCacheSecret(config);
			// Use compact strategy (or legacy base64-hmac)
			const sessionDataPayload = await verifyCompactCookieCache(
				sessionData,
				secret,
			);
			if (!sessionDataPayload) {
				return null;
			}
			const payload = parseCookieCachePayload(sessionDataPayload.session);
			if (!payload) {
				return null;
			}
			if (config?.version) {
				const versionMatches = await matchesVersion(payload, config.version);
				if (!versionMatches) return null;
			}

			// The compact strategy carries no `exp` claim, so the outer cache window
			// and the embedded session lifetime must be checked explicitly (the
			// jwt/jwe strategies get the outer window from their `exp` claim).
			if (
				typeof sessionDataPayload.expiresAt === "number" &&
				sessionDataPayload.expiresAt < Date.now()
			) {
				return null;
			}
			if (isEmbeddedSessionExpired(payload.session)) {
				return null;
			}

			return payload as S;
		}
	}
	return null;
};

export * from "./cookie-utils";
export {
	createSessionStore,
	getAccountCookie,
	getChunkedCookie,
	setAccountCookie,
} from "./session-store";
