import { APIError, createAuthMiddleware } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { parseCookies } from "better-auth/cookies";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "../client";
import { oauthProvider } from "../oauth";
import type { OAuthOptions } from "../types";
import type { OAuthClient } from "../types/oauth";

type ClientPrivilegeContext = Parameters<
	NonNullable<OAuthOptions["clientPrivileges"]>
>[0];

type TestOAuthClientUiMetadata = Pick<
	OAuthClient,
	| "client_name"
	| "client_uri"
	| "contacts"
	| "logo_uri"
	| "policy_uri"
	| "tos_uri"
>;

describe("oauthClient", async () => {
	const providerId = "test";
	const baseUrl = "http://localhost:3000";
	const rpBaseUrl = "https://rp.example.com";
	const redirectUri = `${rpBaseUrl}/api/auth/oauth2/callback/${providerId}`;
	const allowedUser = {
		email: "allowed@test.com",
		password: "test123456",
		name: "allowed user",
	};
	const forbiddenUser = {
		email: "forbidden@test.com",
		password: "test123456",
		name: "forbidden user",
	};
	const clientPrivileges = vi.fn(({ user }: ClientPrivilegeContext) => {
		if (user?.email === allowedUser.email) {
			return true;
		}
		return false;
	});
	const { auth, customFetchImpl, signInWithUser } = await getTestInstance({
		baseURL: baseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				scopes: ["openid", "profile", "email", "offline_access", "m2m:read"],
				clientReference() {
					return "oauth-client-test";
				},
				clientPrivileges,
			}),
			jwt(),
		],
	});
	await auth.api.signUpEmail({
		body: allowedUser,
	});
	await auth.api.signUpEmail({
		body: forbiddenUser,
	});
	const { headers: allowedUserHeaders } = await signInWithUser(
		allowedUser.email,
		allowedUser.password,
	);
	const { headers: forbiddenUserHeaders } = await signInWithUser(
		forbiddenUser.email,
		forbiddenUser.password,
	);

	const unauthedAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: {
			customFetchImpl,
		},
	});
	const allowedAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: {
			customFetchImpl,
			headers: allowedUserHeaders,
		},
	});
	const forbiddenAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: {
			customFetchImpl,
			headers: forbiddenUserHeaders,
		},
	});

	const testClientInput: TestOAuthClientUiMetadata = {
		client_name: "accept name",
		client_uri: "https://example.com/ok",
		logo_uri: "https://example.com/logo.png",
		contacts: ["test@example.com"],
		tos_uri: "https://example.com/terms",
		policy_uri: "https://example.com/policy",
	};
	let oauthClient: OAuthClient;

	beforeEach(() => {
		clientPrivileges.mockClear();
	});

	it("should not create client with unauthenticated session", async () => {
		const client = await unauthedAuthClient.oauth2.createClient({
			...testClientInput,
			redirect_uris: [redirectUri],
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});
	});

	it("should not create client with forbidden user", async () => {
		const client = await forbiddenAuthClient.oauth2.createClient({
			...testClientInput,
			redirect_uris: [redirectUri],
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should create client with allowed user", async () => {
		const client = await allowedAuthClient.oauth2.createClient({
			...testClientInput,
			redirect_uris: [redirectUri],
		});
		expect(client?.data?.client_id).toBeDefined();
		expect(client?.data?.user_id).toBeUndefined();
		expect(client?.data?.reference_id).toBeDefined();
		expect(client?.data?.client_secret).toBeDefined();
		expect(client?.data?.client_id_issued_at).toBeDefined();

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges.mock.calls[0]?.[0]?.clientId).toBeUndefined();
	});

	it("should not create client with forbidden user via admin api", async () => {
		try {
			await auth.api.adminCreateOAuthClient({
				headers: forbiddenUserHeaders,
				body: {
					...testClientInput,
					redirect_uris: [redirectUri],
					skip_consent: true,
				},
			});
			throw new Error("should have thrown");
		} catch (error) {
			expect(error).toBeInstanceOf(APIError);
			if (error instanceof APIError) {
				expect(error.statusCode).toBe(401);
				expect(error.status).toBe("UNAUTHORIZED");
			}
		}

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should create client with allowed user via admin api", async () => {
		const adminClient = await auth.api.adminCreateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				...testClientInput,
				redirect_uris: [redirectUri],
			},
		});
		expect(adminClient?.client_id).toBeDefined();
		expect(adminClient?.user_id).toBeUndefined();
		expect(adminClient?.reference_id).toBeDefined();
		expect(adminClient?.client_secret).toBeDefined();
		expect(adminClient.client_id_issued_at).toBeDefined();

		const client = await allowedAuthClient.oauth2.getClient({
			query: {
				client_id: adminClient.client_id,
			},
		});
		expect(client?.data?.client_id).toBeDefined();
		expect(client?.data?.user_id).toBeUndefined();
		expect(client?.data?.reference_id).toBeDefined();
		expect(client?.data?.client_secret).toBeUndefined();
		expect(client.data?.client_id_issued_at).toBeDefined();
		oauthClient = client.data!;
		oauthClient.client_secret = adminClient.client_secret;

		expect(clientPrivileges).toHaveBeenCalledTimes(2);
	});

	it("requires a distinct privilege action to configure client_credentials scopes", async () => {
		const adminClient = await auth.api.adminCreateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				grant_types: ["client_credentials"],
				client_credentials_scopes: ["m2m:read", "m2m:read"],
			},
		});

		expect(adminClient.client_credentials_scopes).toEqual(["m2m:read"]);
		expect(clientPrivileges).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ action: "create" }),
		);
		expect(clientPrivileges).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				action: "configure-client-credentials-scopes",
			}),
		);
		expect(clientPrivileges).toHaveBeenCalledTimes(2);
		expect(clientPrivileges.mock.calls[1]?.[0]?.clientId).toBeUndefined();

		clientPrivileges.mockClear();
		await auth.api.adminUpdateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				client_id: adminClient.client_id,
				update: { client_credentials_scopes: ["m2m:read"] },
			},
		});
		expect(clientPrivileges).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				action: "update",
				clientId: adminClient.client_id,
			}),
		);
		expect(clientPrivileges).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				action: "configure-client-credentials-scopes",
				clientId: adminClient.client_id,
			}),
		);
		await allowedAuthClient.oauth2.deleteClient({
			client_id: adminClient.client_id,
		});
	});

	it("clears client_credentials authority when the grant is removed and does not restore it", async () => {
		const adminClient = await auth.api.adminCreateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				grant_types: ["authorization_code", "client_credentials"],
				redirect_uris: [redirectUri],
				client_credentials_scopes: ["m2m:read"],
			},
		});
		clientPrivileges.mockClear();

		const removed = await auth.api.adminUpdateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				client_id: adminClient.client_id,
				update: {
					grant_types: ["authorization_code"],
				},
			},
		});
		expect(removed.client_credentials_scopes).toEqual([]);
		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({ action: "update" }),
		);

		clientPrivileges.mockClear();
		const restoredGrant = await auth.api.adminUpdateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				client_id: adminClient.client_id,
				update: {
					grant_types: ["authorization_code", "client_credentials"],
				},
			},
		});
		expect(restoredGrant.client_credentials_scopes).toEqual([]);
		expect(clientPrivileges).toHaveBeenCalledTimes(1);

		clientPrivileges.mockClear();
		const cleared = await auth.api.adminUpdateOAuthClient({
			headers: allowedUserHeaders,
			body: {
				client_id: adminClient.client_id,
				update: { client_credentials_scopes: [] },
			},
		});
		expect(cleared.client_credentials_scopes).toEqual([]);
		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({ action: "update" }),
		);

		await allowedAuthClient.oauth2.deleteClient({
			client_id: adminClient.client_id,
		});
	});

	it("should not get a client with forbidden user", async () => {
		const client = await forbiddenAuthClient.oauth2.getClient({
			query: {
				client_id: oauthClient.client_id,
			},
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should get a client with allowed user", async () => {
		const client = await allowedAuthClient.oauth2.getClient({
			query: {
				client_id: oauthClient.client_id,
			},
		});
		const { client_secret, ...check } = client.data ?? {};
		const { client_secret: _clientSecret, ...expected } = oauthClient;
		expect(client_secret).toBeUndefined();
		expect(check).toMatchObject(expected);

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "read",
				clientId: oauthClient.client_id,
			}),
		);
	});

	it("should get public-only information about a client with any user", async () => {
		const allowedClient = await allowedAuthClient.oauth2.publicClient({
			query: {
				client_id: oauthClient.client_id,
			},
		});
		expect(allowedClient.data).toMatchObject({
			client_id: oauthClient.client_id,
			...testClientInput,
		});

		const forbiddenClient = await forbiddenAuthClient.oauth2.publicClient({
			query: {
				client_id: oauthClient.client_id,
			},
		});
		expect(forbiddenClient.data).toMatchObject({
			client_id: oauthClient.client_id,
			...testClientInput,
		});

		expect(clientPrivileges).toHaveBeenCalledTimes(0);
	});

	it("should not get clients with forbidden user", async () => {
		const clients = await forbiddenAuthClient.oauth2.getClients();
		expect(clients.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(clients.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should get clients with allowed user", async () => {
		const clients = await allowedAuthClient.oauth2.getClients();
		expect(clients?.data?.length).toBe(2);
		const client = clients.data?.find(
			(c) => c.client_id === oauthClient.client_id,
		);
		const { client_secret, ...check } = client ?? {};
		const { client_secret: _clientSecret, ...expected } = oauthClient;
		expect(client_secret).toBeUndefined();
		expect(check).toMatchObject(expected);

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges.mock.calls[0]?.[0]?.clientId).toBeUndefined();
	});

	it("should not update the client with forbidden user", async () => {
		const newRedirectUri = `https://example.com/api/auth/oauth2/callback/${providerId}`;
		const client = await forbiddenAuthClient.oauth2.updateClient({
			client_id: oauthClient.client_id,
			update: {
				redirect_uris: [redirectUri, newRedirectUri],
			},
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should update the client with allowed user", async () => {
		const newRedirectUri = `https://example.com/api/auth/oauth2/callback/${providerId}`;
		const client = await allowedAuthClient.oauth2.updateClient({
			client_id: oauthClient.client_id,
			update: {
				redirect_uris: [redirectUri, newRedirectUri],
			},
		});
		const { client_secret, ...check } = client.data ?? {};
		const { client_secret: _clientSecret, ...expected } = oauthClient;
		expect(client_secret).toBeUndefined();
		expect(check).toMatchObject({
			...expected,
			redirect_uris: [redirectUri, newRedirectUri],
		});
		oauthClient = client.data!;

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "update",
				clientId: oauthClient.client_id,
			}),
		);
	});

	it("should not rotate the client secret with forbidden user", async () => {
		const client = await forbiddenAuthClient.oauth2.client.rotateSecret({
			client_id: oauthClient.client_id,
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should rotate the client secret with allowed user", async () => {
		const client = await allowedAuthClient.oauth2.client.rotateSecret({
			client_id: oauthClient.client_id,
		});
		const { client_secret, ...check } = client.data ?? {};
		const { client_secret: clientSecret, ...expected } = oauthClient;
		expect(client_secret).toBeDefined();
		expect(client_secret).not.toBe(clientSecret);
		expect(check).toMatchObject(expected);
		oauthClient = client.data!;

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "rotate",
				clientId: oauthClient.client_id,
			}),
		);
	});

	it("should not delete the client with forbidden user", async () => {
		const client = await forbiddenAuthClient.oauth2.deleteClient({
			client_id: oauthClient.client_id,
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data).toMatchObject({});

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
	});

	it("should delete the client with allowed user", async () => {
		const client = await allowedAuthClient.oauth2.deleteClient({
			client_id: oauthClient.client_id,
		});
		expect(client.data).toBeNull();

		expect(clientPrivileges).toHaveBeenCalledTimes(1);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "delete",
				clientId: oauthClient.client_id,
			}),
		);
	});

	it("should not create client via admin api without a session", async () => {
		try {
			await auth.api.adminCreateOAuthClient({
				body: {
					...testClientInput,
					redirect_uris: [redirectUri],
				},
			});
			throw new Error("should have thrown");
		} catch (error) {
			expect(error).toBeInstanceOf(APIError);
			if (error instanceof APIError) {
				expect(error.statusCode).toBe(401);
				expect(error.status).toBe("UNAUTHORIZED");
			}
		}
	});
});

/**
 * Dynamic Client Registration must enforce the same clientPrivileges "create"
 * gate as the create-client endpoints. The gate lives in the shared creation
 * chokepoint, so every creation route inherits it; a forbidden authenticated
 * user cannot mint a client through registration, while the unauthenticated
 * open-registration path stays open and never consults the hook.
 *
 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-jmcv-4jfc-6qqj
 */
describe("oauthClient dynamic registration privileges", async () => {
	const baseUrl = "http://localhost:3000";
	const redirectUri = "https://rp.example.com/callback";
	const allowedUser = {
		email: "dcr-allowed@test.com",
		password: "test123456",
		name: "dcr allowed user",
	};
	const forbiddenUser = {
		email: "dcr-forbidden@test.com",
		password: "test123456",
		name: "dcr forbidden user",
	};
	const clientPrivileges = vi.fn(({ user }) => {
		if (user?.email === allowedUser.email) {
			return true;
		}
		return false;
	});
	const { auth, customFetchImpl, signInWithUser } = await getTestInstance({
		baseURL: baseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientPrivileges,
			}),
			jwt(),
		],
	});
	await auth.api.signUpEmail({ body: allowedUser });
	await auth.api.signUpEmail({ body: forbiddenUser });
	const { headers: allowedUserHeaders } = await signInWithUser(
		allowedUser.email,
		allowedUser.password,
	);
	const { headers: forbiddenUserHeaders } = await signInWithUser(
		forbiddenUser.email,
		forbiddenUser.password,
	);

	const allowedAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl, headers: allowedUserHeaders },
	});
	const forbiddenAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl, headers: forbiddenUserHeaders },
	});
	const unauthedAuthClient = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl },
	});

	beforeEach(() => {
		clientPrivileges.mockClear();
	});

	it("should not register a client for a forbidden user", async () => {
		const client = await forbiddenAuthClient.oauth2.register({
			redirect_uris: [redirectUri],
		});
		expect(client.error).toMatchObject({
			status: 401,
			statusText: "UNAUTHORIZED",
		});
		expect(client.data?.client_secret).toBeUndefined();
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({ action: "create" }),
		);
	});

	it("should register a client for an allowed user", async () => {
		const client = await allowedAuthClient.oauth2.register({
			redirect_uris: [redirectUri],
		});
		expect(client.data?.client_id).toBeDefined();
		expect(client.data?.client_secret).toBeDefined();
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({ action: "create" }),
		);
	});

	it("should allow unauthenticated public registration without invoking the gate", async () => {
		const client = await unauthedAuthClient.oauth2.register({
			token_endpoint_auth_method: "none",
			redirect_uris: [redirectUri],
		});
		expect(client.data?.client_id).toBeDefined();
		expect(client.data?.client_secret).toBeUndefined();
		expect(client.data?.token_endpoint_auth_method).toBe("none");
		expect(client.data).not.toHaveProperty("public");
		expect(clientPrivileges).not.toHaveBeenCalled();
	});

	it("should allow unauthenticated confidential registration without invoking the gate", async () => {
		const client = await unauthedAuthClient.oauth2.register({
			redirect_uris: [redirectUri],
		});
		expect(client.data?.client_id).toBeDefined();
		expect(client.data?.client_secret).toBeDefined();
		expect(client.data?.token_endpoint_auth_method).toBe("client_secret_basic");
		expect(client.data).not.toHaveProperty("public");
		expect(clientPrivileges).not.toHaveBeenCalled();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11589
 */
describe("clientPrivileges client ID", async () => {
	const redirectUri = "https://rp.example.com/callback";
	const owner = {
		email: "owner@test.com",
		password: "test123456",
		name: "owner",
	};
	const collaborator = {
		email: "collaborator@test.com",
		password: "test123456",
		name: "collaborator",
	};
	let restrictedClientId = "";
	const clientPrivileges = vi.fn(
		({ user, action, clientId }: ClientPrivilegeContext) =>
			user?.email !== collaborator.email ||
			action === "read" ||
			clientId !== restrictedClientId,
	);
	const { auth, signInWithUser } = await getTestInstance({
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				clientReference: () => "shared-organization",
				clientPrivileges,
			}),
			jwt(),
		],
	});
	await auth.api.signUpEmail({ body: owner });
	await auth.api.signUpEmail({ body: collaborator });
	const { headers: ownerHeaders } = await signInWithUser(
		owner.email,
		owner.password,
	);
	const { headers: collaboratorHeaders } = await signInWithUser(
		collaborator.email,
		collaborator.password,
	);
	const restrictedClient = await auth.api.adminCreateOAuthClient({
		headers: ownerHeaders,
		body: { redirect_uris: [redirectUri] },
	});
	restrictedClientId = restrictedClient.client_id;

	beforeEach(() => {
		clientPrivileges.mockClear();
	});

	it("should let a collaborator read but not change a restricted shared client", async () => {
		const client = await auth.api.getOAuthClient({
			headers: collaboratorHeaders,
			query: { client_id: restrictedClientId },
		});
		expect(client.client_id).toBe(restrictedClientId);

		await expect(
			auth.api.updateOAuthClient({
				headers: collaboratorHeaders,
				body: {
					client_id: restrictedClientId,
					update: { client_name: "renamed" },
				},
			}),
		).rejects.toMatchObject({ statusCode: 401 });
		await expect(
			auth.api.rotateClientSecret({
				headers: collaboratorHeaders,
				body: { client_id: restrictedClientId },
			}),
		).rejects.toMatchObject({ statusCode: 401 });
		await expect(
			auth.api.deleteOAuthClient({
				headers: collaboratorHeaders,
				body: { client_id: restrictedClientId },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		for (const action of ["read", "update", "rotate", "delete"]) {
			expect(clientPrivileges).toHaveBeenCalledWith(
				expect.objectContaining({ action, clientId: restrictedClientId }),
			);
		}
		const stored = await auth.api.getOAuthClient({
			headers: ownerHeaders,
			query: { client_id: restrictedClientId },
		});
		expect(stored.client_name).toBeUndefined();
	});

	it("should let a collaborator change another shared client", async () => {
		const otherClient = await auth.api.adminCreateOAuthClient({
			headers: ownerHeaders,
			body: { redirect_uris: [redirectUri] },
		});

		const updated = await auth.api.updateOAuthClient({
			headers: collaboratorHeaders,
			body: {
				client_id: otherClient.client_id,
				update: { client_name: "renamed" },
			},
		});

		expect(updated.client_name).toBe("renamed");
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "update",
				clientId: otherClient.client_id,
			}),
		);
	});

	it("should pass an unknown client ID to the callback before the lookup", async () => {
		await expect(
			auth.api.getOAuthClient({
				headers: ownerHeaders,
				query: { client_id: "unknown-client" },
			}),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({ action: "read", clientId: "unknown-client" }),
		);
	});
});

describe("clientPrivileges client ID across owners", async () => {
	const clientPrivileges = vi.fn((_context: ClientPrivilegeContext) => true);
	const { auth, signInWithUser } = await getTestInstance({
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				scopes: ["m2m:read"],
				clientPrivileges,
			}),
			jwt(),
		],
	});
	const owner = {
		email: "client-owner@test.com",
		password: "test123456",
		name: "client owner",
	};
	const administrator = {
		email: "administrator@test.com",
		password: "test123456",
		name: "administrator",
	};
	await auth.api.signUpEmail({ body: owner });
	await auth.api.signUpEmail({ body: administrator });
	const { headers: ownerHeaders } = await signInWithUser(
		owner.email,
		owner.password,
	);
	const { headers: administratorHeaders } = await signInWithUser(
		administrator.email,
		administrator.password,
	);

	it("should pass the client ID when configuring scopes on another owner's client", async () => {
		const client = await auth.api.adminCreateOAuthClient({
			headers: ownerHeaders,
			body: { grant_types: ["client_credentials"] },
		});
		clientPrivileges.mockClear();

		const updated = await auth.api.adminUpdateOAuthClient({
			headers: administratorHeaders,
			body: {
				client_id: client.client_id,
				update: { client_credentials_scopes: ["m2m:read"] },
			},
		});

		expect(updated.client_credentials_scopes).toEqual(["m2m:read"]);
		expect(clientPrivileges).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "configure-client-credentials-scopes",
				clientId: client.client_id,
			}),
		);
	});
});

describe("single session snapshot for OAuth client authority", () => {
	it("passes the same session snapshot to clientPrivileges and clientReference and strips cookie-cache skew", async () => {
		const observedPrivilegesSessions: unknown[] = [];
		const observedReferenceSessions: unknown[] = [];
		const observedPrivilegeCookies: (string | null)[] = [];
		let lookupActiveMember: (
			headers: Headers,
		) => Promise<{ organizationId: string; role: string } | null> = async () =>
			null;

		const { auth, signInWithUser, cookieSetter } = await getTestInstance({
			session: {
				cookieCache: {
					enabled: true,
					maxAge: 300,
				},
			},
			plugins: [
				organization(),
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					clientReference: ({ session }) => {
						observedReferenceSessions.push(session);
						return (
							(session?.activeOrganizationId as string | undefined) ?? undefined
						);
					},
					clientPrivileges: async ({ headers, session }) => {
						observedPrivilegesSessions.push(session);
						observedPrivilegeCookies.push(headers.get("cookie"));
						if (!session?.activeOrganizationId) return false;
						const member = await lookupActiveMember(headers);
						return (
							member?.organizationId === session.activeOrganizationId &&
							member.role === "owner"
						);
					},
				}),
			],
		});
		lookupActiveMember = (reqHeaders) =>
			auth.api.getActiveMember({ headers: reqHeaders });

		const ownerUser = {
			email: "snap-owner@test.com",
			password: "test123456",
			name: "Snap Owner",
		};
		const otherOwner = {
			email: "other-owner@test.com",
			password: "test123456",
			name: "Other Owner",
		};
		const ownerSignUp = await auth.api.signUpEmail({ body: ownerUser });
		await auth.api.signUpEmail({ body: otherOwner });

		const { headers: otherHeaders } = await signInWithUser(
			otherOwner.email,
			otherOwner.password,
		);
		const orgB = await auth.api.createOrganization({
			headers: otherHeaders,
			body: { name: "Org B", slug: "org-b" },
		});
		if (!orgB) throw new Error("failed to create orgB");

		const { headers } = await signInWithUser(
			ownerUser.email,
			ownerUser.password,
		);
		const orgA = await auth.api.createOrganization({
			headers,
			body: { name: "Org A", slug: "org-a" },
		});
		if (!orgA) throw new Error("failed to create orgA");

		// Add snap-owner as plain member of orgB
		await auth.api.addMember({
			body: {
				organizationId: orgB.id,
				userId: ownerSignUp.user.id,
				role: "member",
			},
		});

		// Refresh session_data cookie while activeOrganizationId is orgA (owner)
		const orgAHeaders = new Headers(headers);
		await auth.api.setActiveOrganization({
			headers: orgAHeaders,
			body: { organizationId: orgA.id },
		});
		const orgASessionRes = await auth.handler(
			new Request("http://localhost:3000/api/auth/get-session", {
				headers: orgAHeaders,
			}),
		);
		cookieSetter(orgAHeaders)({ response: orgASessionRes });
		const staleOrgACookie = `${orgAHeaders.get("cookie")!}; custom=a%3Bb`;
		expect(parseCookies(staleOrgACookie).has("better-auth.session_data")).toBe(
			true,
		);

		// Sanity check: while DB active org is orgA (owner), create succeeds,
		// both callbacks receive the exact same session object reference,
		// session_data is stripped, and unrelated encoded cookies stay verbatim.
		observedPrivilegesSessions.length = 0;
		observedReferenceSessions.length = 0;
		observedPrivilegeCookies.length = 0;
		const created = await auth.api.createOAuthClient({
			headers: new Headers({ cookie: staleOrgACookie }),
			body: { redirect_uris: ["https://rp.example.com/cb"] },
		});
		expect(created.reference_id).toBe(orgA.id);
		expect(observedPrivilegesSessions).toHaveLength(1);
		expect(observedReferenceSessions).toHaveLength(1);
		expect(observedPrivilegesSessions[0]).toBe(observedReferenceSessions[0]);
		expect(observedPrivilegeCookies[0]).not.toContain(
			"better-auth.session_data",
		);
		expect(observedPrivilegeCookies[0]).toContain("custom=a%3Bb");

		// Switch DB activeOrganizationId to orgB (where user is only "member"),
		// then replay the stale orgA session_data cookie.
		await auth.api.setActiveOrganization({
			headers,
			body: { organizationId: orgB.id },
		});

		await expect(
			auth.api.createOAuthClient({
				headers: new Headers({ cookie: staleOrgACookie }),
				body: { redirect_uris: ["https://rp.example.com/cb-skew"] },
			}),
		).rejects.toMatchObject({ statusCode: 401 });
	});

	it("rejects the request if the stored session mutates while clientPrivileges runs", async () => {
		let mutateDuringHook = false;
		let orgBId = "";
		let mutateSessionOrg: (sessionId: string) => Promise<void> = async () => {};

		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization(),
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					clientReference: ({ session }) =>
						(session?.activeOrganizationId as string | undefined) ?? undefined,
					clientPrivileges: async ({ session }) => {
						if (mutateDuringHook && session) {
							await mutateSessionOrg(session.id);
						}
						return true;
					},
				}),
			],
		});
		mutateSessionOrg = async (sessionId) => {
			const { adapter } = await auth.$context;
			await adapter.update({
				model: "session",
				where: [{ field: "id", value: sessionId }],
				update: { activeOrganizationId: orgBId },
			});
		};

		const { headers } = await signInWithTestUser();
		const orgA = await auth.api.createOrganization({
			headers,
			body: { name: "Concurrent Org A", slug: "concurrent-org-a" },
		});
		const orgB = await auth.api.createOrganization({
			headers,
			body: { name: "Concurrent Org B", slug: "concurrent-org-b" },
		});
		if (!orgA || !orgB) throw new Error("failed to create orgs");
		orgBId = orgB.id;

		await auth.api.setActiveOrganization({
			headers,
			body: { organizationId: orgA.id },
		});

		mutateDuringHook = true;
		await expect(
			auth.api.createOAuthClient({
				headers,
				body: { redirect_uris: ["https://rp.example.com/cb-concurrent"] },
			}),
		).rejects.toMatchObject({ statusCode: 401 });

		const { adapter } = await auth.$context;
		const createdClients = await adapter.findMany({
			model: "oauthClient",
			where: [],
		});
		expect(createdClients).toHaveLength(0);
	});

	it("rejects synthetic sessions created outside the session store on client management endpoints", async () => {
		let syntheticUser: {
			id: string;
			email: string;
			name: string;
			emailVerified: boolean;
			createdAt: Date;
			updatedAt: Date;
		} | null = null;

		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				{
					id: "synthetic-session-test",
					hooks: {
						before: [
							{
								matcher: (ctx) => Boolean(ctx.headers?.get("x-api-key")),
								handler: createAuthMiddleware(async (ctx) => {
									if (!syntheticUser) return;
									ctx.context.session = {
										user: syntheticUser,
										session: {
											id: "synthetic-session-id",
											userId: syntheticUser.id,
											token: "synthetic-api-key-token",
											expiresAt: new Date(Date.now() + 60_000),
											createdAt: new Date(),
											updatedAt: new Date(),
										},
									};
								}),
							},
						],
					},
				},
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					clientPrivileges: () => true,
				}),
			],
		});

		const { user } = await signInWithTestUser();
		syntheticUser = user;

		await expect(
			auth.api.createOAuthClient({
				headers: new Headers({ "x-api-key": "test-key" }),
				body: { redirect_uris: ["https://rp.example.com/cb-synthetic"] },
			}),
		).rejects.toMatchObject({ statusCode: 401 });
	});
});
