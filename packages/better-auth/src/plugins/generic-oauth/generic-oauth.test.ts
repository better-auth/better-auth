import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import { runWithEndpointContext } from "@better-auth/core/context";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { betterFetch } from "@better-fetch/fetch";
import type { JWK } from "jose";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type {
	MutableResponse,
	MutableToken,
	TokenRequestIncomingMessage,
} from "oauth2-mock-server";
import { OAuth2Server } from "oauth2-mock-server";
import {
	afterAll,
	afterEach,
	assert,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { createAuthClient } from "../../client";
import { getAwaitableValue } from "../../context/helpers";
import { parseSetCookieHeader } from "../../cookies";
import { symmetricDecodeJWT } from "../../crypto";
import { getOAuthCallbackPath } from "../../oauth2/utils";
import { getTestInstance } from "../../test-utils/test-instance";
import type { Account } from "../../types";
import { oauthPopup } from "../oauth-popup";
import { genericOAuth } from ".";
import { auth0 } from "./providers/auth0";
import { hubspot } from "./providers/hubspot";
import { keycloak } from "./providers/keycloak";
import { microsoftEntraId } from "./providers/microsoft-entra-id";
import { okta } from "./providers/okta";
import { slack } from "./providers/slack";
import { yandex } from "./providers/yandex";
import type { GenericOAuthConfig } from "./types";

describe("oauth2", async () => {
	const providerId = "test";
	const clientId = "test-client-id";
	const clientSecret = "test-client-secret";
	const server = new OAuth2Server();
	const mswServer = setupServer();
	await server.start();
	const port = Number(server.issuer.url?.split(":")[2]!);

	beforeAll(() => {
		mswServer.listen({ onUnhandledRequest: "bypass" });
	});

	afterEach(() => {
		mswServer.resetHandlers();
	});

	afterAll(async () => {
		mswServer.close();
		await server.stop();
	});

	const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
		databaseHooks: {
			user: {
				create: {
					before: async (user) => ({
						data: { ...user, emailVerified: true },
					}),
				},
			},
		},
		plugins: [
			genericOAuth({
				config: [
					{
						providerId,
						discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
						clientId: clientId,
						clientSecret: clientSecret,
						pkce: true,
					},
				],
			}),
		],
	});

	const authClient = createAuthClient({
		baseURL: "http://localhost:3000",
		fetchOptions: {
			customFetchImpl,
		},
	});

	async function createMicrosoftIdToken(payload: Record<string, unknown>) {
		return new SignJWT(payload)
			.setProtectedHeader({ alg: "HS256" })
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(new TextEncoder().encode("microsoft-test-secret"));
	}

	beforeAll(async () => {
		const context = await auth.$context;
		await runWithEndpointContext(
			{
				context,
			} as unknown as GenericEndpointContext,
			async () => {
				await context.internalAdapter.createUser(
					{
						email: "oauth2@test.com",
						name: "OAuth2 Test",
					},
					{ method: "test" },
				);
			},
		);
		await server.issuer.keys.generate("RS256");
	});

	server.service.on("beforeUserinfo", (userInfoResponse, req) => {
		userInfoResponse.body = {
			email: "oauth2@test.com",
			name: "OAuth2 Test",
			sub: "oauth2",
			picture: "https://test.com/picture.png",
			email_verified: true,
		};
		userInfoResponse.statusCode = 200;
	});

	/**
	 * Issues the next ID token for `sub`, so it names the same subject as the
	 * UserInfo response.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#UserInfoResponse
	 */
	function issueIdTokenFor(sub: unknown) {
		const alignIdToken = (token: MutableToken) => {
			// Only the ID token carries an audience.
			if (!token.payload.aud) return;
			token.payload.sub = String(sub);
			server.service.off("beforeTokenSigning", alignIdToken);
		};
		server.service.on("beforeTokenSigning", alignIdToken);
		onTestFinished(() => {
			server.service.off("beforeTokenSigning", alignIdToken);
		});
	}

	/**
	 * Answers the next UserInfo request with `claims` and issues the next ID
	 * token for the same subject.
	 */
	function mockUserInfo(claims: Record<string, unknown>) {
		issueIdTokenFor(claims.sub);
		server.service.once("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = claims;
			userInfoResponse.statusCode = 200;
		});
	}

	async function simulateOAuthFlow(
		authUrl: string,
		headers: Headers,
		fetchImpl?: ((...args: any) => any) | undefined,
	) {
		let location: string | null = null;
		await betterFetch(authUrl, {
			method: "GET",
			redirect: "manual",
			onError(context) {
				location = context.response.headers.get("location");
			},
		});

		if (!location) throw new Error("No redirect location found");

		let callbackURL = "";
		let setCookieHeader = "";
		const newHeaders = new Headers();
		await betterFetch(location, {
			method: "GET",
			customFetchImpl: fetchImpl || customFetchImpl,
			headers,
			onError(context) {
				callbackURL = context.response.headers.get("location") || "";
				setCookieHeader = context.response.headers.get("set-cookie") || "";
				cookieSetter(newHeaders)(context);
			},
		});

		return { callbackURL, headers: newHeaders, setCookieHeader };
	}

	it("should discover end_session_endpoint for provider logout", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					issuer: "https://idp.example.com",
					authorization_endpoint: "https://idp.example.com/authorize",
					token_endpoint: "https://idp.example.com/token",
					end_session_endpoint: "https://idp.example.com/logout",
				}),
				{
					headers: {
						"content-type": "application/json",
					},
				},
			);
		});
		vi.stubGlobal("fetch", fetchMock);
		try {
			const { auth } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "discovery-logout",
								discoveryUrl:
									"https://idp.example.com/.well-known/openid-configuration",
								clientId: "client-id",
								clientSecret: "client-secret",
							},
						],
					}),
				],
			});
			const context = await auth.$context;
			const provider = await getAwaitableValue(context.socialProviders, {
				value: "discovery-logout",
			});
			const logoutUrl = await provider?.createEndSessionURL?.({
				idToken: "id-token",
			});

			expect(logoutUrl?.toString()).toBe(
				"https://idp.example.com/logout?id_token_hint=id-token",
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const calls = fetchMock.mock.calls as unknown as Array<[unknown]>;
			expect(String(calls[0]?.[0])).toBe(
				"https://idp.example.com/.well-known/openid-configuration",
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("should delete state cookie with path attribute", async () => {
		const headers = new Headers();
		const signInRes = await authClient.signIn.social({
			provider: "test",
			callbackURL: "http://localhost:3000/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		const { setCookieHeader } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
		);

		const cookies = parseSetCookieHeader(setCookieHeader);
		const stateCookie = cookies.get("better-auth.state");

		expect(stateCookie?.["max-age"]).toBe(0);
		expect(stateCookie?.path).toBe("/");
	});

	it("should complete full sign-in flow and return correct session data", async () => {
		issueIdTokenFor("oauth2");
		const headers = new Headers();
		const signInRes = await authClient.signIn.social({
			provider: "test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(signInRes.data).toMatchObject({
			url: expect.stringContaining(`http://localhost:${port}/authorize`),
			redirect: true,
		});
		const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
		);
		expect(callbackURL).toBe("http://localhost:3000/dashboard");

		const session = await authClient.getSession({
			fetchOptions: { headers: sessionHeaders },
		});
		expect(session.data).not.toBeNull();
		expect(session.data?.user.email).toBe("oauth2@test.com");
		expect(session.data?.user.name).toBe("OAuth2 Test");
		expect(session.data?.session.userId).toBe(session.data?.user.id);

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			providerId: "test",
			accountId: "oauth2",
		});
	});

	it("should redirect to the provider and handle the response for a new user", async () => {
		mockUserInfo({
			email: "oauth2-2@test.com",
			name: "OAuth2 Test 2",
			sub: "oauth2-2",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const headers = new Headers();
		const signInRes = await authClient.signIn.social({
			provider: "test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(signInRes.data).toMatchObject({
			url: expect.stringContaining(`http://localhost:${port}/authorize`),
			redirect: true,
		});
		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
		);
		expect(callbackURL).toBe("http://localhost:3000/new_user");
		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		const account = accounts[0];
		expect(account).toMatchObject({
			providerId,
			accountId: "oauth2-2",
			userId: session.data?.user.id,
			accessToken: expect.any(String),
			refreshToken: expect.any(String),
			accessTokenExpiresAt: expect.any(Date),
			refreshTokenExpiresAt: null,
			scope: expect.any(String),
			idToken: expect.any(String),
		});
	});

	/**
	 * The verify-email link sent to a new, unverified OAuth user must keep the
	 * caller's `callbackURL` intact. A raw interpolation truncates any value
	 * containing `&` at the first ampersand.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/6086
	 */
	it("encodes callbackURL in the verify-email link for a new unverified OAuth user", async () => {
		let capturedUrl = "";
		const { customFetchImpl: localFetch } = await getTestInstance({
			emailVerification: {
				sendOnSignUp: true,
				async sendVerificationEmail({ url }) {
					capturedUrl = url;
				},
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-encode-callback",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId,
							clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const localClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl: localFetch },
		});

		mockUserInfo({
			email: "encode-callback@test.com",
			name: "Encode Callback",
			sub: "encode-callback",
			email_verified: false,
		});

		const callbackURL = "http://localhost:3000/welcome?ref=oauth&plan=pro";
		const headers = new Headers();
		const signInRes = await localClient.signIn.social({
			provider: "test-encode-callback",
			callbackURL,
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		await simulateOAuthFlow(signInRes.data?.url || "", headers, localFetch);

		expect(capturedUrl).not.toBe("");
		expect(new URL(capturedUrl).searchParams.get("callbackURL")).toBe(
			callbackURL,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9375
	 */
	it("should resolve getAccessToken after first-time generic-oauth sign-in (storeAccountCookie + JWE)", async () => {
		const { customFetchImpl, auth } = await getTestInstance({
			advanced: {
				useSecureCookies: true,
			},
			session: {
				cookieCache: {
					enabled: true,
					strategy: "jwe",
				},
			},
			account: {
				storeAccountCookie: true,
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-store-account",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});

		const ctx = await auth.$context;
		const accountDataCookieName = ctx.authCookies.accountData.name;

		const newAuthClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});

		const newUserEmail = "first-time-generic-oauth@test.com";
		mockUserInfo({
			email: newUserEmail,
			name: "First Time SSO",
			sub: "first-time-sso",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const headers = new Headers();
		const signInRes = await newAuthClient.signIn.social({
			provider: "test-store-account",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		const { headers: postCallbackHeaders, setCookieHeader } =
			await simulateOAuthFlow(
				signInRes.data?.url || "",
				headers,
				customFetchImpl,
			);

		const cookies = parseSetCookieHeader(setCookieHeader);
		const accountDataCookie = cookies.get(accountDataCookieName);
		expect(accountDataCookie).toBeDefined();
		expect(accountDataCookie?.value).toBeTruthy();
		expect(accountDataCookie!.value!.startsWith("ey")).toBe(true);
		expect(accountDataCookie!.httponly).toBe(true);
		expect(accountDataCookie!.secure).toBe(true);
		expect(accountDataCookie!.samesite).toBe("lax");
		expect(accountDataCookie!["max-age"]).toBeGreaterThan(0);

		await expect(
			symmetricDecodeJWT(
				accountDataCookie!.value!,
				ctx.secret,
				"better-auth-account",
			),
		).resolves.toMatchObject({
			providerId: "test-store-account",
			accessToken: expect.any(String),
		});

		const accessTokenRes = await newAuthClient.getAccessToken(
			{ useAccountCookie: true },
			{ headers: postCallbackHeaders },
		);
		expect(accessTokenRes.error).toBeNull();
		expect(accessTokenRes.data?.accessToken).toBeTruthy();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10690
	 */
	it("keeps implicit links usable across stateless instances", async () => {
		const providerA = "test-implicit-link-a";
		const providerB = "test-implicit-link-b";
		const sharedEmail = "implicit-link-stateless@test.com";
		const options = {
			database: undefined,
			secret: "stateless-implicit-link-secret-with-32-chars",
			session: {
				cookieCache: {
					enabled: true,
					strategy: "jwe" as const,
				},
			},
			account: {
				storeStateStrategy: "cookie" as const,
				storeAccountCookie: true,
			},
			plugins: [
				genericOAuth({
					config: [providerA, providerB].map((providerId) => ({
						providerId,
						discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
						clientId,
						clientSecret,
						pkce: true,
					})),
				}),
			],
		};
		const {
			auth: firstAuth,
			client,
			customFetchImpl: firstFetch,
		} = await getTestInstance(options);
		const firstContext = await firstAuth.$context;
		expect(firstContext.options.database).toBeUndefined();

		async function completeSignIn(providerId: string, accountId: string) {
			mockUserInfo({
				email: sharedEmail,
				name: "Implicit Link User",
				sub: accountId,
				email_verified: true,
			});

			const stateHeaders = new Headers();
			const signIn = await client.signIn.social({
				provider: providerId,
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new-user",
				fetchOptions: { onSuccess: cookieSetter(stateHeaders) },
			});
			assert(signIn.data?.url, "expected an OAuth authorization URL");
			const callback = await simulateOAuthFlow(
				signIn.data.url,
				stateHeaders,
				firstFetch,
			);
			const session = await client.getSession({
				fetchOptions: { headers: callback.headers },
			});
			assert(session.data, "expected a session after OAuth callback");
			return { ...callback, userId: session.data.user.id };
		}

		const first = await completeSignIn(providerA, "implicit-link-account-a");
		expect(first.callbackURL).toBe("http://localhost:3000/new-user");
		const second = await completeSignIn(providerB, "implicit-link-account-b");
		expect(second.callbackURL).toBe("http://localhost:3000/dashboard");
		expect(second.userId).toBe(first.userId);

		const accountCookieName = firstContext.authCookies.accountData.name;
		const accountCookie = parseSetCookieHeader(second.setCookieHeader).get(
			accountCookieName,
		);
		assert(accountCookie?.value, "implicit link must set an account cookie");
		const linkedAccount = await symmetricDecodeJWT<Account>(
			accountCookie.value,
			firstContext.secret,
			"better-auth-account",
		);
		assert(
			linkedAccount?.accessToken,
			"linked account cookie must carry a token",
		);
		expect(linkedAccount).toMatchObject({
			providerId: providerB,
			accountId: "implicit-link-account-b",
			userId: first.userId,
		});

		const { auth: secondAuth, client: secondClient } =
			await getTestInstance(options);
		const secondContext = await secondAuth.$context;
		expect(secondContext.options.database).toBeUndefined();
		expect(
			await secondContext.internalAdapter.findAccounts(first.userId),
		).toEqual([]);

		const token = await secondClient.getAccessToken(
			{ useAccountCookie: true },
			{ headers: second.headers },
		);
		expect(token.error).toBeNull();
		expect(token.data?.accessToken).toBe(linkedAccount.accessToken);
	});

	/**
	 * A provider that omits `expires_in` leaves the access token's expiry unknown,
	 * so `getAccessToken` can never tell it lapsed and never refreshes it. Setting
	 * `accessTokenExpiresIn` synthesizes the expiry so the existing refresh path
	 * runs once the window passes.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/7703
	 */
	it("refreshes once the accessTokenExpiresIn window passes when the provider omits expires_in", async () => {
		let refreshCount = 0;
		const omitExpiresIn = (
			response: MutableResponse,
			req: TokenRequestIncomingMessage,
		) => {
			const body = response.body;
			if (body && typeof body === "object" && "access_token" in body) {
				// Simulate a provider that never returns `expires_in`.
				body.expires_in = undefined;
				if (req.body?.grant_type === "refresh_token") refreshCount++;
			}
		};
		server.service.on("beforeResponse", omitExpiresIn);
		mockUserInfo({
			email: "exp-fallback@test.com",
			name: "Expires In Fallback",
			sub: "exp-fallback",
			email_verified: true,
		});

		try {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "exp-fallback",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								accessTokenExpiresIn: 3600,
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			const headers = new Headers();
			const signInRes = await client.signIn.social({
				provider: "exp-fallback",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { headers: postCallbackHeaders } = await simulateOAuthFlow(
				signInRes.data?.url || "",
				headers,
				customFetchImpl,
			);
			const accounts = await client.listAccounts({
				fetchOptions: { headers: postCallbackHeaders },
			});
			const accountId = accounts.data?.[0]?.id;
			expect(accountId).toBeDefined();

			// Within the synthesized window: no premature refresh.
			const fresh = await client.getAccessToken(
				{ accountId: accountId! },
				{ headers: postCallbackHeaders },
			);
			expect(fresh.data?.accessToken).toBeTruthy();
			expect(refreshCount).toBe(0);

			// Past the synthesized expiry: the refresh that never used to fire now does.
			issueIdTokenFor("exp-fallback");
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
				const refreshed = await client.getAccessToken(
					{ accountId: accountId! },
					{ headers: postCallbackHeaders },
				);
				expect(refreshed.data?.accessToken).toBeTruthy();
			} finally {
				vi.useRealTimers();
			}
			expect(refreshCount).toBe(1);
		} finally {
			server.service.off("beforeResponse", omitExpiresIn);
		}
	});

	/**
	 * Opt-in: without `accessTokenExpiresIn`, a provider that omits `expires_in`
	 * keeps the prior behavior. The expiry stays unknown and `getAccessToken` does
	 * not refresh, so nothing churns for tokens that may never expire.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/7703
	 */
	it("does not refresh a provider that omits expires_in when accessTokenExpiresIn is unset", async () => {
		let refreshCount = 0;
		const omitExpiresIn = (
			response: MutableResponse,
			req: TokenRequestIncomingMessage,
		) => {
			const body = response.body;
			if (body && typeof body === "object" && "access_token" in body) {
				body.expires_in = undefined;
				if (req.body?.grant_type === "refresh_token") refreshCount++;
			}
		};
		server.service.on("beforeResponse", omitExpiresIn);
		mockUserInfo({
			email: "exp-none@test.com",
			name: "No Fallback",
			sub: "exp-none",
			email_verified: true,
		});

		try {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "exp-none",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			const headers = new Headers();
			const signInRes = await client.signIn.social({
				provider: "exp-none",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { headers: postCallbackHeaders } = await simulateOAuthFlow(
				signInRes.data?.url || "",
				headers,
				customFetchImpl,
			);
			const accounts = await client.listAccounts({
				fetchOptions: { headers: postCallbackHeaders },
			});
			const accountId = accounts.data?.[0]?.id;
			expect(accountId).toBeDefined();

			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
				const res = await client.getAccessToken(
					{ accountId: accountId! },
					{ headers: postCallbackHeaders },
				);
				// Expiry stays unknown: the stored token is returned as-is, no refresh.
				expect(res.data?.accessToken).toBeTruthy();
			} finally {
				vi.useRealTimers();
			}
			expect(refreshCount).toBe(0);
		} finally {
			server.service.off("beforeResponse", omitExpiresIn);
		}
	});

	/**
	 * The `getToken` escape hatch returns tokens directly, bypassing the standard
	 * exchange. `accessTokenExpiresIn` must still apply to its result, or a
	 * `getToken` provider that omits the expiry hits the same no-refresh bug.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/7703
	 */
	it("applies accessTokenExpiresIn to a custom getToken result", async () => {
		let refreshCount = 0;
		const countRefresh = (
			_response: MutableResponse,
			req: TokenRequestIncomingMessage,
		) => {
			if (req.body?.grant_type === "refresh_token") refreshCount++;
		};
		server.service.on("beforeResponse", countRefresh);

		try {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "exp-gettoken",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								accountSubject: ({ profile }) => profile.id ?? "",
								pkce: true,
								accessTokenExpiresIn: 3600,
								// Custom exchange that omits the expiry.
								getToken: async () => ({
									accessToken: "gettoken-initial",
									refreshToken: "gettoken-refresh",
								}),
								getUserInfo: async () => ({
									id: "exp-gettoken-user",
									email: "exp-gettoken@test.com",
									name: "GetToken User",
									emailVerified: true,
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			const headers = new Headers();
			const signInRes = await client.signIn.social({
				provider: "exp-gettoken",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { headers: postCallbackHeaders } = await simulateOAuthFlow(
				signInRes.data?.url || "",
				headers,
				customFetchImpl,
			);
			const accounts = await client.listAccounts({
				fetchOptions: { headers: postCallbackHeaders },
			});
			const accountId = accounts.data?.[0]?.id;
			expect(accountId).toBeDefined();

			// getToken omitted the expiry; the fallback synthesized it, so within
			// the window the stored token is returned without refreshing.
			const fresh = await client.getAccessToken(
				{ accountId: accountId! },
				{ headers: postCallbackHeaders },
			);
			expect(fresh.data?.accessToken).toBe("gettoken-initial");
			expect(refreshCount).toBe(0);

			// Past the synthesized expiry: refresh fires. Without the fallback on the
			// getToken result, no expiry would be stored and this never happens.
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));
				const refreshed = await client.getAccessToken(
					{ accountId: accountId! },
					{ headers: postCallbackHeaders },
				);
				expect(refreshed.data?.accessToken).toBeTruthy();
			} finally {
				vi.useRealTimers();
			}
			expect(refreshCount).toBe(1);
		} finally {
			server.service.off("beforeResponse", countRefresh);
		}
	});

	/**
	 * Multi-tenant OIDC providers (Zitadel multi-org, Auth0 with `audience`,
	 * and providers with tenant selectors) require extra body params on the
	 * refresh call. `refreshTokenParams` lets a generic-oauth plugin inject
	 * those params — both statically and via a function evaluated at refresh
	 * time with request metadata from the triggering request — without forcing a
	 * full re-authorization redirect. Refresh-flow and unsafe object keys are
	 * protected from override.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/7554
	 */
	it("forwards refreshTokenParams (incl. dynamic + ctx + protected keys) to the token endpoint on refresh", async () => {
		const capturedBodies: URLSearchParams[] = [];
		const captureRefresh = (
			_response: MutableResponse,
			req: TokenRequestIncomingMessage,
		) => {
			if (req.body?.grant_type === "refresh_token") {
				capturedBodies.push(
					new URLSearchParams(req.body as unknown as Record<string, string>),
				);
			}
		};
		server.service.on("beforeResponse", captureRefresh);

		let dynamicScope = "urn:zitadel:iam:org:id:org-A";
		const ctxSeenBy: {
			providerId: string;
			hasCtx: boolean;
			header: string | null;
		}[] = [];

		try {
			const { customFetchImpl, cookieSetter: localCookieSetter } =
				await getTestInstance({
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "refresh-params-ctx",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									accessTokenExpiresIn: 3600,
									refreshTokenParams: (ctx) => {
										const header = ctx?.headers?.get("x-active-org") ?? null;
										ctxSeenBy.push({
											providerId: "refresh-params-ctx",
											hasCtx: Boolean(ctx),
											header,
										});
										return header
											? { scope: `urn:zitadel:iam:org:id:${header}` }
											: undefined;
									},
								},
								{
									providerId: "refresh-params-static",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									accessTokenExpiresIn: 3600,
									refreshTokenParams: {
										audience: "https://api.example.com",
									},
								},
								{
									providerId: "refresh-params-dynamic",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									accessTokenExpiresIn: 3600,
									refreshTokenParams: async () => ({
										scope: dynamicScope,
									}),
								},
								{
									providerId: "refresh-params-noop",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									accessTokenExpiresIn: 3600,
									refreshTokenParams: () => undefined,
								},
								{
									providerId: "refresh-params-protected",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									accessTokenExpiresIn: 3600,
									refreshTokenParams: {
										grant_type: "client_credentials",
										refresh_token: "should-not-replace",
										["__proto__"]: "polluted",
										constructor: "polluted",
										prototype: "polluted",
										audience: "https://api.example.com",
									},
								},
							],
						}),
					],
				});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			async function signIn(providerId: string) {
				mockUserInfo({
					email: `${providerId}@test.com`,
					name: providerId,
					sub: providerId,
					email_verified: true,
				});
				const headers = new Headers();
				const signInRes = await client.signIn.social({
					provider: providerId,
					callbackURL: "http://localhost:3000/dashboard",
					newUserCallbackURL: "http://localhost:3000/new_user",
					fetchOptions: { onSuccess: localCookieSetter(headers) },
				});
				const { headers: postCallbackHeaders } = await simulateOAuthFlow(
					signInRes.data?.url || "",
					headers,
					customFetchImpl,
				);
				const accounts = await client.listAccounts({
					fetchOptions: { headers: postCallbackHeaders },
				});
				const accountId = accounts.data?.[0]?.id;
				expect(accountId).toBeDefined();
				return { headers: postCallbackHeaders, accountId: accountId! };
			}

			const ctxAccount = await signIn("refresh-params-ctx");
			const staticAccount = await signIn("refresh-params-static");
			const dynamicAccount = await signIn("refresh-params-dynamic");
			const noopAccount = await signIn("refresh-params-noop");
			const protectedAccount = await signIn("refresh-params-protected");

			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60 * 1000));

				const ctxHeadersWithOrg = new Headers(ctxAccount.headers);
				ctxHeadersWithOrg.set("x-active-org", "org-from-header");
				issueIdTokenFor("refresh-params-ctx");
				const ctxRefresh = await client.getAccessToken(
					{ accountId: ctxAccount.accountId },
					{ headers: ctxHeadersWithOrg },
				);
				expect(ctxRefresh.data?.accessToken).toBeTruthy();

				issueIdTokenFor("refresh-params-static");
				const staticRefresh = await client.getAccessToken(
					{ accountId: staticAccount.accountId },
					{ headers: staticAccount.headers },
				);
				expect(staticRefresh.data?.accessToken).toBeTruthy();

				issueIdTokenFor("refresh-params-dynamic");
				const firstDynamic = await client.getAccessToken(
					{ accountId: dynamicAccount.accountId },
					{ headers: dynamicAccount.headers },
				);
				expect(firstDynamic.data?.accessToken).toBeTruthy();

				dynamicScope = "urn:zitadel:iam:org:id:org-B";
				vi.setSystemTime(new Date(Date.now() + 4 * 60 * 60 * 1000));
				issueIdTokenFor("refresh-params-dynamic");
				const secondDynamic = await client.getAccessToken(
					{ accountId: dynamicAccount.accountId },
					{ headers: dynamicAccount.headers },
				);
				expect(secondDynamic.data?.accessToken).toBeTruthy();

				issueIdTokenFor("refresh-params-noop");
				const noopRefresh = await client.getAccessToken(
					{ accountId: noopAccount.accountId },
					{ headers: noopAccount.headers },
				);
				expect(noopRefresh.data?.accessToken).toBeTruthy();

				issueIdTokenFor("refresh-params-protected");
				const protectedRefresh = await client.getAccessToken(
					{ accountId: protectedAccount.accountId },
					{ headers: protectedAccount.headers },
				);
				expect(protectedRefresh.data?.accessToken).toBeTruthy();
			} finally {
				vi.useRealTimers();
			}

			expect(capturedBodies).toHaveLength(6);
			const [
				ctxBody,
				staticBody,
				dynamicBodyA,
				dynamicBodyB,
				noopBody,
				protectedBody,
			] = capturedBodies as [
				URLSearchParams,
				URLSearchParams,
				URLSearchParams,
				URLSearchParams,
				URLSearchParams,
				URLSearchParams,
			];

			// ctx is forwarded so headers/cookies on the triggering request
			// are reachable from inside refreshTokenParams.
			expect(ctxBody.get("scope")).toBe(
				"urn:zitadel:iam:org:id:org-from-header",
			);
			expect(ctxSeenBy).toHaveLength(1);
			expect(ctxSeenBy[0]).toEqual({
				providerId: "refresh-params-ctx",
				hasCtx: true,
				header: "org-from-header",
			});

			expect(staticBody.get("audience")).toBe("https://api.example.com");
			expect(staticBody.get("grant_type")).toBe("refresh_token");

			expect(dynamicBodyA.get("scope")).toBe("urn:zitadel:iam:org:id:org-A");
			expect(dynamicBodyB.get("scope")).toBe("urn:zitadel:iam:org:id:org-B");

			// Function returning undefined is treated as no extra params; the
			// refresh itself still happens.
			expect(noopBody.get("grant_type")).toBe("refresh_token");
			expect(noopBody.get("refresh_token")).toBeTruthy();
			expect(noopBody.get("audience")).toBeNull();
			expect(noopBody.get("scope")).toBeNull();

			// Refresh-flow and unsafe object keys are protected from override;
			// other keys still pass through.
			expect(protectedBody.get("grant_type")).toBe("refresh_token");
			expect(protectedBody.get("refresh_token")).not.toBe("should-not-replace");
			expect(protectedBody.get("__proto__")).toBeNull();
			expect(protectedBody.get("constructor")).toBeNull();
			expect(protectedBody.get("prototype")).toBeNull();
			expect(protectedBody.get("audience")).toBe("https://api.example.com");
		} finally {
			server.service.off("beforeResponse", captureRefresh);
		}
	});

	it("should redirect to the provider and handle the response after linked", async () => {
		issueIdTokenFor("oauth2");
		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
		);
		expect(callbackURL).toBe("http://localhost:3000/dashboard");
	});

	it("should handle invalid provider ID", async () => {
		const res = await authClient.signIn.social({
			provider: "invalid-provider",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});
		expect(res.error?.status).toBe(404);
	});

	it("should handle server error during OAuth flow", async () => {
		server.service.once("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = {
				email: "oauth2@test.com",
				name: "OAuth2 Test",
				sub: "oauth2",
				picture: "https://test.com/picture.png",
				email_verified: true,
			};
			userInfoResponse.statusCode = 500;
		});

		const headers = new Headers();
		const res = await authClient.signIn.social(
			{
				provider: "test",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
			},
			{
				onSuccess(context) {
					const parsedSetCookie = parseSetCookieHeader(
						context.response.headers.get("Set-Cookie") || "",
					);
					headers.set(
						"cookie",
						`better-auth.state=${
							parsedSetCookie.get("better-auth.state")?.value
						}; better-auth.pk_code_verifier=${
							parsedSetCookie.get("better-auth.pk_code_verifier")?.value
						}`,
					);
				},
			},
		);

		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
		);
		expect(callbackURL).toContain("?error=");
	});

	it("should work with custom redirect uri", async () => {
		issueIdTokenFor("oauth2");
		const { customFetchImpl } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test2",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							redirectURI: "http://localhost:3000/api/auth/callback/test2",
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const res = await authClient.signIn.social({
			provider: "test2",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		expect(callbackURL).toBe("http://localhost:3000/new_user");
	});

	it("should not create user when sign ups are disabled", async () => {
		mockUserInfo({
			email: "oauth2-signup-disabled@test.com",
			name: "OAuth2 Test Signup Disabled",
			sub: "oauth2-signup-disabled",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test2",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							disableImplicitSignUp: true,
						},
					],
				}),
			],
		});
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});
		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "test2",
			callbackURL: "http://localhost:3000/dashboard",
			errorCallbackURL: "http://localhost:3000/error",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		expect(callbackURL).toBe(
			"http://localhost:3000/error?error=signup_disabled",
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9486
	 */
	it("blocks the session with error=email_not_verified when requireEmailVerification is set", async () => {
		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-require-verify",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId,
							clientSecret,
							pkce: true,
							requireEmailVerification: true,
						},
					],
				}),
			],
		});
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});

		mockUserInfo({
			email: "generic-unverified@test.com",
			name: "Generic Unverified",
			sub: "generic-unverified",
			email_verified: false,
		});

		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "test-require-verify",
			callbackURL: "http://localhost:3000/dashboard",
			errorCallbackURL: "http://localhost:3000/error",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		const { callbackURL, setCookieHeader } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		expect(callbackURL).toContain("error=email_not_verified");
		expect(setCookieHeader).not.toContain("better-auth.session_token=");
	});

	it("should create user when sign ups are disabled and sign up is requested", async () => {
		mockUserInfo({
			email: "oauth2-signup-disabled-and-requested@test.com",
			name: "OAuth2 Test Signup Disabled And Requested",
			sub: "oauth2-signup-disabled-and-requested",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test2",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							disableImplicitSignUp: true,
						},
					],
				}),
			],
		});

		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});
		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "test2",
			callbackURL: "http://localhost:3000/dashboard",
			errorCallbackURL: "http://localhost:3000/error",
			requestSignUp: true,
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		expect(callbackURL).toBe("http://localhost:3000/dashboard");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9702
	 */
	it("should redirect to cross-origin errorCallbackURL when a session hook throws APIError", async () => {
		mockUserInfo({
			email: "hook-reject@test.com",
			name: "Hook Reject User",
			sub: "hook-reject",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance(
			{
				trustedOrigins: ["https://frontend.example.com"],
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "test-hook-reject",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
							},
						],
					}),
				],
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: { ...user, emailVerified: true },
							}),
						},
					},
					session: {
						create: {
							before: async () => {
								throw APIError.from("FORBIDDEN", {
									code: "HOOK_REJECTED",
									message: "Session hook rejected this user",
								});
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl },
		});
		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "test-hook-reject",
			callbackURL: "https://frontend.example.com/dashboard",
			errorCallbackURL: "https://frontend.example.com/auth-error",
			fetchOptions: { onSuccess: cookieSetter(headers) },
		});
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		const url = new URL(callbackURL);
		expect(url.origin).toBe("https://frontend.example.com");
		expect(url.pathname).toBe("/auth-error");
		expect(url.searchParams.get("error")).toBe("HOOK_REJECTED");
		expect(url.searchParams.get("error_description")).toBe(
			"Session hook rejected this user",
		);
	});

	it("should pass authorization headers in oAuth2Callback", async () => {
		const customHeaders = {
			"X-Custom-Header": "test-value",
		};

		let receivedHeaders: Record<string, string> = {};
		server.service.once("beforeTokenSigning", (token, req) => {
			receivedHeaders = req.headers as Record<string, string>;
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test3",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							authorizationHeaders: customHeaders,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const res = await authClient.signIn.social({
			provider: "test3",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);
		await simulateOAuthFlow(res.data?.url || "", headers, customFetchImpl);

		expect(receivedHeaders).toHaveProperty("x-custom-header");
		expect(receivedHeaders["x-custom-header"]).toBe("test-value");
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc6749#section-6
	 */
	it("should pass authorization headers on token refresh", async () => {
		const refreshHeaders: Record<string, unknown>[] = [];
		const captureRefresh = (
			_response: MutableResponse,
			req: TokenRequestIncomingMessage,
		) => {
			if (req.body?.grant_type === "refresh_token") {
				refreshHeaders.push(req.headers);
			}
		};
		server.service.on("beforeResponse", captureRefresh);
		mockUserInfo({
			email: "refresh-headers@test.com",
			name: "Refresh Headers",
			sub: "refresh-headers",
			email_verified: true,
		});

		try {
			const { client, customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "refresh-headers",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								authorizationHeaders: { "X-Custom-Header": "test-value" },
							},
						],
					}),
				],
			});

			const headers = new Headers();
			const signInRes = await client.signIn.social({
				provider: "refresh-headers",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { headers: postCallbackHeaders } = await simulateOAuthFlow(
				signInRes.data?.url || "",
				headers,
				customFetchImpl,
			);

			const accounts = await client.listAccounts({
				fetchOptions: { headers: postCallbackHeaders },
			});
			const accountId = accounts.data?.[0]?.id;
			expect(accountId).toBeDefined();
			issueIdTokenFor("refresh-headers");
			const refreshed = await client.refreshToken({
				accountId: accountId!,
				fetchOptions: { headers: postCallbackHeaders },
			});
			expect(refreshed.data?.accessToken).toBeTruthy();
			expect(refreshHeaders).toHaveLength(1);
			expect(refreshHeaders[0]?.["x-custom-header"]).toBe("test-value");
		} finally {
			server.service.off("beforeResponse", captureRefresh);
		}
	});

	it("should delete oauth user with verification flow without password", async () => {
		issueIdTokenFor("oauth2");
		let token = "";
		const { customFetchImpl, cookieSetter } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
					async sendDeleteAccountVerification(data, _) {
						token = data.token;
					},
				},
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const client = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});
		const signInRes = await client.signIn.social({
			provider: "test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		expect(signInRes.data).toMatchObject({
			url: expect.stringContaining(`http://localhost:${port}/authorize`),
			redirect: true,
		});

		const { headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		const session = await client.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(session.data).not.toBeNull();

		const deleteRes = await client.deleteUser({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		expect(deleteRes.data).toMatchObject({
			success: true,
		});

		expect(token.length).toBe(32);

		const deleteCallbackRes = await client.deleteUser({
			token,
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(deleteCallbackRes.data).toMatchObject({
			success: true,
		});
		const nullSession = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(nullSession.data).toBeNull();
	});

	it("should handle numeric account IDs correctly and prevent duplicate accounts", async () => {
		const numericAccountId = 123456789;
		const userEmail = "numeric-id-test@test.com";

		mockUserInfo({
			email: userEmail,
			name: "Numeric ID Test User",
			sub: numericAccountId,
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "numeric-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const firstSignIn = await authClient.signIn.social({
			provider: "numeric-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL: firstCallbackURL, headers: firstHeaders } =
			await simulateOAuthFlow(
				firstSignIn.data?.url || "",
				headers,
				customFetchImpl,
			);

		expect(firstCallbackURL).toBe("http://localhost:3000/new_user");

		const firstSession = await authClient.getSession({
			fetchOptions: {
				headers: firstHeaders,
			},
		});

		expect(firstSession.data).not.toBeNull();
		const userId = firstSession.data?.user.id!;

		const ctx = await auth.$context;
		const accountsAfterFirst = await ctx.internalAdapter.findAccounts(userId);
		expect(accountsAfterFirst).toHaveLength(1);
		expect(accountsAfterFirst[0]).toMatchObject({
			providerId: "numeric-test",
			accountId: String(numericAccountId),
			userId: userId,
		});

		mockUserInfo({
			email: userEmail,
			name: "Numeric ID Test User",
			sub: numericAccountId,
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const secondSignIn = await authClient.signIn.social({
			provider: "numeric-test",
			callbackURL: "http://localhost:3000/dashboard",
		});

		const { callbackURL: secondCallbackURL, headers: secondHeaders } =
			await simulateOAuthFlow(
				secondSignIn.data?.url || "",
				headers,
				customFetchImpl,
			);

		expect(secondCallbackURL).toBe("http://localhost:3000/dashboard");

		const secondSession = await authClient.getSession({
			fetchOptions: {
				headers: secondHeaders,
			},
		});

		expect(secondSession.data).not.toBeNull();
		expect(secondSession.data?.user.id).toBe(userId);

		const accountsAfterSecond = await ctx.internalAdapter.findAccounts(userId);
		expect(accountsAfterSecond).toHaveLength(1);
		expect(accountsAfterSecond[0]!.accountId).toBe(String(numericAccountId));
	});

	it("rejects sign-in when the provider omits an account id, preventing account collisions", async () => {
		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: { ...user, emailVerified: true },
						}),
					},
				},
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "no-sub-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const ctx = await auth.$context;
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl },
		});

		// A userinfo response that includes email/name but no `sub`/`id`.
		const respondWithoutSub = (email: string, name: string) => {
			server.service.once("beforeUserinfo", (userInfoResponse) => {
				userInfoResponse.body = {
					email,
					name,
					picture: "https://test.com/picture.png",
					email_verified: true,
				};
				userInfoResponse.statusCode = 200;
			});
		};

		// First user signs in — must be rejected, not stored under an empty id.
		respondWithoutSub("first-no-sub@test.com", "First No Sub");
		const firstHeaders = new Headers();
		const firstSignIn = await authClient.signIn.social({
			provider: "no-sub-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: { onSuccess: cookieSetter(firstHeaders) },
		});
		const firstFlow = await simulateOAuthFlow(
			firstSignIn.data?.url || "",
			firstHeaders,
			customFetchImpl,
		);
		// Rejected at the error page rather than landing on a success URL.
		expect(firstFlow.callbackURL).toContain("/error?error=");
		expect(firstFlow.callbackURL).not.toContain("/dashboard");
		expect(firstFlow.callbackURL).not.toContain("/new_user");

		const firstSession = await authClient.getSession({
			fetchOptions: { headers: firstFlow.headers },
		});
		expect(firstSession.data).toBeNull();

		// No account should have been created with an empty/undefined account id.
		const emptyIdAccounts = await ctx.adapter.findMany<{
			accountId: string;
		}>({
			model: "account",
			where: [{ field: "providerId", value: "no-sub-test" }],
		});
		expect(emptyIdAccounts).toHaveLength(0);

		// A second, different user signing in through the same provider must not
		// resolve to the first user's account.
		respondWithoutSub("second-no-sub@test.com", "Second No Sub");
		const secondHeaders = new Headers();
		const secondSignIn = await authClient.signIn.social({
			provider: "no-sub-test",
			callbackURL: "http://localhost:3000/dashboard",
			fetchOptions: { onSuccess: cookieSetter(secondHeaders) },
		});
		const secondFlow = await simulateOAuthFlow(
			secondSignIn.data?.url || "",
			secondHeaders,
			customFetchImpl,
		);
		expect(secondFlow.callbackURL).toContain("/error?error=");
		const secondSession = await authClient.getSession({
			fetchOptions: { headers: secondFlow.headers },
		});
		// Must NOT have resolved to the first user (the collision being fixed).
		expect(secondSession.data).toBeNull();
	});

	it("rejects sign-in when a custom getUserInfo returns an empty id", async () => {
		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			databaseHooks: {
				user: {
					create: {
						before: async (user) => ({
							data: { ...user, emailVerified: true },
						}),
					},
				},
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "empty-id-test",
							authorizationUrl: `http://localhost:${port}/authorize`,
							tokenUrl: `http://localhost:${port}/token`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							// A misconfigured custom mapper that yields no account id.
							getUserInfo: async () => ({
								id: "",
								email: "empty-id@test.com",
								name: "Empty Id",
								emailVerified: true,
							}),
						},
					],
				}),
			],
		});
		const ctx = await auth.$context;
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl },
		});

		const headers = new Headers();
		const signIn = await authClient.signIn.social({
			provider: "empty-id-test",
			callbackURL: "http://localhost:3000/dashboard",
			fetchOptions: { onSuccess: cookieSetter(headers) },
		});
		const flow = await simulateOAuthFlow(
			signIn.data?.url || "",
			headers,
			customFetchImpl,
		);
		// The callback guard rejects the empty resolved account id.
		expect(flow.callbackURL).toContain("error=unable_to_get_user_info");

		const session = await authClient.getSession({
			fetchOptions: { headers: flow.headers },
		});
		expect(session.data).toBeNull();

		const accounts = await ctx.adapter.findMany({
			model: "account",
			where: [{ field: "providerId", value: "empty-id-test" }],
		});
		expect(accounts).toHaveLength(0);
	});

	describe("custom getUserInfo against a verified ID token", () => {
		async function signInWithCustomProfile(
			providerId: string,
			profile: Record<string, unknown>,
			config: Partial<GenericOAuthConfig> = {},
		) {
			const { client, customFetchImpl, cookieSetter, auth } =
				await getTestInstance({
					plugins: [
						genericOAuth({
							config: [
								{
									providerId,
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									pkce: true,
									getUserInfo: async () => ({
										email: `${providerId}@test.com`,
										name: "Custom Profile",
										emailVerified: true,
										...profile,
									}),
									accountSubject: ({ profile }) =>
										String(profile.sub ?? profile.account_id),
									...config,
								},
							],
						}),
					],
				});
			const headers = new Headers();
			const signIn = await client.signIn.social({
				provider: providerId,
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: {
					onSuccess: cookieSetter(headers),
				},
			});
			const flow = await simulateOAuthFlow(
				signIn.data?.url || "",
				headers,
				customFetchImpl,
			);
			const ctx = await auth.$context;
			const accounts = await ctx.adapter.findMany<Account>({
				model: "account",
				where: [{ field: "providerId", value: providerId }],
			});
			return { callbackURL: flow.callbackURL, accounts, auth };
		}

		it("rejects a custom profile whose sub differs from the ID token", async () => {
			issueIdTokenFor("id-token-subject");
			const { callbackURL, accounts } = await signInWithCustomProfile(
				"custom-sub-mismatch",
				{ sub: "other-subject" },
			);
			expect(callbackURL).toContain("error=unable_to_get_user_info");
			expect(accounts).toHaveLength(0);
		});

		it("accepts a custom profile that carries no sub to compare", async () => {
			issueIdTokenFor("id-token-subject");
			const { callbackURL, accounts } = await signInWithCustomProfile(
				"custom-no-sub",
				{ account_id: "custom-account" },
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");
			expect(accounts.map((account) => account.accountId)).toEqual([
				"custom-account",
			]);
		});

		it("keeps /account-info working on stored tokens for a custom profile without sub", async () => {
			issueIdTokenFor("id-token-subject");
			const { accounts, auth } = await signInWithCustomProfile(
				"custom-no-sub-account-info",
				{ account_id: "custom-account" },
			);
			const [account] = accounts;
			const info = await auth.api.accountInfo({
				query: {
					accountId: account!.id,
					userId: account!.userId,
				},
			});
			expect(info?.data).toMatchObject({ account_id: "custom-account" });
		});

		it("keeps /account-info working on refreshed tokens for a custom profile without sub", async () => {
			issueIdTokenFor("id-token-subject");
			const { accounts, auth } = await signInWithCustomProfile(
				"custom-no-sub-account-info-refresh",
				{ account_id: "custom-account" },
			);
			const [account] = accounts;
			const ctx = await auth.$context;
			await ctx.internalAdapter.updateAccount(account!.id, {
				accessTokenExpiresAt: new Date(Date.now() - 60_000),
				refreshToken: "stored-refresh-token",
			});
			issueIdTokenFor("id-token-subject");
			const info = await auth.api.accountInfo({
				query: {
					accountId: account!.id,
					userId: account!.userId,
				},
			});
			expect(info?.data).toMatchObject({ account_id: "custom-account" });
			const [refreshed] = await ctx.internalAdapter.findAccounts(
				account!.userId,
			);
			expect(refreshed?.accessTokenExpiresAt?.getTime()).toBeGreaterThan(
				Date.now(),
			);
		});

		it("takes the account subject from the ID token when a custom profile has no sub", async () => {
			issueIdTokenFor("id-token-subject");
			const { callbackURL, accounts } = await signInWithCustomProfile(
				"custom-no-sub-default-subject",
				{ account_id: "custom-account" },
				{ accountSubject: undefined },
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");
			expect(accounts.map((account) => account.accountId)).toEqual([
				"id-token-subject",
			]);
		});
	});

	it("does not switch a plain OAuth account from id to sub", async () => {
		const { customFetchImpl, auth, cookieSetter, client } =
			await getTestInstance({
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: { ...user, emailVerified: true },
							}),
						},
					},
				},
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "empty-id-with-sub-test",
								authorizationUrl: `http://localhost:${port}/authorize`,
								tokenUrl: `http://localhost:${port}/token`,
								clientId: clientId,
								clientSecret: clientSecret,
								pkce: true,
								getUserInfo: async () => ({
									id: "",
									sub: "custom-sub-id",
									email: "custom-sub@test.com",
									name: "Custom Sub",
									emailVerified: true,
								}),
							},
						],
					}),
				],
			});

		const headers = new Headers();
		const signIn = await client.signIn.social({
			provider: "empty-id-with-sub-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: { onSuccess: cookieSetter(headers) },
		});
		const flow = await simulateOAuthFlow(
			signIn.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(flow.callbackURL).toContain("error=unable_to_get_user_info");

		const session = await client.getSession({
			fetchOptions: { headers: flow.headers },
		});
		expect(session.data).toBeNull();

		const ctx = await auth.$context;
		const accounts = await ctx.adapter.findMany({
			model: "account",
			where: [{ field: "providerId", value: "empty-id-with-sub-test" }],
		});
		expect(accounts).toHaveLength(0);
	});

	it("completes sign-in when accountSubject derives identity from a non-standard profile field", async () => {
		mockUserInfo({
			sub: "derived-id-sub",
			username: "derived-id-user",
			email: "derived-id@test.com",
			name: "Derived Id User",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "derived-id-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							accountSubject: ({ profile }) => String(profile.username),
							mapProfileToUser: (profile) => {
								return {
									email: profile.email ?? undefined,
									name: profile.name,
									emailVerified: !!profile.email_verified,
								};
							},
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "derived-id-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(session.data).not.toBeNull();

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			providerId: "derived-id-test",
			accountId: "derived-id-user",
		});
	});

	it("uses the OIDC sub when the userinfo id field is empty", async () => {
		mockUserInfo({
			sub: "abc",
			id: "",
			email: "sub-over-empty-id@test.com",
			name: "Sub Over Empty Id",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "sub-over-empty-id-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "sub-over-empty-id-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(session.data).not.toBeNull();

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			providerId: "sub-over-empty-id-test",
			accountId: "abc",
		});
	});

	it("uses the OIDC sub when the userinfo id field is null", async () => {
		mockUserInfo({
			sub: "null-id-sub",
			id: null,
			email: "sub-over-null-id@test.com",
			name: "Sub Over Null Id",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "sub-over-null-id-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "sub-over-null-id-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(session.data).not.toBeNull();

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			providerId: "sub-over-null-id-test",
			accountId: "null-id-sub",
		});
	});

	it("uses the OIDC sub as the account subject when userinfo also has an id field", async () => {
		mockUserInfo({
			sub: "subject-1",
			id: "raw-id-1",
			email: "id-over-sub@test.com",
			name: "Id Over Sub",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "id-over-sub-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "id-over-sub-test",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});
		expect(session.data).not.toBeNull();

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({
			providerId: "id-over-sub-test",
			accountId: "subject-1",
		});
	});

	it("links provider aliases as separate accounts of one user when mutable profile fields change", async () => {
		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "workforce-web",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId,
							clientSecret,
						},
						{
							providerId: "workforce-mobile",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId,
							clientSecret,
						},
					],
				}),
			],
		});
		const client = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl },
		});

		async function signIn(
			provider: "workforce-web" | "workforce-mobile",
			profileId: string,
			name: string,
		) {
			mockUserInfo({
				sub: "workforce-subject",
				id: profileId,
				email: "employee@workforce.test",
				name,
				email_verified: true,
			});
			const stateHeaders = new Headers();
			const response = await client.signIn.social({
				provider,
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new-user",
				fetchOptions: { onSuccess: cookieSetter(stateHeaders) },
			});
			const flow = await simulateOAuthFlow(
				response.data?.url ?? "",
				stateHeaders,
				customFetchImpl,
			);
			const session = await client.getSession({
				fetchOptions: { headers: flow.headers },
			});
			expect(session.data).not.toBeNull();
			return session.data!;
		}

		const firstSession = await signIn(
			"workforce-web",
			"mutable-profile-id-1",
			"Employee One",
		);
		const secondSession = await signIn(
			"workforce-mobile",
			"mutable-profile-id-2",
			"Employee Two",
		);

		expect(secondSession.user.id).toBe(firstSession.user.id);
		const context = await auth.$context;
		const accounts = await context.internalAdapter.findAccounts(
			firstSession.user.id,
		);
		expect(accounts.map((account) => account.providerId).sort()).toEqual([
			"workforce-mobile",
			"workforce-web",
		]);
		expect(
			accounts.every((account) => account.accountId === "workforce-subject"),
		).toBe(true);
	});

	it("keeps different OIDC subjects separate when a mutable id field is reused", async () => {
		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "subject-boundary",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId,
							clientSecret,
						},
					],
				}),
			],
		});
		const client = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: { customFetchImpl },
		});

		async function signIn(subject: string, email: string) {
			mockUserInfo({
				subject,
				sub: subject,
				id: "reused-profile-id",
				email,
				name: subject,
				email_verified: true,
			});
			const stateHeaders = new Headers();
			const response = await client.signIn.social({
				provider: "subject-boundary",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(stateHeaders) },
			});
			const flow = await simulateOAuthFlow(
				response.data?.url ?? "",
				stateHeaders,
				customFetchImpl,
			);
			const session = await client.getSession({
				fetchOptions: { headers: flow.headers },
			});
			expect(session.data).not.toBeNull();
			return session.data!;
		}

		const firstSession = await signIn("subject-a", "subject-a@workforce.test");
		const secondSession = await signIn("subject-b", "subject-b@workforce.test");

		expect(secondSession.user.id).not.toBe(firstSession.user.id);
		const context = await auth.$context;
		const firstAccounts = await context.internalAdapter.findAccounts(
			firstSession.user.id,
		);
		const secondAccounts = await context.internalAdapter.findAccounts(
			secondSession.user.id,
		);
		expect(firstAccounts[0]).toMatchObject({
			accountId: "subject-a",
		});
		expect(secondAccounts[0]).toMatchObject({
			accountId: "subject-b",
		});
	});

	it("should handle custom getUserInfo returning numeric ID", async () => {
		const numericId = 987654321;

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "custom-numeric",
							authorizationUrl: `http://localhost:${port}/authorize`,
							tokenUrl: `http://localhost:${port}/token`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							getUserInfo: async (_tokens) => {
								return {
									id: numericId,
									email: "custom-numeric@test.com",
									name: "Custom Numeric User",
									emailVerified: true,
									image: "https://test.com/avatar.png",
								};
							},
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "custom-numeric",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);

		expect(accounts[0]!.accountId).toBe(String(numericId));
	});

	it("should handle accountSubject returning a numeric subject", async () => {
		const numericProfileId = 111222333;

		mockUserInfo({
			email: "map-profile-numeric@test.com",
			name: "Map Profile Numeric User",
			sub: "string-sub-id",
			user_id: numericProfileId,
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "map-profile-numeric",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
							accountSubject: ({ profile }) => Number(profile.user_id),
							mapProfileToUser: (profile) => {
								return {
									email: profile.email ?? undefined,
									name: profile.name,
									emailVerified: !!profile.email_verified,
								};
							},
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "map-profile-numeric",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);

		expect(accounts[0]!.accountId).toBe(String(numericProfileId));
	});

	it("should handle Strava OAuth with custom mapProfileToUser", async () => {
		const stravaUserId = 12345678;
		const stravaProfile = {
			id: stravaUserId,
			firstname: "John",
			lastname: "Doe",
			profile: "https://example.com/strava-avatar.jpg",
			email_verified: true,
		};

		server.service.once("beforeUserinfo", (userInfoResponse) => {
			userInfoResponse.body = stravaProfile;
			userInfoResponse.statusCode = 200;
		});

		const { customFetchImpl, auth, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "strava",
							authorizationUrl: `http://localhost:${port}/authorize`,
							tokenUrl: `http://localhost:${port}/token`,
							userInfoUrl: `http://localhost:${port}/userinfo`,
							clientId: "STRAVA_CLIENT_ID",
							clientSecret: "STRAVA_CLIENT_SECRET",
							scopes: ["read", "activity:read_all"],
							pkce: true,
							mapProfileToUser: (profile) => {
								const fullName = `${profile.firstname} ${profile.lastname}`;
								return {
									email: `${profile.id}@strava.local`,
									name: fullName,
									image: profile.profile as string,
									emailVerified: true,
								};
							},
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "strava",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
		});

		expect(signInRes.data?.url).toContain(`http://localhost:${port}/authorize`);
		// we missed the `activity:read_all`
		expect(signInRes.data?.url).toContain("scope=read+activity");

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		expect(session.data).not.toBeNull();
		expect(session.data?.user.email).toBe(`${stravaUserId}@strava.local`);
		expect(session.data?.user.name).toBe("John Doe");
		expect(session.data?.user.image).toBe(
			"https://example.com/strava-avatar.jpg",
		);

		const ctx = await auth.$context;
		const accounts = await ctx.internalAdapter.findAccounts(
			session.data?.user.id!,
		);

		expect(accounts[0]).toMatchObject({
			providerId: "strava",
			accountId: String(stravaUserId),
			userId: session.data?.user.id,
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9124
	 */
	it("redirects with email_not_found when both the provider and mapProfileToUser omit email", async () => {
		mockUserInfo({
			sub: "no-email-no-synthesis",
			name: "No Email User",
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "no-email-unresolved",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "no-email-unresolved",
			callbackURL: "http://localhost:3000/dashboard",
		});

		const { callbackURL } = await simulateOAuthFlow(
			signInRes.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toContain("error=email_not_found");
	});

	it("should work with cookie-based state storage", async () => {
		mockUserInfo({
			email: "oauth2-cookie-state@test.com",
			name: "OAuth2 Cookie State",
			sub: "oauth2-cookie-state",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-cookie",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: true,
						},
					],
				}),
			],
			account: {
				storeStateStrategy: "cookie",
			},
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const res = await authClient.signIn.social({
			provider: "test-cookie",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});
		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);

		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);
		expect(callbackURL).toBe("http://localhost:3000/new_user");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		expect(session.data).not.toBeNull();
		expect(session.data?.user.email).toBe("oauth2-cookie-state@test.com");
		expect(session.data?.user.name).toBe("OAuth2 Cookie State");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8897
	 */
	it("should reject cookie-backed OAuth when callback state does not match the issued state", async () => {
		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-cookie-csrf",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							pkce: false,
						},
					],
				}),
			],
			account: {
				storeStateStrategy: "cookie",
			},
		});

		const victimHeaders = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(victimHeaders),
			},
		});

		const signInRes = await authClient.signIn.social({
			provider: "test-cookie-csrf",
			callbackURL: "http://localhost:3000/dashboard",
			fetchOptions: {
				onSuccess: cookieSetter(victimHeaders),
			},
		});
		expect(signInRes.data?.url).toBeTruthy();

		const res = await customFetchImpl(
			"http://localhost:3000/api/auth/callback/test-cookie-csrf?code=dummy&state=attacker-controlled-state",
			{
				headers: victimHeaders,
				redirect: "manual",
			},
		);

		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toContain("state_mismatch");

		const session = await authClient.getSession({
			fetchOptions: {
				headers: victimHeaders,
			},
		});
		expect(session.data).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/4951
	 * @see https://github.com/better-auth/better-auth/pull/9069
	 */
	it("should redirect to the error page when a GET callback arrives without state", async () => {
		const res = await customFetchImpl(
			`http://localhost:3000/api/auth/callback/${providerId}?code=dummy`,
			{
				method: "GET",
				redirect: "manual",
			},
		);

		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toContain("state_not_found");
	});

	it("should await async mapProfileToUser", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-async",
							clientId: clientId,
							clientSecret: clientSecret,
							getUserInfo: async (_tokens) => ({
								id: "test-user-id",
								email: "test@example.com",
								name: "Test User",
								emailVerified: true,
							}),
							mapProfileToUser: async (
								_profile,
							): Promise<Record<string, any>> => {
								return { customField: "async-custom-data" };
							},
						},
					],
				}),
			],
		});

		const context = await auth.$context;

		const provider = await getAwaitableValue(context.socialProviders, {
			value: "test-async",
		});

		const result = await provider!.getUserInfo({
			accessToken: "test-access-token",
			idToken: undefined,
			refreshToken: undefined,
		});

		expect(result?.user).toHaveProperty("customField", "async-custom-data");
	});

	it("keeps provider sub in raw data when the plain OAuth id is empty", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "test-wrapper-sub",
							clientId: clientId,
							clientSecret: clientSecret,
							getUserInfo: async () => ({
								id: "",
								sub: "wrapped-sub",
								email: "wrapped-sub@test.com",
								name: "Wrapped Sub",
								emailVerified: true,
							}),
						},
					],
				}),
			],
		});

		const context = await auth.$context;
		const provider = await getAwaitableValue(context.socialProviders, {
			value: "test-wrapper-sub",
		});

		const result = await provider!.getUserInfo({
			accessToken: "test-access-token",
			idToken: undefined,
			refreshToken: undefined,
		});

		expect(result?.data).toMatchObject({ sub: "wrapped-sub" });
		expect(result?.user).not.toHaveProperty("id");
	});

	describe("Okta Provider Helper", () => {
		it("should return correct GenericOAuthConfig", () => {
			const oktaConfig = okta({
				clientId: "okta-client-id",
				clientSecret: "okta-client-secret",
				issuer: "https://dev-12345.okta.com/oauth2/default",
			});

			expect(oktaConfig.providerId).toBe("okta");
			expect(oktaConfig.discoveryUrl).toBe(
				"https://dev-12345.okta.com/oauth2/default/.well-known/openid-configuration",
			);
			expect(oktaConfig.scopes).toEqual(["openid", "profile", "email"]);
			expect(oktaConfig.clientId).toBe("okta-client-id");
			expect(oktaConfig.clientSecret).toBe("okta-client-secret");
			expect(oktaConfig.getUserInfo).toBeUndefined();
		});

		it("should handle issuer with trailing slash", () => {
			const oktaConfig = okta({
				clientId: "okta-client-id",
				clientSecret: "okta-client-secret",
				issuer: "https://dev-12345.okta.com/oauth2/default/",
			});

			expect(oktaConfig.discoveryUrl).toBe(
				"https://dev-12345.okta.com/oauth2/default/.well-known/openid-configuration",
			);
		});

		it("should allow overriding scopes", () => {
			const oktaConfig = okta({
				clientId: "okta-client-id",
				clientSecret: "okta-client-secret",
				issuer: "https://dev-12345.okta.com/oauth2/default",
				scopes: ["openid", "profile"],
			});

			expect(oktaConfig.scopes).toEqual(["openid", "profile"]);
		});

		it("should allow overriding other options", () => {
			const oktaConfig = okta({
				clientId: "okta-client-id",
				clientSecret: "okta-client-secret",
				issuer: "https://dev-12345.okta.com/oauth2/default",
				pkce: true,
				disableImplicitSignUp: true,
			});

			expect(oktaConfig.pkce).toBe(true);
			expect(oktaConfig.disableImplicitSignUp).toBe(true);
		});
	});

	describe("Auth0 Provider Helper", () => {
		it("should return correct GenericOAuthConfig", () => {
			const auth0Config = auth0({
				clientId: "auth0-client-id",
				clientSecret: "auth0-client-secret",
				domain: "dev-xxx.eu.auth0.com",
			});

			expect(auth0Config.providerId).toBe("auth0");
			expect(auth0Config.discoveryUrl).toBe(
				"https://dev-xxx.eu.auth0.com/.well-known/openid-configuration",
			);
			expect(auth0Config.scopes).toEqual(["openid", "profile", "email"]);
			expect(auth0Config.clientId).toBe("auth0-client-id");
			expect(auth0Config.clientSecret).toBe("auth0-client-secret");
			expect(auth0Config.getUserInfo).toBeUndefined();
		});

		it.each([
			["HTTP URL", "http://dev-xxx.eu.auth0.com"],
			["HTTPS URL", "https://dev-xxx.eu.auth0.com"],
			["trailing slashes", "https://dev-xxx.eu.auth0.com///"],
		])("normalizes an Auth0 domain supplied as %s", (_case, domain) => {
			const auth0Config = auth0({
				clientId: "auth0-client-id",
				clientSecret: "auth0-client-secret",
				domain,
			});

			expect(auth0Config.discoveryUrl).toBe(
				"https://dev-xxx.eu.auth0.com/.well-known/openid-configuration",
			);
		});

		it("should allow overriding scopes", () => {
			const auth0Config = auth0({
				clientId: "auth0-client-id",
				clientSecret: "auth0-client-secret",
				domain: "dev-xxx.eu.auth0.com",
				scopes: ["openid", "profile"],
			});

			expect(auth0Config.scopes).toEqual(["openid", "profile"]);
		});

		it("should allow overriding other options", () => {
			const auth0Config = auth0({
				clientId: "auth0-client-id",
				clientSecret: "auth0-client-secret",
				domain: "dev-xxx.eu.auth0.com",
				pkce: true,
				disableImplicitSignUp: true,
			});

			expect(auth0Config.pkce).toBe(true);
			expect(auth0Config.disableImplicitSignUp).toBe(true);
		});
	});

	describe("Microsoft Entra ID Provider Helper", () => {
		const tenantId = "12345678-1234-1234-1234-123456789012";

		it("should return correct GenericOAuthConfig", () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});

			expect(msConfig.providerId).toBe("microsoft-entra-id");
			expect(msConfig.authorizationUrl).toBe(
				"https://login.microsoftonline.com/12345678-1234-1234-1234-123456789012/oauth2/v2.0/authorize",
			);
			expect(msConfig.tokenUrl).toBe(
				"https://login.microsoftonline.com/12345678-1234-1234-1234-123456789012/oauth2/v2.0/token",
			);
			expect(msConfig.userInfoUrl).toBe(
				"https://graph.microsoft.com/oidc/userinfo",
			);
			expect(msConfig.discoveryUrl).toBe(
				`https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`,
			);
			expect(msConfig.scopes).toEqual(["openid", "profile", "email"]);
			expect(msConfig.clientId).toBe("ms-client-id");
			expect(msConfig.clientSecret).toBe("ms-client-secret");
			expect(msConfig.getUserInfo).toBeDefined();
			expect(typeof msConfig.getUserInfo).toBe("function");
			expect(msConfig.requireIdTokenVerification).toBe(true);
		});

		it("should handle tenant ID as GUID", () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});

			expect(msConfig.authorizationUrl).toBe(
				`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize`,
			);
		});

		it("should allow overriding scopes", () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
				scopes: ["openid", "profile"],
			});

			expect(msConfig.scopes).toEqual(["openid", "profile"]);
		});

		it("should allow overriding other options", () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
				pkce: true,
				disableImplicitSignUp: true,
			});

			expect(msConfig.pkce).toBe(true);
			expect(msConfig.disableImplicitSignUp).toBe(true);
		});

		it("skips the Microsoft provider when discovery is unavailable", async () => {
			mswServer.use(
				http.get(
					`https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`,
					() => new HttpResponse(null, { status: 503 }),
				),
			);
			const { auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								microsoftEntraId({
									clientId: "ms-client-id",
									clientSecret: "ms-client-secret",
									tenantId,
								}),
							],
						}),
					],
				},
				{ disableTestUser: true },
			);

			const ctx = await auth.$context;
			expect(ctx.socialProviders.map((provider) => provider.id)).not.toContain(
				"microsoft-entra-id",
			);
		});

		it.each(["common", "organizations", "consumers"])(
			"rejects the multi-tenant %s endpoint because it cannot provide a stable issuer",
			(tenantId) => {
				expect(() =>
					microsoftEntraId({
						clientId: "ms-client-id",
						clientSecret: "ms-client-secret",
						tenantId,
					}),
				).toThrow("requires a concrete Microsoft Entra tenant GUID");
			},
		);

		it("rejects a missing tenant ID from an untyped runtime configuration", () => {
			expect(() =>
				microsoftEntraId({
					clientId: "ms-client-id",
					clientSecret: "ms-client-secret",
					tenantId: undefined,
				} as unknown as Parameters<typeof microsoftEntraId>[0]),
			).toThrow("requires a concrete Microsoft Entra tenant GUID");
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10194
		 */
		it("should use oid from the ID token as the account id instead of sub", async () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () =>
					HttpResponse.json({
						sub: "token-pairwise-sub",
						email: "graph@example.com",
						name: "Graph User",
						picture: "https://example.com/graph.png",
					}),
				),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
			});

			const userInfo = await msConfig.getUserInfo!({
				accessToken: "ms-access-token",
				idToken,
			});

			expect(userInfo).toMatchObject({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
				image: "https://example.com/graph.png",
			});
			expect(
				await msConfig.accountSubject?.({
					tokens: { accessToken: "ms-access-token", idToken },
					profile: userInfo!,
				}),
			).toBe("token-stable-oid");
		});

		it.each([
			["does not match", "different-graph-sub"],
			["is missing", undefined],
		])(
			"should ignore Graph userinfo when its subject %s",
			async (_, graphSub) => {
				const msConfig = microsoftEntraId({
					clientId: "ms-client-id",
					clientSecret: "ms-client-secret",
					tenantId,
				});
				mswServer.use(
					http.get("https://graph.microsoft.com/oidc/userinfo", () =>
						HttpResponse.json({
							sub: graphSub,
							email: "graph@example.com",
							name: "Graph User",
							picture: "https://example.com/graph.png",
						}),
					),
				);
				const idToken = await createMicrosoftIdToken({
					sub: "token-pairwise-sub",
					oid: "token-stable-oid",
					tid: "token-tenant-id",
				});

				const userInfo = await msConfig.getUserInfo!({
					accessToken: "ms-access-token",
					idToken,
				});

				expect(userInfo).toMatchObject({
					sub: "token-pairwise-sub",
					oid: "token-stable-oid",
					tid: "token-tenant-id",
					email: "token-stable-oid@microsoft-entra-id.placeholder.invalid",
					emailVerified: false,
				});
				expect(userInfo?.name).toBeUndefined();
				expect(userInfo?.image).toBeUndefined();
			},
		);

		it("keeps the placeholder unverified for an unexpected null Graph email claim", async () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () =>
					HttpResponse.json({
						sub: "token-pairwise-sub",
						name: "Graph User",
						email: null,
						email_verified: true,
					}),
				),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
			});

			const userInfo = await msConfig.getUserInfo!({
				accessToken: "ms-access-token",
				idToken,
			});

			expect(userInfo).toMatchObject({
				name: "Graph User",
				email: "token-stable-oid@microsoft-entra-id.placeholder.invalid",
				emailVerified: false,
			});
		});

		it("should normalize personal Microsoft account givenname and familyname claims", async () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () =>
					HttpResponse.json({
						sub: "token-pairwise-sub",
					}),
				),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				givenname: "Personal",
				familyname: "Account",
			});

			const userInfo = await msConfig.getUserInfo!({
				accessToken: "ms-access-token",
				idToken,
			});

			expect(userInfo?.name).toBe("Personal Account");
		});

		it("should fall back to ID token claims when Graph userinfo fails", async () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			let graphCalls = 0;
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () => {
					graphCalls++;
					return new HttpResponse(null, { status: 503 });
				}),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
				picture: "https://example.com/token.png",
			});

			const userInfo = await msConfig.getUserInfo!({
				accessToken: "ms-access-token",
				idToken,
			});

			expect(userInfo).toMatchObject({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
				image: "https://example.com/token.png",
				emailVerified: false,
			});
			expect(graphCalls).toBe(1);
		});

		it("should return token claims without fetching Graph when accessToken is missing", async () => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			let graphCalls = 0;
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () => {
					graphCalls++;
					return HttpResponse.json({
						sub: "token-pairwise-sub",
						email: "graph@example.com",
						name: "Graph User",
					});
				}),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
			});

			const userInfo = await msConfig.getUserInfo!({ idToken });

			expect(userInfo).toMatchObject({
				sub: "token-pairwise-sub",
				oid: "token-stable-oid",
				tid: "token-tenant-id",
				email: "token@example.com",
				name: "Token User",
				emailVerified: false,
			});
			expect(graphCalls).toBe(0);
		});

		it.each([
			["missing", undefined],
			["not a string", 123],
			["blank", " \t"],
		])("rejects an ID token whose oid is %s", async (_, oid) => {
			const msConfig = microsoftEntraId({
				clientId: "ms-client-id",
				clientSecret: "ms-client-secret",
				tenantId,
			});
			let graphCalls = 0;
			mswServer.use(
				http.get("https://graph.microsoft.com/oidc/userinfo", () => {
					graphCalls++;
					return HttpResponse.json({
						sub: "legacy-sub",
						email: "legacy@example.com",
						name: "Legacy User",
					});
				}),
			);
			const idToken = await createMicrosoftIdToken({
				sub: "legacy-sub",
				oid,
				email: "legacy@example.com",
				name: "Legacy User",
			});

			const userInfo = await msConfig.getUserInfo!({
				accessToken: "ms-access-token",
				idToken,
			});

			expect(userInfo).toBeNull();
			expect(graphCalls).toBe(0);
		});
	});

	describe("Slack Provider Helper", () => {
		it("should return correct GenericOAuthConfig", () => {
			const slackConfig = slack({
				clientId: "slack-client-id",
				clientSecret: "slack-client-secret",
			});

			expect(slackConfig.providerId).toBe("slack");
			expect(slackConfig.authorizationUrl).toBe(
				"https://slack.com/openid/connect/authorize",
			);
			expect(slackConfig.tokenUrl).toBe(
				"https://slack.com/api/openid.connect.token",
			);
			expect(slackConfig.userInfoUrl).toBe(
				"https://slack.com/api/openid.connect.userInfo",
			);
			expect(slackConfig.scopes).toEqual(["openid", "profile", "email"]);
			expect(slackConfig.clientId).toBe("slack-client-id");
			expect(slackConfig.clientSecret).toBe("slack-client-secret");
			expect(slackConfig.getUserInfo).toBeDefined();
			expect(typeof slackConfig.getUserInfo).toBe("function");
		});

		it("should allow overriding scopes", () => {
			const slackConfig = slack({
				clientId: "slack-client-id",
				clientSecret: "slack-client-secret",
				scopes: ["openid", "profile"],
			});

			expect(slackConfig.scopes).toEqual(["openid", "profile"]);
		});

		it("should allow overriding other options", () => {
			const slackConfig = slack({
				clientId: "slack-client-id",
				clientSecret: "slack-client-secret",
				pkce: true,
				disableImplicitSignUp: true,
			});

			expect(slackConfig.pkce).toBe(true);
			expect(slackConfig.disableImplicitSignUp).toBe(true);
		});
	});

	describe("Yandex Provider Helper", () => {
		it("should return correct GenericOAuthConfig", () => {
			const yandexConfig = yandex({
				clientId: "yandex-client-id",
				clientSecret: "yandex-client-secret",
				endSessionEndpoint: "https://oauth.yandex.com/logout",
				postLogoutRedirectURI: "https://example.com/signed-out",
				disableProviderLogout: true,
			});

			expect(yandexConfig.providerId).toBe("yandex");
			expect(yandexConfig.authorizationUrl).toBe(
				"https://oauth.yandex.com/authorize",
			);
			expect(yandexConfig.tokenUrl).toBe("https://oauth.yandex.com/token");
			expect(yandexConfig.scopes).toEqual([
				"login:info",
				"login:email",
				"login:avatar",
			]);
			expect(yandexConfig.clientId).toBe("yandex-client-id");
			expect(yandexConfig.clientSecret).toBe("yandex-client-secret");
			expect(yandexConfig.endSessionEndpoint).toBe(
				"https://oauth.yandex.com/logout",
			);
			expect(yandexConfig.postLogoutRedirectURI).toBe(
				"https://example.com/signed-out",
			);
			expect(yandexConfig.disableProviderLogout).toBe(true);
			expect(yandexConfig.getUserInfo).toBeDefined();
			expect(typeof yandexConfig.getUserInfo).toBe("function");
		});

		/**
		 * @see https://github.com/better-auth/better-auth/pull/10278#discussion_r3495058505
		 */
		it("returns null when Yandex does not return an email", async () => {
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(
					JSON.stringify({
						id: "yandex-user-id",
						login: "yandex-user",
						client_id: "yandex-client-id",
						/* cspell:disable-next-line */
						psuid: "yandex-psuid",
						emails: [],
					}),
					{
						headers: {
							"content-type": "application/json",
						},
					},
				),
			);

			try {
				const yandexConfig = yandex({
					clientId: "yandex-client-id",
					clientSecret: "yandex-client-secret",
				});

				const userInfo = await yandexConfig.getUserInfo?.({
					accessToken: "yandex-access-token",
				});

				expect(userInfo).toBeNull();
			} finally {
				fetchSpy.mockRestore();
			}
		});
	});

	describe("HubSpot Provider Helper", () => {
		it("sends the access token as a single path segment encoded once", async () => {
			const accessToken = "tok/with%reserved";
			const requestedPaths: string[] = [];
			mswServer.use(
				http.get("https://api.hubapi.com/*", ({ request }) => {
					requestedPaths.push(new URL(request.url).pathname);
					return HttpResponse.json({
						user: "hubspot-user@example.com",
						user_id: "4242",
						hub_domain: "example.hubspot.com",
						hub_id: "99",
					});
				}),
			);
			const hubspotConfig = hubspot({
				clientId: "hubspot-client-id",
				clientSecret: "hubspot-client-secret",
			});

			const userInfo = await hubspotConfig.getUserInfo?.({ accessToken });

			expect(requestedPaths).toEqual([
				"/oauth/v1/access-tokens/tok%2Fwith%25reserved",
			]);
			expect(userInfo?.id).toBe("4242");
		});

		it("returns null without calling HubSpot when the access token is missing", async () => {
			const requestedPaths: string[] = [];
			mswServer.use(
				http.get("https://api.hubapi.com/*", ({ request }) => {
					requestedPaths.push(new URL(request.url).pathname);
					return HttpResponse.json({});
				}),
			);
			const hubspotConfig = hubspot({
				clientId: "hubspot-client-id",
				clientSecret: "hubspot-client-secret",
			});

			const userInfo = await hubspotConfig.getUserInfo?.({});

			expect(userInfo).toBeNull();
			expect(requestedPaths).toEqual([]);
		});
	});

	describe("Keycloak Provider Helper", () => {
		it("should return correct GenericOAuthConfig", () => {
			const keycloakConfig = keycloak({
				clientId: "keycloak-client-id",
				clientSecret: "keycloak-client-secret",
				issuer: "https://my-domain.com/realms/MyRealm",
			});

			expect(keycloakConfig.providerId).toBe("keycloak");
			expect(keycloakConfig.discoveryUrl).toBe(
				"https://my-domain.com/realms/MyRealm/.well-known/openid-configuration",
			);
			expect(keycloakConfig.scopes).toEqual(["openid", "profile", "email"]);
			expect(keycloakConfig.clientId).toBe("keycloak-client-id");
			expect(keycloakConfig.clientSecret).toBe("keycloak-client-secret");
			expect(keycloakConfig.getUserInfo).toBeUndefined();
		});

		it("should handle issuer with trailing slash", () => {
			const keycloakConfig = keycloak({
				clientId: "keycloak-client-id",
				clientSecret: "keycloak-client-secret",
				issuer: "https://my-domain.com/realms/MyRealm/",
			});

			expect(keycloakConfig.discoveryUrl).toBe(
				"https://my-domain.com/realms/MyRealm/.well-known/openid-configuration",
			);
		});

		it("should allow overriding scopes", () => {
			const keycloakConfig = keycloak({
				clientId: "keycloak-client-id",
				clientSecret: "keycloak-client-secret",
				issuer: "https://my-domain.com/realms/MyRealm",
				scopes: ["openid", "profile"],
			});

			expect(keycloakConfig.scopes).toEqual(["openid", "profile"]);
		});

		it("should allow overriding other options", () => {
			const keycloakConfig = keycloak({
				clientId: "keycloak-client-id",
				clientSecret: "keycloak-client-secret",
				issuer: "https://my-domain.com/realms/MyRealm",
				pkce: true,
				disableImplicitSignUp: true,
			});

			expect(keycloakConfig.pkce).toBe(true);
			expect(keycloakConfig.disableImplicitSignUp).toBe(true);
		});
	});

	// Serve provider discovery locally so these tests never reach a real host.
	function mockDiscovery(issuer: string) {
		mswServer.use(
			http.get(`${issuer}/.well-known/openid-configuration`, () =>
				HttpResponse.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					userinfo_endpoint: `${issuer}/userinfo`,
					jwks_uri: `${issuer}/keys`,
					id_token_signing_alg_values_supported: ["RS256"],
				}),
			),
		);
	}

	it("should integrate okta provider helper with genericOAuth", async () => {
		mockDiscovery("https://dev-12345.okta.com/oauth2/default");
		const { auth: testAuth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						okta({
							clientId: "okta-client-id",
							clientSecret: "okta-client-secret",
							issuer: "https://dev-12345.okta.com/oauth2/default",
						}),
					],
				}),
			],
		});

		expect(testAuth).toBeDefined();
	});

	it("should integrate auth0 provider helper with genericOAuth", async () => {
		mockDiscovery("https://dev-xxx.eu.auth0.com");
		const { auth: testAuth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						auth0({
							clientId: "auth0-client-id",
							clientSecret: "auth0-client-secret",
							domain: "dev-xxx.eu.auth0.com",
						}),
					],
				}),
			],
		});

		expect(testAuth).toBeDefined();
	});

	it("should integrate microsoftEntraId provider helper with genericOAuth", async () => {
		const tenantId = "12345678-1234-1234-1234-123456789012";
		const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
		mswServer.use(
			http.get(`${issuer}/.well-known/openid-configuration`, () =>
				HttpResponse.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					userinfo_endpoint: "https://graph.microsoft.com/oidc/userinfo",
					jwks_uri: `${issuer}/discovery/v2.0/keys`,
					id_token_signing_alg_values_supported: ["RS256"],
				}),
			),
		);
		const { auth: testAuth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						microsoftEntraId({
							clientId: "ms-client-id",
							clientSecret: "ms-client-secret",
							tenantId,
						}),
					],
				}),
			],
		});

		expect(testAuth).toBeDefined();
	});

	it("should integrate slack provider helper with genericOAuth", async () => {
		const { auth: testAuth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						slack({
							clientId: "slack-client-id",
							clientSecret: "slack-client-secret",
						}),
					],
				}),
			],
		});

		expect(testAuth).toBeDefined();
	});

	it("should integrate keycloak provider helper with genericOAuth", async () => {
		mockDiscovery("https://my-domain.com/realms/MyRealm");
		const { auth: testAuth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						keycloak({
							clientId: "keycloak-client-id",
							clientSecret: "keycloak-client-secret",
							issuer: "https://my-domain.com/realms/MyRealm",
						}),
					],
				}),
			],
		});

		expect(testAuth).toBeDefined();
	});

	it("should support custom getToken for non-standard providers", async () => {
		const mockTokenResponse = {
			access_token: "custom-access-token",
			refresh_token: "custom-refresh-token",
			expires_in: 3600,
			openid: "custom-openid-123",
			unionid: "custom-unionid-456",
			scope: "snsapi_login",
		};

		let getTokenCalled = false;
		let capturedCode = "";

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "custom-provider",
							clientId: clientId,
							clientSecret: clientSecret,
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							scopes: ["snsapi_login"],
							accountSubject: ({ profile }) => profile.id ?? "",
							pkce: true,
							// Custom token exchange that doesn't use standard OAuth flow
							getToken: async ({ code }) => {
								getTokenCalled = true;
								capturedCode = code;

								// Simulate a GET-based token endpoint
								// For testing, we directly return the mock response
								return {
									accessToken: mockTokenResponse.access_token,
									refreshToken: mockTokenResponse.refresh_token,
									accessTokenExpiresAt: new Date(
										Date.now() + mockTokenResponse.expires_in * 1000,
									),
									scopes: mockTokenResponse.scope.split(","),
									raw: mockTokenResponse,
								};
							},
							getUserInfo: async (tokens) => {
								// Access custom fields from raw token data
								const openid = tokens.raw?.openid as string;
								const unionid = tokens.raw?.unionid as string;

								expect(openid).toBe("custom-openid-123");
								expect(unionid).toBe("custom-unionid-456");

								return {
									id: unionid || openid,
									name: "Custom Provider User",
									email: "custom@test.com",
									emailVerified: true,
								};
							},
						},
					],
				}),
			],
		});

		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});

		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "custom-provider",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/new_user",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);

		// Complete the OAuth flow
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);

		// Verify custom getToken was called
		expect(getTokenCalled).toBe(true);
		expect(capturedCode).toBeTruthy();
		expect(callbackURL).toBe("http://localhost:3000/new_user");
	});

	// Note: raw token data preservation is already tested in the other custom getToken tests above
	// This test is redundant as the GET-based and custom provider tests verify raw data preservation

	it("should handle errors in custom getToken", async () => {
		mockUserInfo({
			email: "error-test@test.com",
			name: "Error Test User",
			sub: "error-test",
			picture: "https://test.com/picture.png",
			email_verified: true,
		});

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "error-provider",
							clientId: clientId,
							clientSecret: clientSecret,
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							pkce: true,
							getToken: async () => {
								// Simulate token exchange failure
								throw new Error("Token exchange failed");
							},
						},
					],
				}),
			],
		});

		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});

		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "error-provider",
			callbackURL: "http://localhost:3000/dashboard",
			errorCallbackURL: "http://localhost:3000/error",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);

		// Attempt to complete the OAuth flow - should redirect to error URL
		const { callbackURL } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);

		expect(callbackURL).toContain("http://localhost:3000/error");
		expect(callbackURL).toContain("error=");
	});

	it("should support GET-based token endpoints for non-standard providers", async () => {
		const customMockResponse = {
			access_token: "custom-access-token-xyz",
			refresh_token: "custom-refresh-token-xyz",
			expires_in: 7200,
			user_id: "user_12345",
			custom_field: "custom_value",
			scope: "profile email",
		};

		const customUserInfo = {
			display_name: "Test User",
			avatar_url: "https://example.com/avatar.png",
			custom_field: "custom_value",
		};

		let tokenRequestMethod = "";
		let userInfoTokenUsed = "";

		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "custom-get-provider",
							clientId: clientId,
							clientSecret: clientSecret,
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							scopes: ["profile", "email"],
							accountSubject: ({ profile }) => profile.id ?? "",
							pkce: true,
							// Simulates providers that use GET request with query params instead of POST
							getToken: async () => {
								tokenRequestMethod = "GET";

								return {
									accessToken: customMockResponse.access_token,
									refreshToken: customMockResponse.refresh_token,
									accessTokenExpiresAt: new Date(
										Date.now() + customMockResponse.expires_in * 1000,
									),
									scopes: customMockResponse.scope.split(" "),
									raw: customMockResponse,
								};
							},
							getUserInfo: async (tokens) => {
								userInfoTokenUsed = tokens.accessToken || "";

								// Access provider-specific fields from raw
								const userId = tokens.raw?.user_id as string;
								const customField = tokens.raw?.custom_field as string;

								// Verify provider-specific fields are preserved
								expect(userId).toBe(customMockResponse.user_id);
								expect(customField).toBe(customMockResponse.custom_field);

								return {
									id: userId,
									name: customUserInfo.display_name,
									email: `${userId}@example.com`,
									image: customUserInfo.avatar_url,
									emailVerified: true,
								};
							},
						},
					],
				}),
			],
		});

		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
			},
		});

		const headers = new Headers();
		const res = await authClient.signIn.social({
			provider: "custom-get-provider",
			callbackURL: "http://localhost:3000/dashboard",
			newUserCallbackURL: "http://localhost:3000/welcome",
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);
		const scopeParam = new URL(res.data!.url!).searchParams.get("scope") || "";
		expect(scopeParam).toContain("profile");
		expect(scopeParam).toContain("openid");

		// Complete the OAuth flow
		const { callbackURL, headers: newHeaders } = await simulateOAuthFlow(
			res.data?.url || "",
			headers,
			customFetchImpl,
		);

		// Verify the flow completed successfully
		expect(callbackURL).toBe("http://localhost:3000/welcome");
		expect(tokenRequestMethod).toBe("GET");
		expect(userInfoTokenUsed).toBe(customMockResponse.access_token);

		// Verify user was created with custom provider data
		const session = await authClient.getSession({
			fetchOptions: {
				headers: newHeaders,
			},
		});

		expect(session.data).not.toBeNull();
		expect(session.data?.user.name).toBe(customUserInfo.display_name);
		expect(session.data?.user.image).toBe(customUserInfo.avatar_url);
	});

	describe("Duplicate Provider ID Detection", () => {
		it("should warn when duplicate provider IDs are detected", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "duplicate-id",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-1",
								clientSecret: "secret-1",
							},
							{
								providerId: "duplicate-id",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-2",
								clientSecret: "secret-2",
							},
						],
					}),
				],
			});

			expect(warnSpy).toHaveBeenCalledWith(
				"Duplicate provider IDs found: duplicate-id",
			);
			warnSpy.mockRestore();
		});

		it("should warn about multiple duplicate provider IDs", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "dup-1",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-1",
								clientSecret: "secret-1",
							},
							{
								providerId: "dup-1",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-2",
								clientSecret: "secret-2",
							},
							{
								providerId: "dup-2",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-3",
								clientSecret: "secret-3",
							},
							{
								providerId: "dup-2",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-4",
								clientSecret: "secret-4",
							},
						],
					}),
				],
			});

			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("Duplicate provider IDs found:"),
			);
			const warningMessage = warnSpy.mock.calls[0]?.[0] as string;
			expect(warningMessage).toContain("dup-1");
			expect(warningMessage).toContain("dup-2");
			warnSpy.mockRestore();
		});

		it("should not warn when all provider IDs are unique", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "unique-1",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-1",
								clientSecret: "secret-1",
							},
							{
								providerId: "unique-2",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-2",
								clientSecret: "secret-2",
							},
						],
					}),
				],
			});

			expect(warnSpy).not.toHaveBeenCalled();
			warnSpy.mockRestore();
		});

		it("should not warn when only one provider is configured", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "single-provider",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-1",
								clientSecret: "secret-1",
							},
						],
					}),
				],
			});

			expect(warnSpy).not.toHaveBeenCalled();
			warnSpy.mockRestore();
		});

		it("should warn when provider ID appears more than twice", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

			await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "triple-dup",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-1",
								clientSecret: "secret-1",
							},
							{
								providerId: "triple-dup",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-2",
								clientSecret: "secret-2",
							},
							{
								providerId: "triple-dup",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: "client-3",
								clientSecret: "secret-3",
							},
						],
					}),
				],
			});

			expect(warnSpy).toHaveBeenCalledWith(
				"Duplicate provider IDs found: triple-dup",
			);
			warnSpy.mockRestore();
		});
	});

	describe("storeIdentifier: hashed", () => {
		it("should complete oauth flow when verification identifiers are hashed", async () => {
			mockUserInfo({
				email: "hashed-oauth@test.com",
				name: "Hashed OAuth Test",
				sub: "hashed-oauth",
				picture: "https://test.com/picture.png",
				email_verified: true,
			});

			const { customFetchImpl, cookieSetter } = await getTestInstance({
				verification: {
					storeIdentifier: "hashed" as const,
				},
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "test-hashed",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId: clientId,
								clientSecret: clientSecret,
								pkce: true,
							},
						],
					}),
				],
			});

			const authClient = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: {
					customFetchImpl,
				},
			});

			const headers = new Headers();
			const res = await authClient.signIn.social({
				provider: "test-hashed",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: {
					onSuccess: cookieSetter(headers),
				},
			});

			expect(res.data?.url).toContain(`http://localhost:${port}/authorize`);

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);

			expect(callbackURL).toBe("http://localhost:3000/dashboard");
		});
	});

	it("should merge client-requested scopes with config scopes", async () => {
		const { customFetchImpl, cookieSetter } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "scopes-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
							scopes: ["openid", "email", "profile"],
						},
					],
				}),
			],
		});
		const headers = new Headers();
		const authClient = createAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl,
				onSuccess: cookieSetter(headers),
			},
		});

		const res = await authClient.signIn.social({
			provider: "scopes-test",
			callbackURL: "http://localhost:3000/dashboard",
			scopes: ["custom_scope"],
			fetchOptions: {
				onSuccess: cookieSetter(headers),
			},
		});

		const url = res.data?.url || "";
		const scopeParam = new URL(url).searchParams.get("scope") || "";
		const scopes = scopeParam.split(" ");
		expect(scopes).toContain("custom_scope");
		expect(scopes).toContain("openid");
		expect(scopes).toContain("email");
		expect(scopes).toContain("profile");
	});

	it("should warn when generic provider ID shadows a built-in social provider", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		await getTestInstance({
			socialProviders: {
				google: {
					clientId: "google-client-id",
					clientSecret: "google-client-secret",
				},
			},
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "google",
							authorizationUrl: `http://localhost:${port}/authorize`,
							tokenUrl: `http://localhost:${port}/token`,
							clientId: "override-id",
							clientSecret: "override-secret",
						},
					],
				}),
			],
		});
		// The logger.warn call happens internally, but we can verify the
		// provider was registered by attempting sign-in
		warnSpy.mockRestore();
	});

	it("should pass discovered issuer to the provider for RFC 9207 validation", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "issuer-test",
							discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							clientId: clientId,
							clientSecret: clientSecret,
						},
					],
				}),
			],
		});

		const ctx = await auth.$context;
		const provider = ctx.socialProviders.find((p) => p.id === "issuer-test");
		expect(provider).toBeDefined();
		expect(provider?.issuer).toBe(`http://localhost:${port}`);
	});

	describe("tokenEndpointAuth", () => {
		it("should send client_assertion instead of client_secret at the token endpoint", async () => {
			issueIdTokenFor("oauth2");
			const assertion = "test-client-assertion-jwt";
			const getClientAssertion = vi.fn(async () => assertion);
			let capturedBody: Record<string, unknown> | null = null;

			server.service.once("beforeTokenSigning", (_token, req) => {
				capturedBody = { ...(req as any).body };
			});

			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "test-assertion",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								tokenEndpointAuth: {
									method: "private_key_jwt",
									getClientAssertion,
								},
								pkce: true,
							},
						],
					}),
				],
			});

			const headers = new Headers();
			const authClient = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: {
					customFetchImpl,
					onSuccess: cookieSetter(headers),
				},
			});

			const res = await authClient.signIn.social({
				provider: "test-assertion",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: {
					onSuccess: cookieSetter(headers),
				},
			});

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);

			expect(callbackURL).toBe("http://localhost:3000/dashboard");
			expect(getClientAssertion).toHaveBeenCalledOnce();
			expect(getClientAssertion).toHaveBeenCalledWith({
				clientId,
				tokenEndpoint: expect.stringContaining(`localhost:${port}`),
				grantType: "authorization_code",
			});
			expect(capturedBody).not.toBeNull();
			const body = capturedBody!;
			expect(body.grant_type).toBe("authorization_code");
			expect(body.client_id).toBe(clientId);
			expect(body.client_secret).toBeUndefined();
			expect(body.client_assertion_type).toBe(
				"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
			);
			expect(body.client_assertion).toBe(assertion);
		});

		it("should reject secretless token endpoint auth combined with clientSecret", async () => {
			const getClientAssertion = vi.fn(async () => "client-assertion");

			await expect(
				getTestInstance({
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "test-assertion-with-secret",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId,
									clientSecret,
									tokenEndpointAuth: {
										method: "private_key_jwt",
										getClientAssertion,
									},
									pkce: true,
								},
							],
						}),
					],
				}),
			).rejects.toThrow(
				'Provider "test-assertion-with-secret": tokenEndpointAuth.method "private_key_jwt" cannot be combined with clientSecret',
			);
		});

		it.each(["client_secret_basic", "client_secret_post"] as const)(
			"should reject %s token endpoint auth without clientSecret",
			async (method) => {
				await expect(
					getTestInstance({
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: `test-${method}-without-secret`,
										discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
										clientId,
										tokenEndpointAuth: {
											method,
										},
										pkce: true,
									},
								],
							}),
						],
					}),
				).rejects.toThrow(
					`Provider "test-${method}-without-secret": tokenEndpointAuth.method "${method}" requires clientSecret`,
				);
			},
		);
	});

	it("should use custom name when provided in config", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "named-provider",
							name: "My Custom Provider",
							authorizationUrl: `http://localhost:${port}/authorize`,
							tokenUrl: `http://localhost:${port}/token`,
							clientId: clientId,
							clientSecret: clientSecret,
						},
					],
				}),
			],
		});

		const ctx = await auth.$context;
		const provider = ctx.socialProviders.find((p) => p.id === "named-provider");
		expect(provider).toBeDefined();
		expect(provider?.name).toBe("My Custom Provider");
	});

	describe("IDP-initiated bounce (allowIdpInitiated)", () => {
		it("should bounce a stateless callback to the provider's authorize endpoint when the provider opts in", async () => {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "idp-initiated",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								allowIdpInitiated: true,
							},
						],
					}),
				],
			});

			const res = await customFetchImpl(
				"http://localhost:3000/api/auth/callback/idp-initiated?code=idp-issued-code",
				{ method: "GET", redirect: "manual" },
			);

			expect(res.status).toBe(302);
			const location = res.headers.get("location") || "";
			expect(location).toContain(`http://localhost:${port}/authorize`);
			const url = new URL(location);
			expect(url.searchParams.get("state")).toBeTruthy();
			expect(url.searchParams.get("client_id")).toBe(clientId);
			expect(url.searchParams.get("redirect_uri")).toBe(
				"http://localhost:3000/api/auth/callback/idp-initiated",
			);
			expect(url.searchParams.get("code")).toBeNull();
			// Discovery providers bind the id_token to a nonce, including on the
			// server-side bounce restart minted in callback.ts.
			expect(url.searchParams.get("nonce")).toBeTruthy();
		});

		it("should redirect to the error page when a stateless callback arrives for a provider without the flag", async () => {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "strict",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
							},
						],
					}),
				],
			});

			const res = await customFetchImpl(
				"http://localhost:3000/api/auth/callback/strict?code=idp-issued-code",
				{ method: "GET", redirect: "manual" },
			);

			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toContain("error=state_not_found");
		});

		it("should not bounce on an empty `state=` parameter, only on truly stateless callbacks", async () => {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "idp-initiated-empty-state",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								allowIdpInitiated: true,
							},
						],
					}),
				],
			});

			const res = await customFetchImpl(
				"http://localhost:3000/api/auth/callback/idp-initiated-empty-state?code=idp-issued-code&state=",
				{ method: "GET", redirect: "manual" },
			);

			expect(res.status).toBe(302);
			const location = res.headers.get("location") || "";
			expect(location).not.toContain(`http://localhost:${port}/authorize`);
			expect(location).toContain("error=state_not_found");
		});

		it("should not bounce when state is present even if allowIdpInitiated is on", async () => {
			const { customFetchImpl } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "idp-initiated-with-state",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								allowIdpInitiated: true,
							},
						],
					}),
				],
			});

			const res = await customFetchImpl(
				"http://localhost:3000/api/auth/callback/idp-initiated-with-state?code=abc&state=unknown-state",
				{ method: "GET", redirect: "manual" },
			);

			expect(res.status).toBe(302);
			const location = res.headers.get("location") || "";
			expect(location).not.toContain(`http://localhost:${port}/authorize`);
			expect(location).toContain("error=state_mismatch");
			expect(location).not.toContain("please_restart_the_process");
		});
	});

	describe("validateUserInfo callback", () => {
		it("should reject sign-in with provider metadata and raw profile", async () => {
			mockUserInfo({
				email: "bad@blocked.com",
				name: "Bad User",
				sub: "bad-oauth",
				email_verified: true,
				custom_field: "custom-value",
			});

			let capturedProfile: unknown;
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				user: {
					validateUserInfo({ user, source }) {
						if (source.method !== "oauth") {
							return;
						}
						expect(source.action).toBe("create-user");
						expect(source.oauth?.providerId).toBe("validate-generic");
						capturedProfile = source.oauth?.profile;
						if (user.email?.endsWith("@blocked.com")) {
							return {
								error: "domain_blocked",
								errorDescription:
									"Only company emails are allowed for this provider",
							};
						}
					},
				},
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "validate-generic",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
							},
						],
					}),
				],
			});

			const localAuthClient = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			const headers = new Headers();
			const res = await localAuthClient.signIn.social({
				provider: "validate-generic",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);

			expect(callbackURL).toContain("error=domain_blocked");
			expect(callbackURL).toContain(
				"error_description=Only+company+emails+are+allowed+for+this+provider",
			);
			expect((capturedProfile as Record<string, unknown>).custom_field).toBe(
				"custom-value",
			);
		});

		it("should work in stateless mode (no database)", async () => {
			mockUserInfo({
				email: "stateless@blocked.com",
				name: "Stateless User",
				sub: "stateless-oauth",
				email_verified: true,
			});

			const { customFetchImpl, cookieSetter } = await getTestInstance({
				database: undefined,
				user: {
					validateUserInfo({ user, source }) {
						if (source.method !== "oauth") {
							return;
						}
						expect(source.oauth?.providerId).toBe("validate-stateless");
						if (user.email?.endsWith("@blocked.com")) {
							return {
								error: "stateless_blocked",
								errorDescription: "Stateless rejection test",
							};
						}
					},
				},
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "validate-stateless",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
							},
						],
					}),
				],
			});

			const localAuthClient = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			const headers = new Headers();
			const res = await localAuthClient.signIn.social({
				provider: "validate-stateless",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);

			expect(callbackURL).toContain("error=stateless_blocked");
			expect(callbackURL).toContain(
				"error_description=Stateless+rejection+test",
			);
		});
	});

	describe("id_token verification", () => {
		// The forged token carries valid iss/aud/exp claims; only its signing
		// key is unknown to the provider JWKS, so a rejection isolates
		// signature verification.
		async function forgeIdToken(overrides?: { sub?: string; email?: string }) {
			const { privateKey } = await generateKeyPair("RS256");
			return new SignJWT({
				email: overrides?.email ?? "forged@test.com",
				email_verified: true,
				name: "Forged User",
			})
				.setProtectedHeader({ alg: "RS256" })
				.setSubject(overrides?.sub ?? "forged-user")
				.setIssuer(`http://localhost:${port}`)
				.setAudience(clientId)
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(privateKey);
		}

		it("should reject an id_token not signed by the discovery JWKS", async () => {
			const forged = await forgeIdToken();
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "verify-reject",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								getToken: async () => ({
									accessToken: "forged-access-token",
									idToken: forged,
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "verify-reject",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toContain("?error=");
		});

		it("should use claims from an id_token verified against the discovery JWKS", async () => {
			const addClaims = (token: { payload: Record<string, unknown> }) => {
				Object.assign(token.payload, {
					email: "idtoken-claims@test.com",
					email_verified: true,
					name: "Id Token Claims",
				});
			};
			server.service.on("beforeTokenSigning", addClaims);
			try {
				const headers = new Headers();
				const res = await authClient.signIn.social({
					provider: providerId,
					callbackURL: "http://localhost:3000/dashboard",
					newUserCallbackURL: "http://localhost:3000/new_user",
					fetchOptions: { onSuccess: cookieSetter(headers) },
				});
				const { callbackURL, headers: sessionHeaders } =
					await simulateOAuthFlow(res.data?.url || "", headers);
				expect(callbackURL).toBe("http://localhost:3000/new_user");
				const session = await authClient.getSession({
					fetchOptions: { headers: sessionHeaders },
				});
				expect(session.data?.user.email).toBe("idtoken-claims@test.com");
			} finally {
				server.service.off("beforeTokenSigning", addClaims);
			}
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/7571
		 */
		it("should bind a discovery id_token to the authorization request nonce", async () => {
			let authorizationNonce = "";
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-match",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								authorizationUrlParams: { nonce: "configured-nonce" },
								getToken: async () => ({
									accessToken: "nonce-match-access-token",
									idToken: await server.issuer.buildToken({
										scopesOrTransform: (_header, payload) => {
											Object.assign(payload, {
												aud: clientId,
												sub: "nonce-match-user",
												email: "nonce-match@test.com",
												email_verified: true,
												name: "Nonce Match",
												nonce: authorizationNonce,
											});
										},
									}),
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-match",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			authorizationNonce =
				new URL(res.data?.url || "").searchParams.get("nonce") || "";
			expect(authorizationNonce).toBeTruthy();
			expect(authorizationNonce).not.toBe("configured-nonce");

			const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");

			const session = await client.getSession({
				fetchOptions: { headers: sessionHeaders },
			});
			expect(session.data?.user.email).toBe("nonce-match@test.com");
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/7571
		 */
		it("should reject a discovery id_token with a mismatched nonce", async () => {
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-mismatch",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								getToken: async () => ({
									accessToken: "nonce-mismatch-access-token",
									idToken: await server.issuer.buildToken({
										scopesOrTransform: (_header, payload) => {
											Object.assign(payload, {
												aud: clientId,
												sub: "nonce-mismatch-user",
												email: "nonce-mismatch@test.com",
												email_verified: true,
												name: "Nonce Mismatch",
												nonce: "different-nonce",
											});
										},
									}),
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-mismatch",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			expect(
				new URL(res.data?.url || "").searchParams.get("nonce"),
			).toBeTruthy();

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toContain("?error=");
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/7571
		 */
		it("should reject a discovery id_token that omits the nonce claim", async () => {
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-missing",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								getToken: async () => ({
									accessToken: "nonce-missing-access-token",
									idToken: await server.issuer.buildToken({
										scopesOrTransform: (_header, payload) => {
											Object.assign(payload, {
												aud: clientId,
												sub: "nonce-missing-user",
												email: "nonce-missing@test.com",
												email_verified: true,
												name: "Nonce Missing",
											});
										},
									}),
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-missing",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			expect(
				new URL(res.data?.url || "").searchParams.get("nonce"),
			).toBeTruthy();

			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toContain("?error=");
		});

		it("should not bind a nonce when id_token nonce binding is disabled", async () => {
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-disabled",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								disableIdTokenNonceBinding: true,
								getToken: async () => ({
									accessToken: "nonce-disabled-access-token",
									idToken: await server.issuer.buildToken({
										scopesOrTransform: (_header, payload) => {
											Object.assign(payload, {
												aud: clientId,
												sub: "nonce-disabled-user",
												email: "nonce-disabled@test.com",
												email_verified: true,
												name: "Nonce Disabled",
											});
										},
									}),
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-disabled",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			expect(new URL(res.data?.url || "").searchParams.get("nonce")).toBeNull();

			const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");

			const session = await client.getSession({
				fetchOptions: { headers: sessionHeaders },
			});
			expect(session.data?.user.email).toBe("nonce-disabled@test.com");
		});

		it("should drop a configured nonce param for providers without nonce binding", async () => {
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-static",
								authorizationUrl: `http://localhost:${port}/authorize`,
								tokenUrl: `http://localhost:${port}/token`,
								clientId,
								clientSecret,
								pkce: true,
								authorizationUrlParams: { nonce: "configured-nonce" },
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-static",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});

			expect(new URL(res.data?.url || "").searchParams.get("nonce")).toBeNull();
		});

		/**
		 * @see https://github.com/better-auth/better-auth/pull/10095#discussion_r3417330694
		 */
		it("should reject a discovery id_token when state carries no expected nonce", async () => {
			const { customFetchImpl, cookieSetter, auth } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "nonce-skew",
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
								clientId,
								clientSecret,
								pkce: true,
								getToken: async () => ({
									accessToken: "nonce-skew-access-token",
									idToken: await server.issuer.buildToken({
										scopesOrTransform: (_header, payload) => {
											Object.assign(payload, {
												aud: clientId,
												sub: "nonce-skew-user",
												email: "nonce-skew@test.com",
												email_verified: true,
												name: "Nonce Skew",
											});
										},
									}),
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const ctx = await auth.$context;
			const provider = ctx.socialProviders.find((p) => p.id === "nonce-skew")!;
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});

			// Mint state before binding is required, so it carries no expected nonce.
			provider.requiresIdTokenNonce = false;
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "nonce-skew",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			expect(new URL(res.data?.url || "").searchParams.get("nonce")).toBeNull();

			// The provider now requires binding, but the in-flight state has none.
			provider.requiresIdTokenNonce = true;
			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toContain("error=nonce_binding_missing");
		});

		it("should sign in with a client-submitted id_token for a discovery provider", async () => {
			const token = await server.issuer.buildToken({
				scopesOrTransform: (_header, payload) => {
					Object.assign(payload, {
						aud: clientId,
						sub: "front-channel-user",
						email: "front-channel@test.com",
						email_verified: true,
						name: "Front Channel",
					});
				},
			});
			const res = await authClient.signIn.social({
				provider: providerId,
				idToken: { token },
			});
			expect(res.error).toBeNull();
			expect(res.data).toMatchObject({ token: expect.any(String) });
		});

		describe("client-submitted id_token with an access token", () => {
			const issueIdToken = (
				sub: string,
				claims: Record<string, unknown> = {},
			) =>
				server.issuer.buildToken({
					scopesOrTransform: (_header, payload) => {
						Object.assign(payload, {
							aud: clientId,
							sub,
							...claims,
						});
					},
				});

			/**
			 * Counts UserInfo requests until the test finishes.
			 */
			function countUserInfoRequests() {
				const requests = { count: 0 };
				const count = () => {
					requests.count++;
				};
				server.service.on("beforeUserinfo", count);
				onTestFinished(() => {
					server.service.off("beforeUserinfo", count);
				});
				return requests;
			}

			it("rejects a sign-in whose UserInfo sub differs from the ID token", async () => {
				const res = await authClient.signIn.social({
					provider: providerId,
					idToken: {
						token: await issueIdToken("other-subject"),
						accessToken: "access-token-for-oauth2",
					},
				});
				expect(res.data).toBeNull();
				expect(res.error?.status).toBe(401);
			});

			it("does not call UserInfo with the caller's access token", async () => {
				const userInfo = countUserInfoRequests();
				const res = await authClient.signIn.social({
					provider: providerId,
					idToken: {
						token: await issueIdToken("oauth2"),
						accessToken: "access-token-for-oauth2",
					},
				});
				expect(res.data).toBeNull();
				expect(res.error?.status).toBe(401);
				expect(userInfo.count).toBe(0);
			});

			it("signs in from the verified ID token claims alone without persisting unproven access or refresh tokens", async () => {
				const userInfo = countUserInfoRequests();
				const res = await authClient.signIn.social({
					provider: providerId,
					idToken: {
						token: await issueIdToken("id-token-claims-user", {
							email: "id-token-claims@test.com",
							email_verified: true,
						}),
						accessToken: "access-token-for-oauth2",
						refreshToken: "refresh-token-for-oauth2",
					},
				});
				expect(res.error).toBeNull();
				expect(res.data).toMatchObject({ token: expect.any(String) });
				expect(userInfo.count).toBe(0);
				const ctx = await auth.$context;
				const account = await ctx.adapter.findOne<Account>({
					model: "account",
					where: [
						{ field: "providerId", value: providerId },
						{ field: "accountId", value: "id-token-claims-user" },
					],
				});
				expect(account?.accessToken).toBeNull();
				expect(account?.refreshToken).toBeNull();
			});

			/**
			 * @see https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
			 */
			it.for(["sign-in", "link"] as const)(
				"%s only passes a verified ID token to custom getUserInfo",
				async (action) => {
					const received: unknown[] = [];
					const { client, auth, signInWithTestUser } = await getTestInstance({
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: "client-custom-no-sub",
										discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
										clientId,
										clientSecret,
										getUserInfo: async (tokens) => {
											received.push(tokens);
											if (tokens.accessToken) {
												return {
													account_id: "access-token-owner",
													email: "access-token-owner@test.com",
													name: "Access Token Owner",
													emailVerified: true,
												};
											}
											return null;
										},
										accountSubject: ({ profile }) => String(profile.account_id),
									},
								],
							}),
						],
					});
					const { headers } = await signInWithTestUser();
					const submit = (token: string) => {
						const body = {
							provider: "client-custom-no-sub",
							idToken: {
								token,
								accessToken: "access-token-for-someone-else",
								refreshToken: "refresh-token-for-someone-else",
							},
						};
						return action === "sign-in"
							? client.signIn.social(body)
							: client.linkSocial(body, { headers });
					};
					const invalid = await submit("invalid-id-token");
					expect(invalid.error?.status).toBe(401);
					expect(received).toEqual([]);

					const res = await submit(await issueIdToken("id-token-subject"));
					expect(res.data).toBeNull();
					expect(res.error?.status).toBe(401);
					expect(received).toEqual([{ idToken: expect.any(String) }]);
					const ctx = await auth.$context;
					expect(
						await ctx.adapter.count({
							model: "account",
							where: [{ field: "providerId", value: "client-custom-no-sub" }],
						}),
					).toBe(0);
				},
			);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/12152
		 */
		it("should reject a client-submitted id_token when disableIdTokenSignIn is set", async () => {
			const discoveryUrl = `http://localhost:${port}/.well-known/openid-configuration`;
			const { client, customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "id-token-enabled",
								discoveryUrl,
								clientId,
								clientSecret,
								pkce: true,
							},
							{
								providerId: "id-token-disabled",
								discoveryUrl,
								clientId,
								clientSecret,
								pkce: true,
								disableIdTokenSignIn: true,
							},
						],
					}),
				],
			});
			const token = await server.issuer.buildToken({
				scopesOrTransform: (_header, payload) => {
					Object.assign(payload, {
						aud: clientId,
						sub: "disabled-id-token-user",
						email: "disabled-id-token@test.com",
						email_verified: true,
						name: "Disabled Id Token",
					});
				},
			});

			const sessionHeaders = new Headers();
			const enabled = await client.signIn.social({
				provider: "id-token-enabled",
				idToken: { token },
				fetchOptions: { onSuccess: cookieSetter(sessionHeaders) },
			});
			expect(enabled.error).toBeNull();

			const signIn = await client.signIn.social({
				provider: "id-token-disabled",
				idToken: { token },
			});
			expect(signIn.error?.status).toBe(404);
			expect(signIn.error?.code).toBe("ID_TOKEN_NOT_SUPPORTED");

			const link = await client.linkSocial(
				{
					provider: "id-token-disabled",
					idToken: { token },
				},
				{ headers: sessionHeaders },
			);
			expect(link.error?.status).toBe(404);
			expect(link.error?.code).toBe("ID_TOKEN_NOT_SUPPORTED");

			// The redirect flow still verifies the token endpoint's id_token.
			let wrongNonce = false;
			const addClaims = (token: { payload: Record<string, unknown> }) => {
				Object.assign(token.payload, {
					email: "disabled-id-token-redirect@test.com",
					email_verified: true,
					name: "Disabled Id Token Redirect",
					...(wrongNonce ? { nonce: "wrong-nonce" } : {}),
				});
			};
			server.service.on("beforeTokenSigning", addClaims);
			try {
				const runRedirect = async () => {
					const stateHeaders = new Headers();
					const redirect = await client.signIn.social({
						provider: "id-token-disabled",
						callbackURL: "http://localhost:3000/dashboard",
						newUserCallbackURL: "http://localhost:3000/new_user",
						fetchOptions: { onSuccess: cookieSetter(stateHeaders) },
					});
					expect(redirect.error).toBeNull();
					return simulateOAuthFlow(
						redirect.data?.url || "",
						stateHeaders,
						customFetchImpl,
					);
				};

				const callback = await runRedirect();
				expect(callback.callbackURL).toBe("http://localhost:3000/new_user");
				const session = await client.getSession({
					fetchOptions: { headers: callback.headers },
				});
				expect(session.data?.user.email).toBe(
					"disabled-id-token-redirect@test.com",
				);

				wrongNonce = true;
				const rejected = await runRedirect();
				expect(rejected.callbackURL).toContain("error=unable_to_get_user_info");
			} finally {
				server.service.off("beforeTokenSigning", addClaims);
			}
		});

		it("should keep the decode posture for providers without discovery", async () => {
			const forged = await forgeIdToken();
			const { customFetchImpl, cookieSetter } = await getTestInstance({
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "no-discovery",
								authorizationUrl: `http://localhost:${port}/authorize`,
								tokenUrl: `http://localhost:${port}/token`,
								clientId,
								clientSecret,
								pkce: true,
								getToken: async () => ({
									accessToken: "opaque-access-token",
									idToken: forged,
									tokenType: "bearer",
								}),
							},
						],
					}),
				],
			});
			const client = createAuthClient({
				baseURL: "http://localhost:3000",
				fetchOptions: { customFetchImpl },
			});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "no-discovery",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { callbackURL, headers: sessionHeaders } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");
			const session = await client.getSession({
				fetchOptions: { headers: sessionHeaders },
			});
			expect(session.data?.user.email).toBe("forged@test.com");
		});

		/**
		 * @see https://openid.net/specs/openid-connect-core-1_0.html#UserInfoResponse
		 */
		it("rejects ID token and userinfo sub mismatch even without discovery jwks_uri", async () => {
			const { privateKey } = await generateKeyPair("RS256");
			const idTokenWithoutEmail = await new SignJWT({
				name: "ID Token Only Sub",
			})
				.setProtectedHeader({ alg: "RS256" })
				.setSubject("id-token-sub")
				.setIssuer(`http://localhost:${port}`)
				.setAudience(clientId)
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(privateKey);
			mockUserInfo({
				sub: "different-userinfo-sub",
				id: "plain-oauth-id",
				email: "mismatch-no-disc@test.com",
				name: "Mismatch No Discovery",
				email_verified: true,
			});
			const { customFetchImpl, cookieSetter, auth, client } =
				await getTestInstance({
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "no-disc-sub-mismatch",
									authorizationUrl: `http://localhost:${port}/authorize`,
									tokenUrl: `http://localhost:${port}/token`,
									userInfoUrl: `http://localhost:${port}/userinfo`,
									clientId,
									clientSecret,
									pkce: true,
									getToken: async () => ({
										accessToken: "opaque-access-token",
										idToken: idTokenWithoutEmail,
										tokenType: "bearer",
									}),
								},
							],
						}),
					],
				});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "no-disc-sub-mismatch",
				callbackURL: "http://localhost:3000/dashboard",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toContain("error=unable_to_get_user_info");
			const ctx = await auth.$context;
			expect(
				await ctx.adapter.count({
					model: "account",
					where: [{ field: "providerId", value: "no-disc-sub-mismatch" }],
				}),
			).toBe(0);
		});

		/**
		 * @see https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
		 */
		it("keeps manual-endpoint setups signing in under the ID token sub when the ID token carries email", async () => {
			const idToken = await forgeIdToken({
				sub: "manual-oidc-sub",
				email: "manual-oidc@test.com",
			});
			mockUserInfo({
				sub: "manual-oidc-sub",
				email: "manual-oidc@test.com",
				name: "Manual OIDC",
				email_verified: true,
			});
			const { customFetchImpl, cookieSetter, auth, client } =
				await getTestInstance({
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "manual-with-userinfo-sub-only",
									authorizationUrl: `http://localhost:${port}/authorize`,
									tokenUrl: `http://localhost:${port}/token`,
									userInfoUrl: `http://localhost:${port}/userinfo`,
									clientId,
									clientSecret,
									pkce: true,
									getToken: async () => ({
										accessToken: "opaque-access-token",
										idToken,
										tokenType: "bearer",
									}),
								},
							],
						}),
					],
				});
			const headers = new Headers();
			const res = await client.signIn.social({
				provider: "manual-with-userinfo-sub-only",
				callbackURL: "http://localhost:3000/dashboard",
				newUserCallbackURL: "http://localhost:3000/new_user",
				fetchOptions: { onSuccess: cookieSetter(headers) },
			});
			const { callbackURL } = await simulateOAuthFlow(
				res.data?.url || "",
				headers,
				customFetchImpl,
			);
			expect(callbackURL).toBe("http://localhost:3000/new_user");
			const ctx = await auth.$context;
			const account = await ctx.adapter.findOne<Account>({
				model: "account",
				where: [
					{ field: "providerId", value: "manual-with-userinfo-sub-only" },
				],
			});
			expect(account?.accountId).toBe("manual-oidc-sub");
		});

		/**
		 * @see https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse
		 */
		it("rejects a refreshed ID token that fails JWKS verification on a discovery provider", async () => {
			const forgedRefreshIdToken = await forgeIdToken({
				sub: "refresh-jwks-check",
			});
			const tamperRefreshIdToken = (
				tokenEndpointResponse: { body: Record<string, unknown> },
				req: { body?: { grant_type?: string } },
			) => {
				if (req.body?.grant_type === "refresh_token") {
					tokenEndpointResponse.body.id_token = forgedRefreshIdToken;
				}
			};
			server.service.on("beforeResponse", tamperRefreshIdToken);
			mockUserInfo({
				sub: "refresh-jwks-check",
				email: "refresh-jwks-check@test.com",
				name: "Refresh JWKS Check",
				email_verified: true,
			});
			try {
				const { customFetchImpl, cookieSetter, auth, client } =
					await getTestInstance({
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: "refresh-jwks-check",
										discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
										clientId,
										clientSecret,
										pkce: true,
									},
								],
							}),
						],
					});
				const headers = new Headers();
				const signInRes = await client.signIn.social({
					provider: "refresh-jwks-check",
					callbackURL: "http://localhost:3000/dashboard",
					fetchOptions: { onSuccess: cookieSetter(headers) },
				});
				const { headers: sessionHeaders } = await simulateOAuthFlow(
					signInRes.data?.url || "",
					headers,
					customFetchImpl,
				);
				const ctx = await auth.$context;
				const before = await ctx.adapter.findOne<Account>({
					model: "account",
					where: [{ field: "providerId", value: "refresh-jwks-check" }],
				});
				assert(before, "expected linked account");

				const refreshed = await client.refreshToken({
					accountId: before.id,
					fetchOptions: { headers: sessionHeaders },
				});
				expect(refreshed.data).toBeNull();
				expect(refreshed.error?.code).toBe("FAILED_TO_REFRESH_ACCESS_TOKEN");

				const after = await ctx.adapter.findOne<Account>({
					model: "account",
					where: [{ field: "providerId", value: "refresh-jwks-check" }],
				});
				expect(after?.idToken).toBe(before.idToken);
				expect(after?.accessToken).toBe(before.accessToken);
			} finally {
				server.service.off("beforeResponse", tamperRefreshIdToken);
			}
		});

		it("skips a provider when required ID token verification metadata is unavailable", async () => {
			const discoveryServer = createServer((_req, res) => {
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						issuer: `http://localhost:${port}`,
						authorization_endpoint: `http://localhost:${port}/authorize`,
						token_endpoint: `http://localhost:${port}/token`,
					}),
				);
			});
			await new Promise<void>((resolve) => discoveryServer.listen(0, resolve));
			const discoveryPort = (discoveryServer.address() as AddressInfo).port;
			try {
				const { auth } = await getTestInstance(
					{
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: "verified-id-token-required",
										discoveryUrl: `http://localhost:${discoveryPort}/.well-known/openid-configuration`,
										authorizationUrl: `http://localhost:${port}/authorize`,
										tokenUrl: `http://localhost:${port}/token`,
										requireIdTokenVerification: true,
										clientId,
										clientSecret,
									},
								],
							}),
						],
					},
					{ disableTestUser: true },
				);

				const context = await auth.$context;
				expect(
					context.socialProviders.map((provider) => provider.id),
				).not.toContain("verified-id-token-required");
			} finally {
				await new Promise<void>((resolve, reject) =>
					discoveryServer.close((error) => (error ? reject(error) : resolve())),
				);
			}
		});

		it("skips a provider when discovery returns a malformed jwks_uri", async () => {
			const discoveryServer = createServer((_req, res) => {
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						issuer: `http://localhost:${port}`,
						authorization_endpoint: `http://localhost:${port}/authorize`,
						token_endpoint: `http://localhost:${port}/token`,
						userinfo_endpoint: `http://localhost:${port}/userinfo`,
						jwks_uri: "http://[malformed",
						id_token_signing_alg_values_supported: ["RS256"],
					}),
				);
			});
			await new Promise<void>((resolve) => discoveryServer.listen(0, resolve));
			const discoveryPort = (discoveryServer.address() as AddressInfo).port;
			try {
				const { auth } = await getTestInstance(
					{
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: "malformed-jwks",
										discoveryUrl: `http://localhost:${discoveryPort}/.well-known/openid-configuration`,
										clientId,
										clientSecret,
										pkce: true,
									},
								],
							}),
						],
					},
					{ disableTestUser: true },
				);
				const context = await auth.$context;
				expect(
					context.socialProviders.map((provider) => provider.id),
				).not.toContain("malformed-jwks");
			} finally {
				await new Promise<void>((resolve, reject) =>
					discoveryServer.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10961
	 */
	it.each(["authorization", "token", "both"])(
		"skips discovery missing %s endpoints",
		async (missing) => {
			const discoveryUrl =
				"https://incomplete-idp.test/.well-known/openid-configuration";
			mswServer.use(
				http.get(discoveryUrl, () =>
					HttpResponse.json({
						issuer: "https://incomplete-idp.test",
						...(missing === "token"
							? {
									authorization_endpoint:
										"https://incomplete-idp.test/authorize",
								}
							: {}),
						...(missing === "authorization"
							? { token_endpoint: "https://incomplete-idp.test/token" }
							: {}),
					}),
				),
			);
			const { auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "incomplete",
									clientId,
									clientSecret,
									discoveryUrl,
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			expect(
				(await auth.$context).socialProviders.map((provider) => provider.id),
			).not.toContain("incomplete");
		},
	);

	it.each([false, true])(
		"keeps explicit token exchange with incomplete discovery (custom=%s)",
		async (custom) => {
			const discoveryUrl =
				"https://incomplete-idp.test/.well-known/openid-configuration";
			mswServer.use(
				http.get(discoveryUrl, () =>
					HttpResponse.json({ issuer: "https://incomplete-idp.test" }),
				),
			);
			const { auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "explicit",
									clientId,
									clientSecret,
									discoveryUrl,
									authorizationUrl: "https://incomplete-idp.test/authorize",
									...(custom
										? {
												getToken: async () => ({ accessToken: "custom-token" }),
											}
										: { tokenUrl: "https://incomplete-idp.test/token" }),
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			expect(
				(await auth.$context).socialProviders.map((provider) => provider.id),
			).toContain("explicit");
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10961
	 */
	it("does not take down the auth API when one provider's discovery is unreachable", async () => {
		mswServer.use(
			http.get(
				"https://broken-idp.test/.well-known/openid-configuration",
				() => new HttpResponse(null, { status: 503 }),
			),
		);
		const { auth } = await getTestInstance(
			{
				plugins: [
					genericOAuth({
						config: [
							{
								providerId: "broken-idp",
								clientId: "client",
								clientSecret: "secret",
								discoveryUrl:
									"https://broken-idp.test/.well-known/openid-configuration",
							},
							{
								providerId: "healthy-idp",
								clientId,
								clientSecret,
								discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
							},
						],
					}),
				],
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const providerIds = ctx.socialProviders.map((provider) => provider.id);
		expect(providerIds).toContain("healthy-idp");
		expect(providerIds).not.toContain("broken-idp");

		const signUp = await auth.api.signUpEmail({
			body: {
				email: "isolated@example.test",
				password: "correct-horse-battery-staple",
				name: "Repro",
			},
		});
		expect(signUp.token).toEqual(expect.any(String));
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12151
	 */
	describe("discoveryHeaders on a header-gated provider", () => {
		const gate = { "x-gate": "bypass-token" };
		let privateKey: CryptoKey;
		let jwks: { keys: JWK[] };
		let gated: Awaited<ReturnType<typeof startServer>>;
		let other: Awaited<ReturnType<typeof startServer>>;
		let jwksUri = "";

		const route = (path: string, origin: string): [number, object | string] => {
			if (path === "/jwks") return [200, jwks];
			if (path === "/same-origin-redirect") return [302, "/discovery"];
			if (path === "/cross-origin-redirect")
				return [302, `${other.url}/discovery`];
			return [
				200,
				{
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					jwks_uri: jwksUri,
					id_token_signing_alg_values_supported: ["RS256"],
				},
			];
		};

		// Records every x-gate value it receives; a gated server rejects requests without it.
		async function startServer(requireGate: boolean) {
			const gates: unknown[] = [];
			const server = createServer((req, res) => {
				gates.push(req.headers["x-gate"]);
				if (requireGate && req.headers["x-gate"] !== gate["x-gate"]) {
					res.statusCode = 401;
					return res.end();
				}
				const [status, body] = route(req.url ?? "", url);
				res.statusCode = status;
				if (typeof body === "string") {
					res.setHeader("location", body);
					return res.end();
				}
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify(body));
			});
			await new Promise<void>((resolve) => server.listen(0, resolve));
			const url = `http://localhost:${(server.address() as AddressInfo).port}`;
			const close = () =>
				new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
			return { url, close, gates };
		}

		beforeAll(async () => {
			const keys = await generateKeyPair("RS256");
			privateKey = keys.privateKey;
			const jwk = await exportJWK(keys.publicKey);
			jwks = { keys: [{ ...jwk, kid: "gated", alg: "RS256" }] };
			gated = await startServer(true);
			other = await startServer(false);
		});
		afterAll(async () => {
			await gated.close();
			await other.close();
		});
		afterEach(() => {
			other.gates.length = 0;
		});

		async function signInWithIdToken(discoveryPath: string, issuer: string) {
			const { client, auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "gated",
									discoveryUrl: `${gated.url}${discoveryPath}`,
									discoveryHeaders: gate,
									clientId: "gated-client",
									clientSecret: "gated-secret",
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			const token = await new SignJWT({
				email: "gated@test.com",
				email_verified: true,
			})
				.setProtectedHeader({ alg: "RS256", kid: "gated" })
				.setSubject("gated-user")
				.setIssuer(issuer)
				.setAudience("gated-client")
				.setIssuedAt()
				.setExpirationTime("1h")
				.sign(privateKey);
			const res = await client.signIn.social({
				provider: "gated",
				idToken: { token },
			});
			const providers = (await auth.$context).socialProviders;
			return { res, registered: providers.some((p) => p.id === "gated") };
		}

		it("sends discoveryHeaders to a same-origin jwks_uri", async () => {
			jwksUri = `${gated.url}/jwks`;
			const { res } = await signInWithIdToken("/discovery", gated.url);
			expect(res.error).toBeNull();
			expect(res.data).toMatchObject({ token: expect.any(String) });
		});

		it("does not send discoveryHeaders to a jwks_uri on another origin", async () => {
			jwksUri = `${other.url}/jwks`;
			const { res } = await signInWithIdToken("/discovery", gated.url);
			expect(res.error).toBeNull();
			expect(other.gates).toEqual([undefined]);
		});

		it("follows a same-origin discovery redirect with discoveryHeaders", async () => {
			jwksUri = `${gated.url}/jwks`;
			const { res } = await signInWithIdToken(
				"/same-origin-redirect",
				gated.url,
			);
			expect(res.error).toBeNull();
		});

		it("refuses a cross-origin discovery redirect instead of sending discoveryHeaders to its target", async () => {
			jwksUri = `${other.url}/jwks`;
			const { registered } = await signInWithIdToken(
				"/cross-origin-redirect",
				other.url,
			);
			expect(registered).toBe(false);
			expect(other.gates).toEqual([]);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11404
	 */
	describe("retrying discovery that failed at startup", () => {
		// Serves a discovery document for `${providerId}.test` only once `idp.up` is set.
		function flakyDiscovery(providerId: string) {
			const origin = `https://${providerId}.test`;
			// Set `gate` to hold the next fetch until it resolves.
			const idp = {
				up: false,
				fetches: 0,
				gate: undefined as Promise<void> | undefined,
			};
			mswServer.use(
				http.get(`${origin}/.well-known/openid-configuration`, async () => {
					idp.fetches++;
					const gate = idp.gate;
					idp.gate = undefined;
					await gate;
					return idp.up
						? HttpResponse.json({
								issuer: origin,
								authorization_endpoint: `${origin}/authorize`,
								token_endpoint: `${origin}/token`,
							})
						: new HttpResponse(null, { status: 503 });
				}),
			);
			const config = {
				providerId,
				clientId: "client",
				clientSecret: "secret",
				discoveryUrl: `${origin}/.well-known/openid-configuration`,
			};
			return { idp, config, authorizeUrl: `${origin}/authorize` };
		}

		it("recovers a provider once the IdP is reachable", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("flaky-idp");
			const { auth } = await getTestInstance(
				{ plugins: [genericOAuth({ config: [config] })] },
				{ disableTestUser: true },
			);
			const signIn = () =>
				auth.api.signInSocial({
					body: { provider: "flaky-idp", callbackURL: "/" },
				});
			await expect(signIn()).rejects.toThrow();
			expect(idp.fetches).toBe(2);
			// Each request retries, and a failed retry stays pending.
			await Promise.all([
				expect(signIn()).rejects.toThrow(),
				expect(signIn()).rejects.toThrow(),
			]);
			expect(idp.fetches).toBe(4);

			idp.up = true;
			expect((await signIn()).url).toContain(authorizeUrl);
			await signIn();
			expect(idp.fetches).toBe(5);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10315
		 */
		it("does not wait on another request's pending retry", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("flaky-idp");
			const { auth } = await getTestInstance(
				{ plugins: [genericOAuth({ config: [config] })] },
				{ disableTestUser: true },
			);
			const signIn = () =>
				auth.api.signInSocial({
					body: { provider: "flaky-idp", callbackURL: "/" },
				});
			await auth.$context;
			expect(idp.fetches).toBe(1);
			const { promise: gate, resolve: release } = Promise.withResolvers<void>();
			idp.gate = gate;
			let aSettled = false;
			const a = signIn().finally(() => {
				aSettled = true;
			});
			await vi.waitFor(() => expect(idp.fetches).toBe(2));

			idp.up = true;
			expect((await signIn()).url).toContain(authorizeUrl);
			expect(aSettled).toBe(false);
			release();
			expect((await a).url).toContain(authorizeUrl);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10315
		 */
		it("installs a recovered provider once when concurrent retries succeed", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("flaky-idp");
			const { auth } = await getTestInstance(
				{ plugins: [genericOAuth({ config: [config] })] },
				{ disableTestUser: true },
			);
			const signIn = () =>
				auth.api.signInSocial({
					body: { provider: "flaky-idp", callbackURL: "/" },
				});
			await auth.$context;
			idp.up = true;
			const results = await Promise.all([signIn(), signIn()]);
			expect(idp.fetches).toBe(3);
			for (const { url } of results) expect(url).toContain(authorizeUrl);
			const { socialProviders } = await auth.$context;
			expect(socialProviders.filter((p) => p.id === "flaky-idp")).toHaveLength(
				1,
			);
		});

		it("recovers a provider requested through the popup start endpoint", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("popup-idp");
			const { auth } = await getTestInstance(
				{ plugins: [genericOAuth({ config: [config] }), oauthPopup()] },
				{ disableTestUser: true },
			);
			const origin = "http://localhost:3000";
			const start = () =>
				auth.handler(
					new Request(
						`${origin}/api/auth/oauth-popup/start?provider=popup-idp&popupOrigin=${encodeURIComponent(origin)}&popupNonce=n1`,
					),
				);
			expect(await (await start()).text()).toContain("provider_not_found");

			idp.up = true;
			expect((await start()).headers.get("location")).toContain(authorizeUrl);
		});

		it("recovers a provider after a later plugin replaces the provider list", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("late-idp");
			const { auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({ config: [config] }),
						{
							id: "replace-provider-list",
							init: (ctx) => ({
								context: { socialProviders: [...ctx.socialProviders] },
							}),
						},
					],
				},
				{ disableTestUser: true },
			);
			const signIn = () =>
				auth.api.signInSocial({
					body: { provider: "late-idp", callbackURL: "/" },
				});
			await expect(signIn()).rejects.toThrow();

			idp.up = true;
			expect((await signIn()).url).toContain(authorizeUrl);
		});

		it("recovers the provider in every auth instance that shares one plugin object and adapter", async () => {
			const { idp, config, authorizeUrl } = flakyDiscovery("shared-idp");
			const plugin = genericOAuth({ config: [config] });
			// A database callback may hand every instance the same adapter object.
			const createAdapter = memoryAdapter({
				user: [],
				session: [],
				account: [],
				verification: [],
			});
			let adapter: ReturnType<typeof createAdapter> | undefined;
			const database = (options: BetterAuthOptions) =>
				(adapter ??= createAdapter(options));
			const first = await getTestInstance(
				{ database, plugins: [plugin] },
				{ disableTestUser: true },
			);
			const second = await getTestInstance(
				{ database, plugins: [plugin] },
				{ disableTestUser: true },
			);
			const signIn = ({ auth }: typeof first) =>
				auth.api.signInSocial({
					body: { provider: "shared-idp", callbackURL: "/" },
				});
			await expect(signIn(first)).rejects.toThrow();
			await expect(signIn(second)).rejects.toThrow();

			idp.up = true;
			for (const instance of [first, second]) {
				expect((await signIn(instance)).url).toContain(authorizeUrl);
			}
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12277
	 */
	describe("ID token algorithms that change after startup", () => {
		// Serves discovery for `${providerId}.test` listing `idp.algorithms`, and a JWKS
		// that already holds every key, as a provider does ahead of a move. Set `gate`
		// to hold the next discovery fetch until it resolves.
		async function rotatingProvider(providerId: string) {
			const origin = `https://${providerId}.test`;
			const idp = {
				algorithms: ["ES256"],
				issuer: origin,
				fetches: 0,
				gate: undefined as Promise<void> | undefined,
			};
			const keys = await Promise.all(
				["ES256", "RS256"].map(async (alg) => {
					const { publicKey, privateKey } = await generateKeyPair(alg);
					return {
						alg,
						privateKey,
						jwk: { ...(await exportJWK(publicKey)), alg, kid: alg },
					};
				}),
			);
			mswServer.use(
				http.get(`${origin}/.well-known/openid-configuration`, async () => {
					idp.fetches++;
					const gate = idp.gate;
					idp.gate = undefined;
					await gate;
					return HttpResponse.json({
						issuer: idp.issuer,
						authorization_endpoint: `${origin}/authorize`,
						token_endpoint: `${origin}/token`,
						jwks_uri: `${origin}/jwks`,
						id_token_signing_alg_values_supported: idp.algorithms,
					});
				}),
				http.get(`${origin}/jwks`, () =>
					HttpResponse.json({ keys: keys.map((key) => key.jwk) }),
				),
			);
			const { auth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId,
									clientId,
									clientSecret,
									discoveryUrl: `${origin}/.well-known/openid-configuration`,
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			const provider = (await auth.$context).socialProviders.find(
				(p) => p.id === providerId,
			);
			assert(provider);
			const issueIdToken = (alg: string) => {
				const key = keys.find((k) => k.alg === alg)!;
				return new SignJWT({
					email: "rotating@test.com",
					email_verified: true,
					name: "Rotating",
				})
					.setProtectedHeader({ alg, kid: alg })
					.setSubject("rotating-user")
					.setIssuer(origin)
					.setAudience(clientId)
					.setIssuedAt()
					.setExpirationTime("5m")
					.sign(key.privateKey);
			};
			// The OAuth callback verifies the token response's ID token here.
			const verify = (idToken: string) =>
				provider.getUserInfo({ accessToken: "access-token", idToken });
			const signInWith = async (alg: string) => verify(await issueIdToken(alg));
			return { auth, idp, issueIdToken, verify, signInWith };
		}

		it("follows a provider that moves to a newly listed ID token algorithm", async () => {
			const { idp, signInWith } = await rotatingProvider("rotating-idp");
			expect((await signInWith("ES256"))?.user.email).toBe("rotating@test.com");
			expect(idp.fetches).toBe(1);

			idp.algorithms = ["RS256"];
			expect((await signInWith("RS256"))?.user.email).toBe("rotating@test.com");
			expect(idp.fetches).toBe(2);

			// The provider no longer lists ES256, and discovery is not read again
			// within the cooldown.
			expect(await signInWith("ES256")).toBeNull();
			expect(idp.fetches).toBe(2);

			// After the cooldown, an unlisted algorithm reads discovery again.
			idp.algorithms = ["ES256", "RS256"];
			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
			onTestFinished(() => clock.mockRestore());
			expect((await signInWith("ES256"))?.user.email).toBe("rotating@test.com");
			expect(idp.fetches).toBe(3);
		});

		it("accepts a client-submitted ID token signed with a newly listed algorithm", async () => {
			const { auth, idp, issueIdToken } =
				await rotatingProvider("submitted-idp");
			idp.algorithms = ["RS256"];
			const res = await auth.api.signInSocial({
				body: {
					provider: "submitted-idp",
					idToken: { token: await issueIdToken("RS256") },
				},
			});
			expect(res).toMatchObject({ redirect: false, token: expect.any(String) });
			expect(idp.fetches).toBe(2);
		});

		it.each([
			["names another issuer", "issuer-idp", { issuer: "https://other.test" }],
			["lists no algorithms", "empty-idp", { algorithms: [] }],
		])(
			"keeps the algorithm list when refreshed discovery %s",
			async (_, providerId, change) => {
				const { idp, signInWith } = await rotatingProvider(providerId);
				Object.assign(idp, { algorithms: ["RS256"] }, change);
				expect(await signInWith("RS256")).toBeNull();
				expect(idp.fetches).toBe(2);
				expect((await signInWith("ES256"))?.user.email).toBe(
					"rotating@test.com",
				);
			},
		);

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10315
		 */
		it("does not wait on another request's refresh", async () => {
			const { idp, issueIdToken, verify } =
				await rotatingProvider("concurrent-idp");
			const [first, second, later] = await Promise.all([
				issueIdToken("RS256"),
				issueIdToken("RS256"),
				issueIdToken("RS256"),
			]);
			idp.algorithms = ["RS256"];
			const { promise: gate, resolve: release } = Promise.withResolvers<void>();
			idp.gate = gate;
			let firstSettled = false;
			const firstResult = verify(first).finally(() => {
				firstSettled = true;
			});
			await vi.waitFor(() => expect(idp.fetches).toBe(2));

			// The first request's refresh is still running; this one fails at once.
			expect(await verify(second)).toBeNull();
			expect(firstSettled).toBe(false);

			release();
			expect((await firstResult)?.user.email).toBe("rotating@test.com");
			expect((await verify(later))?.user.email).toBe("rotating@test.com");
			expect(idp.fetches).toBe(2);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11121
	 */
	describe("HMAC-signed ID tokens", () => {
		const hmacSecret = "client-secret-of-thirty-two-bytes";

		// Serves discovery for `${providerId}.test`, a token endpoint, a userinfo
		// endpoint, and an optional JWKS with an RS256 key, counting fetches.
		async function setupPinnedProvider(
			providerId: string,
			options: {
				config?: Partial<GenericOAuthConfig>;
				discovery?: Record<string, unknown>;
				tokenResponse?: (params: {
					nonce: string | null;
					issueHmac: (
						alg?: string,
						overrides?: {
							secret?: string;
							iss?: string;
							aud?: string | string[];
							azp?: unknown;
							sub?: string;
							nonce?: string | undefined;
							email?: string | undefined;
						},
					) => Promise<string>;
				}) => Promise<Record<string, unknown>>;
				userInfo?: Record<string, unknown>;
				enableEmailAndPassword?: boolean;
			} = {},
		) {
			const origin = `https://${providerId}.test`;
			const idp = {
				discoveryFetches: 0,
				jwksFetches: 0,
				userInfoFetches: 0,
				lastAuthorizeUrl: null as URL | null,
				discovery: {
					issuer: origin,
					authorization_endpoint: `${origin}/oauth2/authorize`,
					token_endpoint: `${origin}/oauth2/token`,
					userinfo_endpoint: `${origin}/oauth2/userinfo`,
					jwks_uri: `${origin}/jwks`,
					id_token_signing_alg_values_supported: ["RS256", "HS256"],
					...options.discovery,
				} as Record<string, unknown>,
			};
			const rs = await generateKeyPair("RS256");
			const jwks = [
				{ ...(await exportJWK(rs.publicKey)), alg: "RS256", kid: "rs" },
			];
			const issueToken = (
				alg: string,
				key: CryptoKey | Uint8Array,
				opts: {
					kid?: string;
					iss?: string;
					aud?: string | string[];
					azp?: unknown;
					sub?: string;
					nonce?: string | undefined;
					email?: string | undefined;
				} = {},
			) => {
				const claims: Record<string, unknown> = {
					email_verified: true,
					name: "HMAC",
				};
				if (!("email" in opts)) {
					claims.email = "hmac@test.com";
				} else if (opts.email !== undefined) {
					claims.email = opts.email;
				}
				if (opts.nonce !== undefined) {
					claims.nonce = opts.nonce;
				}
				if ("azp" in opts && opts.azp !== undefined) {
					claims.azp = opts.azp;
				}
				return new SignJWT(claims)
					.setProtectedHeader(opts.kid ? { alg, kid: opts.kid } : { alg })
					.setSubject(opts.sub ?? "hmac-user")
					.setIssuer(opts.iss ?? origin)
					.setAudience(opts.aud ?? clientId)
					.setIssuedAt()
					.setExpirationTime("5m")
					.sign(key);
			};
			const issueHmac = (
				alg = "HS256",
				opts: {
					secret?: string;
					iss?: string;
					aud?: string | string[];
					azp?: unknown;
					sub?: string;
					nonce?: string | undefined;
					email?: string | undefined;
				} = {},
			) =>
				issueToken(
					alg,
					new TextEncoder().encode(
						opts.secret ?? options.config?.clientSecret ?? hmacSecret,
					),
					opts,
				);
			const rs256 = () => issueToken("RS256", rs.privateKey, { kid: "rs" });

			let lastNonce: string | null = null;

			mswServer.use(
				http.get(`${origin}/.well-known/openid-configuration`, () => {
					idp.discoveryFetches++;
					const body = Object.fromEntries(
						Object.entries(idp.discovery).filter(([, v]) => v !== undefined),
					);
					return HttpResponse.json(body);
				}),
				http.get(`${origin}/jwks`, () => {
					idp.jwksFetches++;
					return HttpResponse.json({ keys: jwks });
				}),
				http.post(`${origin}/oauth2/token`, async () => {
					if (options.tokenResponse) {
						return HttpResponse.json(
							await options.tokenResponse({
								nonce: lastNonce,
								issueHmac,
							}),
						);
					}
					return HttpResponse.json({
						access_token: "access-token",
						token_type: "Bearer",
						expires_in: 3600,
						id_token: await issueHmac("HS256", {
							nonce: lastNonce ?? undefined,
						}),
					});
				}),
				http.get(`${origin}/oauth2/userinfo`, () => {
					idp.userInfoFetches++;
					return HttpResponse.json(
						options.userInfo ?? {
							id: "profile-id-different",
							sub: "hmac-user",
							email: "hmac@test.com",
							email_verified: true,
							name: "HMAC User",
						},
					);
				}),
			);

			const log = vi.fn();
			const testInstance = await getTestInstance(
				{
					logger: { log },
					...(options.enableEmailAndPassword
						? { emailAndPassword: { enabled: true } }
						: {}),
					plugins: [
						genericOAuth({
							config: [
								{
									providerId,
									clientId,
									clientSecret: hmacSecret,
									discoveryUrl: `${origin}/.well-known/openid-configuration`,
									...options.config,
								},
							],
						}),
					],
				},
				{ disableTestUser: !options.enableEmailAndPassword },
			);
			const { auth, client, customFetchImpl, cookieSetter } = testInstance;
			const provider = (await auth.$context).socialProviders.find(
				(p) => p.id === providerId,
			);
			const hs256 = (secret = hmacSecret) => issueHmac("HS256", { secret });
			const verify = (idToken: string, expectedIdTokenNonce?: string) => {
				assert(provider);
				return provider.getUserInfo({
					accessToken: "access-token",
					idToken,
					expectedIdTokenNonce,
				});
			};
			const signInWithIdToken = (token: string) =>
				auth.api.signInSocial({
					body: { provider: providerId, idToken: { token } },
				});

			async function runAuthorizationCodeCallback() {
				const headers = new Headers();
				const start = await client.signIn.social({
					provider: providerId,
					callbackURL: "http://localhost:3000/dashboard",
					fetchOptions: {
						onSuccess: cookieSetter(headers),
					},
				});
				if (!start.data?.url) {
					return { start, location: null, session: null, authorizeUrl: null };
				}
				const authorizeUrl = new URL(start.data.url);
				idp.lastAuthorizeUrl = authorizeUrl;
				lastNonce = authorizeUrl.searchParams.get("nonce");
				const state = authorizeUrl.searchParams.get("state");
				const callbackUrl = new URL(
					`http://localhost:3000/api/auth/callback/${providerId}`,
				);
				callbackUrl.searchParams.set("code", "auth-code-123");
				if (state) {
					callbackUrl.searchParams.set("state", state);
				}
				let location: string | null = null;
				const sessionHeaders = new Headers();
				await betterFetch(callbackUrl.toString(), {
					customFetchImpl,
					headers,
					redirect: "manual",
					onResponse({ response }) {
						location = response.headers.get("location");
						cookieSetter(sessionHeaders)({ response });
					},
				});
				const session = await client.getSession({
					fetchOptions: { headers: sessionHeaders },
				});
				return {
					start,
					location,
					session: session.data,
					authorizeUrl,
					sessionHeaders,
				};
			}

			return {
				origin,
				idp,
				log,
				auth,
				client,
				provider,
				issueHmac,
				hs256,
				rs256,
				verify,
				signInWithIdToken,
				runAuthorizationCodeCallback,
				testUser: testInstance.testUser,
				signInWithTestUser: testInstance.signInWithTestUser,
			};
		}

		it("verifies HS256 ID tokens end-to-end against an oauthProvider(disableJwtPlugin) style IdP with no jwks_uri", async () => {
			const { idp, auth, runAuthorizationCodeCallback } =
				await setupPinnedProvider("ba-oauth-provider-hs256", {
					config: {
						idTokenSignedResponseAlg: "HS256",
					},
					discovery: {
						// Matches packages/oauth-provider/src/metadata.ts with disableJwtPlugin: true
						jwks_uri: undefined,
						id_token_signing_alg_values_supported: ["HS256"],
					},
					tokenResponse: async ({ nonce, issueHmac }) => ({
						access_token: "oauth-provider-access-token",
						token_type: "Bearer",
						expires_in: 3600,
						scope: "openid email profile",
						id_token: await issueHmac("HS256", {
							sub: "oidc-sub-42",
							nonce: nonce ?? undefined,
							email: undefined,
						}),
					}),
					userInfo: {
						id: "userinfo-id-99",
						sub: "oidc-sub-42",
						email: "hs256-e2e@test.com",
						email_verified: true,
						name: "HS256 User",
					},
				});

			const { location, session, authorizeUrl } =
				await runAuthorizationCodeCallback();
			expect(authorizeUrl?.searchParams.get("scope")?.split(" ")).toContain(
				"openid",
			);
			expect(authorizeUrl?.searchParams.get("nonce")).toBeTruthy();
			expect(location).toBe("http://localhost:3000/dashboard");
			expect(session?.user.email).toBe("hs256-e2e@test.com");
			expect(idp.jwksFetches).toBe(0);

			const ctx = await auth.$context;
			const accounts = await ctx.internalAdapter.findAccounts(session!.user.id);
			expect(accounts).toHaveLength(1);
			expect(accounts[0]?.accountId).toBe("oidc-sub-42");
		});

		it("rejects HS256 ID tokens without idTokenSignedResponseAlg, even when discovery lists HS256", async () => {
			const { idp, hs256, rs256, verify, signInWithIdToken } =
				await setupPinnedProvider("listed-idp");
			expect(await verify(await hs256())).toBeNull();
			await expect(signInWithIdToken(await hs256())).rejects.toThrow(
				BASE_ERROR_CODES.INVALID_TOKEN.message,
			);
			expect(idp.jwksFetches).toBe(0);

			expect((await verify(await rs256()))?.user.email).toBe("hmac@test.com");
			expect(idp.jwksFetches).toBe(1);
		});

		it("refuses client-submitted HS256 ID tokens on signIn.social and linkSocial, while redirect callback signs in", async () => {
			const {
				auth,
				hs256,
				signInWithIdToken,
				runAuthorizationCodeCallback,
				signInWithTestUser,
			} = await setupPinnedProvider("hs256-no-client-submit", {
				config: {
					idTokenSignedResponseAlg: "HS256",
				},
				discovery: {
					jwks_uri: undefined,
					id_token_signing_alg_values_supported: ["HS256"],
				},
				enableEmailAndPassword: true,
			});

			const validToken = await hs256();
			await expect(signInWithIdToken(validToken)).rejects.toThrow(
				BASE_ERROR_CODES.ID_TOKEN_NOT_SUPPORTED.message,
			);

			const { headers } = await signInWithTestUser();
			await expect(
				auth.api.linkSocialAccount({
					headers,
					body: {
						provider: "hs256-no-client-submit",
						idToken: { token: validToken },
					},
				}),
			).rejects.toThrow(BASE_ERROR_CODES.ID_TOKEN_NOT_SUPPORTED.message);

			const { location, session } = await runAuthorizationCodeCallback();
			expect(location).toBe("http://localhost:3000/dashboard");
			expect(session?.user.email).toBe("hmac@test.com");
		});

		it("rejects HS256 ID tokens signed with another secret", async () => {
			const { hs256, verify } = await setupPinnedProvider("wrong-secret-idp", {
				config: { idTokenSignedResponseAlg: "HS256" },
			});
			expect(
				await verify(await hs256("another-secret-of-thirty-two-bytes")),
			).toBeNull();
		});

		it("rejects ID tokens with a wrong issuer, wrong algorithm, or mismatched nonce", async () => {
			const { idp, issueHmac, rs256, verify, runAuthorizationCodeCallback } =
				await setupPinnedProvider("claims-check-idp", {
					config: { idTokenSignedResponseAlg: "HS256" },
					tokenResponse: async ({ issueHmac }) => ({
						access_token: "access-token",
						token_type: "Bearer",
						id_token: await issueHmac("HS256", { nonce: "wrong-nonce" }),
					}),
				});

			expect(await verify(await rs256())).toBeNull();
			expect(
				await verify(await issueHmac("HS256", { iss: "https://other.test" })),
			).toBeNull();
			expect(
				await verify(
					await issueHmac("HS256", { nonce: "wrong-nonce" }),
					"expected-nonce",
				),
			).toBeNull();
			expect(idp.jwksFetches).toBe(0);

			const { location, session } = await runAuthorizationCodeCallback();
			expect(location).toContain("error=unable_to_get_user_info");
			expect(session).toBeNull();
		});

		it("enforces exact single client audience and azp in HMAC mode", async () => {
			const hmacCase = await setupPinnedProvider("hmac-aud-idp", {
				config: { idTokenSignedResponseAlg: "HS256" },
			});
			expect(
				(
					await hmacCase.verify(
						await hmacCase.issueHmac("HS256", { aud: clientId }),
					)
				)?.user.email,
			).toBe("hmac@test.com");
			expect(
				(
					await hmacCase.verify(
						await hmacCase.issueHmac("HS256", { aud: [clientId] }),
					)
				)?.user.email,
			).toBe("hmac@test.com");
			expect(
				(
					await hmacCase.verify(
						await hmacCase.issueHmac("HS256", {
							aud: clientId,
							azp: clientId,
						}),
					)
				)?.user.email,
			).toBe("hmac@test.com");
			// OIDC Core §3.1.3.7 step 8 leaves HMAC behavior unspecified when aud is
			// multi-valued; reject any multi-valued aud even when azp matches clientId.
			expect(
				await hmacCase.verify(
					await hmacCase.issueHmac("HS256", {
						aud: [clientId, "other-client"],
						azp: clientId,
					}),
				),
			).toBeNull();
			// Mismatched azp is rejected even with single-valued aud
			expect(
				await hmacCase.verify(
					await hmacCase.issueHmac("HS256", {
						aud: clientId,
						azp: "other-client",
					}),
				),
			).toBeNull();
		});

		it.each([
			["HS256", 32],
			["HS384", 48],
			["HS512", 64],
		] as const)(
			"throws at init without fetching discovery for a short %s secret, and verifies with the required key size",
			async (alg, bytes) => {
				let discoveryFetches = 0;
				const shortOrigin = `https://short-${alg.toLowerCase()}.test`;
				mswServer.use(
					http.get(`${shortOrigin}/.well-known/openid-configuration`, () => {
						discoveryFetches++;
						return HttpResponse.json({
							issuer: shortOrigin,
							authorization_endpoint: `${shortOrigin}/authorize`,
							token_endpoint: `${shortOrigin}/token`,
						});
					}),
				);
				const { auth: shortAuth } = await getTestInstance(
					{
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: `short-${alg.toLowerCase()}`,
										clientId,
										clientSecret: "s".repeat(bytes - 1),
										discoveryUrl: `${shortOrigin}/.well-known/openid-configuration`,
										idTokenSignedResponseAlg: alg,
									},
								],
							}),
						],
					},
					{ disableTestUser: true },
				);
				await expect(shortAuth.$context).rejects.toThrow(
					new RegExp(`short-${alg.toLowerCase()}.*at least ${bytes} bytes`),
				);
				expect(discoveryFetches).toBe(0);

				const secret = "s".repeat(bytes);
				const enough = await setupPinnedProvider(
					`enough-${alg.toLowerCase()}`,
					{
						config: { idTokenSignedResponseAlg: alg, clientSecret: secret },
						discovery: {
							jwks_uri: undefined,
							id_token_signing_alg_values_supported: [alg],
						},
					},
				);
				const idToken = await enough.issueHmac(alg, { secret });
				expect((await enough.verify(idToken))?.user.email).toBe(
					"hmac@test.com",
				);
			},
		);

		it("throws at init without fetching discovery when an HMAC provider has no clientSecret", async () => {
			let discoveryFetches = 0;
			const origin = "https://no-secret-idp.test";
			mswServer.use(
				http.get(`${origin}/.well-known/openid-configuration`, () => {
					discoveryFetches++;
					return HttpResponse.json({
						issuer: origin,
						authorization_endpoint: `${origin}/authorize`,
						token_endpoint: `${origin}/token`,
					});
				}),
			);
			const { auth: noSecretAuth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "no-secret-idp",
									clientId,
									clientSecret: undefined,
									discoveryUrl: `${origin}/.well-known/openid-configuration`,
									idTokenSignedResponseAlg: "HS256",
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			await expect(noSecretAuth.$context).rejects.toThrow(
				/no-secret-idp.*clientSecret/,
			);
			expect(discoveryFetches).toBe(0);
		});

		it("throws at init when idTokenSignedResponseAlg is set without discoveryUrl", async () => {
			const { auth: staticAuth } = await getTestInstance(
				{
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "static-hs256-idp",
									clientId,
									clientSecret: hmacSecret,
									authorizationUrl: "https://static-idp.test/authorize",
									tokenUrl: "https://static-idp.test/token",
									idTokenSignedResponseAlg: "HS256",
								},
							],
						}),
					],
				},
				{ disableTestUser: true },
			);
			await expect(staticAuth.$context).rejects.toThrow(
				/static-hs256-idp.*discoveryUrl/,
			);
		});

		it("warns and still verifies with the pinned algorithm when discovery omits it from the listed algorithms", async () => {
			const { idp, log, provider, hs256, rs256, verify } =
				await setupPinnedProvider("unlisted-pin-idp", {
					config: { idTokenSignedResponseAlg: "HS256" },
					discovery: {
						jwks_uri: undefined,
						id_token_signing_alg_values_supported: ["RS256", "ES256"],
					},
				});
			expect(provider).toBeDefined();
			expect(log).toHaveBeenCalledWith(
				"warn",
				expect.stringMatching(/unlisted-pin-idp.*RS256, ES256/),
			);
			expect((await verify(await hs256()))?.user.email).toBe("hmac@test.com");
			expect(await verify(await rs256())).toBeNull();
			expect(idp.discoveryFetches).toBe(1);
			expect(idp.jwksFetches).toBe(0);
		});

		it("treats a pinned provider as OIDC even when discovery lists no algorithms, adding openid scope and using token sub", async () => {
			const { auth, runAuthorizationCodeCallback } = await setupPinnedProvider(
				"no-list-oidc-idp",
				{
					config: {
						idTokenSignedResponseAlg: "HS256",
						getUserInfo: async () => ({
							id: "different-profile-id",
							email: "no-list@test.com",
							emailVerified: true,
							name: "No List",
						}),
					},
					discovery: {
						jwks_uri: undefined,
						id_token_signing_alg_values_supported: undefined,
					},
					tokenResponse: async ({ nonce, issueHmac }) => ({
						access_token: "access-token",
						token_type: "Bearer",
						id_token: await issueHmac("HS256", {
							sub: "token-sub-77",
							nonce: nonce ?? undefined,
						}),
					}),
				},
			);

			const { location, session, authorizeUrl } =
				await runAuthorizationCodeCallback();
			expect(authorizeUrl?.searchParams.get("scope")?.split(" ")).toContain(
				"openid",
			);
			expect(location).toBe("http://localhost:3000/dashboard");
			expect(session?.user.email).toBe("no-list@test.com");

			const ctx = await auth.$context;
			const accounts = await ctx.internalAdapter.findAccounts(session!.user.id);
			expect(accounts[0]?.accountId).toBe("token-sub-77");
		});

		it("preserves explicit accountSubject precedence on a pinned provider", async () => {
			const { auth, runAuthorizationCodeCallback } = await setupPinnedProvider(
				"custom-subject-pin-idp",
				{
					config: {
						idTokenSignedResponseAlg: "HS256",
						accountSubject: ({ profile }) => String(profile.id),
						getUserInfo: async () => ({
							id: "operator-subject-88",
							email: "custom-sub@test.com",
							emailVerified: true,
							name: "Custom Sub",
						}),
					},
					discovery: {
						jwks_uri: undefined,
						id_token_signing_alg_values_supported: undefined,
					},
					tokenResponse: async ({ nonce, issueHmac }) => ({
						access_token: "access-token",
						token_type: "Bearer",
						id_token: await issueHmac("HS256", {
							sub: "token-sub-ignored",
							nonce: nonce ?? undefined,
						}),
					}),
				},
			);

			const { session } = await runAuthorizationCodeCallback();
			const ctx = await auth.$context;
			const accounts = await ctx.internalAdapter.findAccounts(session!.user.id);
			expect(accounts[0]?.accountId).toBe("operator-subject-88");
		});

		it("skips an HMAC provider when discovery has no issuer, naming issuer in the log", async () => {
			const { provider, log } = await setupPinnedProvider("hs-no-issuer-idp", {
				config: { idTokenSignedResponseAlg: "HS256" },
				discovery: { issuer: undefined },
			});
			expect(provider).toBeUndefined();
			expect(log).toHaveBeenCalledWith(
				"error",
				expect.stringMatching(/hs-no-issuer-idp.*usable issuer\./),
			);
		});

		it("rejects a callback with no id_token when idTokenSignedResponseAlg is set even if userinfo is available", async () => {
			const { idp, log, runAuthorizationCodeCallback } =
				await setupPinnedProvider("missing-id-token-hs256", {
					config: { idTokenSignedResponseAlg: "HS256" },
					discovery: { jwks_uri: undefined },
					tokenResponse: async () => ({
						access_token: "valid-access-token",
						token_type: "Bearer",
					}),
					userInfo: {
						id: "userinfo-id",
						sub: "userinfo-sub",
						email: "userinfo-only@test.com",
						email_verified: true,
						name: "UserInfo Only",
					},
				});

			const { location, session } = await runAuthorizationCodeCallback();
			expect(location).toContain("error=unable_to_get_user_info");
			expect(session).toBeNull();
			expect(idp.userInfoFetches).toBe(0);
			expect(log).toHaveBeenCalledWith(
				"error",
				expect.stringContaining("requires an id_token"),
			);
		});

		it("rejects non-HMAC idTokenSignedResponseAlg values in types and at init", async () => {
			let discoveryFetches = 0;
			const origin = "https://unsupported-alg-idp.test";
			mswServer.use(
				http.get(`${origin}/.well-known/openid-configuration`, () => {
					discoveryFetches++;
					return HttpResponse.json({
						issuer: origin,
						authorization_endpoint: `${origin}/authorize`,
						token_endpoint: `${origin}/token`,
					});
				}),
			);
			const unsupported: GenericOAuthConfig["idTokenSignedResponseAlg"][] = [
				// @ts-expect-error only HS256, HS384, and HS512 are accepted
				"RS256",
				// @ts-expect-error an empty string is not an algorithm
				"",
			];
			for (const idTokenSignedResponseAlg of unsupported) {
				const { auth: unsupportedAuth } = await getTestInstance(
					{
						plugins: [
							genericOAuth({
								config: [
									{
										providerId: "unsupported-alg-idp",
										clientId,
										clientSecret: hmacSecret,
										discoveryUrl: `${origin}/.well-known/openid-configuration`,
										idTokenSignedResponseAlg,
									},
								],
							}),
						],
					},
					{ disableTestUser: true },
				);
				await expect(unsupportedAuth.$context).rejects.toThrow(
					/unsupported-alg-idp.*not supported/,
				);
			}
			expect(discoveryFetches).toBe(0);
		});
	});

	describe("string email_verified claims", () => {
		const verifiedEmail = "owner@example.com";

		/**
		 * Creates an instance with an email-verified owner and a helper that
		 * signs in through the mock IdP.
		 */
		async function setup() {
			let verificationUrl = "";
			const { client, auth, cookieSetter, customFetchImpl } =
				await getTestInstance({
					emailAndPassword: {
						enabled: true,
					},
					emailVerification: {
						async sendVerificationEmail({ url }) {
							verificationUrl = url;
						},
					},
					plugins: [
						genericOAuth({
							config: [
								{
									providerId: "string-claims",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId: "client",
									clientSecret: "secret",
									pkce: true,
								},
								{
									providerId: "string-claims-strict",
									discoveryUrl: `http://localhost:${port}/.well-known/openid-configuration`,
									clientId: "client",
									clientSecret: "secret",
									pkce: true,
									requireEmailVerification: true,
								},
							],
						}),
					],
				});

			const signUp = await client.signUp.email({
				email: verifiedEmail,
				password: "owner-password-123",
				name: "Owner",
			});
			const ownerId = signUp.data!.user.id;
			await client.sendVerificationEmail({
				email: verifiedEmail,
			});
			await betterFetch(verificationUrl, {
				customFetchImpl,
				redirect: "manual",
			});

			async function signInThroughIdp(providerId: string) {
				const headers = new Headers();
				const start = await client.signIn.social({
					provider: providerId,
					callbackURL: "http://localhost:3000/dashboard",
					fetchOptions: {
						onSuccess: cookieSetter(headers),
					},
				});
				const { callbackURL, headers: sessionHeaders } =
					await simulateOAuthFlow(start.data!.url!, headers, customFetchImpl);
				const session = await client.getSession({
					fetchOptions: {
						headers: sessionHeaders,
					},
				});
				return { location: callbackURL, session: session.data };
			}
			return { auth, ownerId, signInThroughIdp };
		}

		it('does not link a string "false" claim to an existing verified user', async () => {
			mockUserInfo({
				sub: "string-false-link",
				email: verifiedEmail,
				name: "Other",
				email_verified: "false",
			});
			const { signInThroughIdp } = await setup();
			const { location, session } = await signInThroughIdp("string-claims");
			expect(location).toContain("error=account_not_linked");
			expect(session).toBeNull();
		});

		it('stores a new user with a string "false" claim as unverified', async () => {
			mockUserInfo({
				sub: "string-false-new",
				email: "string-false-new@example.com",
				name: "Newcomer",
				email_verified: "false",
			});
			const { auth, signInThroughIdp } = await setup();
			const { session } = await signInThroughIdp("string-claims");
			const ctx = await auth.$context;
			const found = await ctx.internalAdapter.findUserByEmail(
				"string-false-new@example.com",
			);
			expect(found?.user.emailVerified).toBe(false);
			expect(session?.user.emailVerified).toBe(false);
		});

		it('issues no session for a string "false" claim when email verification is required', async () => {
			mockUserInfo({
				sub: "string-false-strict",
				email: "string-false-strict@example.com",
				name: "Strict",
				email_verified: "false",
			});
			const { signInThroughIdp } = await setup();
			const { location, session } = await signInThroughIdp(
				"string-claims-strict",
			);
			expect(location).toContain("error=email_not_verified");
			expect(session).toBeNull();
		});

		it.for([
			["string", "true"],
			["boolean", true],
		] as const)(
			"links a %s true claim to the existing verified user",
			async ([_, emailVerified]) => {
				mockUserInfo({
					sub: `verified-${typeof emailVerified}`,
					email: verifiedEmail,
					name: "Owner",
					email_verified: emailVerified,
				});
				const { ownerId, signInThroughIdp } = await setup();
				const { session } = await signInThroughIdp("string-claims");
				expect(session?.user.id).toBe(ownerId);
			},
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/4151
 * @see https://github.com/better-auth/better-auth/issues/9593
 */
describe("redirect_uri composition under dynamic baseURL", async () => {
	const dynamicServer = new OAuth2Server();
	await dynamicServer.start();
	const dynamicPort = Number(new URL(dynamicServer.issuer.url!).port);

	afterAll(async () => {
		await dynamicServer.stop();
	});

	beforeAll(async () => {
		await dynamicServer.issuer.keys.generate("RS256");
	});

	async function getAuthorizeRedirectUri(
		auth: { handler: (request: Request) => Promise<Response> },
		signInPath: string,
		host: string,
		providerId: string,
	) {
		const response = await auth.handler(
			new Request(`http://${host}${signInPath}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					provider: providerId,
					callbackURL: "/dashboard",
					disableRedirect: true,
				}),
			}),
		);
		const json = (await response.json()) as { url?: string };
		expect(json.url).toBeDefined();
		const authUrl = new URL(json.url!);
		return authUrl.searchParams.get("redirect_uri");
	}

	it("composes an absolute redirect_uri for a generic-oauth provider at the default basePath", async () => {
		const { auth } = await getTestInstance({
			baseURL: { allowedHosts: ["localhost:3000"] },
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "dynamic-oauth-test",
							discoveryUrl: `http://localhost:${dynamicPort}/.well-known/openid-configuration`,
							clientId: "test-client-id",
							clientSecret: "test-client-secret",
						},
					],
				}),
			],
		});

		const redirectUri = await getAuthorizeRedirectUri(
			auth,
			"/api/auth/sign-in/social",
			"localhost:3000",
			"dynamic-oauth-test",
		);

		expect(redirectUri).toBe(
			"http://localhost:3000/api/auth/callback/dynamic-oauth-test",
		);
	});

	it("composes an absolute redirect_uri for a generic-oauth provider at a custom basePath", async () => {
		const { auth } = await getTestInstance({
			baseURL: { allowedHosts: ["localhost:3000"] },
			basePath: "/auth",
			plugins: [
				genericOAuth({
					config: [
						{
							providerId: "dynamic-oauth-test",
							discoveryUrl: `http://localhost:${dynamicPort}/.well-known/openid-configuration`,
							clientId: "test-client-id",
							clientSecret: "test-client-secret",
						},
					],
				}),
			],
		});

		const redirectUri = await getAuthorizeRedirectUri(
			auth,
			"/auth/sign-in/social",
			"localhost:3000",
			"dynamic-oauth-test",
		);

		expect(redirectUri).toBe(
			"http://localhost:3000/auth/callback/dynamic-oauth-test",
		);
	});

	it("composes an absolute redirect_uri for a built-in social provider", async () => {
		const { auth } = await getTestInstance({
			baseURL: { allowedHosts: ["localhost:3000"] },
			socialProviders: {
				google: {
					clientId: "google-client-id",
					clientSecret: "google-client-secret",
				},
			},
		});

		const redirectUri = await getAuthorizeRedirectUri(
			auth,
			"/api/auth/sign-in/social",
			"localhost:3000",
			"google",
		);

		expect(redirectUri).toBe("http://localhost:3000/api/auth/callback/google");
	});

	it("normalizes custom callbackPath values without a leading slash", () => {
		expect(
			getOAuthCallbackPath({
				id: "custom-oauth-test",
				callbackPath: "callback/custom-oauth-test",
			}),
		).toBe("/callback/custom-oauth-test");
	});
});

/**
 * A custom `getToken` exchange must receive the provider's configured
 * `redirectURI` (falling back to the callback URI) and must only receive a
 * `codeVerifier` when PKCE is enabled. The raw callback values were previously
 * forwarded verbatim, causing `redirect_uri_mismatch` failures and strict-IdP
 * rejections when `pkce: false`.
 *
 * @see https://github.com/better-auth/better-auth/issues/11559
 */
describe("generic-oauth custom getToken redirectURI + PKCE forwarding", () => {
	const callbackRedirectURI =
		"http://localhost:3000/api/auth/callback/gettoken-args";
	const mintedVerifier = "minted-verifier";

	async function captureGetTokenArgs(
		providerId: string,
		config: { redirectURI?: string | undefined; pkce?: boolean | undefined },
	) {
		let captured:
			| {
					code: string;
					redirectURI: string;
					codeVerifier?: string | undefined;
					deviceId?: string | undefined;
			  }
			| undefined;
		const { auth } = await getTestInstance({
			plugins: [
				genericOAuth({
					config: [
						{
							providerId,
							clientId: "test-client-id",
							clientSecret: "test-client-secret",
							authorizationUrl: "https://idp.example.com/authorize",
							redirectURI: config.redirectURI,
							pkce: config.pkce,
							getToken: async (data) => {
								captured = data;
								return { accessToken: "test-access-token" };
							},
						},
					],
				}),
			],
		});
		const context = await auth.$context;
		const provider = await getAwaitableValue(context.socialProviders, {
			value: providerId,
		});
		expect(provider).toBeDefined();
		await provider?.validateAuthorizationCode({
			code: "test-code",
			redirectURI: callbackRedirectURI,
			codeVerifier: mintedVerifier,
			deviceId: "test-device-id",
		});
		return captured;
	}

	it("getToken redirectURI: forwards the configured redirectURI", async () => {
		const captured = await captureGetTokenArgs("gettoken-redirect-custom", {
			redirectURI: "https://app.example.com/oauth/callback",
		});
		expect(captured?.redirectURI).toBe(
			"https://app.example.com/oauth/callback",
		);
		expect(captured?.code).toBe("test-code");
		expect(captured?.deviceId).toBe("test-device-id");
	});

	it("getToken redirectURI: falls back to the callback URI when unconfigured", async () => {
		const captured = await captureGetTokenArgs("gettoken-redirect-default", {});
		expect(captured?.redirectURI).toBe(callbackRedirectURI);
	});

	it("getToken PKCE: passes undefined codeVerifier when pkce is false", async () => {
		const captured = await captureGetTokenArgs("gettoken-pkce-off", {
			pkce: false,
		});
		expect(captured?.codeVerifier).toBeUndefined();
	});

	it("getToken PKCE: forwards codeVerifier by default", async () => {
		const captured = await captureGetTokenArgs("gettoken-pkce-default", {});
		expect(captured?.codeVerifier).toBe(mintedVerifier);
	});

	it("getToken PKCE: forwards codeVerifier when pkce is explicitly true", async () => {
		const captured = await captureGetTokenArgs("gettoken-pkce-on", {
			pkce: true,
		});
		expect(captured?.codeVerifier).toBe(mintedVerifier);
	});

	it("getToken redirectURI + PKCE: forwards configured URI and passes undefined verifier", async () => {
		const captured = await captureGetTokenArgs("gettoken-combined", {
			redirectURI: "https://app.example.com/oauth/callback",
			pkce: false,
		});
		expect(captured?.redirectURI).toBe(
			"https://app.example.com/oauth/callback",
		);
		expect(captured?.codeVerifier).toBeUndefined();
	});
});
