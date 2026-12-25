import { getDpopJktFromPayload } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import {
	calculateJwkThumbprint,
	decodeJwt,
	exportJWK,
	generateKeyPair,
	SignJWT,
} from "jose";
import { describe, expect, it } from "vitest";
import { oauthProviderResourceClient } from "./client-resource";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, OAuthResource, SchemaClient, Scope } from "./types";

const baseURL = "http://localhost:3000/api/auth";
const tokenEndpoint = `${baseURL}/oauth2/token`;
const userInfoEndpoint = `${baseURL}/oauth2/userinfo`;
const redirectUri = "https://client.example.com/callback";
const resource = "https://api.example.com";
const codeVerifier = "a".repeat(64);

type TokenBody = {
	access_token: string;
	refresh_token?: string;
	token_type: string;
	error?: string;
	error_description?: string;
};

async function createDpopKey() {
	const { privateKey, publicKey } = await generateKeyPair("ES256", {
		extractable: true,
	});
	const publicJwk = await exportJWK(publicKey);
	return {
		jkt: await calculateJwkThumbprint(publicJwk),
		proof: () =>
			new SignJWT({
				jti: crypto.randomUUID(),
				htm: "POST",
				htu: tokenEndpoint,
				iat: Math.floor(Date.now() / 1000),
			})
				.setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk })
				.sign(privateKey),
	};
}

async function createInstance(overrides?: Partial<OAuthOptions<Scope[]>>) {
	const provider = oauthProvider({
		loginPage: "/login",
		consentPage: "/consent",
		allowDynamicClientRegistration: true,
		allowUnauthenticatedClientRegistration: true,
		scopes: ["openid", "offline_access", "read:posts"],
		resources: [resource],
		clientPrivileges: () => true,
		resourcePrivileges: () => true,
		dpop: false,
		...overrides,
	});
	const { auth, signInWithTestUser } = await getTestInstance({
		baseURL: "http://localhost:3000",
		plugins: [jwt(), provider],
	});
	const { headers } = await signInWithTestUser();
	const { adapter } = await auth.$context;

	const createClient = (body?: { dpop_bound_access_tokens?: boolean }) =>
		auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "client_secret_post",
				grant_types: [
					"authorization_code",
					"refresh_token",
					"client_credentials",
				],
				client_credentials_scopes: ["read:posts"],
				scope: "openid offline_access read:posts",
				resources: [resource],
				skip_consent: true,
				...body,
			},
		});
	type Client = Awaited<ReturnType<typeof createClient>>;

	const requestToken = async (
		client: Client,
		params: Record<string, string>,
		proof?: string,
	) => {
		const response = await auth.handler(
			new Request(tokenEndpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...(proof && { DPoP: proof }),
				},
				body: new URLSearchParams({
					client_id: client.client_id,
					client_secret: client.client_secret!,
					...params,
				}),
			}),
		);
		return {
			status: response.status,
			body: (await response.json()) as TokenBody,
		};
	};

	const authorize = async (client: Client, dpopJkt?: string) => {
		const challenge = Buffer.from(
			await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(codeVerifier),
			),
		).toString("base64url");
		const url = new URL(`${baseURL}/oauth2/authorize`);
		url.search = new URLSearchParams({
			client_id: client.client_id,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: "openid offline_access read:posts",
			state: "state",
			code_challenge: challenge,
			code_challenge_method: "S256",
			resource,
			...(dpopJkt && { dpop_jkt: dpopJkt }),
		}).toString();
		const authorizeHeaders = new Headers(headers);
		authorizeHeaders.set("sec-fetch-mode", "navigate");
		const response = await auth.handler(
			new Request(url, { headers: authorizeHeaders }),
		);
		const code = new URL(response.headers.get("location")!).searchParams.get(
			"code",
		);
		expect(code).toBeTruthy();
		return {
			grant_type: "authorization_code",
			code: code!,
			code_verifier: codeVerifier,
			redirect_uri: redirectUri,
			resource,
		};
	};

	return {
		auth,
		adapter,
		headers,
		provider,
		createClient,
		requestToken,
		authorize,
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12030
 */
describe("oauth provider with dpop: false", () => {
	it("does not advertise DPoP in any metadata document", async () => {
		const { auth } = await createInstance();
		for (const path of [
			"/.well-known/oauth-authorization-server",
			"/.well-known/openid-configuration",
		]) {
			const response = await auth.handler(new Request(`${baseURL}${path}`));
			const metadata = await response.json();
			expect(metadata.token_endpoint).toBe(tokenEndpoint);
			expect(metadata).not.toHaveProperty("dpop_signing_alg_values_supported");
		}
		const protectedResource = await oauthProviderResourceClient(auth)
			.getActions()
			.getProtectedResourceMetadata({ resource });
		expect(protectedResource.resource).toBe(resource);
		expect(protectedResource).not.toHaveProperty(
			"dpop_signing_alg_values_supported",
		);
	});

	it("registers clients without DPoP-bound access tokens", async () => {
		const { auth, adapter, headers, createClient } = await createInstance();
		const response = await auth.handler(
			new Request(`${baseURL}/oauth2/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					redirect_uris: [redirectUri],
					token_endpoint_auth_method: "none",
					dpop_bound_access_tokens: true,
				}),
			}),
		);
		expect(response.status).toBe(201);
		const registered = await response.json();
		expect(registered.dpop_bound_access_tokens).toBe(false);

		const managed = await createClient({ dpop_bound_access_tokens: true });
		expect(managed.dpop_bound_access_tokens).toBe(false);
		const updated = await auth.api.adminUpdateOAuthClient({
			headers,
			body: {
				client_id: managed.client_id,
				update: { client_name: "renamed", dpop_bound_access_tokens: true },
			},
		});
		expect(updated.client_name).toBe("renamed");
		expect(updated.dpop_bound_access_tokens).toBe(false);

		for (const clientId of [registered.client_id, managed.client_id]) {
			const stored = await adapter.findOne<SchemaClient<Scope[]>>({
				model: "oauthClient",
				where: [{ field: "clientId", value: clientId }],
			});
			expect(stored?.dpopBoundAccessTokens).toBe(false);
		}
	});

	it("issues and refreshes bearer tokens when the client uses DPoP", async () => {
		const { auth, createClient, requestToken, authorize } =
			await createInstance();
		const client = await createClient();
		const key = await createDpopKey();

		const issued = await requestToken(
			client,
			await authorize(client, key.jkt),
			await key.proof(),
		);
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
		expect(
			getDpopJktFromPayload(decodeJwt(issued.body.access_token)),
		).toBeUndefined();

		const userInfo = await auth.handler(
			new Request(userInfoEndpoint, {
				headers: { authorization: `Bearer ${issued.body.access_token}` },
			}),
		);
		expect(userInfo.status).toBe(200);

		// No proof on the refresh: the refresh token is not bound to the key.
		const refreshed = await requestToken(client, {
			grant_type: "refresh_token",
			refresh_token: issued.body.refresh_token!,
		});
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.token_type).toBe("Bearer");
	});

	it("ignores a DPoP requirement stored on an existing client", async () => {
		const { adapter, createClient, requestToken } = await createInstance();
		const client = await createClient();
		await adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: client.client_id }],
			update: { dpopBoundAccessTokens: true },
		});
		const issued = await requestToken(client, {
			grant_type: "client_credentials",
			scope: "read:posts",
			resource,
		});
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
	});

	it("rejects a configured resource that requires DPoP", () => {
		expect(() =>
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				dpop: false,
				resources: [
					{ identifier: resource, dpopBoundAccessTokensRequired: true },
				],
			}),
		).toThrow(
			`resource ${resource} sets dpopBoundAccessTokensRequired, but dpop is false`,
		);
	});

	it("issues no bearer token for a stored resource that requires DPoP", async () => {
		const { auth, headers, createClient, requestToken, authorize } =
			await createInstance();
		const client = await createClient();
		const grant = await authorize(client);
		const setRequired = (required: boolean) =>
			auth.api.adminUpdateOAuthResource({
				headers,
				params: { identifier: resource },
				body: { dpopBoundAccessTokensRequired: required },
			}) as Promise<OAuthResource>;

		expect((await setRequired(true)).dpopBoundAccessTokensRequired).toBe(true);
		const rejected = await requestToken(client, grant);
		expect(rejected.status).toBe(400);
		expect(rejected.body).toMatchObject({
			error: "invalid_target",
			error_description:
				"requested resource requires DPoP-bound access tokens, but DPoP is disabled",
		});

		// The rejection leaves the code unspent.
		await setRequired(false);
		const issued = await requestToken(client, grant);
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
	});

	it("keeps requiring the key for a refresh token bound before DPoP was turned off", async () => {
		const { provider, createClient, requestToken, authorize } =
			await createInstance({ dpop: {} });
		const client = await createClient();
		const key = await createDpopKey();
		const issued = await requestToken(
			client,
			await authorize(client),
			await key.proof(),
		);
		expect(issued.body.token_type).toBe("DPoP");

		provider.options.dpop = false;
		const refresh = {
			grant_type: "refresh_token",
			refresh_token: issued.body.refresh_token!,
		};
		const withoutProof = await requestToken(client, refresh);
		expect(withoutProof.status).toBe(400);
		expect(withoutProof.body.error).toBe("invalid_dpop_proof");

		const otherKey = await createDpopKey();
		const wrongKey = await requestToken(
			client,
			refresh,
			await otherKey.proof(),
		);
		expect(wrongKey.status).toBe(400);
		expect(wrongKey.body.error).toBe("invalid_dpop_proof");

		const refreshed = await requestToken(client, refresh, await key.proof());
		expect(refreshed.status).toBe(200);
		expect(refreshed.body.token_type).toBe("DPoP");
		expect(getDpopJktFromPayload(decodeJwt(refreshed.body.access_token))).toBe(
			key.jkt,
		);
	});

	it("challenges UserInfo requests with Bearer unless the token is bound", async () => {
		const { auth, provider, createClient, requestToken, authorize } =
			await createInstance();
		const client = await createClient();
		const challengeFor = async (authorization?: string) => {
			const response = await auth.handler(
				new Request(userInfoEndpoint, {
					headers: authorization ? { authorization } : {},
				}),
			);
			expect(response.status).toBe(401);
			return response.headers.get("www-authenticate");
		};
		expect(await challengeFor()).toBe("Bearer");
		expect(await challengeFor("DPoP not-a-valid-token")).toMatch(/^Bearer /);

		const bearer = await requestToken(client, await authorize(client));
		expect(await challengeFor(`DPoP ${bearer.body.access_token}`)).toBe(
			'Bearer error="invalid_token", error_description="DPoP authorization requires a DPoP-bound access token"',
		);

		provider.options.dpop = {};
		const key = await createDpopKey();
		const bound = await requestToken(
			client,
			await authorize(client),
			await key.proof(),
		);
		expect(bound.body.token_type).toBe("DPoP");
		provider.options.dpop = false;
		expect(await challengeFor(`Bearer ${bound.body.access_token}`)).toMatch(
			/^DPoP error="invalid_token"/,
		);
	});
});
