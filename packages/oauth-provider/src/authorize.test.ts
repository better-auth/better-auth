import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { sessionMiddleware } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { generateRandomString, makeSignature } from "better-auth/crypto";
import { createAuthorizationURL } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { base64url } from "jose";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import * as z from "zod";
import { formatErrorURL } from "./authorize";
import { oauthProviderClient } from "./client";
import { verifyOAuthQueryParams } from "./index";
import { validateIssuerUrl } from "./issuer";
import { oauthProvider } from "./oauth";
import {
	canonicalizeOAuthQueryParams,
	postLoginClearedParam,
	setSignedOAuthQueryParameterNames,
	signedQueryIssuedAtParam,
} from "./signed-query";
import type { OAuthConsent, OAuthOptions, Scope } from "./types";
import type { OAuthClient } from "./types/oauth";

const signedQueryParameterNameParam = "ba_param";

describe("validateIssuerUrl (RFC 9207)", () => {
	it("should allow HTTPS URLs unchanged", () => {
		expect(validateIssuerUrl("https://auth.example.com")).toBe(
			"https://auth.example.com",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11740
	 */
	it("should keep a configured HTTP issuer for non-localhost", () => {
		expect(validateIssuerUrl("http://auth.example.com")).toBe(
			"http://auth.example.com",
		);
	});

	it("should allow HTTP for localhost", () => {
		expect(validateIssuerUrl("http://localhost:3000")).toBe(
			"http://localhost:3000",
		);
	});

	it("should allow HTTP for 127.0.0.1", () => {
		expect(validateIssuerUrl("http://127.0.0.1:3000")).toBe(
			"http://127.0.0.1:3000",
		);
	});

	it("should strip query parameters", () => {
		expect(validateIssuerUrl("https://auth.example.com?foo=bar")).toBe(
			"https://auth.example.com",
		);
	});

	it("should strip fragment", () => {
		expect(validateIssuerUrl("https://auth.example.com#section")).toBe(
			"https://auth.example.com",
		);
	});

	it("should strip both query and fragment", () => {
		expect(validateIssuerUrl("https://auth.example.com?foo=bar#section")).toBe(
			"https://auth.example.com",
		);
	});

	it("should remove trailing slash", () => {
		expect(validateIssuerUrl("https://auth.example.com/")).toBe(
			"https://auth.example.com",
		);
	});

	it("should preserve path", () => {
		expect(validateIssuerUrl("https://auth.example.com/api/auth")).toBe(
			"https://auth.example.com/api/auth",
		);
	});

	it("should handle complex invalid URL and sanitize", () => {
		expect(
			validateIssuerUrl("http://auth.example.com:8080/path?query=1#hash"),
		).toBe("http://auth.example.com:8080/path");
	});
});

describe("formatErrorURL", () => {
	it("should append query errors before the URL fragment", () => {
		expect(
			formatErrorURL(
				"/error?source=oauth#retry",
				"invalid_request",
				"Missing parameter",
			),
		).toBe(
			"/error?source=oauth&error=invalid_request&error_description=Missing+parameter#retry",
		);
	});
});

describe("oauth signed query signatures", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const createSignedParams = async (
		secret: string,
		configure?: (params: URLSearchParams) => void,
	) => {
		const params = new URLSearchParams();
		params.set("client_id", "client-a");
		params.set("redirect_uri", "https://rp.example.com/callback");
		params.set("response_type", "code");
		params.set("scope", "openid profile");
		params.set("state", "state-a");
		configure?.(params);
		params.set("exp", String(Math.floor(Date.now() / 1000) + 600));
		params.set(signedQueryIssuedAtParam, String(Date.now()));
		setSignedOAuthQueryParameterNames(params);
		params.set(
			"sig",
			await makeSignature(
				canonicalizeOAuthQueryParams(params).toString(),
				secret,
			),
		);
		return params;
	};

	// RFC 4648 section 5: swap the alphabet and drop the padding.
	const base64ToBase64Url = (value: string) =>
		value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

	const createSignedParamsWithPlusInSig = async (secret: string) => {
		for (let attempt = 0; attempt < 256; attempt++) {
			const params = await createSignedParams(secret, (candidate) => {
				candidate.set("state", `state-${attempt}`);
			});
			if (params.get("sig")?.includes("+")) return params;
		}
		throw new Error("Expected a signature that contains +");
	};

	it("should verify signed params when query params are reordered", async () => {
		const signedParams = await createSignedParams("test-secret");
		const reordered = new URLSearchParams();

		for (const [key, value] of [...signedParams.entries()].reverse()) {
			reordered.append(key, value);
		}

		expect(
			await verifyOAuthQueryParams(reordered.toString(), "test-secret"),
		).toBe(true);
	});

	it("should verify signed params when repeated values are reordered", async () => {
		const signedParams = await createSignedParams("test-secret", (params) => {
			params.append("resource", "https://b.example.com");
			params.append("resource", "https://a.example.com");
		});
		const reordered = new URLSearchParams();

		for (const [key, value] of [...signedParams.entries()].reverse()) {
			reordered.append(key, value);
		}

		expect(
			await verifyOAuthQueryParams(reordered.toString(), "test-secret"),
		).toBe(true);
	});

	it("should reject tampered signed params", async () => {
		const signedParams = await createSignedParams("test-secret");
		signedParams.set("client_id", "client-b");

		expect(
			await verifyOAuthQueryParams(signedParams.toString(), "test-secret"),
		).toBe(false);
	});

	/**
	 * A `sig` in the base64url alphabet is unchanged by a url decode, so the
	 * signed query still verifies when something in front of the auth server
	 * decodes it once.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/10427
	 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-5
	 */
	it("should verify a base64url signature after the query is url-decoded once", async () => {
		const signedParams = await createSignedParams("test-secret");
		signedParams.set("sig", base64ToBase64Url(signedParams.get("sig") ?? ""));
		const decodedOnce = decodeURIComponent(signedParams.toString());

		expect(await verifyOAuthQueryParams(decodedOnce, "test-secret")).toBe(true);
	});

	/**
	 * The signer issues a standard base64 `sig`, so an unmodified one must keep
	 * verifying.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/10427
	 */
	it("should verify signed params carrying a standard base64 signature", async () => {
		const signedParams = await createSignedParams("test-secret");

		expect(signedParams.get("sig")).toMatch(/=$/);
		expect(
			await verifyOAuthQueryParams(signedParams.toString(), "test-secret"),
		).toBe(true);
	});

	/**
	 * A standard base64 `sig` can carry `+`. After something in front of the
	 * auth server decodes the query, the `+` is a literal character that
	 * `URLSearchParams` reads back as a space.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/10427
	 * @see https://url.spec.whatwg.org/#urlencoded-parsing
	 */
	it("should verify a standard base64 signature with + after the query is url-decoded once", async () => {
		const signedParams = await createSignedParamsWithPlusInSig("test-secret");
		const decodedOnce = decodeURIComponent(signedParams.toString());

		expect(new URLSearchParams(decodedOnce).get("sig")).toContain(" ");
		expect(await verifyOAuthQueryParams(decodedOnce, "test-secret")).toBe(true);
	});

	it("should reject signed params without a signature", async () => {
		const signedParams = await createSignedParams("test-secret");
		signedParams.delete("sig");

		await expect(
			verifyOAuthQueryParams(signedParams.toString(), "test-secret"),
		).resolves.toBe(false);
	});

	it("should reject duplicate signature params", async () => {
		const signedParams = await createSignedParams("test-secret");
		signedParams.append("sig", "extra-sig");

		expect(
			await verifyOAuthQueryParams(signedParams.toString(), "test-secret"),
		).toBe(false);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10427
	 */
	it("should reject duplicate signature params that are both valid", async () => {
		const signedParams = await createSignedParams("test-secret");
		signedParams.append(
			"sig",
			base64ToBase64Url(signedParams.get("sig") ?? ""),
		);

		expect(
			await verifyOAuthQueryParams(signedParams.toString(), "test-secret"),
		).toBe(false);
	});

	it("should preserve custom signed params when the client copies reordered signed queries", async () => {
		const signedParams = await createSignedParams("test-secret", (params) => {
			params.set("custom_authorization_context", "tenant-a");
			params.append("resource", "https://api.example.com");
		});
		const reorderedParams = new URLSearchParams();
		for (const [key, value] of [...signedParams.entries()].reverse()) {
			reorderedParams.append(key, value);
		}
		reorderedParams.append("utm_email", "user@example.com");

		vi.stubGlobal("window", {
			location: {
				search: `?${reorderedParams.toString()}`,
			},
		});

		const plugin = oauthProviderClient();
		const onRequest = plugin.fetchPlugins[0]?.hooks?.onRequest;
		const ctx = {
			method: "POST",
			headers: new Headers({
				"content-type": "application/json",
			}),
			body: "{}",
		};

		await onRequest?.(ctx as Parameters<NonNullable<typeof onRequest>>[0]);

		const body = JSON.parse(String(ctx.body));
		const forwardedParams = new URLSearchParams(body.oauth_query);
		expect(await verifyOAuthQueryParams(body.oauth_query, "test-secret")).toBe(
			true,
		);
		expect(forwardedParams.get("custom_authorization_context")).toBe(
			"tenant-a",
		);
		expect(forwardedParams.get("resource")).toBe("https://api.example.com");
		expect(forwardedParams.get("utm_email")).toBeNull();
		expect(forwardedParams.getAll(signedQueryParameterNameParam)).toContain(
			"custom_authorization_context",
		);
	});
});

describe("oauth authorize - unauthenticated", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			jwt(),
		],
	});
	const { headers } = await signInWithTestUser();
	const unauthenticatedClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
		},
	});

	let oauthClient: OAuthClient | null;
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		oauthClient = response;
	});

	it("should always redirect to /login because user is not logged in", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: redirectUri,
			state: "123",
			scopes: ["openid"],
			responseType: "code",
			codeVerifier: generateRandomString(64),
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
		});

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(loginRedirectUrl).toContain("/login");
		expect(loginRedirectUrl).toContain("response_type=code");
		expect(loginRedirectUrl).toContain(`client_id=${oauthClient.client_id}`);
		expect(loginRedirectUrl).toContain("scope=openid");
		expect(loginRedirectUrl).toContain(
			`redirect_uri=${encodeURIComponent(redirectUri)}`,
		);
	});

	/**
	 * @see https://github.com/croffasia/itsaplan/issues/564
	 */
	it("reports an unknown client_id as a client that was not found", async () => {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: "no-such-client",
			redirect_uri: redirectUri,
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		}).toString();

		let location = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const errorUrl = new URL(location, authServerBaseUrl);
		expect(errorUrl.origin).toBe(authServerBaseUrl);
		expect(errorUrl.searchParams.get("error")).toBe("invalid_client");
		expect(errorUrl.searchParams.get("error_description")).toBe(
			"client not found",
		);
	});

	it("should replace incoming sig when signing the login redirect", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: redirectUri,
			state: "incoming-sig",
			scopes: ["openid"],
			responseType: "code",
			codeVerifier: generateRandomString(64),
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
		});
		authUrl.searchParams.append("sig", "attacker-sig");

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		const loginRedirect = new URL(loginRedirectUrl, authServerBaseUrl);
		const secret = (auth.options as unknown as { secret: string }).secret;
		const reordered = new URLSearchParams();

		for (const [key, value] of [
			...loginRedirect.searchParams.entries(),
		].reverse()) {
			reordered.append(key, value);
		}

		expect(loginRedirect.searchParams.getAll("sig")).toHaveLength(1);
		expect(loginRedirect.searchParams.get("sig")).not.toBe("attacker-sig");
		expect(
			await verifyOAuthQueryParams(loginRedirect.search.slice(1), secret),
		).toBe(true);
		expect(await verifyOAuthQueryParams(reordered.toString(), secret)).toBe(
			true,
		);
	});

	it("should return login_required when prompt=none and user is not logged in", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "prompt-none-login-required");
		authUrl.searchParams.set("prompt", "none");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let callbackRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("error=login_required");
		expect(callbackRedirectUrl).toContain("state=prompt-none-login-required");
		expect(callbackRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
		expect(callbackRedirectUrl).not.toContain("/login");
	});
});

describe("oauth authorize - max_age (OIDC Core 1.0 §3.1.2.1)", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			jwt(),
		],
	});
	const { headers } = await signInWithTestUser();
	const authenticatedClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	let oauthClient: OAuthClient | null;
	let oauthClientNeedsConsent: OAuthClient | null;
	const redirectUri = `${rpBaseUrl}/api/auth/callback/test`;
	beforeAll(async () => {
		oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		oauthClientNeedsConsent = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
	});

	function authorizeUrl(maxAge: string, prompt?: string, clientId?: string) {
		const resolvedClientId = clientId ?? oauthClient?.client_id;
		if (!resolvedClientId) throw new Error("beforeAll not run properly");
		const url = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		url.searchParams.set("client_id", resolvedClientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", "openid");
		url.searchParams.set("state", "123");
		url.searchParams.set("code_challenge", generateRandomString(43));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("max_age", maxAge);
		if (prompt) url.searchParams.set("prompt", prompt);
		return url.toString();
	}

	async function redirectFor(
		maxAge: string,
		prompt?: string,
		clientId?: string,
	) {
		let location = "";
		await authenticatedClient.$fetch(authorizeUrl(maxAge, prompt, clientId), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		return location;
	}

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("treats max_age=0 as an explicit re-authentication request", async () => {
		const location = await redirectFor("0");
		expect(location).toContain("/login");
	});

	it("does not re-authenticate when the session is within max_age", async () => {
		const location = await redirectFor("10000");
		expect(location).toContain(redirectUri);
		expect(location).toContain("code=");
		expect(location).not.toContain("/login");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("removes satisfied max_age before redirecting to consent", async () => {
		if (!oauthClientNeedsConsent?.client_id) {
			throw new Error("beforeAll not run properly");
		}

		const location = await redirectFor(
			"10000",
			undefined,
			oauthClientNeedsConsent.client_id,
		);
		const consentUrl = new URL(location, authServerBaseUrl);

		expect(consentUrl.pathname).toBe("/consent");
		expect(consentUrl.searchParams.get("max_age")).toBeNull();
		expect(consentUrl.searchParams.get("client_id")).toBe(
			oauthClientNeedsConsent.client_id,
		);
	});

	it("returns login_required for prompt=none when the session is older than max_age", async () => {
		const location = await redirectFor("0", "none");
		expect(location).toContain("error=login_required");
		expect(location).not.toContain("/login");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("returns invalid_request for invalid max_age values", async () => {
		const location = await redirectFor("-1");

		expect(location).toContain(redirectUri);
		expect(location).toContain("error=invalid_request");
		expect(location).not.toContain("/login");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("returns invalid_request for empty max_age values", async () => {
		for (const maxAge of ["", "   "]) {
			const location = await redirectFor(maxAge);

			expect(location).toContain(redirectUri);
			expect(location).toContain("error=invalid_request");
			expect(location).not.toContain("/login");
		}
	});
});

describe("oauth authorize - ACR requests", async () => {
	type AcrClaimRequest = Record<string, unknown>;

	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			jwt(),
		],
	});
	const { headers } = await signInWithTestUser();
	const authenticatedClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	let oauthClient: OAuthClient | null;
	const redirectUri = `${rpBaseUrl}/api/auth/callback/test`;
	beforeAll(async () => {
		oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
	});

	function authorizeUrl(
		acrValues: string | undefined,
		acrClaim?: AcrClaimRequest,
		scope = "openid",
		codeChallenge = generateRandomString(43),
	) {
		if (!oauthClient?.client_id) throw new Error("beforeAll not run properly");
		const url = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		url.searchParams.set("client_id", oauthClient.client_id);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", scope);
		url.searchParams.set("state", "acr-state");
		url.searchParams.set("code_challenge", codeChallenge);
		url.searchParams.set("code_challenge_method", "S256");
		if (acrValues !== undefined) {
			url.searchParams.set("acr_values", acrValues);
		}
		if (acrClaim) {
			url.searchParams.set(
				"claims",
				JSON.stringify({ id_token: { acr: acrClaim } }),
			);
		}
		return url.toString();
	}

	async function redirectFor(
		acrValues: string | undefined,
		acrClaim?: AcrClaimRequest,
		scope?: string,
		codeChallenge?: string,
	) {
		let location = "";
		await authenticatedClient.$fetch(
			authorizeUrl(acrValues, acrClaim, scope, codeChallenge),
			{
				onError(context) {
					location = context.response.headers.get("Location") || "";
				},
			},
		);
		return location;
	}

	describe("claims.id_token.acr (OIDC Core 1.0 §5.5.1.1)", () => {
		it("accepts an unsupported voluntary claim", async () => {
			const location = await redirectFor(undefined, { values: ["1"] });
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBeNull();
			expect(callbackRedirect.searchParams.get("code")).toEqual(
				expect.any(String),
			);
		});

		it.each<[string, AcrClaimRequest]>([
			["value", { essential: true, value: "1" }],
			["values", { essential: true, values: ["1"] }],
		])("rejects an unsupported essential %s", async (_, request) => {
			const location = await redirectFor(undefined, request);
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.origin + callbackRedirect.pathname).toBe(
				redirectUri,
			);
			expect(callbackRedirect.searchParams.get("error")).toBe("access_denied");
			expect(callbackRedirect.searchParams.get("state")).toBe("acr-state");
			expect(callbackRedirect.searchParams.get("code")).toBeNull();
		});

		it.each<[string, AcrClaimRequest]>([
			["value", { essential: true, value: 1 }],
			["values", { essential: true, values: "1" }],
		])("rejects a malformed essential %s", async (_, request) => {
			const location = await redirectFor(undefined, request);
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBe(
				"invalid_request",
			);
			expect(callbackRedirect.searchParams.get("state")).toBe("acr-state");
			expect(callbackRedirect.searchParams.get("code")).toBeNull();
		});

		it.each([
			{ essential: true, value: "1" },
			{ essential: true, value: 1 },
		])("rejects claims in OAuth-only requests", async (request) => {
			const location = await redirectFor(undefined, request, "profile");
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBe(
				"invalid_request",
			);
			expect(callbackRedirect.searchParams.get("error_description")).toBe(
				"openid scope must be requested when using the claims parameter",
			);
			expect(callbackRedirect.searchParams.get("code")).toBeNull();
		});

		it("accepts the current ACR in an essential values request", async () => {
			const location = await redirectFor(undefined, {
				essential: true,
				values: ["1", "0"],
			});
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBeNull();
			expect(callbackRedirect.searchParams.get("code")).toEqual(
				expect.any(String),
			);
		});

		it("accepts matching value and values selectors", async () => {
			const location = await redirectFor(undefined, {
				essential: true,
				value: "0",
				values: ["0"],
			});
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBeNull();
			expect(callbackRedirect.searchParams.get("code")).toEqual(
				expect.any(String),
			);
		});

		it("rejects conflicting value and values selectors", async () => {
			const location = await redirectFor(undefined, {
				essential: true,
				value: "0",
				values: ["1"],
			});
			const callbackRedirect = new URL(location);

			expect(callbackRedirect.searchParams.get("error")).toBe("access_denied");
			expect(callbackRedirect.searchParams.get("code")).toBeNull();
		});
	});
});

describe("oauth authorize - request_uri resolution", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const requestUri = "urn:better-auth:par:test";
	const requestUriWithPostLoginMarker = "urn:better-auth:par:post-login";
	const requestUriWithInvalidMaxAge = "urn:better-auth:par:invalid-max-age";
	const requestUriWithReorderedPrompt = "urn:better-auth:par:reordered-prompt";
	type RequestUriResolver = NonNullable<
		OAuthOptions<Scope[]>["requestUriResolver"]
	>;
	type RequestUriResolverInput = Parameters<RequestUriResolver>[0];
	const requestUriResolver = vi.fn(
		async ({ requestUri: receivedRequestUri }: RequestUriResolverInput) => {
			const resolvedParams = {
				response_type: "code",
				redirect_uri: redirectUri,
				scope: "openid",
				state: "par-state",
				code_challenge: "a".repeat(43),
				code_challenge_method: "S256",
			};

			if (receivedRequestUri === requestUri) {
				return resolvedParams;
			}

			if (receivedRequestUri === requestUriWithPostLoginMarker) {
				return {
					...resolvedParams,
					[postLoginClearedParam]: "attacker-session",
				};
			}

			if (receivedRequestUri === requestUriWithInvalidMaxAge) {
				return {
					...resolvedParams,
					max_age: "-1",
				};
			}

			if (receivedRequestUri === requestUriWithReorderedPrompt) {
				return {
					...resolvedParams,
					prompt: "consent login",
				};
			}

			return null;
		},
	);

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				requestUriResolver,
			}),
			jwt(),
		],
	});
	const { headers } = await signInWithTestUser();
	const unauthenticatedClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
		},
	});

	let oauthClient: OAuthClient | null;
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		oauthClient = response;
	});

	it("should reject request_uri without client_id before resolver lookup", async () => {
		requestUriResolver.mockClear();
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("request_uri", requestUri);

		let errorRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(requestUriResolver).not.toHaveBeenCalled();
		const errorRedirect = new URL(errorRedirectUrl, authServerBaseUrl);
		expect(errorRedirect.searchParams.get("error")).toBe("invalid_request");
		expect(errorRedirect.searchParams.get("error_description")).toMatch(
			/client_id/,
		);
	});

	it("should sign the resolved PAR parameters for the login redirect", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("request_uri", requestUri);

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(loginRedirectUrl).toContain("/login");
		expect(loginRedirectUrl).toContain("response_type=code");
		expect(loginRedirectUrl).toContain(`client_id=${oauthClient.client_id}`);
		expect(loginRedirectUrl).toContain("scope=openid");
		expect(loginRedirectUrl).toContain(
			`redirect_uri=${encodeURIComponent(redirectUri)}`,
		);
		expect(loginRedirectUrl).toContain("state=par-state");
		expect(loginRedirectUrl).not.toContain("request_uri=");
	});

	it("should drop reserved post-login markers from resolved PAR parameters", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("request_uri", requestUriWithPostLoginMarker);

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		const loginRedirect = new URL(loginRedirectUrl, authServerBaseUrl);
		expect(loginRedirect.pathname).toBe("/login");
		expect(loginRedirect.searchParams.get(postLoginClearedParam)).toBeNull();
	});

	/**
	 * RFC 9126 §4: params must come from the stored request, not the URL.
	 * Extra URL params like prompt or scope must not leak into the signed redirect.
	 */
	it("should discard front-channel params not in the stored PAR request", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("request_uri", requestUri);
		// These params are NOT in the PAR payload — must be discarded
		authUrl.searchParams.set("prompt", "none");
		authUrl.searchParams.set("scope", "openid profile admin");

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(loginRedirectUrl).toContain("/login");
		// PAR-resolved scope must win, not the URL-injected one
		expect(loginRedirectUrl).toContain("scope=openid");
		expect(loginRedirectUrl).not.toContain("admin");
		// prompt=none was not in the PAR payload — must not appear
		expect(loginRedirectUrl).not.toContain("prompt=none");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("should validate resolved PAR parameters through the authorization query schema", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("request_uri", requestUriWithInvalidMaxAge);

		let callbackRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("error=invalid_request");
		expect(callbackRedirectUrl).not.toContain("/login");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9936
	 */
	it("should accept valid PAR prompt values in any order", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("request_uri", requestUriWithReorderedPrompt);

		let loginRedirectUrl = "";
		await unauthenticatedClient.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		const loginRedirect = new URL(loginRedirectUrl, authServerBaseUrl);
		expect(loginRedirect.pathname).toBe("/login");
		expect(loginRedirect.searchParams.get("prompt")).toBe("consent login");
	});
});

describe("oauth authorize - authenticated", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			jwt(),
		],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
			headers,
		},
	});

	let oauthClient: OAuthClient | null;
	let oauthClientNeedsConsent: OAuthClient | null;
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	// Registers a confidential client application to work with
	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		expect(response?.user_id).toBeDefined();
		expect(response?.client_secret).toBeDefined();
		expect(response?.redirect_uris).toEqual([redirectUri]);
		oauthClient = response;

		const responseNeedsConsent = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
		expect(responseNeedsConsent?.client_id).toBeDefined();
		expect(responseNeedsConsent?.user_id).toBeDefined();
		expect(responseNeedsConsent?.client_secret).toBeDefined();
		expect(responseNeedsConsent?.redirect_uris).toEqual([redirectUri]);
		oauthClientNeedsConsent = responseNeedsConsent;
	});

	it("should authorize and include iss parameter", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const codeVerifier = generateRandomString(64);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: redirectUri,
			state: "123",
			scopes: ["openid"],
			responseType: "code",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain(`code=`);
		expect(callbackRedirectUrl).toContain(`state=123`);
		expect(callbackRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
	});

	it("should include iss parameter in error responses", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "error-test-state");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain(redirectUri);
		expect(errorRedirectUrl).toContain("error=invalid_request");
		expect(errorRedirectUrl).toContain("pkce");
		expect(errorRedirectUrl).toContain(`iss=`);
		expect(errorRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
	});

	it("should return invalid_target for invalid resource with explicit description", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "invalid-resource-state");
		authUrl.searchParams.set("resource", "https://resource.example.com");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain(redirectUri);
		expect(errorRedirectUrl).toContain("error=invalid_target");
		expect(errorRedirectUrl).toContain("state=invalid-resource-state");
		expect(errorRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
	});

	it("should have metadata issuer match iss parameter (RFC 9207)", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}

		const metadata = await auth.api.getOpenIdConfig();
		const metadataIssuer = metadata.issuer;

		const codeVerifier = generateRandomString(64);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: redirectUri,
			state: "issuer-match-test",
			scopes: ["openid"],
			responseType: "code",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		const redirectUrl = new URL(callbackRedirectUrl);
		const issParam = redirectUrl.searchParams.get("iss");

		expect(issParam).toBe(metadataIssuer);
	});

	it("should return consent_required when prompt=none and consent is needed", async () => {
		if (!oauthClientNeedsConsent?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClientNeedsConsent.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "prompt-none-consent-required");
		authUrl.searchParams.set("prompt", "none");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("error=consent_required");
		expect(callbackRedirectUrl).toContain("state=prompt-none-consent-required");
		expect(callbackRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
		expect(callbackRedirectUrl).not.toContain("/consent");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11481
	 */
	it("accepts consent through auth.api with headers only", async () => {
		if (!oauthClientNeedsConsent?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClientNeedsConsent.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "server-consent");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let consentRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				consentRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const consentUrl = new URL(consentRedirectUrl, authServerBaseUrl);
		expect(consentUrl.pathname).toBe("/consent");

		await expect(
			auth.api.oauth2Consent({
				headers: new Headers(headers),
				body: {
					accept: true,
					oauth_query: consentUrl.searchParams.toString(),
				},
			}),
		).resolves.toMatchObject({
			redirect: true,
			url: expect.stringContaining(`${redirectUri}?code=`),
		});
	});
});

describe("oauth authorize - consented resources", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const validResource = "https://api.example.com";
	const secondValidResource = "https://api.secondary.example.com";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [validResource, secondValidResource],
				enforcePerClientResources: false,
			}),
			jwt(),
			{
				id: "createLegacyConsentTester",
				endpoints: {
					testerCreateConsent: createAuthEndpoint(
						"/server/oauth2/consent",
						{
							method: "POST",
							body: z.object({
								clientId: z.string(),
								scopes: z.array(z.string()),
								userId: z.string(),
								requestedUserInfoClaims: z.array(z.string()).optional(),
							}),
							use: [sessionMiddleware],
							metadata: {
								SERVER_ONLY: true,
							},
						},
						async (ctx) => {
							const iat = Math.floor(Date.now() / 1000);
							return (await ctx.context.adapter.create({
								model: "oauthConsent",
								data: {
									createdAt: new Date(iat * 1000),
									updatedAt: new Date(iat * 1000),
									...ctx.body,
								},
							})) as OAuthConsent<Scope[]>;
						},
					),
				},
			} satisfies BetterAuthPlugin,
		],
	});

	const { headers, user } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: {
			customFetchImpl,
			headers,
		},
	});

	let oauthClientNeedsConsent: OAuthClient | null;
	beforeAll(async () => {
		const responseNeedsConsent = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
		expect(responseNeedsConsent?.client_id).toBeDefined();
		oauthClientNeedsConsent = responseNeedsConsent;

		await auth.api.testerCreateConsent({
			headers,
			body: {
				clientId: responseNeedsConsent.client_id,
				userId: user.id,
				scopes: ["openid"],
			},
		});
	});

	it("should re-prompt for consent when stored consent has no resources and a resource is requested", async () => {
		if (!oauthClientNeedsConsent?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClientNeedsConsent.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "legacy-consent-no-resource");
		authUrl.searchParams.set("resource", validResource);
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let consentRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				consentRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(consentRedirectUrl).toContain("/consent");
		expect(consentRedirectUrl).not.toContain(`${redirectUri}?code=`);
	});

	it("should re-prompt for consent when stored consent has no requested UserInfo claim", async () => {
		const dedicatedClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
		if (!dedicatedClient?.client_id) {
			throw Error("unable to create dedicated client");
		}

		await auth.api.testerCreateConsent({
			headers,
			body: {
				clientId: dedicatedClient.client_id,
				userId: user.id,
				scopes: ["openid"],
			},
		});

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", dedicatedClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "userinfo-claim-consent");
		authUrl.searchParams.set(
			"claims",
			JSON.stringify({
				userinfo: {
					email: null,
				},
			}),
		);
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let consentRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				consentRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(consentRedirectUrl).toContain("/consent");
		expect(consentRedirectUrl).not.toContain(`${redirectUri}?code=`);
		const consentUrl = new URL(consentRedirectUrl, authServerBaseUrl);
		expect(JSON.parse(consentUrl.searchParams.get("claims") ?? "{}")).toEqual({
			userinfo: {
				email: null,
			},
		});
	});

	it("should persist multiple resource values onto OAuthConsent.resources", async ({
		onTestFinished,
	}) => {
		if (!oauthClientNeedsConsent?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClientNeedsConsent.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "multiple-resources-persist");
		authUrl.searchParams.append("resource", validResource);
		authUrl.searchParams.append("resource", secondValidResource);
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let consentRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				consentRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(consentRedirectUrl).toContain("/consent");

		vi.stubGlobal("window", {
			location: {
				search: new URL(consentRedirectUrl, authServerBaseUrl).search,
			},
		});
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});

		const consentResult = await client.oauth2.consent(
			{
				accept: true,
			},
			{
				throw: true,
			},
		);

		expect(consentResult.url).toContain(`${redirectUri}?code=`);

		const context = await auth.$context;
		const savedConsent = await context.adapter.findOne<OAuthConsent<Scope[]>>({
			model: "oauthConsent",
			where: [
				{
					field: "clientId",
					value: oauthClientNeedsConsent.client_id,
				},
				{
					field: "userId",
					value: user.id,
				},
			],
		});

		expect(savedConsent?.resources).toEqual([
			validResource,
			secondValidResource,
		]);
	});

	it("should persist only accepted UserInfo claims onto OAuthConsent", async ({
		onTestFinished,
	}) => {
		const dedicatedClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
		if (!dedicatedClient?.client_id) {
			throw Error("unable to create dedicated client");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", dedicatedClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "persist-userinfo-claims");
		authUrl.searchParams.set(
			"claims",
			JSON.stringify({
				userinfo: {
					name: null,
					email: null,
				},
			}),
		);
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let consentRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				consentRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(consentRedirectUrl).toContain("/consent");

		vi.stubGlobal("window", {
			location: {
				search: new URL(consentRedirectUrl, authServerBaseUrl).search,
			},
		});
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});

		const consentResult = await client.oauth2.consent(
			{
				accept: true,
				claims: {
					userinfo: {
						name: null,
					},
				},
			},
			{
				throw: true,
			},
		);

		expect(consentResult.url).toContain(`${redirectUri}?code=`);

		const context = await auth.$context;
		const savedConsent = await context.adapter.findOne<OAuthConsent<Scope[]>>({
			model: "oauthConsent",
			where: [
				{
					field: "clientId",
					value: dedicatedClient.client_id,
				},
				{
					field: "userId",
					value: user.id,
				},
			],
		});

		expect(savedConsent?.requestedUserInfoClaims).toEqual(["name"]);
	});

	it("should return consent_required for prompt=none when requested resource is not covered by prior consent", async () => {
		const dedicatedClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: false,
			},
		});
		if (!dedicatedClient?.client_id) {
			throw Error("unable to create dedicated client");
		}

		await auth.api.testerCreateConsent({
			headers,
			body: {
				clientId: dedicatedClient.client_id,
				userId: user.id,
				scopes: ["openid"],
			},
		});

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", dedicatedClient.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "prompt-none-resource-consent");
		authUrl.searchParams.set("prompt", "none");
		authUrl.searchParams.set("resource", validResource);
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain(redirectUri);
		expect(callbackRedirectUrl).toContain("error=consent_required");
		expect(callbackRedirectUrl).toContain("state=prompt-none-resource-consent");
		expect(callbackRedirectUrl).toContain(
			`iss=${encodeURIComponent(authServerBaseUrl)}`,
		);
		expect(callbackRedirectUrl).not.toContain("/consent");
	});
});

/**
 * Extends the default redirect URI validation with a `*.localhost` pattern that
 * must still match a registered `localhost` URI's port and path. Shared by the
 * sync and async `validateRedirectUri` suites below.
 */
const allowLocalhostSubdomain = (
	uri: string,
	registeredUris: readonly string[],
	defaultResult: boolean,
): boolean => {
	if (defaultResult) return true;
	try {
		const url = new URL(uri);
		if (url.hostname.endsWith(".localhost")) {
			return registeredUris.some((registered) => {
				const registeredUrl = new URL(registered);
				return (
					registeredUrl.hostname === "localhost" &&
					registeredUrl.port === url.port &&
					registeredUrl.pathname === url.pathname
				);
			});
		}
	} catch {
		return false;
	}
	return false;
};

const allowPreviewRedirectUri = (
	uri: string,
	_registeredUris: readonly string[],
	defaultResult: boolean,
): boolean => {
	if (defaultResult) return true;
	if (uri.includes("#")) return false;
	try {
		const url = new URL(uri);
		return (
			url.protocol === "https:" &&
			url.username === "" &&
			url.password === "" &&
			url.hostname.endsWith(".preview.example.com") &&
			url.port === "" &&
			url.pathname === "/api/auth/callback" &&
			url.search === ""
		);
	} catch {
		return false;
	}
};

describe("oauth authorize - custom validateRedirectUri", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const registeredUri = "https://app.example.com/api/auth/callback";
	const previewUri = "https://pr-123.preview.example.com/api/auth/callback";

	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					validateRedirectUri: allowPreviewRedirectUri,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	let oauthClient: OAuthClient | null;
	const providerId = "test";

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		oauthClient = response;
	});

	it("should accept redirect_uri matching custom validation logic", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const codeVerifier = generateRandomString(64);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: previewUri,
			state: "custom-validator-test",
			scopes: ["openid"],
			responseType: "code",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain(previewUri);
		expect(callbackRedirectUrl).toContain("code=");
		expect(callbackRedirectUrl).toContain("state=custom-validator-test");
	});

	it.each([
		{
			name: "a different callback path",
			uri: "https://pr-123.preview.example.com/other-callback",
		},
		{
			name: "a query parameter",
			uri: "https://pr-123.preview.example.com/api/auth/callback?next=/evil",
		},
		{
			name: "an unexpected port",
			uri: "https://pr-123.preview.example.com:8443/api/auth/callback",
		},
		{
			name: "a lookalike host",
			uri: "https://pr-123.preview.example.com.evil.test/api/auth/callback",
		},
	])("should reject $name in a preview redirect URI", async ({ uri }) => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", uri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "unauthorized-test");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain("error=invalid_redirect");
		expect(errorRedirectUrl).not.toContain(uri);
	});

	it("should preserve a registered redirect URI", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", registeredUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "unknown-scope");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				errorRedirectUrl = context.response.headers.get("location") || "";
			},
		});

		expect(errorRedirectUrl).toContain(registeredUri);
		expect(errorRedirectUrl).toContain("error=invalid_scope");
	});

	it("should forward early protocol errors to a custom-validated redirect_uri", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}
		// `request` objects are unsupported; the error is raised before the
		// authorize endpoint's own redirect_uri validation, so error forwarding
		// relies on resolveTrustedRedirectUri honoring the custom validator
		// (RFC 6749 §4.1.2.1).
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", previewUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "early-error-forwarding-test");
		authUrl.searchParams.set("request", "some-request-object");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain(previewUri);
		expect(errorRedirectUrl).toContain("error=request_not_supported");
		expect(errorRedirectUrl).toContain("state=early-error-forwarding-test");
	});
});

describe("oauth authorize - validateRedirectUri error handling", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";

	// URI that triggers the validator to throw - NOT in registered URIs
	// so default validation fails and custom validator is called
	const unregisteredThrowingUri = `${rpBaseUrl}/throw-error-callback`;

	const throwingValidator = (
		uri: string,
		_registeredUris: readonly string[],
		_defaultResult: boolean,
	): boolean => {
		if (uri.includes("throw-error")) {
			throw new Error("Validator intentionally threw");
		}
		return uri === `${rpBaseUrl}/callback`;
	};

	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					validateRedirectUri: throwingValidator,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	let oauthClient: OAuthClient | null;

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				// Only register /callback - NOT the throwing URI
				// This ensures default validation fails and custom validator is called
				redirect_uris: [`${rpBaseUrl}/callback`],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		oauthClient = response;
	});

	it("should fail closed when validator throws an exception", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		// Use unregistered URI that triggers throw - default validation fails first,
		// then custom validator is called and throws
		authUrl.searchParams.set("redirect_uri", unregisteredThrowingUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "validator-throws-test");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain("error=invalid_redirect");
		expect(errorRedirectUrl).not.toContain("throw-error");
	});

	it("should fail closed in the error-forwarding path when validator throws", async () => {
		if (!oauthClient?.client_id) {
			throw Error("beforeAll not run properly");
		}
		// Trigger an early protocol error (`request` object unsupported) with a
		// redirect_uri that makes the validator throw: the error must fall back
		// to the server error page instead of redirecting to the requested URI.
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", unregisteredThrowingUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("state", "error-path-throw-test");
		authUrl.searchParams.set("request", "some-request-object");

		let errorRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				errorRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(errorRedirectUrl).toContain("error=request_not_supported");
		expect(errorRedirectUrl).not.toContain("throw-error");
	});
});

describe("oauth authorize - async validateRedirectUri", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";

	// Same logic as the sync suite, but resolved asynchronously to prove the
	// provider awaits the validator.
	const asyncValidator = async (
		uri: string,
		registeredUris: readonly string[],
		defaultResult: boolean,
	): Promise<boolean> => {
		await new Promise((resolve) => setTimeout(resolve, 10));
		return allowLocalhostSubdomain(uri, registeredUris, defaultResult);
	};

	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					validateRedirectUri: asyncValidator,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	let oauthClient: OAuthClient | null;
	const providerId = "test";
	const registeredUri = `${rpBaseUrl}/callback`;
	const subdomainUri = "http://async-test.localhost:5000/callback";

	beforeAll(async () => {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		expect(response?.client_id).toBeDefined();
		oauthClient = response;
	});

	it("should support async validator returning a Promise", async () => {
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw Error("beforeAll not run properly");
		}
		const codeVerifier = generateRandomString(64);
		const authUrl = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: subdomainUri,
			state: "async-validator-test",
			scopes: ["openid"],
			responseType: "code",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});

		expect(callbackRedirectUrl).toContain("async-test.localhost");
		expect(callbackRedirectUrl).toContain("code=");
		expect(callbackRedirectUrl).toContain("state=async-validator-test");
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc6749.html#section-3.1.2
 */
describe("oauth authorize - custom redirect URI safety", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const registeredUri = "https://app.example.com/api/auth/callback";
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					validateRedirectUri: () => true,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	let clientId: string;

	beforeAll(async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				skip_consent: true,
			},
		});
		clientId = oauthClient.client_id;
	});

	it.each([
		{
			name: "a fragment",
			uri: "https://pr-123.preview.example.com/api/auth/callback#fragment",
		},
		{
			name: "userinfo",
			uri: "https://user@pr-123.preview.example.com/api/auth/callback",
		},
		{ name: "an unsafe scheme", uri: "javascript:alert(1)" },
		{
			name: "HTTP on a public host",
			uri: "http://pr-123.preview.example.com/api/auth/callback",
		},
	])("does not forward early errors to a URI with $name", async ({ uri }) => {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", clientId);
		authUrl.searchParams.set("redirect_uri", uri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("request", "unsupported-request-object");

		let location = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});

		expect(location).toContain(`${authServerBaseUrl}/api/auth/error`);
		expect(location).toContain("error=request_not_supported");
	});

	it("rejects userinfo in a parsed authorization request", async () => {
		const uri = "https://user@pr-123.preview.example.com/api/auth/callback";
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", clientId);
		authUrl.searchParams.set("redirect_uri", uri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", "openid");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let location = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});

		expect(location).toContain(`${authServerBaseUrl}/api/auth/error`);
		expect(location).toContain("error=invalid_redirect");
	});
});

/**
 * Each check `/oauth2/authorize` makes before sign-in reports its error either
 * on the provider error page (client and redirect URI checks) or at the
 * client's redirect URI (request parameter checks). The chain below removes one
 * defect at a time from a request that has all of them, so it also pins the
 * order in which the checks run.
 */
describe("oauth authorize - error destinations and order", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const errorPage = `${authServerBaseUrl}/api/auth/error`;
	const redirectUri = "https://rp.example.com/callback";
	const resource = "https://api.example.com";
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resource],
					enforcePerClientResources: false,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	let publicClientId: string;
	let optionalPkceClientId: string;
	let disabledClientId: string;
	let machineClientId: string;

	beforeAll(async () => {
		const create = (body: Record<string, unknown>) =>
			auth.api.adminCreateOAuthClient({ headers, body });
		const [publicClient, optionalPkceClient, disabledClient, machineClient] =
			await Promise.all([
				create({
					redirect_uris: [redirectUri],
					token_endpoint_auth_method: "none",
					skip_consent: true,
				}),
				create({
					redirect_uris: [redirectUri],
					require_pkce: false,
					skip_consent: true,
				}),
				create({ redirect_uris: [redirectUri], skip_consent: true }),
				create({ grant_types: ["client_credentials"] }),
			]);
		publicClientId = publicClient.client_id;
		optionalPkceClientId = optionalPkceClient.client_id;
		disabledClientId = disabledClient.client_id;
		machineClientId = machineClient.client_id;
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: { client_id: disabledClientId, update: { disabled: true } },
		});
	});

	async function authorize(params: Record<string, string | undefined>) {
		const url = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		for (const [key, value] of Object.entries(params)) {
			if (value !== undefined) url.searchParams.set(key, value);
		}
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});
		return new URL(location);
	}

	function expectError(
		location: URL,
		destination: string,
		error: string,
		description?: string,
	) {
		expect(`${location.origin}${location.pathname}`).toBe(destination);
		expect(location.searchParams.get("error")).toBe(error);
		if (description) {
			expect(location.searchParams.get("error_description")).toBe(description);
		}
		if (destination === redirectUri) {
			expect(location.searchParams.get("state")).toBe("state-1");
			expect(location.searchParams.get("iss")).toBe(
				`${authServerBaseUrl}/api/auth`,
			);
		}
	}

	it("reports client errors on the error page before redirect URI errors", async () => {
		const request = {
			response_type: "code",
			redirect_uri: "http://rp.example.com/callback",
		};
		expectError(
			await authorize({ ...request, client_id: "no-such-client" }),
			errorPage,
			"invalid_client",
			"client not found",
		);
		expectError(
			await authorize({ ...request, client_id: disabledClientId }),
			errorPage,
			"client_disabled",
			"client is disabled",
		);
		expectError(
			await authorize({ ...request, client_id: machineClientId }),
			errorPage,
			"unauthorized_client",
			"client is not authorized to use the authorization_code grant",
		);
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest
	 */
	it("reports a missing redirect URI on the error page", async () => {
		expectError(
			await authorize({
				response_type: "code",
				client_id: publicClientId,
				state: "state-1",
				scope: "openid",
			}),
			errorPage,
			"invalid_redirect",
			"redirect_uri is required",
		);
	});

	it("runs each check in order, one defect at a time", async () => {
		const request: Record<string, string | undefined> = {
			response_type: "code",
			client_id: publicClientId,
			state: "state-1",
			redirect_uri: "http://rp.example.com/callback",
			scope: "openid not-a-scope",
			claims: "{not json",
			resource: "https://unknown.example.com",
		};
		expectError(
			await authorize(request),
			errorPage,
			"invalid_request",
			"Redirect URI must use HTTPS (HTTP allowed only for loopback hosts)",
		);

		request.redirect_uri = "https://rp.example.com/other";
		expectError(
			await authorize(request),
			errorPage,
			"invalid_redirect",
			"invalid redirect uri",
		);

		request.redirect_uri = redirectUri;
		expectError(
			await authorize(request),
			redirectUri,
			"invalid_scope",
			"The following scopes are invalid: not-a-scope",
		);

		request.scope = "profile";
		expectError(
			await authorize(request),
			redirectUri,
			"invalid_request",
			"openid scope must be requested when using the claims parameter",
		);

		request.scope = "openid";
		expectError(
			await authorize(request),
			redirectUri,
			"invalid_request",
			"claims must be a valid Claims request object",
		);

		request.claims = JSON.stringify({
			id_token: { acr: { essential: true, value: "urn:example:mfa" } },
		});
		expectError(
			await authorize(request),
			redirectUri,
			"access_denied",
			"essential acr requirement cannot be met",
		);

		request.claims = undefined;
		expectError(await authorize(request), redirectUri, "invalid_target");

		request.resource = resource;
		expectError(
			await authorize(request),
			redirectUri,
			"invalid_request",
			"pkce is required for public clients",
		);

		request.code_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
		request.code_challenge_method = "S256";
		const approved = await authorize(request);
		expect(`${approved.origin}${approved.pathname}`).toBe(redirectUri);
		expect(approved.searchParams.get("code")).toBeTruthy();
	});

	it("requires both PKCE parameters when the client does not require PKCE", async () => {
		expectError(
			await authorize({
				response_type: "code",
				client_id: optionalPkceClientId,
				state: "state-1",
				redirect_uri: redirectUri,
				scope: "openid",
				code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			}),
			redirectUri,
			"invalid_request",
			"code_challenge and code_challenge_method must both be provided",
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12257
 */
describe("oauth authorize - requireOpenId", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const registeredUri = "https://app.example.com/api/auth/callback";
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					requireOpenId: true,
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	let clientId: string;
	let consentClientId: string;

	beforeAll(async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				skip_consent: true,
			},
		});
		clientId = oauthClient.client_id;
		const consentClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				skip_consent: false,
			},
		});
		consentClientId = consentClient.client_id;
	});

	async function authorize(scope?: string) {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", clientId);
		authUrl.searchParams.set("redirect_uri", registeredUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("state", "require-openid-test");
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");
		if (scope !== undefined) {
			authUrl.searchParams.set("scope", scope);
		}

		let location = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});
		return new URL(location);
	}

	it.each([
		{ name: "no scope", scope: undefined },
		{ name: "an empty scope", scope: "" },
		{ name: "scopes without openid", scope: "profile email" },
	])("redirects invalid_scope to the client for $name", async ({ scope }) => {
		const location = await authorize(scope);

		expect(`${location.origin}${location.pathname}`).toBe(registeredUri);
		expect(location.searchParams.get("error")).toBe("invalid_scope");
		expect(location.searchParams.get("state")).toBe("require-openid-test");
		expect(location.searchParams.get("code")).toBeNull();
	});

	it("issues a code when the request includes openid", async () => {
		const location = await authorize("openid profile");

		expect(`${location.origin}${location.pathname}`).toBe(registeredUri);
		expect(location.searchParams.get("error")).toBeNull();
		expect(location.searchParams.get("code")).toBeTruthy();
		expect(location.searchParams.get("state")).toBe("require-openid-test");
	});

	it("does not leak the error to an unregistered redirect_uri", async () => {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", clientId);
		authUrl.searchParams.set("redirect_uri", "https://evil.example.com/cb");
		authUrl.searchParams.set("response_type", "code");

		let location = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});

		expect(location).toContain(`${authServerBaseUrl}/api/auth/error`);
		expect(location).toContain("error=invalid_redirect");
		expect(location).not.toContain("evil.example.com");
	});

	describe("consent", () => {
		async function startConsent(scope: string) {
			const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
			authUrl.searchParams.set("client_id", consentClientId);
			authUrl.searchParams.set("redirect_uri", registeredUri);
			authUrl.searchParams.set("response_type", "code");
			authUrl.searchParams.set("scope", scope);
			authUrl.searchParams.set("state", "require-openid-consent");
			authUrl.searchParams.set("code_challenge", generateRandomString(43));
			authUrl.searchParams.set("code_challenge_method", "S256");

			let location = "";
			await client.$fetch(authUrl.toString(), {
				headers,
				redirect: "manual",
				onResponse(context) {
					location = context.response.headers.get("location") || "";
				},
			});
			const consentUrl = new URL(location, authServerBaseUrl);
			expect(consentUrl.pathname).toBe("/consent");
			return consentUrl.searchParams.toString();
		}

		it("issues a code when the user accepts a scope that includes openid", async () => {
			const oauthQuery = await startConsent("openid profile email");

			const result = await auth.api.oauth2Consent({
				headers: new Headers(headers),
				body: {
					accept: true,
					scope: "openid profile",
					oauth_query: oauthQuery,
				},
			});

			expect(result.redirect).toBe(true);
			expect(new URL(result.url).searchParams.get("code")).toBeTruthy();
		});

		it("redirects invalid_scope when the user accepts a scope without openid", async () => {
			const oauthQuery = await startConsent("openid profile email");

			const result = await auth.api.oauth2Consent({
				headers: new Headers(headers),
				body: {
					accept: true,
					scope: "profile email",
					oauth_query: oauthQuery,
				},
			});

			const location = new URL(result.url);
			expect(`${location.origin}${location.pathname}`).toBe(registeredUri);
			expect(location.searchParams.get("error")).toBe("invalid_scope");
			expect(location.searchParams.get("state")).toBe("require-openid-consent");
			expect(location.searchParams.get("code")).toBeNull();
		});
	});
});

describe("oauth authorize - without requireOpenId", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const registeredUri = "https://app.example.com/api/auth/callback";
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	it.each([
		{ name: "scopes without openid", scope: "profile" },
		{ name: "no scope", scope: undefined },
	])("keeps serving requests with $name", async ({ scope }) => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [registeredUri],
				skip_consent: true,
			},
		});
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", oauthClient.client_id);
		authUrl.searchParams.set("redirect_uri", registeredUri);
		authUrl.searchParams.set("response_type", "code");
		if (scope !== undefined) {
			authUrl.searchParams.set("scope", scope);
		}
		authUrl.searchParams.set("code_challenge", generateRandomString(43));
		authUrl.searchParams.set("code_challenge_method", "S256");

		let location = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			redirect: "manual",
			onResponse(context) {
				location = context.response.headers.get("location") || "";
			},
		});

		expect(new URL(location).searchParams.get("code")).toBeTruthy();
	});
});

/**
 * A pending authorization code follows its consent: redeeming it needs a
 * stored consent that still covers what the code authorizes. A code that
 * outlives the consent the user removed or narrowed would otherwise mint
 * tokens the user no longer allows.
 *
 * @see https://github.com/better-auth/better-auth/issues/11318
 */
describe("oauth authorize - pending authorization codes follow their consent", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "http://localhost:5000";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/callback/${providerId}`;
	const validResource = "https://myapi.example.com";
	const tokenRequestHeaders = {
		accept: "application/json",
		"content-type": "application/x-www-form-urlencoded",
	};
	// The reference the next authorization request stores its consent under.
	const state: { referenceId?: string } = {};

	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [validResource],
					enforcePerClientResources: false,
					postLogin: {
						page: "/select-organization",
						shouldRedirect: () => false,
						consentReferenceId: () => state.referenceId,
					},
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);

	const { headers, user } = await signInWithTestUser();

	async function createOAuthClient(skipConsent: boolean) {
		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: skipConsent,
			},
		});
		expect(created?.client_id).toBeDefined();
		expect(created?.client_secret).toBeDefined();
		return created;
	}

	let oauthClient: OAuthClient;
	let skipConsentClient: OAuthClient;
	beforeAll(async () => {
		skipConsentClient = await createOAuthClient(true);
	});
	// A client of its own keeps one test's stored consent from reaching another.
	beforeEach(async () => {
		oauthClient = await createOAuthClient(false);
	});

	async function s256Challenge(verifier: string) {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(verifier),
		);
		return base64url.encode(new Uint8Array(digest));
	}

	/** Drives authorize -> consent screen -> accept, returning the issued code. */
	async function authorizeAndConsent(
		stateParam: string,
		{
			scope = "openid",
			resource,
			claims,
			referenceId,
			target = oauthClient,
		}: {
			scope?: string;
			resource?: string;
			claims?: object;
			referenceId?: string;
			target?: OAuthClient;
		} = {},
	) {
		state.referenceId = referenceId;
		const codeVerifier = generateRandomString(43, "a-z", "A-Z", "0-9");
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.searchParams.set("client_id", target.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", scope);
		authUrl.searchParams.set("state", stateParam);
		if (resource) authUrl.searchParams.set("resource", resource);
		if (claims) authUrl.searchParams.set("claims", JSON.stringify(claims));
		authUrl.searchParams.set(
			"code_challenge",
			await s256Challenge(codeVerifier),
		);
		authUrl.searchParams.set("code_challenge_method", "S256");

		let redirect = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				redirect = context.response.headers.get("Location") || "";
			},
		});

		// Once a grant is on file, or the client skips consent, the authorize
		// call issues the code directly, with no consent screen to accept.
		if (redirect.startsWith(redirectUri)) {
			const directCode = new URL(redirect).searchParams.get("code");
			expect(directCode).toBeTruthy();
			return { code: directCode!, codeVerifier, target };
		}

		const consentRedirectUrl = redirect;
		expect(consentRedirectUrl).toContain("/consent");

		vi.stubGlobal("window", {
			location: {
				search: new URL(consentRedirectUrl, authServerBaseUrl).search,
			},
		});
		try {
			const consentResult = await client.oauth2.consent(
				{ accept: true },
				{ headers, throw: true },
			);
			const code = new URL(consentResult.url!).searchParams.get("code");
			expect(code).toBeTruthy();
			return { code: code!, codeVerifier, target };
		} finally {
			vi.unstubAllGlobals();
		}
	}

	function exchange(pending: {
		code: string;
		codeVerifier: string;
		target: OAuthClient;
	}) {
		return client.oauth2.token(
			{
				code: pending.code,
				code_verifier: pending.codeVerifier,
				grant_type: "authorization_code",
				redirect_uri: redirectUri,
				client_id: pending.target.client_id,
			},
			{
				headers: {
					...tokenRequestHeaders,
					// The client registers as `client_secret_basic`.
					authorization: `Basic ${btoa(
						`${pending.target.client_id}:${pending.target.client_secret}`,
					)}`,
				},
			},
		);
	}

	function expectInvalidGrant(
		response: Awaited<ReturnType<typeof exchange>>,
		description: string,
	) {
		expect(response.data?.access_token).toBeUndefined();
		expect(response.error?.status).toBe(400);
		expect(response.error).toMatchObject({
			error: "invalid_grant",
			error_description: description,
		});
	}

	async function findStoredConsent(target = oauthClient) {
		const context = await auth.$context;
		return context.adapter.findOne<OAuthConsent<Scope[]>>({
			model: "oauthConsent",
			where: [
				{ field: "clientId", value: target.client_id },
				{ field: "userId", value: user.id },
			],
		});
	}

	async function updateStoredConsent(
		id: string,
		update: Partial<OAuthConsent<Scope[]>>,
	) {
		const context = await auth.$context;
		await context.adapter.update({
			model: "oauthConsent",
			where: [{ field: "id", value: id }],
			update,
		});
	}

	async function deleteStoredConsent(id: string) {
		const deleted = await client.$fetch("/oauth2/delete-consent", {
			headers,
			method: "POST",
			body: { id },
		});
		expect(deleted.error).toBeNull();
		expect(await findStoredConsent()).toBeNull();
	}

	it("rejects a pending code whose consent was deleted", async () => {
		const pending = await authorizeAndConsent("consent-code-deleted");
		const granted = await findStoredConsent();
		expect(granted?.id).toBeTruthy();

		await deleteStoredConsent(granted!.id);

		expectInvalidGrant(await exchange(pending), "consent revoked");
	});

	it("redeems a pending code after the consent was deleted and given again through another request", async () => {
		const pending = await authorizeAndConsent("consent-code-regranted-a");
		await deleteStoredConsent((await findStoredConsent())!.id);
		const fresh = await authorizeAndConsent("consent-code-regranted-b");
		expect((await findStoredConsent())?.id).toBeTruthy();

		// The user approved the same client and scopes again.
		expect((await exchange(fresh)).error).toBeNull();
		expect((await exchange(pending)).error).toBeNull();
	});

	it("rejects a pending code after its consent is narrowed to drop a scope", async () => {
		const pending = await authorizeAndConsent("consent-code-narrowed", {
			scope: "openid profile",
		});
		const granted = await findStoredConsent();
		expect(granted?.scopes).toContain("profile");

		const narrowed = await client.$fetch("/oauth2/update-consent", {
			headers,
			method: "POST",
			body: { id: granted!.id, update: { scopes: ["openid"] } },
		});
		expect(narrowed.error).toBeNull();

		expectInvalidGrant(
			await exchange(pending),
			"consent no longer covers this authorization",
		);
	});

	it("rejects a pending code after its consent drops the code's resource", async () => {
		const pending = await authorizeAndConsent("consent-code-resource", {
			resource: validResource,
		});
		const granted = await findStoredConsent();
		expect(granted?.resources).toEqual([validResource]);

		await updateStoredConsent(granted!.id, { resources: [] });

		expectInvalidGrant(
			await exchange(pending),
			"consent no longer covers this authorization",
		);
	});

	it("rejects a pending code after its consent drops an accepted UserInfo claim", async () => {
		const pending = await authorizeAndConsent("consent-code-claims", {
			claims: { userinfo: { email: null } },
		});
		const granted = await findStoredConsent();
		expect(granted?.requestedUserInfoClaims).toEqual(["email"]);

		await updateStoredConsent(granted!.id, { requestedUserInfoClaims: [] });

		expectInvalidGrant(
			await exchange(pending),
			"consent no longer covers this authorization",
		);
	});

	it("rejects a pending code when only another reference has a consent", async () => {
		const pending = await authorizeAndConsent("consent-code-reference", {
			referenceId: "org-a",
		});
		const granted = await findStoredConsent();
		expect(granted?.referenceId).toBe("org-a");

		await updateStoredConsent(granted!.id, { referenceId: "org-b" });

		expectInvalidGrant(await exchange(pending), "consent revoked");
	});

	it("still redeems a pending code while its consent is intact", async () => {
		const pending = await authorizeAndConsent("consent-code-intact");
		const tokens = await exchange(pending);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
	});

	it("redeems the code of a client that skips consent, which has no consent to check", async () => {
		const pending = await authorizeAndConsent("consent-code-skip", {
			target: skipConsentClient,
		});
		expect(await findStoredConsent(skipConsentClient)).toBeNull();

		const tokens = await exchange(pending);
		expect(tokens.error).toBeNull();
		expect(tokens.data?.access_token).toBeDefined();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12194
 */
describe("oauth authorize - default scopes when scope is omitted", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const { auth, signInWithTestUser, client } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					scopes: ["openid", "profile", "files:read", "members:write"],
					clientRegistrationDefaultScopes: ["openid", "files:read"],
					clientRegistrationAllowedScopes: [
						"openid",
						"files:read",
						"members:write",
					],
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	async function assignedScopeFor(clientId: string) {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: "http://localhost:5000/callback",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		}).toString();

		let loginRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(loginRedirectUrl).toContain("/login");
		const redirectUrl = new URL(loginRedirectUrl, authServerBaseUrl);
		return redirectUrl.searchParams.get("scope") ?? "";
	}

	it("falls back to the operator default scopes, not the client's whole persisted set", async () => {
		const registered = await client.oauth2.register(
			{
				redirect_uris: ["http://localhost:5000/callback"],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
			{ headers },
		);
		expect(registered.error).toBeNull();
		// Registration persists the union of defaults and allowed scopes as the
		// client's capability set.
		expect(registered.data?.scope?.split(" ")).toEqual([
			"openid",
			"files:read",
			"members:write",
		]);

		const assignedScope = await assignedScopeFor(registered.data!.client_id);
		expect(assignedScope.split(" ")).toEqual(["openid", "files:read"]);
		expect(assignedScope).not.toContain("members:write");
	});

	it("intersects the defaults with a narrowed persisted set", async () => {
		const registered = await client.oauth2.register(
			{
				redirect_uris: ["http://localhost:5000/callback"],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
			{ headers },
		);
		expect(registered.error).toBeNull();
		// The operator later narrows the client's persisted set, dropping one of
		// the default scopes it was registered with.
		await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: registered.data!.client_id,
				update: { scope: "openid members:write" },
			},
		});

		const assignedScope = await assignedScopeFor(registered.data!.client_id);
		expect(assignedScope).toBe("openid");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12194
 */
describe("oauth authorize - empty registration default scopes", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const { signInWithTestUser, client } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					scopes: ["openid", "profile", "files:read", "members:write"],
					clientRegistrationDefaultScopes: [],
					clientRegistrationAllowedScopes: [
						"openid",
						"files:read",
						"members:write",
					],
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	it("assigns no scopes when the operator configured an empty default list", async () => {
		const registered = await client.oauth2.register(
			{
				redirect_uris: ["http://localhost:5000/callback"],
				token_endpoint_auth_method: "client_secret_post",
				application_type: "native",
			},
			{ headers },
		);
		expect(registered.error).toBeNull();

		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: registered.data!.client_id,
			redirect_uri: "http://localhost:5000/callback",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		}).toString();

		let loginRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(loginRedirectUrl).toContain("/login");
		const redirectUrl = new URL(loginRedirectUrl, authServerBaseUrl);
		const assignedScope = redirectUrl.searchParams.get("scope") ?? "";
		expect(assignedScope).toBe("");
	});
});

describe("oauth authorize - scope omitted without registration default scopes", async () => {
	const authServerBaseUrl = "http://localhost:3000";
	const redirectUri = "http://localhost:5000/callback";
	const { auth, signInWithTestUser, client } = await getTestInstance(
		{
			baseURL: authServerBaseUrl,
			plugins: [
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "profile", "files:read", "members:write"],
				}),
				jwt(),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();

	async function assignedScopeFor(clientId: string, scope?: string) {
		const authUrl = new URL(`${authServerBaseUrl}/api/auth/oauth2/authorize`);
		authUrl.search = new URLSearchParams({
			response_type: "code",
			client_id: clientId,
			redirect_uri: redirectUri,
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
			...(scope === undefined ? {} : { scope }),
		}).toString();

		let loginRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				loginRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		expect(loginRedirectUrl).toContain("/login");
		return new URL(loginRedirectUrl, authServerBaseUrl).searchParams.get(
			"scope",
		);
	}

	it("gives a client with no stored scopes every scope the provider defines", async () => {
		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: { redirect_uris: [redirectUri], application_type: "native" },
		});

		expect(await assignedScopeFor(created.client_id)).toBe(
			"openid profile files:read members:write",
		);
	});

	it("gives a client its whole stored scope set", async () => {
		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				scope: "openid files:read",
			},
		});

		expect(await assignedScopeFor(created.client_id)).toBe("openid files:read");
	});

	it("keeps an explicit scope as sent", async () => {
		const created = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				scope: "openid files:read members:write",
			},
		});

		expect(await assignedScopeFor(created.client_id, "files:read")).toBe(
			"files:read",
		);
	});
});

/**
 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2.1
 */
describe("oauth authorize - authorization code vetoed by a verification hook", () => {
	it("redirects with server_error instead of a code that was not stored", async () => {
		const authServerBaseUrl = "http://localhost:3000";
		const redirectUri = "http://localhost:5000/api/auth/callback/test";
		const veto = { active: false };
		const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				databaseHooks: {
					verification: {
						create: {
							async before() {
								return veto.active ? false : undefined;
							},
						},
					},
				},
				plugins: [
					oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
					jwt(),
				],
			},
		);
		const { headers } = await signInWithTestUser();
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				skip_consent: true,
			},
		});
		const client = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: authServerBaseUrl,
			fetchOptions: { customFetchImpl, headers },
		});
		const authUrl = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
			},
			redirectURI: redirectUri,
			state: "vetoed-state",
			scopes: ["openid"],
			responseType: "code",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			codeVerifier: generateRandomString(64),
		});
		veto.active = true;

		let location = "";
		await client.$fetch(authUrl.toString(), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});

		const callback = new URL(location);
		expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
		expect(callback.searchParams.get("error")).toBe("server_error");
		expect(callback.searchParams.get("state")).toBe("vetoed-state");
		expect(callback.searchParams.get("iss")).toBe(
			`${authServerBaseUrl}/api/auth`,
		);
		expect(callback.searchParams.has("code")).toBe(false);
	});
});
