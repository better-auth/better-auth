import type { JWK } from "jose";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeEach, describe, expect, it, test, vi } from "vitest";

vi.mock("@better-fetch/fetch", () => ({
	betterFetch: vi.fn(),
}));

import { betterFetch } from "@better-fetch/fetch";
import type {
	ClientAssertionContext,
	OAuthProvider,
	ProviderOptions,
} from "../oauth2";
import {
	CLIENT_ASSERTION_TYPE,
	generateCodeChallenge,
	verifyProviderIdToken,
} from "../oauth2";
import { cognito } from "./cognito";
import { discord } from "./discord";
import { facebook } from "./facebook";
import { socialProviders } from "./index";
import { kakao } from "./kakao";
import { linear } from "./linear";
import { microsoft } from "./microsoft-entra-id";
import { roblox } from "./roblox";
import { slack } from "./slack";
import { tiktok } from "./tiktok";
import { twitch } from "./twitch";
import { wechat } from "./wechat";
import { zoom } from "./zoom";

const mockedBetterFetch = vi.mocked(betterFetch);

beforeEach(() => {
	mockedBetterFetch.mockReset();
});

const baseCallback = "https://app.example/callback";
const baseState = "state-xyz";
const baseVerifier = "v".repeat(64);

const credentials = { clientId: "client-123", clientSecret: "secret-abc" };

const baseInput = {
	state: baseState,
	codeVerifier: baseVerifier,
	redirectURI: baseCallback,
};

describe("OAuth account identity contract", () => {
	const providerOptions = {
		clientId: credentials.clientId,
		clientSecret: credentials.clientSecret,
		clientKey: "client-key",
		domain: "test.auth.us-east-1.amazoncognito.com",
		region: "us-east-1",
		userPoolId: "us-east-1_test",
	};
	const providers: OAuthProvider[] = [
		socialProviders.apple(providerOptions),
		socialProviders.atlassian(providerOptions),
		socialProviders.cloudflare(providerOptions),
		socialProviders.cognito(providerOptions),
		socialProviders.discord(providerOptions),
		socialProviders.dropbox(providerOptions),
		socialProviders.facebook(providerOptions),
		socialProviders.figma(providerOptions),
		socialProviders.github(providerOptions),
		socialProviders.gitlab(providerOptions),
		socialProviders.google(providerOptions),
		socialProviders.huggingface(providerOptions),
		socialProviders.kakao(providerOptions),
		socialProviders.kick(providerOptions),
		socialProviders.line(providerOptions),
		socialProviders.linear(providerOptions),
		socialProviders.linkedin(providerOptions),
		socialProviders.microsoft(providerOptions),
		socialProviders.naver(providerOptions),
		socialProviders.notion(providerOptions),
		socialProviders.paybin(providerOptions),
		socialProviders.paypal(providerOptions),
		socialProviders.polar(providerOptions),
		socialProviders.railway(providerOptions),
		socialProviders.reddit(providerOptions),
		socialProviders.roblox(providerOptions),
		socialProviders.salesforce(providerOptions),
		socialProviders.slack(providerOptions),
		socialProviders.spotify(providerOptions),
		socialProviders.tiktok({
			clientKey: providerOptions.clientKey,
			clientSecret: providerOptions.clientSecret,
		}),
		socialProviders.twitch(providerOptions),
		socialProviders.twitter(providerOptions),
		socialProviders.vercel(providerOptions),
		socialProviders.vk(providerOptions),
		socialProviders.wechat(providerOptions),
		socialProviders.zoom(providerOptions),
	];

	it("covers every built-in provider", () => {
		expect(providers.map((provider) => provider.id).sort()).toEqual(
			Object.keys(socialProviders).sort(),
		);
	});

	it.each(providers)("$id declares a stable account subject", (provider) => {
		expect(provider.accountSubject).toBeDefined();
	});

	it.for(providers)("$id exposes its configured options", (provider) => {
		expect(provider.options).toMatchObject(
			provider.id === "tiktok"
				? { clientKey: providerOptions.clientKey }
				: { clientId: providerOptions.clientId },
		);
	});

	it("keeps mapped local-user fields separate from provider identity", () => {
		const mapProfile: NonNullable<
			ProviderOptions<{ subject: string }>["mapProfileToUser"]
		> = () => ({
			// @ts-expect-error Provider identity must be declared through accountSubject.
			id: "mapped-provider-subject",
		});

		expect(mapProfile).toBeTypeOf("function");
	});

	it("keeps custom profile loading aligned with account-subject resolution", () => {
		type GetUserInfo = NonNullable<
			ProviderOptions<{ subject: string }>["getUserInfo"]
		>;

		// @ts-expect-error The declared raw profile requires a subject.
		const getUserInfo: GetUserInfo = async () => ({
			user: { emailVerified: true },
			data: { unstableId: "mapped-provider-subject" },
		});

		expect(getUserInfo).toBeTypeOf("function");
	});

	it("keeps provider identity out of mutable user info", () => {
		type GetUserInfo = NonNullable<
			ProviderOptions<{ subject: string }>["getUserInfo"]
		>;

		// @ts-expect-error Mutable user info cannot carry provider identity.
		const getUserInfo: GetUserInfo = async () => ({
			user: {
				emailVerified: true,
				id: "mapped-provider-subject",
			},
			data: { subject: "provider-subject" },
		});

		expect(getUserInfo).toBeTypeOf("function");
	});
});

describe("microsoft provider", () => {
	it("sends client assertions instead of client secrets for authorization code exchange", async () => {
		const assertion = "test-microsoft-client-assertion";
		const getClientAssertion = vi.fn(async () => assertion);
		mockedBetterFetch.mockResolvedValueOnce({
			data: {
				access_token: "access-token",
				refresh_token: "refresh-token",
				token_type: "Bearer",
				expires_in: 3600,
			},
			error: null,
		});

		const provider = microsoft({
			clientId: credentials.clientId,
			clientAssertion: getClientAssertion,
		});
		const tokens = await provider.validateAuthorizationCode({
			code: "auth-code",
			codeVerifier: baseVerifier,
			redirectURI: baseCallback,
		});

		expect(tokens?.accessToken).toBe("access-token");
		expect(getClientAssertion).toHaveBeenCalledWith({
			clientId: credentials.clientId,
			tokenEndpoint:
				"https://login.microsoftonline.com/common/oauth2/v2.0/token",
			grantType: "authorization_code",
		} satisfies ClientAssertionContext);

		const [url, init] = mockedBetterFetch.mock.calls[0] ?? [];
		expect(url).toBe(
			"https://login.microsoftonline.com/common/oauth2/v2.0/token",
		);
		expect(init?.body).toBeInstanceOf(URLSearchParams);
		const body = init?.body as URLSearchParams;
		expect(body.get("grant_type")).toBe("authorization_code");
		expect(body.get("code")).toBe("auth-code");
		expect(body.get("code_verifier")).toBe(baseVerifier);
		expect(body.get("redirect_uri")).toBe(baseCallback);
		expect(body.get("client_id")).toBe(credentials.clientId);
		expect(body.get("client_secret")).toBeNull();
		expect(body.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);
		expect(body.get("client_assertion")).toBe(assertion);
	});

	it("sends client assertions instead of client secrets for refresh token exchange", async () => {
		const assertion = "test-microsoft-refresh-client-assertion";
		const getClientAssertion = vi.fn(async () => assertion);
		mockedBetterFetch.mockResolvedValueOnce({
			data: {
				access_token: "refreshed-access-token",
				refresh_token: "refreshed-refresh-token",
				token_type: "Bearer",
				expires_in: 3600,
			},
			error: null,
		});

		const provider = microsoft({
			clientId: credentials.clientId,
			clientAssertion: getClientAssertion,
		});
		const tokens = await provider.refreshAccessToken("old-refresh-token");

		expect(tokens.accessToken).toBe("refreshed-access-token");
		expect(getClientAssertion).toHaveBeenCalledWith({
			clientId: credentials.clientId,
			tokenEndpoint:
				"https://login.microsoftonline.com/common/oauth2/v2.0/token",
			grantType: "refresh_token",
		} satisfies ClientAssertionContext);

		const [url, init] = mockedBetterFetch.mock.calls[0] ?? [];
		expect(url).toBe(
			"https://login.microsoftonline.com/common/oauth2/v2.0/token",
		);
		expect(init?.body).toBeInstanceOf(URLSearchParams);
		const body = init?.body as URLSearchParams;
		expect(body.get("grant_type")).toBe("refresh_token");
		expect(body.get("refresh_token")).toBe("old-refresh-token");
		expect(body.get("scope")).toBe(
			"openid profile email User.Read offline_access",
		);
		expect(body.get("client_id")).toBe(credentials.clientId);
		expect(body.get("client_secret")).toBeNull();
		expect(body.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);
		expect(body.get("client_assertion")).toBe(assertion);
	});

	it("rejects client assertions combined with client secrets", () => {
		expect(() =>
			microsoft({
				...credentials,
				clientAssertion: async () => "client-assertion",
			}),
		).toThrow(
			"Microsoft Entra ID clientAssertion cannot be combined with clientSecret",
		);
	});
});

describe("discord provider", () => {
	it("preserves the authorize URL shape after the shared-helper refactor", async () => {
		const provider = discord({ ...credentials });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe(
			"https://discord.com/api/oauth2/authorize",
		);
		expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
		expect(url.searchParams.get("state")).toBe(baseState);
		expect(url.searchParams.get("redirect_uri")).toBe(baseCallback);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe("identify email");
		expect(url.searchParams.get("prompt")).toBe("none");
		expect(url.searchParams.get("permissions")).toBeNull();
	});

	it("appends permissions when bot scope is requested with options.permissions", async () => {
		const provider = discord({ ...credentials, permissions: 8 });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			scopes: ["bot"],
		});
		expect(url.searchParams.get("permissions")).toBe("8");
	});

	it("forwards additionalParams while dropping reserved keys", async () => {
		const provider = discord({ ...credentials });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: { custom: "value", state: "attacker" },
		});
		expect(url.searchParams.get("custom")).toBe("value");
		expect(url.searchParams.get("state")).toBe(baseState);
	});
});

async function createSignedKakaoToken({
	audience,
	issuer = "https://kauth.kakao.com",
}: {
	audience: string;
	issuer?: string;
}) {
	const { publicKey, privateKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const publicJWK = await exportJWK(publicKey);
	publicJWK.kid = "test-kakao-key";
	publicJWK.alg = "RS256";

	const token = await new SignJWT({
		nickname: "Kakao User",
		picture: "https://example.com/thumbnail.jpg",
		email: "user@example.com",
	})
		.setProtectedHeader({ alg: "RS256", kid: "test-kakao-key" })
		.setIssuer(issuer)
		.setAudience(audience)
		.setSubject("123456789")
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);

	return { publicJWK, token };
}

function mockKakaoJwks(publicJWK: JWK) {
	return vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json({ keys: [publicJWK] }));
}

describe("kakao provider", () => {
	/**
	 * @see https://developers.kakao.com/docs/en/kakaologin/rest-api#request-code-login-hint
	 */
	it("forwards loginHint as login_hint", async () => {
		const provider = kakao({ ...credentials });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			loginHint: "user@example.com",
		});
		expect(url.searchParams.get("login_hint")).toBe("user@example.com");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12294
	 */
	describe("PKCE", () => {
		it("adds the S256 code challenge to the authorization URL", async () => {
			const provider = kakao({ ...credentials });
			const url = await provider.createAuthorizationURL(baseInput);
			expect(url.searchParams.get("code_challenge_method")).toBe("S256");
			expect(url.searchParams.get("code_challenge")).toBe(
				await generateCodeChallenge(baseVerifier),
			);
		});

		it("sends the code verifier in the token request", async () => {
			mockedBetterFetch.mockResolvedValueOnce({
				data: {
					access_token: "access-token",
					refresh_token: "refresh-token",
					token_type: "bearer",
					expires_in: 21599,
				},
				error: null,
			});

			const provider = kakao({ ...credentials });
			await provider.validateAuthorizationCode({
				code: "auth-code",
				codeVerifier: baseVerifier,
				redirectURI: baseCallback,
			});

			const [, init] = mockedBetterFetch.mock.calls[0] ?? [];
			const body = init?.body as URLSearchParams;
			expect(body.get("code_verifier")).toBe(baseVerifier);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12293
	 */
	describe("ID token", () => {
		const restApiKey = "rest-api-key";
		const nativeAppKey = "native-app-key";

		it("accepts an ID token issued for any configured app key", async () => {
			const provider = kakao({
				clientId: [restApiKey, nativeAppKey],
				clientSecret: credentials.clientSecret,
			});
			const { publicJWK, token } = await createSignedKakaoToken({
				audience: nativeAppKey,
			});
			mockKakaoJwks(publicJWK);

			await expect(verifyProviderIdToken(provider, token)).resolves.toBe(true);
		});

		it("rejects an ID token issued for another app", async () => {
			const provider = kakao({
				clientId: [restApiKey, nativeAppKey],
				clientSecret: credentials.clientSecret,
			});
			const { publicJWK, token } = await createSignedKakaoToken({
				audience: "other-app-key",
			});
			mockKakaoJwks(publicJWK);

			await expect(verifyProviderIdToken(provider, token)).resolves.toBe(false);
		});

		it("rejects an ID token from another issuer", async () => {
			const provider = kakao({ ...credentials, clientId: restApiKey });
			const { publicJWK, token } = await createSignedKakaoToken({
				audience: restApiKey,
				issuer: "https://attacker.example",
			});
			mockKakaoJwks(publicJWK);

			await expect(verifyProviderIdToken(provider, token)).resolves.toBe(false);
		});

		it("reuses the fetched JWKS across verifications", async () => {
			const provider = kakao({ ...credentials, clientId: restApiKey });
			const { publicJWK, token } = await createSignedKakaoToken({
				audience: restApiKey,
			});
			const fetchSpy = mockKakaoJwks(publicJWK);

			await expect(verifyProviderIdToken(provider, token)).resolves.toBe(true);
			await expect(verifyProviderIdToken(provider, token)).resolves.toBe(true);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it("builds the user from the ID token claims without calling the user info API", async () => {
			const provider = kakao({ ...credentials, clientId: restApiKey });
			const { token } = await createSignedKakaoToken({ audience: restApiKey });

			const userInfo = await provider.getUserInfoFromIdToken(token);

			expect(mockedBetterFetch).not.toHaveBeenCalled();
			expect(userInfo?.user).toEqual({
				name: "Kakao User",
				email: "user@example.com",
				image: "https://example.com/thumbnail.jpg",
				emailVerified: false,
			});
			const subject = await provider.accountSubject({
				tokens: { idToken: token },
				profile: userInfo!.data,
			});
			expect(String(subject)).toBe("123456789");
		});

		it("passes only the ID token to a custom getUserInfo", async () => {
			const getUserInfo = vi.fn(async () => null);
			const provider = kakao({
				...credentials,
				clientId: restApiKey,
				getUserInfo,
			});
			const { token } = await createSignedKakaoToken({ audience: restApiKey });

			await provider.getUserInfoFromIdToken(token);

			expect(getUserInfo).toHaveBeenCalledWith({ idToken: token });
		});
	});
});

describe("roblox provider", () => {
	it("preserves the authorize URL shape after the shared-helper refactor", async () => {
		const provider = roblox({ ...credentials });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe(
			"https://apis.roblox.com/oauth/v1/authorize",
		);
		expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe("openid profile");
		expect(url.searchParams.get("prompt")).toBe("select_account consent");
	});

	it("forwards additionalParams while dropping reserved keys", async () => {
		const provider = roblox({ ...credentials });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: { custom: "value", scope: "admin" },
		});
		expect(url.searchParams.get("custom")).toBe("value");
		expect(url.searchParams.get("scope")).toBe("openid profile");
	});

	describe("PKCE", () => {
		it("adds the S256 code challenge to the authorization URL", async () => {
			const provider = roblox({ ...credentials });
			const url = await provider.createAuthorizationURL(baseInput);
			expect(url.searchParams.get("code_challenge_method")).toBe("S256");
			expect(url.searchParams.get("code_challenge")).toBe(
				await generateCodeChallenge(baseVerifier),
			);
		});

		it("sends the code verifier in the token request", async () => {
			mockedBetterFetch.mockResolvedValueOnce({
				data: {
					access_token: "access-token",
					refresh_token: "refresh-token",
					token_type: "Bearer",
					expires_in: 900,
				},
				error: null,
			});

			const provider = roblox({ ...credentials });
			await provider.validateAuthorizationCode({
				code: "auth-code",
				codeVerifier: baseVerifier,
				redirectURI: baseCallback,
			});

			const [, init] = mockedBetterFetch.mock.calls[0] ?? [];
			const body = init?.body as URLSearchParams;
			expect(body.get("code_verifier")).toBe(baseVerifier);
		});
	});
});

describe("slack provider", () => {
	it("preserves the authorize URL shape after the shared-helper refactor", async () => {
		const provider = slack({ ...credentials });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe(
			"https://slack.com/openid/connect/authorize",
		);
		expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe("openid profile email");
		expect(url.searchParams.get("state")).toBe(baseState);
	});

	it("forwards additionalParams while dropping reserved keys", async () => {
		const provider = slack({ ...credentials });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: { team: "T01ABC", client_id: "attacker" },
		});
		expect(url.searchParams.get("team")).toBe("T01ABC");
		expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
	});
});

describe("zoom provider", () => {
	it("preserves the authorize URL shape after the shared-helper refactor", async () => {
		const provider = zoom({ ...credentials, pkce: false });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe("https://zoom.us/oauth/authorize");
		expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("redirect_uri")).toBe(baseCallback);
		expect(url.searchParams.get("scope")).toBeNull();
		expect(url.searchParams.get("code_challenge")).toBeNull();
	});

	it("adds PKCE challenge by default", async () => {
		const provider = zoom({ ...credentials });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).not.toBeNull();
	});

	it("forwards additionalParams while dropping reserved keys", async () => {
		const provider = zoom({ ...credentials, pkce: false });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: { custom: "value", redirect_uri: "https://attacker" },
		});
		expect(url.searchParams.get("custom")).toBe("value");
		expect(url.searchParams.get("redirect_uri")).toBe(baseCallback);
	});
});

describe("tiktok provider", () => {
	it("preserves the manual authorize URL shape with non-standard client_key", async () => {
		const provider = tiktok({
			clientKey: "tk-key-1",
			clientSecret: "secret",
		});
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe(
			"https://www.tiktok.com/v2/auth/authorize",
		);
		expect(url.searchParams.get("client_key")).toBe("tk-key-1");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("redirect_uri")).toBe(baseCallback);
		expect(url.searchParams.get("state")).toBe(baseState);
		expect(url.searchParams.get("scope")).toBe("user.info.profile");
	});

	it("forwards additionalParams but drops reserved keys and client_key", async () => {
		const provider = tiktok({
			clientKey: "tk-key-1",
			clientSecret: "secret",
		});
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: {
				custom: "value",
				state: "attacker",
				client_key: "attacker-key",
			},
		});
		expect(url.searchParams.get("custom")).toBe("value");
		expect(url.searchParams.get("state")).toBe(baseState);
		expect(url.searchParams.get("client_key")).toBe("tk-key-1");
	});
});

describe("wechat provider", () => {
	it("preserves the manual authorize URL shape with appid and wechat_redirect fragment", async () => {
		const provider = wechat({ clientId: "wx-app-1", clientSecret: "secret" });
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.origin + url.pathname).toBe(
			"https://open.weixin.qq.com/connect/qrconnect",
		);
		expect(url.searchParams.get("appid")).toBe("wx-app-1");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("scope")).toBe("snsapi_login");
		expect(url.searchParams.get("lang")).toBe("cn");
		expect(url.hash).toBe("#wechat_redirect");
	});

	it("forwards additionalParams but drops reserved keys and appid", async () => {
		const provider = wechat({ clientId: "wx-app-1", clientSecret: "secret" });
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: {
				custom: "value",
				state: "attacker",
				appid: "attacker-app",
			},
		});
		expect(url.searchParams.get("custom")).toBe("value");
		expect(url.searchParams.get("state")).toBe(baseState);
		expect(url.searchParams.get("appid")).toBe("wx-app-1");
	});
});

describe("cognito provider", () => {
	const cognitoConfig = {
		...credentials,
		domain: "test.auth.us-east-1.amazoncognito.com",
		region: "us-east-1",
		userPoolId: "us-east-1_pool",
	};

	it("applies the configured identityProvider as identity_provider", async () => {
		const provider = cognito({
			...cognitoConfig,
			identityProvider: "Google",
		});
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.searchParams.get("identity_provider")).toBe("Google");
	});

	it("lets call-time additionalParams override the configured identityProvider", async () => {
		const provider = cognito({
			...cognitoConfig,
			identityProvider: "Google",
		});
		const url = await provider.createAuthorizationURL({
			...baseInput,
			additionalParams: { identity_provider: "Okta" },
		});
		expect(url.searchParams.get("identity_provider")).toBe("Okta");
	});

	it("omits identity_provider when neither config nor additionalParams set it", async () => {
		const provider = cognito(cognitoConfig);
		const url = await provider.createAuthorizationURL(baseInput);
		expect(url.searchParams.get("identity_provider")).toBeNull();
	});

	test.for([
		[true, true],
		["true", true],
		["false", false],
		["TRUE", false],
		[["true"], false],
	] as const)(
		"reads a UserInfo email_verified %j as verified=%s",
		async ([claim, verified]) => {
			mockedBetterFetch.mockResolvedValueOnce({
				data: {
					sub: "cognito-user",
					email: "user@example.com",
					email_verified: claim,
				},
				error: null,
			} as Awaited<ReturnType<typeof betterFetch>>);
			const provider = cognito(cognitoConfig);

			const result = await provider.getUserInfo({
				accessToken: "cognito-access-token",
			});

			expect(result?.user.emailVerified).toBe(verified);
		},
	);
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc7636.html#appendix-B
 * @see https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1.1
 */
describe("PKCE conformance", () => {
	const rfc7636Verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const rfc7636Challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

	it.each([
		{
			label: "discord",
			create: () => discord(credentials),
			expectsPkce: true,
		},
		{
			label: "linear",
			create: () => linear(credentials),
			expectsPkce: true,
		},
		{
			label: "twitch",
			create: () => twitch(credentials),
			expectsPkce: true,
		},
		{
			label: "zoom (default)",
			create: () => zoom(credentials),
			expectsPkce: true,
		},
		{
			label: "zoom (pkce: false)",
			create: () => zoom({ ...credentials, pkce: false }),
			expectsPkce: false,
		},
		{
			label: "facebook",
			create: () => facebook(credentials),
			expectsPkce: false,
		},
	])(
		"$label symmetrically handles PKCE challenge and verifier",
		async ({ create, expectsPkce }) => {
			const provider = create();
			const url = await provider.createAuthorizationURL({
				state: baseState,
				codeVerifier: rfc7636Verifier,
				redirectURI: baseCallback,
			});

			if (expectsPkce) {
				expect(url.searchParams.get("code_challenge_method")).toBe("S256");
				expect(url.searchParams.get("code_challenge")).toBe(rfc7636Challenge);
			} else {
				expect(url.searchParams.has("code_challenge")).toBe(false);
				expect(url.searchParams.has("code_challenge_method")).toBe(false);
			}

			mockedBetterFetch.mockResolvedValueOnce({
				data: {
					access_token: "access-token",
					token_type: "Bearer",
					expires_in: 3600,
				},
				error: null,
			});

			await provider.validateAuthorizationCode({
				code: "auth-code",
				codeVerifier: rfc7636Verifier,
				redirectURI: baseCallback,
			});

			const [, init] = mockedBetterFetch.mock.calls[0] ?? [];
			const body = init?.body as URLSearchParams;
			expect(body.get("code_verifier")).toBe(
				expectsPkce ? rfc7636Verifier : null,
			);
		},
	);
});

describe("getUserInfo timeout fallback", () => {
	it("returns null when GitHub /user fetch times out", async () => {
		mockedBetterFetch.mockImplementationOnce((_url, opts) => {
			return new Promise((_resolve, reject) => {
				opts?.signal?.addEventListener("abort", () => {
					reject(
						opts.signal?.reason ?? new DOMException("Aborted", "AbortError"),
					);
				});
			}) as never;
		});
		const provider = socialProviders.github({
			clientId: "gh-id",
			clientSecret: "gh-secret",
			timeout: 15,
		});

		const result = await provider.getUserInfo({ accessToken: "gh-token" });
		expect(result).toBeNull();
	});

	it("returns null when Facebook /me fetch times out", async () => {
		mockedBetterFetch
			.mockResolvedValueOnce({
				data: {
					data: {
						is_valid: true,
						app_id: "fb-id",
						user_id: "fb-user",
					},
				},
				error: null,
			} as Awaited<ReturnType<typeof betterFetch>>)
			.mockImplementationOnce((_url, opts) => {
				return new Promise((_resolve, reject) => {
					opts?.signal?.addEventListener("abort", () => {
						reject(
							opts.signal?.reason ?? new DOMException("Aborted", "AbortError"),
						);
					});
				}) as never;
			});
		const provider = socialProviders.facebook({
			clientId: "fb-id",
			clientSecret: "fb-secret",
			timeout: 15,
		});

		const result = await provider.getUserInfo({ accessToken: "fb-token" });
		expect(result).toBeNull();
	});
});
