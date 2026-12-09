import dnsPromises from "node:dns/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	runWithAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
} from "@better-auth/core/oauth2";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { createAuthClient } from "better-auth/client";
import { generateRandomString } from "better-auth/crypto";
import { toNodeHandler } from "better-auth/node";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { createLocalJWKSet, jwtVerify } from "jose";
import type { Listener } from "listhen";
import { listen } from "listhen";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import * as z from "zod";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";

/**
 * The delivery check imports `node:dns/promises` once per target, and targets
 * run in parallel. `vi.mock` reaches only one of several concurrent dynamic
 * imports of a built-in module, so the other targets would resolve names
 * through the real resolver. Replacing `lookup` on the module itself and
 * syncing its ESM exports applies to every import.
 */
const lookupMock = vi.fn();

beforeEach(() => {
	lookupMock.mockReset();
	lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
	vi.spyOn(dnsPromises, "lookup").mockImplementation(lookupMock as never);
	syncBuiltinESMExports();
});

interface ReceivedLogoutRequest {
	contentType: string | undefined;
	logoutToken: string | undefined;
	raw: string;
}

/**
 * Minimal mock Relying Party that records back-channel logout requests and
 * returns a configurable status, with optional artificial latency.
 */
async function startMockRp(
	options: { status?: number; delayMs?: number; location?: string } = {},
) {
	const received: ReceivedLogoutRequest[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", async () => {
			const params = new URLSearchParams(body);
			received.push({
				contentType: req.headers["content-type"],
				logoutToken: params.get("logout_token") ?? undefined,
				raw: body,
			});
			if (options.delayMs) {
				await new Promise((r) => setTimeout(r, options.delayMs));
			}
			res.statusCode = options.status ?? 200;
			if (options.location) res.setHeader("location", options.location);
			res.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${address.port}`;
	return {
		received,
		url,
		publicUrl: `https://rp-${address.port}.example.com`,
		async close() {
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			);
		},
	};
}

type MakeRequired<T, K extends keyof T> = Omit<T, K> & Required<Pick<T, K>>;

describe("oauth back-channel logout", async () => {
	const database = {
		account: [],
		jwks: [],
		oauthAccessToken: [],
		oauthClient: [],
		oauthClientAssertion: [],
		oauthClientResource: [],
		oauthConsent: [],
		oauthRefreshToken: [],
		oauthResource: [],
		session: [],
		user: [],
		verification: [],
	};
	const port = 3010;
	const baseUrl = `http://localhost:${port}`;
	const state = "123";
	const scopes = ["openid", "email", "profile", "offline_access"];
	let shouldVetoSessionDeletion = false;
	// Origins that only a sign-out request resolves as trusted. The callback
	// returns nothing without a `Request`, so initialization never sees them.
	let requestTrustedOrigins: string[] = [];

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: baseUrl,
		database: memoryAdapter(database),
		trustedOrigins: async (request) => (request ? requestTrustedOrigins : []),
		databaseHooks: {
			session: {
				delete: {
					async before() {
						if (!shouldVetoSessionDeletion) return;
						shouldVetoSessionDeletion = false;
						return false;
					},
				},
			},
		},
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				allowDynamicClientRegistration: true,
				pairwiseSecret: "test-backchannel-pairwise-secret-32-chars",
				scopes,
			}),
			jwt({ jwks: { keyPairConfigs: [{ alg: "ES256" }] } }),
			{
				id: "transactional-session-revocation-test",
				endpoints: {
					testTransactionalSessionRevocation: createAuthEndpoint(
						"/test/transactional-session-revocation",
						{
							method: "POST",
							body: z.object({
								clientId: z.string().optional(),
								rollback: z.boolean(),
								sessionToken: z.string(),
								trackActiveAdapterWrites: z.boolean().optional(),
								transactionAccessTokenId: z.string().optional(),
							}),
						},
						async (ctx) => {
							const rollbackMarker = Symbol("rollback session revocation");
							const updatedModelsThroughActiveAdapter: string[] = [];
							const revokeSession = async () => {
								try {
									await runWithTransaction(ctx.context.adapter, async () => {
										if (
											ctx.body.clientId &&
											ctx.body.transactionAccessTokenId
										) {
											const activeSession =
												await ctx.context.internalAdapter.findSession(
													ctx.body.sessionToken,
												);
											if (!activeSession) throw new Error("Session not found");
											const adapter = await getCurrentAdapter(
												ctx.context.adapter,
											);
											await adapter.create({
												model: "oauthAccessToken",
												forceAllowId: true,
												data: {
													id: ctx.body.transactionAccessTokenId,
													token: ctx.body.transactionAccessTokenId,
													clientId: ctx.body.clientId,
													sessionId: activeSession.session.id,
													userId: activeSession.user.id,
													scopes: ["openid"],
													expiresAt: new Date(Date.now() + 60_000),
													createdAt: new Date(),
													revoked: null,
												},
											});
										}
										await ctx.context.internalAdapter.deleteSession(
											ctx.body.sessionToken,
										);
										if (ctx.body.rollback) throw rollbackMarker;
									});
								} catch (error) {
									if (error !== rollbackMarker) throw error;
									return false;
								}
								return true;
							};
							const committed = ctx.body.trackActiveAdapterWrites
								? await (async () => {
										const baseAdapter = ctx.context.adapter;
										const activeAdapter = {
											...baseAdapter,
											async updateMany(input) {
												updatedModelsThroughActiveAdapter.push(input.model);
												return baseAdapter.updateMany(input);
											},
										} satisfies typeof baseAdapter;
										return runWithAdapter(activeAdapter, revokeSession);
									})()
								: await revokeSession();
							return ctx.json({
								committed,
								...(ctx.body.trackActiveAdapterWrites
									? { updatedModelsThroughActiveAdapter }
									: {}),
							});
						},
					),
				},
			},
		],
	});
	let { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl },
	});
	let server: Listener;

	// Delivery trusts the list resolved at initialization, so a test sets that
	// list on the initialization context.
	const initContext = await auth.$context;
	const configuredTrustedOrigins = initContext.trustedOrigins;
	const trustOrigins = (origins: string[]) => {
		initContext.trustedOrigins = [...configuredTrustedOrigins, ...origins];
	};

	let rp: Awaited<ReturnType<typeof startMockRp>>;

	beforeAll(async () => {
		server = await listen(toNodeHandler(auth.handler), { port });
	});
	afterAll(async () => {
		if (server) await server.close();
	});
	beforeEach(async () => {
		shouldVetoSessionDeletion = false;
		requestTrustedOrigins = [];
		initContext.trustedOrigins = configuredTrustedOrigins;
		rp = await startMockRp();
		const networkFetch = globalThis.fetch.bind(globalThis);
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
			const requestedUrl =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			if (requestedUrl.startsWith(rp.publicUrl)) {
				return networkFetch(
					`${rp.url}${requestedUrl.slice(rp.publicUrl.length)}`,
					init,
				);
			}
			return networkFetch(input, init);
		});
		const signed = await signInWithTestUser();
		headers = signed.headers;
	});
	afterEach(async () => {
		vi.unstubAllGlobals();
		await rp.close();
	});

	async function registerClient(
		overrides: Partial<{
			enable_end_session: boolean;
			backchannel_logout_uri: string | undefined;
			backchannel_logout_session_required: boolean;
			subject_type: "pairwise" | "public";
			id_token_signed_response_alg: "ES256";
		}> = {},
	) {
		const response = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [`${rp.url}/callback`],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
				enable_end_session: true,
				backchannel_logout_uri: `${rp.publicUrl}/logout/backchannel`,
				...overrides,
			},
		});
		if (!response?.client_id || !response?.client_secret) {
			throw new Error("client registration failed");
		}
		return response;
	}

	async function issueTokens(params: {
		client: Awaited<ReturnType<typeof registerClient>>;
		requestScopes?: string[];
	}) {
		const { client: oauthClient, requestScopes = scopes } = params;
		const redirectUri = `${rp.url}/callback`;
		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret!,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${baseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: requestScopes,
			codeVerifier,
		});

		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		if (!code) {
			throw new Error(`no authorization code in ${callbackRedirectUrl}`);
		}

		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret!,
				redirectURI: redirectUri,
			},
		} satisfies MakeRequired<
			Parameters<typeof authorizationCodeRequest>[0],
			"code"
		>);

		const tokens = await client.$fetch<{
			access_token: string;
			id_token: string;
			refresh_token?: string;
		}>("/oauth2/token", { method: "POST", body, headers: tokenHeaders });
		return tokens.data!;
	}

	async function waitForDispatches(min = 1, timeoutMs = 2_000) {
		const start = Date.now();
		while (rp.received.length < min) {
			if (Date.now() - start > timeoutMs) {
				throw new Error(
					`Timed out waiting for ${min} logout dispatches; received ${rp.received.length}`,
				);
			}
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	async function revokeSessionOverHTTP(input: {
		clientId?: string;
		rollback: boolean;
		sessionToken: string;
		trackActiveAdapterWrites?: boolean;
		transactionAccessTokenId?: string;
	}) {
		const response = await fetch(
			`${baseUrl}/api/auth/test/transactional-session-revocation`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(input),
			},
		);
		if (!response.ok) {
			throw new Error(
				`Transactional session revocation failed: ${await response.text()}`,
			);
		}
		return (await response.json()) as {
			committed: boolean;
			updatedModelsThroughActiveAdapter?: string[];
		};
	}

	async function readClientTokenRevocation(clientId: string) {
		const ctx = await auth.$context;
		const [accessTokens, refreshTokens] = await Promise.all([
			ctx.adapter.findMany<{ revoked?: Date | null }>({
				model: "oauthAccessToken",
				where: [{ field: "clientId", value: clientId }],
			}),
			ctx.adapter.findMany<{ revoked?: Date | null }>({
				model: "oauthRefreshToken",
				where: [{ field: "clientId", value: clientId }],
			}),
		]);
		return { accessTokens, refreshTokens };
	}

	async function getSessionToken(requestHeaders: Headers) {
		const session = await auth.api.getSession({ headers: requestHeaders });
		if (!session) throw new Error("Expected an active test session");
		return session.session.token;
	}

	/**
	 * @see https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata
	 */
	it("signs the logout token with the client's ID token algorithm", async () => {
		const oauthClient = await registerClient({
			id_token_signed_response_alg: "ES256",
		});
		await issueTokens({ client: oauthClient });

		await client.signOut({ fetchOptions: { headers } });
		await waitForDispatches();

		expect(rp.received).toHaveLength(1);
		const { keys } = await auth.api.getJwks();
		const { protectedHeader } = await jwtVerify(
			rp.received[0]!.logoutToken!,
			createLocalJWKSet({ keys: keys as any }),
		);
		expect(protectedHeader.alg).toBe("ES256");
		expect(protectedHeader.typ).toBe("logout+jwt");
	});

	it("dispatches a conformant logout token when the session is signed out", async () => {
		const oauthClient = await registerClient();
		const tokens = await issueTokens({ client: oauthClient });

		// signOut on the OP triggers session.delete.before → dispatch
		await client.signOut({ fetchOptions: { headers } });
		await waitForDispatches();

		expect(rp.received).toHaveLength(1);
		const received = rp.received[0]!;
		expect(received.contentType).toContain("application/x-www-form-urlencoded");
		expect(received.logoutToken).toBeDefined();

		const { keys } = await auth.api.getJwks();
		const { payload, protectedHeader } = await jwtVerify(
			received.logoutToken!,
			createLocalJWKSet({ keys: keys as any }),
		);
		expect(protectedHeader.typ).toBe("logout+jwt");
		expect(protectedHeader.alg).not.toBe("none");
		expect(payload.iss).toBe(`${baseUrl}/api/auth`);
		expect(payload.aud).toBe(oauthClient.client_id);
		expect(payload.iat).toEqual(expect.any(Number));
		expect(payload.exp).toEqual(expect.any(Number));
		expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(120);
		expect(payload.jti).toEqual(expect.any(String));
		expect(payload.sub).toEqual(expect.any(String));
		expect(payload.sid).toEqual(expect.any(String));
		expect(payload.nonce).toBeUndefined();
		expect(payload.events).toEqual({
			"http://schemas.openid.net/event/backchannel-logout": {},
		});

		// ID token sid must equal Logout Token sid (same session identifier)
		const [, idTokenPayloadB64] = tokens.id_token.split(".");
		const idTokenPayload = JSON.parse(
			Buffer.from(idTokenPayloadB64!, "base64url").toString("utf8"),
		);
		expect(payload.sid).toBe(idTokenPayload.sid);
	});

	it("dispatches logout only after a transactional session revocation commits", async () => {
		const signedIn = await signInWithTestUser();
		headers = signedIn.headers;
		const oauthClient = await registerClient();
		await issueTokens({ client: oauthClient });

		const rolledBack = await revokeSessionOverHTTP({
			rollback: true,
			sessionToken: await getSessionToken(headers),
		});
		expect(rolledBack).toEqual({ committed: false });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(rp.received).toHaveLength(0);
		expect(await auth.api.getSession({ headers })).not.toBeNull();
		const tokensAfterRollback = await readClientTokenRevocation(
			oauthClient.client_id,
		);
		expect(tokensAfterRollback.accessTokens.length).toBeGreaterThan(0);
		expect(tokensAfterRollback.refreshTokens.length).toBeGreaterThan(0);
		for (const token of tokensAfterRollback.accessTokens) {
			expect(token.revoked ?? null).toBeNull();
		}
		for (const token of tokensAfterRollback.refreshTokens) {
			expect(token.revoked ?? null).toBeNull();
		}

		const committed = await revokeSessionOverHTTP({
			clientId: oauthClient.client_id,
			rollback: false,
			sessionToken: await getSessionToken(headers),
			transactionAccessTokenId: "transaction-only-access-token",
		});
		expect(committed).toEqual({ committed: true });
		await waitForDispatches();
		expect(rp.received).toHaveLength(1);
		expect(await auth.api.getSession({ headers })).toBeNull();
		const tokensAfterCommit = await readClientTokenRevocation(
			oauthClient.client_id,
		);
		for (const token of tokensAfterCommit.accessTokens) {
			expect(token.revoked).toBeInstanceOf(Date);
		}
		for (const token of tokensAfterCommit.refreshTokens) {
			expect(token.revoked ?? null).toBeNull();
		}
		const transactionOnlyToken = await (await auth.$context).adapter.findOne<{
			revoked?: Date | null;
		}>({
			model: "oauthAccessToken",
			where: [{ field: "id", value: "transaction-only-access-token" }],
		});
		expect(transactionOnlyToken?.revoked).toBeInstanceOf(Date);
	});

	it("applies committed token revocation through the active adapter", async () => {
		const signedIn = await signInWithTestUser();
		headers = signedIn.headers;
		const oauthClient = await registerClient();
		await issueTokens({
			client: oauthClient,
			requestScopes: ["openid", "email", "profile"],
		});

		const committed = await revokeSessionOverHTTP({
			rollback: false,
			sessionToken: await getSessionToken(headers),
			trackActiveAdapterWrites: true,
		});

		expect(committed).toEqual({
			committed: true,
			updatedModelsThroughActiveAdapter: ["oauthAccessToken"],
		});
	});

	it("keeps the session and tokens active when a later hook vetoes deletion", async () => {
		const signedIn = await signInWithTestUser();
		headers = signedIn.headers;
		const oauthClient = await registerClient();
		await issueTokens({ client: oauthClient });
		shouldVetoSessionDeletion = true;

		const result = await revokeSessionOverHTTP({
			rollback: false,
			sessionToken: await getSessionToken(headers),
		});
		expect(result).toEqual({ committed: true });
		await new Promise((resolve) => setTimeout(resolve, 200));

		expect(await auth.api.getSession({ headers })).not.toBeNull();
		expect(rp.received).toHaveLength(0);
		const tokens = await readClientTokenRevocation(oauthClient.client_id);
		for (const token of [...tokens.accessTokens, ...tokens.refreshTokens]) {
			expect(token.revoked ?? null).toBeNull();
		}
	});

	it("dispatches when RP-Initiated Logout tears down the session", async () => {
		const oauthClient = await registerClient();
		const tokens = await issueTokens({ client: oauthClient });

		await client.oauth2.endSession({
			query: { id_token_hint: tokens.id_token },
		});
		await waitForDispatches();

		expect(rp.received).toHaveLength(1);
	});

	it("revokes access tokens and non-offline_access refresh tokens, and preserves offline_access refresh tokens", async () => {
		const oauthClient = await registerClient();
		const tokens = await issueTokens({ client: oauthClient });

		// Narrowing the scope on a refresh leaves a session-bound refresh token
		// without offline_access.
		const { body, headers: refreshHeaders } = await refreshAccessTokenRequest({
			refreshToken: tokens.refresh_token!,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret!,
				redirectURI: `${rp.url}/callback`,
			},
			extraParams: { scope: "openid email profile" },
		});
		const narrowed = await client.$fetch<{ refresh_token?: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: refreshHeaders },
		);
		expect(narrowed.error).toBeNull();
		await issueTokens({ client: oauthClient });

		const ctx = await auth.$context;
		type RefreshRow = { id: string; revoked?: Date | null; scopes: string[] };
		const refreshBefore = await ctx.adapter.findMany<RefreshRow>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		const narrowedRow = refreshBefore.find(
			(t) => !t.scopes.includes("offline_access"),
		);
		expect(narrowedRow).toBeDefined();

		const liveOfflineIds = (rows: RefreshRow[]) =>
			rows
				.filter((row) => row.scopes.includes("offline_access") && !row.revoked)
				.map((row) => row.id)
				.sort();
		const offlineBefore = liveOfflineIds(refreshBefore);
		expect(offlineBefore.length).toBeGreaterThan(0);

		await client.signOut({ fetchOptions: { headers } });
		await waitForDispatches();

		const accessAfter = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		const refreshAfter = await ctx.adapter.findMany<RefreshRow>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		for (const t of accessAfter) expect(t.revoked).toBeInstanceOf(Date);
		expect(
			refreshAfter.find((t) => t.id === narrowedRow!.id)?.revoked,
		).toBeInstanceOf(Date);
		expect(liveOfflineIds(refreshAfter)).toEqual(offlineBefore);
	});

	it("revokes access tokens on session end even when no refresh token was issued", async () => {
		// Without `offline_access` in scope, `handleAuthorizationCodeGrant` never
		// mints a refresh token. Access tokens must still be revoked when the
		// session ends (spec §2.7).
		const oauthClient = await registerClient();
		await issueTokens({
			client: oauthClient,
			requestScopes: ["openid", "email", "profile"],
		});

		const ctx = await auth.$context;
		const refreshBefore = await ctx.adapter.findMany<{
			revoked?: Date | null;
			scopes: string[];
		}>({
			model: "oauthRefreshToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(refreshBefore).toHaveLength(0);
		const accessBefore = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(accessBefore.length).toBeGreaterThan(0);
		for (const t of accessBefore) expect(t.revoked ?? null).toBeNull();

		await client.signOut({ fetchOptions: { headers } });
		await waitForDispatches();

		const accessAfter = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		for (const t of accessAfter) expect(t.revoked).toBeInstanceOf(Date);
	});

	it("does not dispatch to clients without a backchannel_logout_uri", async () => {
		const oauthClient = await registerClient({
			backchannel_logout_uri: undefined,
		});
		await issueTokens({ client: oauthClient });

		await client.signOut({ fetchOptions: { headers } });
		await new Promise((r) => setTimeout(r, 200));

		expect(rp.received).toHaveLength(0);
	});

	it("treats RP failures as non-fatal for the user-facing sign-out", async () => {
		await rp.close();
		rp = await startMockRp({ status: 500 });
		const oauthClient = await registerClient({
			backchannel_logout_uri: `${rp.publicUrl}/logout/backchannel`,
		});
		await issueTokens({ client: oauthClient });

		const result = await client.signOut({ fetchOptions: { headers } });
		expect(result.error).toBeNull();
		await waitForDispatches();
		expect(rp.received).toHaveLength(1);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11328
	 */
	it("delivers the logout token on runtimes without redirect: error", async () => {
		const oauthClient = await registerClient();
		await issueTokens({ client: oauthClient });
		// Cloudflare Workers only accepts "follow" and "manual".
		const routedFetch = globalThis.fetch;
		vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.redirect !== "manual") {
				return Promise.reject(new TypeError("Invalid redirect value"));
			}
			return routedFetch(input, init);
		});

		await client.signOut({ fetchOptions: { headers } });

		expect(rp.received).toHaveLength(1);
	});

	it("does not follow a redirect from the back-channel logout URI", async () => {
		await rp.close();
		rp = await startMockRp({ status: 307, location: "/followed" });
		const oauthClient = await registerClient();
		await issueTokens({ client: oauthClient });

		await client.signOut({ fetchOptions: { headers } });

		expect(rp.received).toHaveLength(1);
	});

	it("isolates a malformed pairwise client from revocation and healthy RP delivery", async () => {
		const healthyClient = await registerClient();
		const malformedClient = await registerClient({ subject_type: "pairwise" });
		await issueTokens({ client: healthyClient });
		await issueTokens({ client: malformedClient });

		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: malformedClient.client_id }],
			// Without a stored sector or a redirect URI, the pairwise sub cannot
			// be derived.
			update: { redirectUris: [], sectorIdentifier: null },
		});

		await client.signOut({ fetchOptions: { headers } });
		await waitForDispatches();

		expect(rp.received).toHaveLength(1);
		for (const clientId of [
			healthyClient.client_id,
			malformedClient.client_id,
		]) {
			const tokens = await readClientTokenRevocation(clientId);
			expect(tokens.accessTokens.length).toBeGreaterThan(0);
			for (const token of tokens.accessTokens) {
				expect(token.revoked).toBeInstanceOf(Date);
			}
		}
	});

	/**
	 * Registration only classifies the literal hostname, so a public-looking
	 * name whose DNS answer is internal must be rejected at delivery time.
	 *
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#Security
	 */
	describe("delivery address validation", () => {
		const resolverOptions = { all: true, verbatim: true };

		async function expectDeliverySkipped() {
			const oauthClient = await registerClient();
			await issueTokens({ client: oauthClient });
			const warn = vi.spyOn((await auth.$context).logger, "warn");

			const result = await client.signOut({ fetchOptions: { headers } });
			expect(result.error).toBeNull();
			await vi.waitFor(() =>
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining(
						`back-channel logout to client ${oauthClient.client_id} skipped`,
					),
				),
			);

			expect(lookupMock).toHaveBeenCalledWith(
				new URL(rp.publicUrl).hostname,
				resolverOptions,
			);
			expect(rp.received).toHaveLength(0);
			const tokens = await readClientTokenRevocation(oauthClient.client_id);
			expect(tokens.accessTokens.length).toBeGreaterThan(0);
			for (const token of tokens.accessTokens) {
				expect(token.revoked).toBeInstanceOf(Date);
			}
		}

		it.each([
			["a private address", "10.0.0.5"],
			["loopback", "127.0.0.1"],
			["the cloud metadata address", "169.254.169.254"],
			["an IPv4-mapped IPv6 loopback", "::ffff:127.0.0.1"],
		])("skips a hostname that resolves to %s", async (_label, address) => {
			lookupMock.mockResolvedValue([
				{ address, family: address.includes(":") ? 6 : 4 },
			]);
			await expectDeliverySkipped();
		});

		it("skips a hostname when any resolved address is not public", async () => {
			lookupMock.mockResolvedValue([
				{ address: "93.184.216.34", family: 4 },
				{ address: "10.0.0.5", family: 4 },
			]);
			await expectDeliverySkipped();
		});

		it("skips a hostname that cannot be resolved", async () => {
			lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
			await expectDeliverySkipped();
		});

		/**
		 * A DNS64 resolver answers a name that only has an A record with the
		 * address plus a synthesized `64:ff9b::/96` address that embeds it. An
		 * embedded private IPv4 address must still skip delivery.
		 *
		 * @see https://www.rfc-editor.org/rfc/rfc6890.html
		 */
		it("skips a hostname when DNS64 synthesizes an address that embeds a private IPv4", async () => {
			lookupMock.mockResolvedValue([
				{ address: "93.184.216.34", family: 4 },
				{ address: "64:ff9b::a00:5", family: 6 },
			]);
			await expectDeliverySkipped();
		});

		it("checks every client's target when one session holds tokens for many clients", async () => {
			const clients = [];
			for (let i = 0; i < 5; i++) {
				const oauthClient = await registerClient();
				await issueTokens({ client: oauthClient });
				clients.push(oauthClient);
			}

			await client.signOut({ fetchOptions: { headers } });
			await waitForDispatches(clients.length);

			expect(lookupMock).toHaveBeenCalledTimes(clients.length);
			expect(rp.received).toHaveLength(clients.length);
		});

		it("delivers to a hostname that resolves only to public addresses", async () => {
			lookupMock.mockResolvedValue([
				{ address: "93.184.216.34", family: 4 },
				{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
			]);
			const oauthClient = await registerClient();
			await issueTokens({ client: oauthClient });

			await client.signOut({ fetchOptions: { headers } });
			await waitForDispatches();

			expect(lookupMock).toHaveBeenCalledWith(
				new URL(rp.publicUrl).hostname,
				resolverOptions,
			);
			expect(rp.received).toHaveLength(1);
		});

		/**
		 * Some runtimes expose `node:dns/promises` with a `lookup` that throws. The
		 * host name check already passed, so the lookup failing must not be read as
		 * an unresolvable name.
		 */
		it("delivers when the runtime's lookup is a stub", async () => {
			lookupMock.mockRejectedValue(
				Object.assign(new Error("dns.lookup is not implemented"), {
					code: "ERR_METHOD_NOT_IMPLEMENTED",
				}),
			);
			const oauthClient = await registerClient();
			await issueTokens({ client: oauthClient });

			await client.signOut({ fetchOptions: { headers } });
			await waitForDispatches();

			expect(lookupMock).toHaveBeenCalled();
			expect(rp.received).toHaveLength(1);
		});

		it("delivers to a public IP literal without a DNS lookup", async () => {
			const literalOrigin = "https://93.184.216.34";
			const networkFetch = globalThis.fetch;
			vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
				const requestedUrl =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url;
				if (requestedUrl.startsWith(literalOrigin)) {
					return networkFetch(
						`${rp.url}${requestedUrl.slice(literalOrigin.length)}`,
						init,
					);
				}
				return networkFetch(input, init);
			});
			const oauthClient = await registerClient({
				backchannel_logout_uri: `${literalOrigin}/logout/backchannel`,
			});
			await issueTokens({ client: oauthClient });

			await client.signOut({ fetchOptions: { headers } });
			await waitForDispatches();

			expect(lookupMock).not.toHaveBeenCalled();
			expect(rp.received).toHaveLength(1);
		});

		it("skips a stored private target that bypassed registration checks", async () => {
			const oauthClient = await registerClient();
			await issueTokens({ client: oauthClient });
			const ctx = await auth.$context;
			await ctx.adapter.update({
				model: "oauthClient",
				where: [{ field: "clientId", value: oauthClient.client_id }],
				update: { backchannelLogoutUri: `${rp.url}/logout/backchannel` },
			});
			const warn = vi.spyOn(ctx.logger, "warn");

			await client.signOut({ fetchOptions: { headers } });
			await vi.waitFor(() =>
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining(
						`back-channel logout to client ${oauthClient.client_id} skipped`,
					),
				),
			);

			expect(lookupMock).not.toHaveBeenCalled();
			expect(rp.received).toHaveLength(0);
			const tokens = await readClientTokenRevocation(oauthClient.client_id);
			for (const token of tokens.accessTokens) {
				expect(token.revoked).toBeInstanceOf(Date);
			}
		});

		/**
		 * An origin the operator lists in `trustedOrigins` is vouched for, so a
		 * split-horizon name that resolves to a private address still receives
		 * the Logout Token. Only the DNS answer is skipped: the host name rules
		 * that registration applies still hold at delivery.
		 */
		describe("trusted origins", () => {
			const privateAnswer = [{ address: "10.0.0.5", family: 4 }];

			it("delivers to a host that resolves to a private address when its origin is trusted", async () => {
				lookupMock.mockResolvedValue(privateAnswer);
				trustOrigins([rp.publicUrl]);
				const oauthClient = await registerClient();
				await issueTokens({ client: oauthClient });

				await client.signOut({ fetchOptions: { headers } });
				await waitForDispatches();

				expect(lookupMock).not.toHaveBeenCalled();
				expect(rp.received).toHaveLength(1);
			});

			it("skips the same host when its origin is not trusted", async () => {
				lookupMock.mockResolvedValue(privateAnswer);
				trustOrigins(["https://other.example.com"]);
				await expectDeliverySkipped();
			});

			it("delivers to a trusted host whose lookup fails", async () => {
				lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
				trustOrigins([rp.publicUrl]);
				const oauthClient = await registerClient();
				await issueTokens({ client: oauthClient });

				await client.signOut({ fetchOptions: { headers } });
				await waitForDispatches();

				expect(rp.received).toHaveLength(1);
			});

			/**
			 * @see https://better-auth.com/docs/reference/options#wildcard-support
			 */
			describe("wildcard entries", () => {
				it.each([
					["a protocol wildcard", "https://rp-*.example.com"],
					["a subdomain wildcard", "https://*.example.com"],
					["a host-only wildcard", "*.example.com"],
				])("delivers when %s matches the origin", async (_label, pattern) => {
					lookupMock.mockResolvedValue(privateAnswer);
					trustOrigins([pattern]);
					const oauthClient = await registerClient();
					await issueTokens({ client: oauthClient });

					await client.signOut({ fetchOptions: { headers } });
					await waitForDispatches();

					expect(rp.received).toHaveLength(1);
				});

				it.each([
					["a pattern for another domain", "https://*.example.org"],
					["a pattern for another scheme", "http://*.example.com"],
					["an exact origin for the parent domain", "https://example.com"],
				])("skips when %s does not match", async (_label, pattern) => {
					lookupMock.mockResolvedValue(privateAnswer);
					trustOrigins([pattern]);
					await expectDeliverySkipped();
				});
			});

			/**
			 * Registration rejects these hosts, so they reach delivery only through
			 * a stored value that bypassed it. Trusting the origin must not let them
			 * through.
			 */
			it.each([
				["a loopback address", () => `${rp.url}/logout/backchannel`],
				["a private IP literal", () => "https://10.0.0.5/logout/backchannel"],
				["a loopback name", () => "https://localhost/logout/backchannel"],
			])("still skips %s stored on a trusted origin", async (_label, uri) => {
				const target = uri();
				trustOrigins([new URL(target).origin]);
				const oauthClient = await registerClient();
				await issueTokens({ client: oauthClient });
				const ctx = await auth.$context;
				await ctx.adapter.update({
					model: "oauthClient",
					where: [{ field: "clientId", value: oauthClient.client_id }],
					update: { backchannelLogoutUri: target },
				});
				const warn = vi.spyOn(ctx.logger, "warn");

				await client.signOut({ fetchOptions: { headers } });
				await vi.waitFor(() =>
					expect(warn).toHaveBeenCalledWith(
						expect.stringContaining(
							`back-channel logout to client ${oauthClient.client_id} skipped`,
						),
					),
				);

				expect(rp.received).toHaveLength(0);
			});

			it("still rejects a private host at registration when its origin is trusted", async () => {
				trustOrigins(["https://10.0.0.5"]);
				await expect(
					registerClient({
						backchannel_logout_uri: "https://10.0.0.5/logout/backchannel",
					}),
				).rejects.toMatchObject({
					body: { error: "invalid_client_metadata" },
				});
			});

			it("delivers when sign-out runs without a request", async () => {
				lookupMock.mockResolvedValue(privateAnswer);
				trustOrigins([rp.publicUrl]);
				const oauthClient = await registerClient();
				await issueTokens({ client: oauthClient });

				await auth.api.signOut({ headers });
				await waitForDispatches();

				expect(lookupMock).not.toHaveBeenCalled();
				expect(rp.received).toHaveLength(1);
			});

			/**
			 * The sign-out request is sent by the party the check defends against,
			 * and `trustedOrigins` can resolve from request input, such as the Host
			 * header when no `baseURL` is configured. Only operator configuration
			 * vouches for a host, so an origin that just the request resolves as
			 * trusted still goes through the DNS check.
			 */
			it("ignores an origin that only the sign-out request resolves as trusted", async () => {
				lookupMock.mockResolvedValue(privateAnswer);
				requestTrustedOrigins = [rp.publicUrl];
				await expectDeliverySkipped();
			});
		});
	});
});

describe("oauth back-channel logout (jwt plugin disabled)", async () => {
	const baseUrl = "http://localhost:3021";
	const redirectUri = "http://localhost:5556/callback";
	const state = "123";

	// No jwt plugin: Logout Tokens cannot be signed, so delivery never runs, but
	// the spec §2.7 token revocation on session end must still happen.
	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: baseUrl,
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				disableJwtPlugin: true,
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl },
	});

	it("revokes session-bound access tokens on sign-out even when the jwt plugin is disabled", async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
				enable_end_session: true,
			},
		});
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw new Error("client registration failed");
		}

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${baseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid", "profile"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		if (!code) {
			throw new Error(`no authorization code in ${callbackRedirectUrl}`);
		}
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		} satisfies MakeRequired<
			Parameters<typeof authorizationCodeRequest>[0],
			"code"
		>);
		const tokens = await client.$fetch<{ access_token: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: tokenHeaders },
		);
		expect(tokens.data?.access_token).toBeDefined();

		const ctx = await auth.$context;
		const before = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(before.length).toBeGreaterThan(0);
		for (const t of before) expect(t.revoked ?? null).toBeNull();

		// With no JWT plugin, the post-delete phase revokes tokens without
		// attempting Logout Token delivery.
		await client.signOut({ fetchOptions: { headers } });

		const after = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		for (const t of after) expect(t.revoked).toBeInstanceOf(Date);
	});
});

describe("oauth back-channel logout - secondaryStorage + preserveSessionInDatabase", async () => {
	// With this topology, sign-out used to delete the secondary-storage entry and
	// return before the session-delete hook, so OAuth tokens were never revoked
	// and Logout Tokens were never dispatched while the preserved DB row stayed
	// live. The hook must still fire on session end when the row is preserved.
	const baseUrl = "http://localhost:3030";
	const redirectUri = `${baseUrl}/callback`;
	const state = "preserve-state";
	const store = new Map<string, string>();

	const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance({
		baseURL: baseUrl,
		secondaryStorage: {
			set(key, value) {
				store.set(key, value);
			},
			get(key) {
				return store.get(key) || null;
			},
			getAndDelete(key) {
				const value = store.get(key) || null;
				store.delete(key);
				return value;
			},
			increment(key) {
				const count = Number(store.get(key) ?? 0) + 1;
				store.set(key, String(count));
				return count;
			},
			delete(key) {
				store.delete(key);
			},
		},
		session: {
			storeSessionInDatabase: true,
			preserveSessionInDatabase: true,
		},
		plugins: [
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				disableJwtPlugin: true,
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const client = createAuthClient({
		plugins: [oauthProviderClient()],
		baseURL: baseUrl,
		fetchOptions: { customFetchImpl },
	});

	it("revokes session-bound access tokens on sign-out when the row is preserved", async () => {
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
				enable_end_session: true,
			},
		});
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw new Error("client registration failed");
		}

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${baseUrl}/api/auth/oauth2/authorize`,
			state,
			scopes: ["openid", "profile"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		if (!code) {
			throw new Error(`no authorization code in ${callbackRedirectUrl}`);
		}
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		} satisfies MakeRequired<
			Parameters<typeof authorizationCodeRequest>[0],
			"code"
		>);
		const tokens = await client.$fetch<{ access_token: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: tokenHeaders },
		);
		expect(tokens.data?.access_token).toBeDefined();

		const ctx = await auth.$context;
		const before = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		expect(before.length).toBeGreaterThan(0);
		for (const t of before) expect(t.revoked ?? null).toBeNull();

		await client.signOut({ fetchOptions: { headers } });

		const after = await ctx.adapter.findMany<{ revoked?: Date | null }>({
			model: "oauthAccessToken",
			where: [{ field: "clientId", value: oauthClient.client_id }],
		});
		for (const t of after) expect(t.revoked).toBeInstanceOf(Date);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12691
 */
describe("oauth back-channel logout - deliveryFetch seam and trustedOrigins", async () => {
	const baseUrl = "http://localhost:3031";
	const redirectUri = `${baseUrl}/callback`;
	const logoutUri = "https://rp-seam.example.com/backchannel-logout";

	it("routes back-channel logout POSTs through oauthProvider.deliveryFetch without calling globalThis.fetch or preflight DNS", async () => {
		const deliveryFetch = vi.fn(
			async () => new Response(null, { status: 204 }),
		);
		const globalFetchSpy = vi.spyOn(globalThis, "fetch");

		const { auth, signInWithTestUser, customFetchImpl } = await getTestInstance(
			{
				baseURL: baseUrl,
				plugins: [
					jwt({ jwt: { issuer: baseUrl } }),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						deliveryFetch,
					}),
				],
			},
		);
		const { headers } = await signInWithTestUser();
		const client = createAuthClient({
			plugins: [oauthProviderClient()],
			baseURL: baseUrl,
			fetchOptions: { customFetchImpl },
		});

		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				redirect_uris: [redirectUri],
				application_type: "native",
				token_endpoint_auth_method: "client_secret_post",
				skip_consent: true,
				enable_end_session: true,
				backchannel_logout_uri: logoutUri,
			},
		});
		if (!oauthClient?.client_id || !oauthClient?.client_secret) {
			throw new Error("client registration failed");
		}

		const codeVerifier = generateRandomString(32);
		const authUrl = await createAuthorizationURL({
			id: "test",
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
			redirectURI: "",
			authorizationEndpoint: `${baseUrl}/api/auth/oauth2/authorize`,
			state: "seam-state",
			scopes: ["openid", "profile"],
			codeVerifier,
		});
		let callbackRedirectUrl = "";
		await client.$fetch(authUrl.toString(), {
			headers,
			onError(context) {
				callbackRedirectUrl = context.response.headers.get("Location") || "";
			},
		});
		const code = new URL(callbackRedirectUrl).searchParams.get("code");
		if (!code)
			throw new Error(`no authorization code in ${callbackRedirectUrl}`);
		const { body, headers: tokenHeaders } = await authorizationCodeRequest({
			code,
			codeVerifier,
			redirectURI: redirectUri,
			options: {
				clientId: oauthClient.client_id,
				clientSecret: oauthClient.client_secret,
				redirectURI: redirectUri,
			},
		} satisfies MakeRequired<
			Parameters<typeof authorizationCodeRequest>[0],
			"code"
		>);
		const tokens = await client.$fetch<{ access_token: string }>(
			"/oauth2/token",
			{ method: "POST", body, headers: tokenHeaders },
		);
		expect(tokens.data?.access_token).toBeDefined();

		lookupMock.mockClear();
		globalFetchSpy.mockClear();

		await client.signOut({ fetchOptions: { headers } });

		expect(deliveryFetch).toHaveBeenCalledTimes(1);
		const [calledUrl, calledInit] = deliveryFetch.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(calledUrl).toBe(logoutUri);
		expect(calledInit.method).toBe("POST");
		expect(calledInit.redirect).toBe("manual");
		expect(calledInit.signal).toBeInstanceOf(AbortSignal);
		expect(calledInit.body).toBeInstanceOf(URLSearchParams);
		expect(
			(calledInit.body as URLSearchParams).get("logout_token"),
		).toBeTruthy();
		expect(lookupMock).not.toHaveBeenCalled();
		expect(globalFetchSpy).not.toHaveBeenCalledWith(
			logoutUri,
			expect.anything(),
		);
		globalFetchSpy.mockRestore();
	});

	it("skips DNS resolution for a backchannel_logout_uri whose origin is in trustedOrigins", async () => {
		const trustedLogoutUri = "https://internal-rp.corp.example/logout";
		lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url === trustedLogoutUri) {
					return new Response(null, { status: 204 });
				}
				return originalFetch(input, init);
			});

		try {
			const { auth, signInWithTestUser, customFetchImpl } =
				await getTestInstance({
					baseURL: baseUrl,
					trustedOrigins: [baseUrl, "https://internal-rp.corp.example"],
					plugins: [
						jwt({ jwt: { issuer: baseUrl } }),
						oauthProvider({
							loginPage: "/login",
							consentPage: "/consent",
						}),
					],
				});
			const { headers } = await signInWithTestUser();
			const client = createAuthClient({
				plugins: [oauthProviderClient()],
				baseURL: baseUrl,
				fetchOptions: { customFetchImpl },
			});

			const oauthClient = await auth.api.adminCreateOAuthClient({
				headers,
				body: {
					redirect_uris: [redirectUri],
					application_type: "native",
					token_endpoint_auth_method: "client_secret_post",
					skip_consent: true,
					enable_end_session: true,
					backchannel_logout_uri: trustedLogoutUri,
				},
			});
			if (!oauthClient?.client_id || !oauthClient?.client_secret) {
				throw new Error("client registration failed");
			}

			const codeVerifier = generateRandomString(32);
			const authUrl = await createAuthorizationURL({
				id: "test",
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
				redirectURI: "",
				authorizationEndpoint: `${baseUrl}/api/auth/oauth2/authorize`,
				state: "trusted-state",
				scopes: ["openid", "profile"],
				codeVerifier,
			});
			let callbackRedirectUrl = "";
			await client.$fetch(authUrl.toString(), {
				headers,
				onError(context) {
					callbackRedirectUrl = context.response.headers.get("Location") || "";
				},
			});
			const code = new URL(callbackRedirectUrl).searchParams.get("code");
			if (!code) {
				throw new Error(`no authorization code in ${callbackRedirectUrl}`);
			}
			const { body, headers: tokenHeaders } = await authorizationCodeRequest({
				code,
				codeVerifier,
				redirectURI: redirectUri,
				options: {
					clientId: oauthClient.client_id,
					clientSecret: oauthClient.client_secret,
					redirectURI: redirectUri,
				},
			} satisfies MakeRequired<
				Parameters<typeof authorizationCodeRequest>[0],
				"code"
			>);
			await client.$fetch("/oauth2/token", {
				method: "POST",
				body,
				headers: tokenHeaders,
			});

			lookupMock.mockClear();
			fetchSpy.mockClear();

			await client.signOut({ fetchOptions: { headers } });

			expect(lookupMock).not.toHaveBeenCalled();
			expect(fetchSpy).toHaveBeenCalledWith(
				trustedLogoutUri,
				expect.objectContaining({ method: "POST", redirect: "manual" }),
			);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("delivers back-channel logout to more than 16 healthy clients with bounded fan-out concurrency", async () => {
		const clientCount = 20;
		const deliveredUrls = new Set<string>();
		let inFlightLookups = 0;
		let peakInFlightLookups = 0;

		lookupMock.mockImplementation(async () => {
			inFlightLookups += 1;
			peakInFlightLookups = Math.max(peakInFlightLookups, inFlightLookups);
			await new Promise((resolve) => setTimeout(resolve, 15));
			inFlightLookups -= 1;
			return [{ address: "93.184.216.34", family: 4 }];
		});

		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.startsWith("https://rp-fanout-")) {
					deliveredUrls.add(url);
					return new Response("ok", { status: 200 });
				}
				return originalFetch(input, init);
			});

		try {
			const { auth, signInWithTestUser, customFetchImpl } =
				await getTestInstance({
					baseURL: baseUrl,
					plugins: [
						jwt({ jwt: { issuer: baseUrl } }),
						oauthProvider({
							loginPage: "/login",
							consentPage: "/consent",
						}),
					],
				});
			const { headers, user } = await signInWithTestUser();
			const client = createAuthClient({
				plugins: [oauthProviderClient()],
				baseURL: baseUrl,
				fetchOptions: { customFetchImpl },
			});
			const ctx = await auth.$context;
			const session = await auth.api.getSession({ headers });
			if (!session?.session.id) {
				throw new Error("expected active session");
			}

			for (let i = 0; i < clientCount; i++) {
				const oauthClient = await auth.api.adminCreateOAuthClient({
					headers,
					body: {
						redirect_uris: [redirectUri],
						application_type: "native",
						token_endpoint_auth_method: "client_secret_post",
						skip_consent: true,
						enable_end_session: true,
						backchannel_logout_uri: `https://rp-fanout-${i}.example.com/backchannel-logout`,
					},
				});
				if (!oauthClient?.client_id) {
					throw new Error(`client ${i} registration failed`);
				}
				await ctx.adapter.create({
					model: "oauthAccessToken",
					data: {
						token: `fanout-token-${i}`,
						clientId: oauthClient.client_id,
						sessionId: session.session.id,
						userId: user.id,
						scopes: ["openid"],
						expiresAt: new Date(Date.now() + 60_000),
						createdAt: new Date(),
					},
				});
			}

			lookupMock.mockClear();
			fetchSpy.mockClear();

			await client.signOut({ fetchOptions: { headers } });

			expect(deliveredUrls.size).toBe(clientCount);
			expect(lookupMock).toHaveBeenCalledTimes(clientCount);
			expect(peakInFlightLookups).toBeLessThanOrEqual(8);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
