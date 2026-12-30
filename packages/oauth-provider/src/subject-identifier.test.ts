import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import { getOAuthProviderApi } from "./token";
import type { OAuthOptions, SchemaClient, Scope } from "./types";
import type { OAuthClient } from "./types/oauth";

/**
 * @see https://github.com/better-auth/better-auth/issues/10892
 */
describe("resolveSubjectIdentifier", async () => {
	const baseURL = "http://localhost:3000";
	const rpURL = "https://rp.example.com";
	const redirectUri = `${rpURL}/callback`;
	const resource = "https://api.example.com";
	const byClient = ({
		userId,
		clientId,
	}: {
		userId: string;
		clientId: string;
	}) => `${clientId}:${userId}`;
	const resolveSubjectIdentifier =
		vi.fn<NonNullable<OAuthOptions["resolveSubjectIdentifier"]>>(byClient);

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL,
		trustedOrigins: [rpURL],
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pairwiseSecret: "test-pairwise-secret-key-32chars!!",
				resources: [resource],
				enforcePerClientResources: false,
				resolveSubjectIdentifier,
				silenceWarnings: { oauthAuthServerConfig: true, openidConfig: true },
			}),
		],
	});

	const { headers, user } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL,
		fetchOptions: { customFetchImpl, headers },
	});

	let publicClient: OAuthClient;
	let pairwiseClient: OAuthClient;
	const logoutTokens: string[] = [];

	beforeAll(async () => {
		const register = (subject_type: "public" | "pairwise") =>
			auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [redirectUri],
					scope: "openid offline_access",
					token_endpoint_auth_method: "client_secret_post",
					skip_consent: true,
					enable_end_session: true,
					backchannel_logout_uri: `${rpURL}/logout/backchannel`,
					subject_type,
				},
			});
		publicClient = (await register("public"))!;
		pairwiseClient = (await register("pairwise"))!;

		const networkFetch = globalThis.fetch.bind(globalThis);
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== `${rpURL}/logout/backchannel`) {
				return networkFetch(input, init);
			}
			const body = new URLSearchParams(String(init?.body));
			logoutTokens.push(body.get("logout_token")!);
			return Promise.resolve(new Response(null, { status: 200 }));
		});
	});
	afterAll(() => {
		vi.unstubAllGlobals();
	});

	async function requestTokens(
		oauthClient: OAuthClient,
		requestedResource?: string,
	) {
		const codeVerifier = generateRandomString(32);
		const options = {
			clientId: oauthClient.client_id,
			clientSecret: oauthClient.client_secret!,
			redirectURI: redirectUri,
		};
		const url = await createAuthorizationURL({
			id: "test",
			options,
			redirectURI: "",
			authorizationEndpoint: `${baseURL}/api/auth/oauth2/authorize`,
			state: "state",
			scopes: ["openid", "offline_access"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			onError(context) {
				location = context.response.headers.get("Location") || "";
			},
		});
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI: redirectUri,
			options,
			resource: requestedResource,
		});
		return client.$fetch<{ access_token: string; id_token: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: tokenHeaders },
		);
	}

	const userInfo = (accessToken: string) =>
		client.$fetch<{ sub: string }>("/oauth2/userinfo", {
			headers: { authorization: `Bearer ${accessToken}` },
		});

	it("passes the built-in subject as defaultSubject", async () => {
		await requestTokens(publicClient);
		expect(resolveSubjectIdentifier).toHaveBeenLastCalledWith({
			userId: user.id,
			clientId: publicClient.client_id,
			subjectType: "public",
			defaultSubject: user.id,
		});

		await requestTokens(pairwiseClient);
		const input = resolveSubjectIdentifier.mock.lastCall![0];
		expect(input.subjectType).toBe("pairwise");
		expect(input.defaultSubject).not.toBe(user.id);
	});

	it("uses the same subject in the ID token and at UserInfo", async () => {
		const sub = `${publicClient.client_id}:${user.id}`;

		const opaque = await requestTokens(publicClient);
		expect(decodeJwt(opaque.data!.id_token).sub).toBe(sub);
		expect((await userInfo(opaque.data!.access_token)).data?.sub).toBe(sub);

		const jwtTokens = await requestTokens(publicClient, resource);
		expect(decodeJwt(jwtTokens.data!.access_token).sub).toBe(user.id);
		expect((await userInfo(jwtTokens.data!.access_token)).data?.sub).toBe(sub);
	});

	it("replaces the UserInfo subject without a pairwiseSecret", async () => {
		const tokens = await requestTokens(publicClient);
		const { options } = (await auth.$context).getPlugin("oauth-provider")!;
		const { pairwiseSecret } = options;
		options.pairwiseSecret = undefined;
		try {
			const response = await userInfo(tokens.data!.access_token);
			expect(response.data?.sub).toBe(`${publicClient.client_id}:${user.id}`);
		} finally {
			options.pairwiseSecret = pairwiseSecret;
		}
	});

	it("returns the same subject from the provider API", async () => {
		const context = await auth.$context;
		const opts = context.getPlugin("oauth-provider")!.options;
		const api = getOAuthProviderApi(
			{ context } as Parameters<typeof getOAuthProviderApi>[0],
			opts,
		);
		await expect(
			api.resolveSubject({
				userId: user.id,
				client: { clientId: "client" } as SchemaClient<Scope[]>,
			}),
		).resolves.toBe(`client:${user.id}`);
	});

	it.each([
		["an empty string", ""],
		["over 255 characters", "a".repeat(256)],
		["not ASCII", "usér"],
		["a control character", "user\n"],
		["not a string", 42 as unknown as string],
	])("fails the token request when the result is %s", async (_, result) => {
		resolveSubjectIdentifier.mockReturnValueOnce(result);
		const tokens = await requestTokens(publicClient);
		expect(tokens.error?.status).toBe(500);
		expect(tokens.data).toBeNull();
	});

	it("accepts a subject of 255 characters", async () => {
		resolveSubjectIdentifier.mockReturnValueOnce("a".repeat(255));
		const tokens = await requestTokens(publicClient);
		expect(decodeJwt(tokens.data!.id_token).sub).toBe("a".repeat(255));
	});

	it("uses the same subject in the logout token and ends the session", async () => {
		const tokens = await requestTokens(publicClient);
		const idToken = tokens.data!.id_token;
		logoutTokens.length = 0;

		const response = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/end-session?id_token_hint=${idToken}`,
		);
		expect(response.status).toBe(200);
		await expect(auth.api.getSession({ headers })).resolves.toBeNull();

		await vi.waitFor(() => {
			const logoutToken = logoutTokens
				.map((token) => decodeJwt(token))
				.find((payload) => payload.aud === publicClient.client_id);
			expect(logoutToken?.sub).toBe(`${publicClient.client_id}:${user.id}`);
		});
	});
});
