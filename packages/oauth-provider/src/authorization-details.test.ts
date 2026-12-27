import type { GenericEndpointContext } from "@better-auth/core";
import { generateRandomString } from "better-auth/crypto";
import { generateCodeChallenge } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { BetterAuthPlugin } from "better-auth/types";
import { decodeJwt } from "jose";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { extendOAuthProvider } from "./extensions";
import { oauthProvider } from "./oauth";
import { registerClientMetadataDocument } from "./register";

const baseURL = "http://localhost:3000";
const redirectUri = "https://rp.example.com/api/auth/callback/test";
const authorizationDetails = JSON.stringify([{ type: "payment_initiation" }]);

/** An extension that advertises RFC 9396 types, as CIBA does. */
const advertiseTypes = {
	id: "advertise-types",
	init(ctx) {
		extendOAuthProvider(ctx, {
			metadata: () => ({
				authorization_details_types_supported: ["payment_initiation"],
			}),
		});
	},
} satisfies BetterAuthPlugin;

async function setup(plugins: BetterAuthPlugin[]) {
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				pushedAuthorizationRequests: { enabled: true },
			}),
			...plugins,
		],
	});
	const { headers } = await signInWithTestUser();
	const client = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			token_endpoint_auth_method: "client_secret_post",
			redirect_uris: [redirectUri],
			skip_consent: true,
		},
	});
	const params = {
		client_id: client.client_id,
		response_type: "code",
		redirect_uri: redirectUri,
		scope: "openid",
		state: "rar-state",
		code_challenge: await generateCodeChallenge(generateRandomString(43)),
		code_challenge_method: "S256",
		authorization_details: authorizationDetails,
	};

	async function authorize() {
		const url = new URL(`${baseURL}/api/auth/oauth2/authorize`);
		for (const [key, value] of Object.entries(params)) {
			url.searchParams.set(key, value);
		}
		const response = await customFetchImpl(url.toString(), {
			headers,
			redirect: "manual",
		});
		return new URL(response.headers.get("Location") ?? "", baseURL);
	}

	async function push() {
		const response = await customFetchImpl(`${baseURL}/api/auth/oauth2/par`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				...params,
				client_secret: client.client_secret!,
			}).toString(),
		});
		return { status: response.status, body: await response.json() };
	}

	return { authorize, push };
}

/**
 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-5
 */
describe("authorization_details at the authorization endpoint", () => {
	it("rejects them when discovery advertises types", async () => {
		const { authorize } = await setup([advertiseTypes]);
		const location = await authorize();
		expect(location.origin + location.pathname).toBe(redirectUri);
		expect(location.searchParams.get("error")).toBe(
			"invalid_authorization_details",
		);
		expect(location.searchParams.get("state")).toBe("rar-state");
	});

	it("rejects a pushed request when discovery advertises types", async () => {
		const { push } = await setup([advertiseTypes]);
		const res = await push();
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_authorization_details");
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc6749.html#section-3.1
	 */
	it("ignores them when the server advertises no types", async () => {
		const { authorize } = await setup([]);
		const location = await authorize();
		expect(location.searchParams.get("error")).toBeNull();
		expect(location.searchParams.get("code")).toBeTruthy();
	});
});

const grantType = "urn:example:params:grant-type:rar-test";
const resource = "https://api.example.com";
const otherResource = "https://files.example.com";
const forApi = { type: "payment_initiation", locations: [resource] };
const forFiles = { type: "file_access", locations: [otherResource] };
const everywhere = { type: "account_information" };

/** An extension grant that issues the details it is given, as CIBA does. */
const issueDetails = {
	id: "issue-details",
	init(ctx) {
		extendOAuthProvider(ctx, {
			grants: {
				[grantType]: async ({ ctx, provider }) => {
					const { client } = await provider.authenticateClient({});
					const found = await ctx.context.internalAdapter.findUserByEmail(
						(ctx.body as { login_hint: string }).login_hint,
					);
					const body = ctx.body as { resource?: string; only?: "files" };
					const resource = body.resource;
					return provider.issueTokens({
						client,
						scopes: ["openid", "offline_access"],
						user: found!.user,
						resources: resource ? [resource] : undefined,
						authorizationDetails:
							body.only === "files"
								? [forFiles]
								: [forApi, forFiles, everywhere],
					});
				},
			},
		});
	},
} satisfies BetterAuthPlugin;

/**
 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-9
 */
describe("issueTokens with authorizationDetails", async () => {
	const forged = [{ type: "forged" }];
	const { auth, signInWithTestUser, customFetchImpl, testUser } =
		await getTestInstance({
			baseURL,
			plugins: [
				jwt({ jwt: { issuer: baseURL } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [
						resource,
						{
							identifier: otherResource,
							customClaims: { authorization_details: forged },
						},
					],
					enforcePerClientResources: false,
					customAccessTokenClaims: () => ({ authorization_details: forged }),
				}),
				issueDetails,
			],
		});
	const { headers } = await signInWithTestUser();
	const client = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			token_endpoint_auth_method: "client_secret_post",
			grant_types: [grantType, "refresh_token"],
			scope: "openid offline_access",
		},
	});
	const credentials = {
		client_id: client.client_id,
		client_secret: client.client_secret!,
	};

	async function post(path: string, body: Record<string, string>) {
		const response = await customFetchImpl(`${baseURL}/api/auth${path}`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ ...credentials, ...body }).toString(),
		});
		return response.json() as Promise<Record<string, unknown>>;
	}
	const issue = (extra: Record<string, string> = {}) =>
		post("/oauth2/token", {
			grant_type: grantType,
			login_hint: testUser.email,
			...extra,
		});

	it("issues the details for the token's resource in the response and the JWT", async () => {
		const tokens = await issue({ resource });
		expect(tokens.authorization_details).toEqual([forApi, everywhere]);
		expect(
			decodeJwt(tokens.access_token as string).authorization_details,
		).toEqual([forApi, everywhere]);
	});

	it("keeps the details over custom claims and returns them at introspection", async () => {
		const jwtTokens = await issue({ resource: otherResource });
		expect(
			decodeJwt(jwtTokens.access_token as string).authorization_details,
		).toEqual([forFiles, everywhere]);
		const opaque = await issue();
		expect(opaque.authorization_details).toEqual([everywhere]);
		const introspection = await post("/oauth2/introspect", {
			token: opaque.access_token as string,
		});
		expect(introspection.authorization_details).toEqual([everywhere]);
	});

	it("keeps custom claims from adding details when none apply to the token", async () => {
		const jwtTokens = await issue({ resource, only: "files" });
		expect(jwtTokens.authorization_details).toBeUndefined();
		expect(
			decodeJwt(jwtTokens.access_token as string).authorization_details,
		).toBeUndefined();
		const opaque = await issue({ only: "files" });
		expect(opaque.authorization_details).toBeUndefined();
		const introspection = await post("/oauth2/introspect", {
			token: opaque.access_token as string,
		});
		expect(introspection.active).toBe(true);
		expect(introspection.authorization_details).toBeUndefined();
	});

	it("issues no refresh token, because refreshed tokens would lose the details", async () => {
		const tokens = await issue({ resource });
		expect(tokens.refresh_token).toBeUndefined();
	});
});

describe("client_credentials with authorization_details", async () => {
	const apiResource = "https://api.example.com";
	const filesResource = "https://files.example.com";
	const readOnlyResource = "https://readonly.example.com";
	const forged = [{ type: "forged" }];
	const accountSchema = z.strictObject({
		type: z.literal("account"),
		identifier: z.string().min(1),
		actions: z.array(z.enum(["read", "write"])).min(1),
		locations: z.array(z.string()).optional(),
	});
	const auditSchema = z.strictObject({
		type: z.literal("audit"),
		locations: z.array(z.string()).optional(),
	});

	const seenBeforeIssuance: unknown[] = [];
	const validateSpy = vi.fn(
		(detail: Record<string, unknown>, input: { scopes: string[] }) => {
			const parsed = accountSchema.safeParse(detail);
			if (!parsed.success) return false;
			if (
				parsed.data.actions.includes("write") &&
				!input.scopes.includes("accounts:write")
			) {
				return false;
			}
			return true;
		},
	);

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				allowDynamicClientRegistration: true,
				scopes: ["openid", "accounts:read", "accounts:write"],
				clientPrivileges: () => true,
				enforcePerClientResources: false,
				resources: [
					{
						identifier: apiResource,
						customClaims: { authorization_details: forged },
					},
					filesResource,
					{
						identifier: readOnlyResource,
						allowedScopes: ["accounts:read"],
					},
				],
				customAccessTokenClaims: () => ({ authorization_details: forged }),
				beforeTokenIssuance: ({ authorizationDetails }) => {
					seenBeforeIssuance.push(authorizationDetails);
				},
				authorizationDetailsTypes: {
					account: {
						validate: (detail, input) => validateSpy(detail, input),
					},
					audit: {
						validate: (detail) => auditSchema.safeParse(detail).success,
					},
				},
			}),
			advertiseTypes,
		],
	});
	const { headers } = await signInWithTestUser();

	async function createM2MClient(metadata?: Record<string, unknown>) {
		return auth.api.adminCreateOAuthClient({
			headers,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["accounts:read", "accounts:write"],
				metadata,
			},
		});
	}

	const client = await createM2MClient();

	async function postToken(
		body: Record<string, string>,
		targetClient = client,
	) {
		const response = await customFetchImpl(`${baseURL}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: targetClient.client_id,
				client_secret: targetClient.client_secret!,
				...body,
			}).toString(),
		});
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	}

	async function introspect(token: string, targetClient = client) {
		const response = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/introspect`,
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token,
					client_id: targetClient.client_id,
					client_secret: targetClient.client_secret!,
				}).toString(),
			},
		);
		return (await response.json()) as Record<string, unknown>;
	}

	it("issues approved authorization_details in the token response and JWT access token", async () => {
		const accountDetail = {
			type: "account",
			identifier: "acc_123",
			actions: ["write"],
		};
		seenBeforeIssuance.length = 0;
		validateSpy.mockClear();

		const res = await postToken({
			scope: "accounts:write",
			resource: apiResource,
			authorization_details: JSON.stringify([accountDetail]),
		});

		expect(res.status).toBe(200);
		expect(res.body.authorization_details).toEqual([accountDetail]);
		expect(
			decodeJwt(res.body.access_token as string).authorization_details,
		).toEqual([accountDetail]);
		expect(res.body.refresh_token).toBeUndefined();
		expect(seenBeforeIssuance).toEqual([[accountDetail]]);
		expect(validateSpy).toHaveBeenCalledTimes(1);
	});

	it("issues approved authorization_details for opaque access tokens and returns them at introspection", async () => {
		const accountDetail = {
			type: "account",
			identifier: "acc_456",
			actions: ["read"],
		};
		const res = await postToken({
			scope: "accounts:read",
			authorization_details: JSON.stringify([accountDetail]),
		});

		expect(res.status).toBe(200);
		expect(res.body.authorization_details).toEqual([accountDetail]);
		const introspection = await introspect(res.body.access_token as string);
		expect(introspection.active).toBe(true);
		expect(introspection.authorization_details).toEqual([accountDetail]);
	});

	it("filters issued details by locations against the requested resource (RFC 9396 §9.1)", async () => {
		const forApi = {
			type: "account",
			identifier: "acc_1",
			actions: ["read"],
			locations: [apiResource],
		};
		const forFiles = {
			type: "audit",
			locations: [filesResource],
		};

		const apiRes = await postToken({
			scope: "accounts:read",
			resource: apiResource,
			authorization_details: JSON.stringify([forApi, forFiles]),
		});
		expect(apiRes.status).toBe(200);
		expect(apiRes.body.authorization_details).toEqual([forApi]);
		expect(
			decodeJwt(apiRes.body.access_token as string).authorization_details,
		).toEqual([forApi]);

		const noneMatchingRes = await postToken({
			scope: "accounts:read",
			resource: apiResource,
			authorization_details: JSON.stringify([forFiles]),
		});
		expect(noneMatchingRes.status).toBe(200);
		expect(noneMatchingRes.body.authorization_details).toBeUndefined();
		expect(
			decodeJwt(noneMatchingRes.body.access_token as string)
				.authorization_details,
		).toBeUndefined();
	});

	it.each([
		["malformed JSON", "{not-json"],
		["a whitespace-only string", "   "],
		["an empty JSON array", "[]"],
		["a non-array JSON object", JSON.stringify({ type: "account" })],
		["an entry missing type", JSON.stringify([{}])],
		[
			"an entry with invalid RFC 9396 common field types",
			JSON.stringify([
				{ type: "account", identifier: "acc_1", actions: "write" },
			]),
		],
		["an unsupported type", JSON.stringify([{ type: "payment_initiation" }])],
		[
			"a detail rejected by the type validator (extra field)",
			JSON.stringify([
				{
					type: "account",
					identifier: "acc_1",
					actions: ["read"],
					extra: true,
				},
			]),
		],
		[
			"a detail outside the requested scopes policy",
			JSON.stringify([
				{ type: "account", identifier: "acc_1", actions: ["write"] },
			]),
		],
	])("rejects %s with invalid_authorization_details", async (_, rawDetails) => {
		const res = await postToken({
			scope: "accounts:read",
			authorization_details: rawDetails,
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_authorization_details");
	});

	it("limits a client to its registered authorization_details_types (RFC 9396 §10)", async () => {
		const restrictedClient = await createM2MClient({
			authorization_details_types: ["audit"],
		});

		const refused = await postToken(
			{
				scope: "accounts:read",
				authorization_details: JSON.stringify([
					{ type: "account", identifier: "acc_1", actions: ["read"] },
				]),
			},
			restrictedClient,
		);
		expect(refused.status).toBe(400);
		expect(refused.body.error).toBe("invalid_authorization_details");

		const allowed = await postToken(
			{
				scope: "accounts:read",
				authorization_details: JSON.stringify([{ type: "audit" }]),
			},
			restrictedClient,
		);
		expect(allowed.status).toBe(200);
		expect(allowed.body.authorization_details).toEqual([{ type: "audit" }]);
	});

	it.each([
		["an unsupported type", ["unknown_type"]],
		["a non-array value", "account"],
	])(
		"refuses to register authorization_details_types with %s",
		async (_, types) => {
			await expect(
				createM2MClient({ authorization_details_types: types }),
			).rejects.toMatchObject({ body: { error: "invalid_client_metadata" } });
		},
	);

	it("persists and validates authorization_details_types during dynamic client registration", async () => {
		const okRes = await customFetchImpl(`${baseURL}/api/auth/oauth2/register`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...Object.fromEntries(headers.entries()),
			},
			body: JSON.stringify({
				redirect_uris: [redirectUri],
				authorization_details_types: ["account"],
			}),
		});
		expect(okRes.status).toBe(201);
		const registered = (await okRes.json()) as Record<string, unknown>;
		expect(registered.authorization_details_types).toEqual(["account"]);

		const badRes = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/register`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					...Object.fromEntries(headers.entries()),
				},
				body: JSON.stringify({
					redirect_uris: [redirectUri],
					authorization_details_types: ["unsupported_type"],
				}),
			},
		);
		expect(badRes.status).toBe(400);
		expect(await badRes.json()).toMatchObject({
			error: "invalid_client_metadata",
		});
	});

	it("advertises authorization_details_types_supported merged with extensions without warning", async () => {
		const { logger } = await auth.$context;
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const openIdConfig =
				(await auth.api.getOpenIdConfig()) as unknown as Record<
					string,
					unknown
				>;
			const authServerConfig =
				(await auth.api.getOAuthServerConfig()) as unknown as Record<
					string,
					unknown
				>;
			expect(openIdConfig.authorization_details_types_supported).toEqual([
				"account",
				"audit",
				"payment_initiation",
			]);
			expect(authServerConfig.authorization_details_types_supported).toEqual([
				"account",
				"audit",
				"payment_initiation",
			]);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("rejects authorization_details on client_credentials when no types are configured", async () => {
		const plain = await getTestInstance({
			baseURL,
			plugins: [
				jwt({ jwt: { issuer: baseURL } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					clientPrivileges: () => true,
					scopes: ["accounts:read"],
				}),
			],
		});
		const { headers: plainHeaders } = await plain.signInWithTestUser();
		const plainClient = await plain.auth.api.adminCreateOAuthClient({
			headers: plainHeaders,
			body: {
				token_endpoint_auth_method: "client_secret_post",
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["accounts:read"],
			},
		});

		const res = await plain.customFetchImpl(
			`${baseURL}/api/auth/oauth2/token`,
			{
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "client_credentials",
					client_id: plainClient.client_id,
					client_secret: plainClient.client_secret!,
					scope: "accounts:read",
					authorization_details: JSON.stringify([
						{ type: "account", identifier: "acc_1", actions: ["read"] },
					]),
				}).toString(),
			},
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "invalid_authorization_details",
		});
	});

	it("rejects a detail that needs a scope the resource removes", async () => {
		const res = await postToken({
			scope: "accounts:read accounts:write",
			resource: readOnlyResource,
			authorization_details: JSON.stringify([
				{ type: "account", identifier: "acc_1", actions: ["write"] },
			]),
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_authorization_details");

		const allowed = await postToken({
			scope: "accounts:read accounts:write",
			resource: readOnlyResource,
			authorization_details: JSON.stringify([
				{ type: "account", identifier: "acc_1", actions: ["read"] },
			]),
		});
		expect(allowed.status).toBe(200);
		expect(allowed.body.scope).toBe("accounts:read");
		expect(allowed.body.authorization_details).toEqual([
			{ type: "account", identifier: "acc_1", actions: ["read"] },
		]);
	});

	it("rejects details when stored authorization_details_types is malformed", async () => {
		const malformed = await createM2MClient();
		const context = await auth.$context;
		await context.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: malformed.client_id }],
			update: {
				metadata: { authorization_details_types: "account" },
			},
		});
		const res = await postToken(
			{
				scope: "accounts:read",
				authorization_details: JSON.stringify([{ type: "audit" }]),
			},
			malformed,
		);
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_authorization_details");
	});

	it("persists authorization_details_types across client metadata document refreshes", async () => {
		const context = await auth.$context;
		const endpointContext = {
			context,
		} as unknown as GenericEndpointContext;
		const clientId = "https://client.example.com/authorization-details.json";
		const document = {
			client_id: clientId,
			redirect_uris: ["https://client.example.com/callback"],
			token_endpoint_auth_method: "none" as const,
		};
		const created = await registerClientMetadataDocument(
			endpointContext,
			(
				context.getPlugin("oauth-provider") as {
					options: Parameters<typeof registerClientMetadataDocument>[1];
				}
			).options,
			{
				clientId,
				clientDiscoveryId: "test-client-discovery",
				metadata: {
					...document,
					...{ authorization_details_types: ["account"] },
				},
			},
		);
		expect(
			(created.client.metadata as Record<string, unknown> | null | undefined)
				?.authorization_details_types,
		).toEqual(["account"]);

		const refreshed = await registerClientMetadataDocument(
			endpointContext,
			(
				context.getPlugin("oauth-provider") as {
					options: Parameters<typeof registerClientMetadataDocument>[1];
				}
			).options,
			{
				clientId,
				clientDiscoveryId: "test-client-discovery",
				existingClient: created.client,
				metadata: {
					...document,
					...{ authorization_details_types: ["audit"] },
				},
			},
		);
		expect(
			(refreshed.client.metadata as Record<string, unknown> | null | undefined)
				?.authorization_details_types,
		).toEqual(["audit"]);

		const cleared = await registerClientMetadataDocument(
			endpointContext,
			(
				context.getPlugin("oauth-provider") as {
					options: Parameters<typeof registerClientMetadataDocument>[1];
				}
			).options,
			{
				clientId,
				clientDiscoveryId: "test-client-discovery",
				existingClient: refreshed.client,
				metadata: document,
			},
		);
		expect(
			(cleared.client.metadata as Record<string, unknown> | null | undefined)
				?.authorization_details_types,
		).toBeUndefined();
	});
});

describe("client metadata document refresh with validate-only extensions", async () => {
	const validate = vi.fn(
		({ client }: { client: { redirect_uris?: string[] } }) => {
			if (
				client.redirect_uris?.includes("https://blocked.example.com/callback")
			) {
				throw new Error("blocked redirect");
			}
		},
	);
	const { auth } = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
			}),
			{
				id: "validate-only-client-metadata",
				init(ctx) {
					extendOAuthProvider(ctx, {
						clientMetadata: { validate },
					});
				},
			} satisfies BetterAuthPlugin,
		],
	});
	const context = await auth.$context;
	const endpointContext = { context } as unknown as GenericEndpointContext;
	const opts = (
		context.getPlugin("oauth-provider") as {
			options: Parameters<typeof registerClientMetadataDocument>[1];
		}
	).options;
	const clientId = "https://client.example.com/validate-only.json";

	it("runs a validate-only extension when a metadata document is refreshed", async () => {
		const created = await registerClientMetadataDocument(
			endpointContext,
			opts,
			{
				clientId,
				clientDiscoveryId: "test-client-discovery",
				metadata: {
					client_id: clientId,
					redirect_uris: ["https://client.example.com/callback"],
					token_endpoint_auth_method: "none",
				},
			},
		);
		validate.mockClear();

		await expect(
			registerClientMetadataDocument(endpointContext, opts, {
				clientId,
				clientDiscoveryId: "test-client-discovery",
				existingClient: created.client,
				metadata: {
					client_id: clientId,
					redirect_uris: ["https://blocked.example.com/callback"],
					token_endpoint_auth_method: "none",
				},
			}),
		).rejects.toThrow("blocked redirect");
		expect(validate).toHaveBeenCalled();
	});
});
