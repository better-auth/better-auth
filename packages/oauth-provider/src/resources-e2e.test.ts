/**
 * Regression coverage for the OAuth resources entity. Each `describe`
 * targets one downstream consumer of the policy resolved by
 * `resolveResourcePolicy`, asserting end-to-end behavior (token mint → DB
 * row → introspection / refresh / verifier) rather than just helper
 * return values.
 */
import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import { createAuthorizationURL } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import { getResource, resolveResourcePolicy } from "./resources";
import type {
	OAuthOptions,
	OAuthRefreshToken,
	OAuthResource,
	Scope,
} from "./types";
import type { OAuthClient } from "./types/oauth";

/**
 * Boots an in-memory better-auth instance with the oauth-provider plugin and
 * (when not disabled by callers) the jwt plugin.
 */
const bootProvider = async (options: Partial<OAuthOptions<Scope[]>> = {}) => {
	const opts = {
		loginPage: "/login",
		consentPage: "/consent",
		// Resource-linkage enforcement has its own coverage; disable here so
		// unit-level resolveResourcePolicy tests don't have to seed
		// `oauthClientResource` rows just to validate policy fields.
		enforcePerClientResources: false,
		...options,
	} as OAuthOptions<Scope[]>;
	const instance = await getTestInstance({
		plugins: [jwt(), oauthProvider(opts)],
	});
	const ctx = await instance.auth.$context;
	return { ...instance, ctx, opts };
};

const fakeEndpointCtx = (
	authCtx: Awaited<ReturnType<typeof bootProvider>>["ctx"],
) =>
	({
		context: authCtx,
		body: {},
	}) as never;

/**
 * Full-flow harness that runs an authorization code grant end-to-end against
 * a booted oauth-provider instance. Returns the booted instance and helpers
 * for issuing codes and exchanging them for tokens, parameterized by
 * authorize-time `resource` and token-time `resource`.
 */
const bootCodeFlowHarness = async (
	options: Partial<OAuthOptions<Scope[]>> = {},
) => {
	const authServerBaseUrl = "http://localhost:3000";
	const rpBaseUrl = "https://rp.example.com";
	const providerId = "test";
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;
	const state = "state-123";

	const opts = {
		loginPage: "/login",
		consentPage: "/consent",
		// Disable the per-client resource-linkage check for the harness.
		// Bug-fix coverage targets the policy / introspection / refresh paths;
		// per-client linkage has its own coverage in resources.test.ts.
		enforcePerClientResources: false,
		...options,
	} as OAuthOptions<Scope[]>;

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: authServerBaseUrl,
		plugins: [jwt({ jwt: { issuer: authServerBaseUrl } }), oauthProvider(opts)],
	});

	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: authServerBaseUrl,
		fetchOptions: { customFetchImpl, headers },
	});

	const adminCreated = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "client_secret_post",
			scope: "openid profile email offline_access",
			skip_consent: true,
		},
	});
	if (!adminCreated?.client_id || !adminCreated?.client_secret) {
		throw new Error("admin client creation failed");
	}
	const oauthClient: OAuthClient = adminCreated;

	const createAuthUrl = async (overrides?: {
		resource?: string | string[];
		scopes?: string[];
	}) => {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: providerId,
			options: {
				clientId: oauthClient.client_id!,
				clientSecret: oauthClient.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${authServerBaseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: overrides?.scopes ?? [
				"openid",
				"profile",
				"email",
				"offline_access",
			],
			codeVerifier,
		});
		// `createAuthorizationURL` doesn't model RFC 8707 `resource` — append
		// it ourselves so the authorize-side validation path sees it. Multiple
		// values are repeated parameters per the spec.
		if (overrides?.resource !== undefined) {
			const values = Array.isArray(overrides.resource)
				? overrides.resource
				: [overrides.resource];
			for (const r of values) {
				url.searchParams.append("resource", r);
			}
		}
		return { url, codeVerifier };
	};

	const exchangeCode = async (overrides: {
		code: string;
		codeVerifier?: string;
		resource?: string | string[];
	}) => {
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code: overrides.code,
			redirect_uri: redirectUri,
			client_id: oauthClient.client_id!,
			client_secret: oauthClient.client_secret!,
		});
		if (overrides.codeVerifier) {
			body.set("code_verifier", overrides.codeVerifier);
		}
		// RFC 8707 §2: `resource` may be repeated. URLSearchParams.append keeps
		// each entry distinct so the array form round-trips.
		if (overrides.resource !== undefined) {
			const resources = Array.isArray(overrides.resource)
				? overrides.resource
				: [overrides.resource];
			for (const r of resources) body.append("resource", r);
		}
		return client.$fetch<{
			access_token?: string;
			refresh_token?: string;
			id_token?: string;
			expires_in?: number;
			[k: string]: unknown;
		}>("/oauth2/token", {
			method: "POST",
			body,
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
		});
	};

	const requestCode = async (options?: Parameters<typeof createAuthUrl>[0]) => {
		const { url, codeVerifier } = await createAuthUrl(options);
		let callbackRedirectUrl = "";
		await client.$fetch(url.toString(), {
			headers, // signed-in cookie
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const codeUrl = new URL(callbackRedirectUrl);
		const code = codeUrl.searchParams.get("code");
		return { redirected: callbackRedirectUrl, code, codeVerifier };
	};

	const runCodeFlow = async (
		opts: {
			authorizeResource?: string | string[];
			tokenResource?: string | string[];
			scopes?: string[];
		} = {},
	) => {
		const { redirected, code, codeVerifier } = await requestCode({
			resource: opts.authorizeResource,
			scopes: opts.scopes,
		});
		if (!code) {
			return { redirected, code: null, tokens: null };
		}
		const tokens = await exchangeCode({
			code,
			codeVerifier,
			resource: opts.tokenResource,
		});
		return { redirected, code, tokens };
	};

	return {
		auth,
		client,
		oauthClient,
		headers,
		authServerBaseUrl,
		requestCode,
		runCodeFlow,
		exchangeCode,
	};
};

// ────────────────────────────────────────────────────────────────────────────
// Introspection of entity-issued JWTs
// ────────────────────────────────────────────────────────────────────────────
describe("introspection accepts entity-issued JWTs and rejects deleted-resource tokens", () => {
	it("introspects a JWT whose `aud` is an oauthResource identifier as active", async () => {
		// Pre-fix, validateJwtAccessToken delegated JWT `aud` validation to a
		// global jose audience check, so a JWT minted with
		// `aud: <entity identifier>` could report active=false. The fix
		// validates `aud` manually against live resource rows.
		const validResource = "https://api.example.com/bug-1";
		const harness = await bootCodeFlowHarness({
			resources: [validResource],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: validResource,
			tokenResource: validResource,
		});
		expect(result.tokens?.data?.access_token).toBeDefined();

		const introspection = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: result.tokens!.data!.access_token!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(introspection.data).toMatchObject({
			active: true,
			client_id: harness.oauthClient.client_id,
		});
		// `aud` survived round-trip and references the entity identifier.
		const decoded = decodeJwt(result.tokens!.data!.access_token!);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(validResource);
	});

	it("hard-rejects a JWT whose resource row was deleted (introspection inactive)", async () => {
		// Contract: deleting a stored resource row implicitly revokes outstanding
		// tokens. Introspection returns active=false (RFC 7662 §2.2 — stable
		// failure mode), enabling RS-side immediate enforcement without per-
		// token revocation calls.
		const validResource = "https://api.example.com/bug-1-delete";
		const harness = await bootCodeFlowHarness();
		await harness.auth.api.adminCreateOAuthResource({
			body: { identifier: validResource },
			headers: harness.headers,
		});
		const result = await harness.runCodeFlow({
			authorizeResource: validResource,
			tokenResource: validResource,
		});
		const accessToken = result.tokens!.data!.access_token!;

		// Sanity check: token is active before deletion.
		const beforeDelete = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: accessToken,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(beforeDelete.data?.active).toBe(true);

		await harness.auth.api.adminDeleteOAuthResource({
			params: { identifier: validResource },
			headers: harness.headers,
		});

		const afterDelete = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: accessToken,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(afterDelete.data?.active).toBe(false);
	});

	it("continues to verify a JWT whose resource row was disabled (block new issuance only)", async () => {
		// Lifecycle contract (schema.ts comment on `disabled`): disabling a
		// resource blocks NEW issuance but existing tokens continue to verify
		// until their natural expiry. Only deletion hard-rejects existing
		// tokens. This test pins the contract so the row-existence vs.
		// disabled-flag distinction doesn't drift in introspect.ts.
		const validResource = "https://api.example.com/bug-1-disabled";
		const harness = await bootCodeFlowHarness({
			resources: [validResource],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: validResource,
			tokenResource: validResource,
		});
		const accessToken = result.tokens!.data!.access_token!;

		await harness.auth.api.adminUpdateOAuthResource({
			params: { identifier: validResource },
			body: { disabled: true },
			headers: harness.headers,
		});

		const introspection = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: accessToken,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(introspection.data?.active).toBe(true);
	});

	it("blocks NEW issuance against a disabled resource (resolveResourcePolicy rejects)", async () => {
		// Complement to the previous test: disabling stops NEW mint but does
		// not retroactively invalidate. Confirm /oauth2/token rejects when the
		// resource is already disabled at request time.
		const resourceIdentifier = "https://api.example.com/bug-1-disabled-mint";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});

		await harness.auth.api.adminUpdateOAuthResource({
			params: { identifier: resourceIdentifier },
			body: { disabled: true },
			headers: harness.headers,
		});

		const result = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
		});
		// authorize-time validation rejects → redirect with error, no code.
		expect(result.code).toBeNull();
		expect(result.redirected).toMatch(/invalid_target/);
	});

	it("disables a linked placeholder when removed from config, keeps existing token active until admin delete", async () => {
		const resourceIdentifier = "https://api.example.com/removed-config-e2e";
		const configuredResources: Array<{
			identifier: string;
			allowedScopes?: string[];
		}> = [
			{ identifier: resourceIdentifier, allowedScopes: ["openid", "profile"] },
		];
		const harness = await bootCodeFlowHarness({
			resources: configuredResources,
		});

		// Link the client so a configManaged placeholder row is persisted.
		await harness.auth.api.adminLinkClientResource({
			params: {
				identifier: resourceIdentifier,
				client_id: harness.oauthClient.client_id!,
			},
			headers: harness.headers,
		});

		// Issue an access token while the entry is configured.
		const issued = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
			scopes: ["openid", "profile"],
		});
		const accessToken = issued.tokens?.data?.access_token;
		expect(accessToken).toBeDefined();

		// Remove the entry from plugin `resources`.
		configuredResources.length = 0;

		// New issuance fails with invalid_target for both allowed and other scopes.
		const blockedRead = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
			scopes: ["openid", "profile"],
		});
		expect(blockedRead.code).toBeNull();
		expect(blockedRead.redirected).toMatch(/invalid_target/);

		const blockedWrite = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
			scopes: ["openid", "email"],
		});
		expect(blockedWrite.code).toBeNull();
		expect(blockedWrite.redirected).toMatch(/invalid_target/);

		// Admin get shows disabled: true.
		const fetched = (await harness.auth.api.adminGetOAuthResource({
			params: { identifier: resourceIdentifier },
			headers: harness.headers,
		})) as OAuthResource;
		expect(fetched.disabled).toBe(true);
		expect(fetched.configManaged).toBe(true);

		// Previously issued token still introspects active while row exists.
		const beforeDelete = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: accessToken!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(beforeDelete.data?.active).toBe(true);

		// Admin delete works once removed from config and invalidates the token.
		await harness.auth.api.adminDeleteOAuthResource({
			params: { identifier: resourceIdentifier },
			headers: harness.headers,
		});
		const afterDelete = await harness.client.oauth2.introspect(
			{
				client_id: harness.oauthClient.client_id,
				client_secret: harness.oauthClient.client_secret,
				token: accessToken!,
				token_type_hint: "access_token",
			},
			{
				headers: {
					accept: "application/json",
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		expect(afterDelete.data?.active).toBe(false);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Code grant binding of authorize-time resource
// ────────────────────────────────────────────────────────────────────────────
describe("code grant binds authorize-time `resource`", () => {
	it("reissues against the authorize-time resource when /token omits it", async () => {
		// Pre-fix, createUserTokens read only ctx.body.resource — a code
		// authorized for resource A could be redeemed without `resource` and
		// produce an opaque token bound to nothing. The fix reads
		// verificationValue.query.resource and plumbs it through.
		const resourceIdentifier = "https://api.example.com/bug-2-omit";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});

		const result = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			// Intentionally omit tokenResource — pre-fix behavior would mint
			// an opaque token here; post-fix the JWT audience includes the
			// authorize-time resource.
			tokenResource: undefined,
		});
		expect(result.tokens?.data?.access_token).toBeDefined();
		const decoded = decodeJwt(result.tokens!.data!.access_token!);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(resourceIdentifier);
	});

	it("rejects with invalid_target when /token widens the resource set", async () => {
		// RFC 8707 §2.2 — the redemption resource MUST be a subset of the
		// authorize-time resource set. Widening to a different resource is
		// invalid_target even if that resource is otherwise configured.
		const resourceA = "https://api.example.com/bug-2-widen-a";
		const resourceB = "https://api.example.com/bug-2-widen-b";
		const harness = await bootCodeFlowHarness({
			resources: [resourceA, resourceB],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: resourceA,
			tokenResource: resourceB,
		});
		// better-fetch surfaces the JSON error body verbatim on `error`. The
		// OAuth error envelope is `{ error, error_description }` so we read
		// `error.error`.
		const tokenError = result.tokens?.error as { error?: string } | null;
		expect(tokenError?.error).toBe("invalid_target");
	});

	it("accepts /token resource when it equals the authorize-time resource", async () => {
		const resourceIdentifier = "https://api.example.com/bug-2-match";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
		});
		expect(result.tokens?.data?.access_token).toBeDefined();
		const decoded = decodeJwt(result.tokens!.data!.access_token!);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(resourceIdentifier);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Refresh-token preservation of original resource
// ────────────────────────────────────────────────────────────────────────────
describe("refresh tokens preserve original resource", () => {
	it("persists `resource` on the oauthRefreshToken row at issuance", async () => {
		const resourceIdentifier = "https://api.example.com/bug-3-persist";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
		});
		expect(result.tokens?.data?.refresh_token).toBeDefined();

		const ctx = await harness.auth.$context;
		const rows = await ctx.adapter.findMany<OAuthRefreshToken<Scope[]>>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: harness.oauthClient.client_id! }],
		});
		expect(rows.length).toBeGreaterThan(0);
		// At least one row carries the resource we issued against.
		const persisted = rows.find((r) =>
			(r.resources ?? []).includes(resourceIdentifier),
		);
		expect(persisted).toBeDefined();
		expect(persisted?.resources).toContain(resourceIdentifier);
	});

	it("re-applies the original resource on refresh when /token omits resource", async () => {
		// Pre-fix, handleRefreshTokenGrant used only ctx.body.resource, so a
		// refresh without `resource` would lose the original resource binding
		// (and per-resource TTL/signing/claims). Post-fix the persisted
		// resource is the source of truth.
		const resourceIdentifier = "https://api.example.com/bug-3-rebind";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});
		const initial = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
		});
		const refreshToken = initial.tokens!.data!.refresh_token!;

		const refreshed = await harness.client.$fetch<{
			access_token?: string;
			refresh_token?: string;
		}>("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: harness.oauthClient.client_id!,
				client_secret: harness.oauthClient.client_secret!,
				// Intentionally NO `resource` on the refresh body.
			}),
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
		});
		expect(refreshed.data?.access_token).toBeDefined();
		const decoded = decodeJwt(refreshed.data!.access_token!);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(resourceIdentifier);
	});

	it("rejects refresh that widens the resource beyond the persisted set", async () => {
		const resourceA = "https://api.example.com/bug-3-widen-a";
		const resourceB = "https://api.example.com/bug-3-widen-b";
		const harness = await bootCodeFlowHarness({
			resources: [resourceA, resourceB],
		});
		const initial = await harness.runCodeFlow({
			authorizeResource: resourceA,
			tokenResource: resourceA,
		});
		const refreshToken = initial.tokens!.data!.refresh_token!;

		const refreshed = await harness.client.$fetch<{
			error?: string;
		}>("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: harness.oauthClient.client_id!,
				client_secret: harness.oauthClient.client_secret!,
				resource: resourceB, // not in the persisted set
			}),
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
			},
		});
		const refreshError = refreshed.error as { error?: string } | null;
		expect(refreshError?.error).toBe("invalid_target");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// DB-only resources without config
// ────────────────────────────────────────────────────────────────────────────
describe("DB-only resources resolve without `resources` config", () => {
	it("looks up a DB row even when resources config is absent", async () => {
		// Boot with no resource config. Then create a row directly and assert
		// resolution still uses the database as the authority.
		const { ctx, opts } = await bootProvider({});
		const identifier = "https://api.example.com/bug-4-db-only";
		await ctx.adapter.create<OAuthResource>({
			model: "oauthResource",
			data: {
				identifier,
				name: identifier,
				accessTokenTtl: 120,
				refreshTokenTtl: null,
				signingAlgorithm: null,
				signingKeyId: null,
				allowedScopes: null,
				customClaims: null,
				disabled: false,
				policyVersion: 1,
				metadata: null,
				createdAt: new Date(),
				updatedAt: new Date(),
			} as unknown as OAuthResource,
		});
		const policy = await resolveResourcePolicy(fakeEndpointCtx(ctx), opts, {
			resource: identifier,
			clientId: "client-x",
			requestedScopes: ["read"],
		});
		expect(policy.audienceClaim).toBe(identifier);
		expect(policy.accessTokenTtl).toBe(120);
	});

	it("rejects an unknown identifier with invalid_target when no config and no DB row", async () => {
		const { ctx, opts } = await bootProvider({});
		await expect(
			resolveResourcePolicy(fakeEndpointCtx(ctx), opts, {
				resource: "https://api.example.com/bug-4-nope",
				clientId: "client-x",
				requestedScopes: [],
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "invalid_target" }),
		});
	});

	it("rejects a disabled DB row with invalid_target even without legacy config", async () => {
		const { ctx, opts } = await bootProvider({});
		const identifier = "https://api.example.com/bug-4-disabled";
		await ctx.adapter.create<OAuthResource>({
			model: "oauthResource",
			data: {
				identifier,
				name: identifier,
				accessTokenTtl: null,
				refreshTokenTtl: null,
				signingAlgorithm: null,
				signingKeyId: null,
				allowedScopes: null,
				customClaims: null,
				disabled: true,
				policyVersion: 1,
				metadata: null,
				createdAt: new Date(),
				updatedAt: new Date(),
			} as unknown as OAuthResource,
		});
		await expect(
			resolveResourcePolicy(fakeEndpointCtx(ctx), opts, {
				resource: identifier,
				clientId: "client-x",
				requestedScopes: [],
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "invalid_target" }),
		});
	});
});

// ────────────────────────────────────────────────────────────────────────────
// refreshTokenTtl application at issuance
// ────────────────────────────────────────────────────────────────────────────
describe("refreshTokenTtl from oauthResource is applied at issuance", () => {
	it("uses the resource refreshTokenTtl when shorter than plugin default", async () => {
		const identifier = "https://api.example.com/bug-7-short";
		const resourceRefreshTtl = 60; // 1 minute
		const harness = await bootCodeFlowHarness({
			resources: [
				{
					identifier,
					refreshTokenTtl: resourceRefreshTtl,
				},
			],
			refreshTokenExpiresIn: 86400, // 1 day — should be ignored
		});
		const result = await harness.runCodeFlow({
			authorizeResource: identifier,
			tokenResource: identifier,
		});
		const refreshToken = result.tokens!.data!.refresh_token!;
		expect(refreshToken).toBeDefined();

		const ctx = await harness.auth.$context;
		const rows = await ctx.adapter.findMany<OAuthRefreshToken<Scope[]>>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: harness.oauthClient.client_id! }],
		});
		const row = rows.find((r) => (r.resources ?? []).includes(identifier));
		expect(row).toBeDefined();
		const ttlSeconds =
			(new Date(row!.expiresAt).getTime() -
				new Date(row!.createdAt).getTime()) /
			1000;
		// Within 5s tolerance of the resource TTL.
		expect(Math.abs(ttlSeconds - resourceRefreshTtl)).toBeLessThan(5);
	});

	it("policy.refreshTokenTtl reflects resource override (unit-level)", async () => {
		const id = "https://api.example.com/bug-7-policy";
		const { ctx, opts } = await bootProvider({
			resources: [{ identifier: id, refreshTokenTtl: 300 }],
		});
		const policy = await resolveResourcePolicy(fakeEndpointCtx(ctx), opts, {
			resource: id,
			clientId: "client-x",
			requestedScopes: [],
		});
		expect(policy.refreshTokenTtl).toBe(300);
	});

	it("policy.refreshTokenTtl picks the minimum across multi-resource requests", async () => {
		const a = "https://api.example.com/bug-7-multi-a";
		const b = "https://api.example.com/bug-7-multi-b";
		const { ctx, opts } = await bootProvider({
			resources: [
				{ identifier: a, refreshTokenTtl: 600 },
				{ identifier: b, refreshTokenTtl: 120 },
			],
		});
		const policy = await resolveResourcePolicy(fakeEndpointCtx(ctx), opts, {
			resource: [a, b],
			clientId: "client-x",
			requestedScopes: [],
		});
		expect(policy.refreshTokenTtl).toBe(120);
	});

	it("caps resource refreshTokenTtl against the plugin default (lowest wins)", async () => {
		// OAuth 2.1 §1.5 / RFC 8693 §3.2 lifetime-narrowing semantics: a
		// permissive per-resource TTL must not extend the AS-wide default.
		// Pre-fix `resourcePolicy.refreshTokenTtl ?? default` would let the
		// resource override an even-shorter plugin default.
		const identifier = "https://api.example.com/bug-7-cap";
		const pluginDefault = 60; // 1 minute — should win
		const resourceRefreshTtl = 3600; // 1 hour — should be capped
		const harness = await bootCodeFlowHarness({
			resources: [
				{
					identifier,
					refreshTokenTtl: resourceRefreshTtl,
				},
			],
			refreshTokenExpiresIn: pluginDefault,
		});
		const result = await harness.runCodeFlow({
			authorizeResource: identifier,
			tokenResource: identifier,
		});
		const refreshToken = result.tokens!.data!.refresh_token!;
		expect(refreshToken).toBeDefined();

		const ctx = await harness.auth.$context;
		const rows = await ctx.adapter.findMany<OAuthRefreshToken<Scope[]>>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: harness.oauthClient.client_id! }],
		});
		const row = rows.find((r) => (r.resources ?? []).includes(identifier));
		expect(row).toBeDefined();
		const ttlSeconds =
			(new Date(row!.expiresAt).getTime() -
				new Date(row!.createdAt).getTime()) /
			1000;
		// Within 5s tolerance of the plugin-default TTL, NOT the resource TTL.
		expect(Math.abs(ttlSeconds - pluginDefault)).toBeLessThan(5);
		expect(ttlSeconds).toBeLessThan(resourceRefreshTtl);
	});
});

// ────────────────────────────────────────────────────────────────────────────
// RFC 8707 §2: repeated `resource` form parameters
// ────────────────────────────────────────────────────────────────────────────
describe("repeated `resource` form parameter mints multi-resource tokens", () => {
	it("JWT audience carries every requested resource (auth code grant)", async () => {
		// Pre-fix, better-call's form-body parser collapsed repeated keys to
		// last-write-wins, so `resource=A&resource=B` arrived in the handler
		// as `{ resource: "B" }` and the issued JWT audience only included B.
		// RFC 8707 §2 explicitly permits repetition and the AS SHOULD reflect every
		// requested resource in the token audience.
		const resourceA = "https://api.example.com/bug-10-a";
		const resourceB = "https://api.example.com/bug-10-b";
		const harness = await bootCodeFlowHarness({
			resources: [resourceA, resourceB],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: [resourceA, resourceB],
			tokenResource: [resourceA, resourceB],
		});
		const accessToken = result.tokens!.data!.access_token!;
		expect(accessToken).toBeDefined();
		const decoded = decodeJwt(accessToken);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(resourceA);
		expect(audClaim).toContain(resourceB);
	});

	it("refresh-token row persists every requested resource", async () => {
		// RFC 8707 §2.2 narrowing: the refresh row must remember the full
		// requested resource set so subsequent refresh exchanges can verify
		// that the client only narrows, never widens. With the
		// last-write-wins bug, only the trailing value was persisted.
		const resourceA = "https://api.example.com/bug-10-refresh-a";
		const resourceB = "https://api.example.com/bug-10-refresh-b";
		const harness = await bootCodeFlowHarness({
			resources: [resourceA, resourceB],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: [resourceA, resourceB],
			tokenResource: [resourceA, resourceB],
		});
		expect(result.tokens?.data?.refresh_token).toBeDefined();
		const ctx = await harness.auth.$context;
		const rows = await ctx.adapter.findMany<OAuthRefreshToken<Scope[]>>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: harness.oauthClient.client_id! }],
		});
		// Find the row whose resource set includes both resources.
		const row = rows.find((r) => {
			const resources = r.resources ?? [];
			return resources.includes(resourceA) && resources.includes(resourceB);
		});
		expect(row).toBeDefined();
	});

	it("single-value `resource` form continues to work unchanged", async () => {
		// Regression guard for the patch's branch that only mutates
		// ctx.body.resource when the raw body carries >1 entry. A single
		// `resource=X` form must still arrive as the string "X" so existing
		// zod validation and downstream code paths see no change.
		const resourceIdentifier = "https://api.example.com/bug-10-single";
		const harness = await bootCodeFlowHarness({
			resources: [resourceIdentifier],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: resourceIdentifier,
			tokenResource: resourceIdentifier,
		});
		const accessToken = result.tokens!.data!.access_token!;
		const decoded = decodeJwt(accessToken);
		const audClaim = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
		expect(audClaim).toContain(resourceIdentifier);
	});
});

describe("resource policy downscopes token responses", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("rejects authorization, code redemption, and refresh for a legacy empty allowlist", async () => {
		const identifier = "https://api.example.com/legacy-scope-policy";
		const harness = await bootCodeFlowHarness({
			resources: [identifier],
			enforcePerClientResources: true,
		});
		await harness.auth.api.adminLinkClientResource({
			params: { identifier, client_id: harness.oauthClient.client_id! },
			headers: harness.headers,
		});
		const initial = await harness.runCodeFlow({
			authorizeResource: identifier,
		});
		const refreshToken = initial.tokens?.data?.refresh_token;
		expect(refreshToken).toBeDefined();
		const pending = await harness.requestCode({ resource: identifier });
		expect(pending.code).toBeTruthy();

		const ctx = await harness.auth.$context;
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { allowedScopes: [], policyVersion: 1 },
		});
		const denied = await harness.runCodeFlow({ authorizeResource: identifier });
		expect(new URL(denied.redirected).searchParams.get("error")).toBe(
			"invalid_scope",
		);
		expect(denied.code).toBeNull();

		const redeemed = await harness.exchangeCode({
			code: pending.code!,
			codeVerifier: pending.codeVerifier,
		});
		const policyError = {
			error: "invalid_scope",
			error_description: `none of the requested scopes are allowed for resource ${identifier}`,
		};
		expect(redeemed.error).toMatchObject(policyError);

		const refreshed = await harness.client.$fetch("/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken!,
				client_id: harness.oauthClient.client_id!,
				client_secret: harness.oauthClient.client_secret!,
			}),
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});
		expect(refreshed.error).toMatchObject(policyError);
	});

	it("reports the effective scope after allowedScopes narrows the grant", async () => {
		const identifier = "https://api.example.com/downscope-response";
		const harness = await bootCodeFlowHarness({
			resources: [{ identifier, allowedScopes: ["email"] }],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: identifier,
			tokenResource: identifier,
			scopes: ["profile", "email"],
		});

		expect(result.tokens?.data?.scope).toBe("email");
		const decoded = decodeJwt(result.tokens!.data!.access_token!) as {
			scope?: string;
		};
		expect(decoded.scope).toBe("email");
	});

	/**
	 * Released behavior: a resource without `allowedScopes` does not restrict,
	 * so another resource's allowlist alone decides the scope of a
	 * multi-resource token.
	 * @see https://www.rfc-editor.org/rfc/rfc9068#section-3
	 */
	it("keeps the intersection when one requested resource is unrestricted", async () => {
		const restricted = "https://api.example.com/multi-restricted";
		const unrestricted = "https://api.example.com/multi-unrestricted";
		const harness = await bootCodeFlowHarness({
			resources: [
				{ identifier: restricted, allowedScopes: ["email"] },
				unrestricted,
			],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: [restricted, unrestricted],
			tokenResource: [restricted, unrestricted],
			scopes: ["profile", "email"],
		});

		expect(result.tokens?.data?.scope).toBe("email");
		const decoded = decodeJwt(result.tokens!.data!.access_token!);
		expect(decoded.aud).toEqual(
			expect.arrayContaining([restricted, unrestricted]),
		);
		expect((decoded as { scope?: string }).scope).toBe("email");
	});

	it("grants every requested scope when no requested resource has an allowlist", async () => {
		const first = "https://api.example.com/multi-open-a";
		const second = "https://api.example.com/multi-open-b";
		const harness = await bootCodeFlowHarness({ resources: [first, second] });
		const result = await harness.runCodeFlow({
			authorizeResource: [first, second],
			tokenResource: [first, second],
			scopes: ["profile", "email"],
		});

		expect(result.tokens?.data?.scope).toBe("profile email");
		const decoded = decodeJwt(result.tokens!.data!.access_token!);
		expect(decoded.aud).toEqual(expect.arrayContaining([first, second]));
		expect((decoded as { scope?: string }).scope).toBe("profile email");
	});
});

// ────────────────────────────────────────────────────────────────────────────
// RFC 9068 §2.2.3 `client_id` claim emission
// ────────────────────────────────────────────────────────────────────────────
describe("JWT access tokens emit RFC 9068 §2.2.3 `client_id` claim", () => {
	it("emits both `client_id` and `azp` on a JWT access token", async () => {
		const identifier = "https://api.example.com/bug-8";
		const harness = await bootCodeFlowHarness({
			resources: [identifier],
		});
		const result = await harness.runCodeFlow({
			authorizeResource: identifier,
			tokenResource: identifier,
		});
		const accessToken = result.tokens!.data!.access_token!;
		const protectedHeader = decodeProtectedHeader(accessToken);
		const decoded = decodeJwt(accessToken) as {
			client_id?: string;
			azp?: string;
		};
		expect(protectedHeader.typ).toBe("at+jwt");
		expect(decoded.client_id).toBe(harness.oauthClient.client_id);
		// `azp` continues to be set for back-compat with code that keyed on it.
		expect(decoded.azp).toBe(harness.oauthClient.client_id);
	});

	it("uses the client identifier as sub for client_credentials JWT access tokens", async () => {
		const authServerBaseUrl = "http://localhost:3000";
		const resource = "https://api.example.com/m2m-sub";
		const oauthOptions = {
			loginPage: "/login",
			consentPage: "/consent",
			scopes: ["read"],
			resources: [resource],
			enforcePerClientResources: false,
			clientPrivileges: () => true,
		} as OAuthOptions<Scope[]>;
		const { auth, customFetchImpl, signInWithTestUser } = await getTestInstance(
			{
				baseURL: authServerBaseUrl,
				plugins: [
					jwt({ jwt: { issuer: authServerBaseUrl } }),
					oauthProvider(oauthOptions),
				],
			},
		);
		const { headers } = await signInWithTestUser();
		const authClient = createAuthClient({
			baseURL: authServerBaseUrl,
			fetchOptions: { customFetchImpl },
		});
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				scope: "read",
				grant_types: ["client_credentials"],
				token_endpoint_auth_method: "client_secret_basic",
				client_credentials_scopes: ["read"],
				redirect_uris: ["https://client.example.com/callback"],
			},
		});
		if (!client?.client_id || !client?.client_secret) {
			throw new Error("client_credentials client creation failed");
		}

		const tokenResponse = await authClient.$fetch<{ access_token?: string }>(
			"/oauth2/token",
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					scope: "read",
					resource,
				}),
				headers: {
					authorization: `Basic ${Buffer.from(
						`${client.client_id}:${client.client_secret}`,
					).toString("base64")}`,
					"content-type": "application/x-www-form-urlencoded",
				},
			},
		);
		const accessToken = tokenResponse.data!.access_token!;
		const protectedHeader = decodeProtectedHeader(accessToken);
		const decoded = decodeJwt(accessToken) as {
			sub?: string;
			client_id?: string;
		};

		expect(protectedHeader.typ).toBe("at+jwt");
		expect(decoded.sub).toBe(client.client_id);
		expect(decoded.client_id).toBe(client.client_id);
	});

	it("strips `client_id` from per-resource customClaims (AS owns it)", async () => {
		const identifier = "https://api.example.com/bug-8-strip";
		const warnSpy = vi
			.spyOn(console, "warn")
			.mockImplementation(() => undefined);
		try {
			const harness = await bootCodeFlowHarness({
				resources: [
					{
						identifier,
						customClaims: {
							client_id: "attacker-owned-value",
							department: "ok-claim",
						},
					},
				],
			});
			const result = await harness.runCodeFlow({
				authorizeResource: identifier,
				tokenResource: identifier,
			});
			const decoded = decodeJwt(result.tokens!.data!.access_token!) as {
				client_id?: string;
				department?: string;
			};
			// Real client_id survives; the customClaims override was stripped.
			expect(decoded.client_id).toBe(harness.oauthClient.client_id);
			expect(decoded.client_id).not.toBe("attacker-owned-value");
			expect(decoded.department).toBe("ok-claim");
		} finally {
			warnSpy.mockRestore();
		}
	});
});

// ────────────────────────────────────────────────────────────────────────────
// Identifier and policy validation at config read time
// ────────────────────────────────────────────────────────────────────────────
describe("config read path applies identifier validation and warns on failures", () => {
	let warnMessages: string[];
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		warnMessages = [];
		warnSpy = vi
			.spyOn(console, "warn")
			.mockImplementation((...args: unknown[]) => {
				warnMessages.push(args.map((a) => String(a)).join(" "));
			});
	});

	afterEach(() => {
		warnSpy.mockRestore();
	});

	it("skips invalid identifiers without throwing", async () => {
		const goodIdentifier = "https://api.example.com/bug-9-good";
		const { ctx, opts } = await bootProvider({
			resources: [goodIdentifier, "not a uri"],
		});
		const good = await getResource(fakeEndpointCtx(ctx), opts, goodIdentifier);
		expect(good?.identifier).toBe(goodIdentifier);

		const bad = await getResource(fakeEndpointCtx(ctx), opts, "not a uri");
		expect(bad).toBeNull();
	});

	it("skips identifiers with URI fragments (RFC 8707 §2)", async () => {
		const goodIdentifier = "https://api.example.com/bug-9-frag-good";
		const { ctx, opts } = await bootProvider({
			resources: [goodIdentifier, "https://api.example.com/bug-9#fragment"],
		});
		const good = await getResource(fakeEndpointCtx(ctx), opts, goodIdentifier);
		expect(good?.identifier).toBe(goodIdentifier);

		const frag = await getResource(
			fakeEndpointCtx(ctx),
			opts,
			"https://api.example.com/bug-9#fragment",
		);
		expect(frag).toBeNull();
	});

	it("honors a custom identifierValidator that rejects entries", async () => {
		const goodIdentifier = "https://allowed.example.com/bug-9";
		const blockedIdentifier = "https://blocked.example.com/bug-9";
		const { ctx, opts } = await bootProvider({
			identifierValidator: (id: string) => !id.includes("blocked.example.com"),
			resources: [goodIdentifier, blockedIdentifier],
		});
		const good = await getResource(fakeEndpointCtx(ctx), opts, goodIdentifier);
		expect(good?.identifier).toBe(goodIdentifier);

		const blocked = await getResource(
			fakeEndpointCtx(ctx),
			opts,
			blockedIdentifier,
		);
		expect(blocked).toBeNull();
	});

	it("strips unsupported signingAlgorithm values from config and warns", async () => {
		const resourceIdentifier = "https://api.example.com/bug-5-seed-alg";
		const { ctx, opts } = await bootProvider({
			resources: [
				{
					identifier: resourceIdentifier,
					signingAlgorithm: "HS256" as never,
				},
			],
		});
		const resolved = await getResource(
			fakeEndpointCtx(ctx),
			opts,
			resourceIdentifier,
		);
		expect(resolved?.identifier).toBe(resourceIdentifier);
		expect(resolved?.signingAlgorithm).toBeNull();
		expect(
			warnMessages.some(
				(m) =>
					m.includes(`dropping unsupported signingAlgorithm "HS256"`) &&
					m.includes(resourceIdentifier),
			),
		).toBe(true);
	});

	it("skips a resource with an unsupported accessTokenFormat instead of issuing JWTs for it", async () => {
		const resourceIdentifier = "https://api.example.com/seed-format";
		const { ctx, opts } = await bootProvider({
			resources: [
				{ identifier: resourceIdentifier, accessTokenFormat: "ref" as never },
			],
		});
		const resolved = await getResource(
			fakeEndpointCtx(ctx),
			opts,
			resourceIdentifier,
		);
		expect(resolved).toBeNull();
		expect(
			warnMessages.some(
				(m) =>
					m.includes(`unsupported accessTokenFormat "ref"`) &&
					m.includes(resourceIdentifier),
			),
		).toBe(true);
	});
});
