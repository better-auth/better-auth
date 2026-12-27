import { getAuthTables } from "@better-auth/core/db";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type {
	OAuthActorClaim,
	OAuthAuthenticationContext,
	OAuthBeforeTokenIssuanceInput,
	OAuthClient,
} from "@better-auth/oauth-provider";
import { oauthProvider } from "@better-auth/oauth-provider";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { memoryAdapter } from "better-auth/adapters/memory";
import { APIError } from "better-auth/api";
import { deriveDpopJkt } from "better-auth/oauth2";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import type { JWK } from "jose";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CibaNotification, CibaOptions } from "./index";
import { CIBA_GRANT_TYPE, ciba } from "./index";
import type { CibaRequest } from "./schema";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));

const baseURL = "http://localhost:3000";
const resource = "https://api.example.com";
const secondResource = "https://files.example.com";
// A resource whose policy does not allow `openid`.
const reportsResource = "https://reports.example.com";
const INTERVAL = 1;
const POLL = { backchannel_token_delivery_mode: "poll" };
const notificationEndpoint = "https://client.example.com/ciba";
const PING = {
	backchannel_token_delivery_mode: "ping",
	backchannel_client_notification_endpoint: notificationEndpoint,
};
// What an app's own push approval proves, stated through completeCibaRequest.
const PUSH_ACR = "urn:example:acr:push";

const mfaAcr = "urn:example:acr:mfa";
const resolveAuthenticationContext =
	vi.fn<() => OAuthAuthenticationContext | undefined>();
const beforeTokenIssuance =
	vi.fn<(input: OAuthBeforeTokenIssuanceInput) => void | Promise<void>>();

const PAYMENT = "payment_initiation";
const ACCOUNTS = "account_access";
const payment = {
	type: PAYMENT,
	actions: ["initiate"],
	locations: [resource],
	instructedAmount: { currency: "EUR", amount: "123.50" },
	creditorName: "Merchant A",
};
const PAYMENT_FIELDS = new Set([
	"type",
	"actions",
	"locations",
	"instructedAmount",
	"creditorName",
]);
// A deployment's type-specific check: known fields only (RFC 9396 §5).
const validatePayment = vi.fn((detail: Record<string, unknown>) =>
	Object.keys(detail).every((key) => PAYMENT_FIELDS.has(key)),
);

// No actor unless a test returns one, so every other test covers the default.
const resolveActor = vi.fn<NonNullable<CibaOptions["resolveActor"]>>(
	() => undefined,
);

let lastNotification: CibaNotification | undefined;
const sendNotification = vi.fn((notification: CibaNotification) => {
	lastNotification = notification;
});

// What the next request resolves as trusted. Ping delivery ignores it.
let requestTrustedOrigins: string[] = [];

const { auth, signInWithTestUser, signInWithUser, customFetchImpl, testUser } =
	await getTestInstance({
		baseURL,
		trustedOrigins: async (request) => [
			baseURL,
			...(request ? requestTrustedOrigins : []),
		],
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [
					resource,
					secondResource,
					{ identifier: reportsResource, allowedScopes: ["profile"] },
				],
				enforcePerClientResources: false,
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				authenticationContext: {
					acrValuesSupported: ["0", mfaAcr, PUSH_ACR],
					resolve: resolveAuthenticationContext,
				},
				beforeTokenIssuance: (input) => beforeTokenIssuance(input),
			}),
			ciba({
				resultPage: "/ciba",
				interval: INTERVAL,
				deliveryModes: ["poll", "ping"],
				sendNotification,
				resolveActor,
				authorizationDetailsTypes: {
					[PAYMENT]: { validate: validatePayment },
					[ACCOUNTS]: { validate: () => true },
				},
			}),
		],
	});

const { headers } = await signInWithTestUser();
const secondUser = {
	email: "second@example.com",
	password: "password1234",
	name: "Second User",
};

let pollClient: OAuthClient;
let otherClient: OAuthClient;
let secondUserHeaders: Headers;

function createClient(metadata?: Record<string, unknown>, extra = {}) {
	return auth.api.adminCreateOAuthClient({
		headers,
		body: {
			client_name: "Support Agent",
			grant_types: [CIBA_GRANT_TYPE],
			metadata,
			...extra,
		},
	});
}

/** HTTP Basic for a confidential client; `client_id` in the form for a public one. */
function clientAuthentication(client: OAuthClient | null): {
	headers: Record<string, string>;
	params: Record<string, string>;
} {
	if (!client) return { headers: {}, params: {} };
	return client.client_secret
		? {
				headers: {
					authorization: `Basic ${btoa(`${client.client_id}:${client.client_secret}`)}`,
				},
				params: {},
			}
		: { headers: {}, params: { client_id: client.client_id } };
}

/** The provider's default token hash, used to reach rows by raw auth_req_id. */
async function hashAuthReqId(authReqId: string): Promise<string> {
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(authReqId),
	);
	return base64Url.encode(new Uint8Array(digest), { padding: false });
}

async function expireRequest(authReqId: string) {
	const ctx = await auth.$context;
	await ctx.adapter.update({
		model: "cibaRequest",
		where: [{ field: "authReqId", value: await hashAuthReqId(authReqId) }],
		update: { expiresAt: new Date(Date.now() - 1000) },
	});
}

const waitInterval = () =>
	new Promise((resolve) => setTimeout(resolve, INTERVAL * 1000 + 50));

/** CIBA §7.1: the backchannel request is form-encoded. */
async function bcAuthorize(
	params: Record<string, string | string[]>,
	client: OAuthClient | null = pollClient,
	fetchImpl = customFetchImpl,
) {
	const authentication = clientAuthentication(client);
	const body = new URLSearchParams(authentication.params);
	for (const [key, value] of Object.entries(params)) {
		for (const v of [value].flat()) body.append(key, v);
	}
	const res = await fetchImpl(`${baseURL}/api/auth/oauth2/bc-authorize`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...authentication.headers,
		},
		body: body.toString(),
	});
	return { status: res.status, headers: res.headers, body: await res.json() };
}

/** Starts a request and returns its auth_req_id and the link sent to the user. */
async function start(
	params: Record<string, string | string[]> = {},
	client = pollClient,
) {
	const res = await bcAuthorize(
		{ scope: "openid profile", login_hint: testUser.email, ...params },
		client,
	);
	expect(res.status).toBe(200);
	return {
		authReqId: res.body.auth_req_id as string,
		url: lastNotification!.url!,
	};
}

async function poll(
	authReqId: string,
	client: OAuthClient = pollClient,
	extraHeaders: Record<string, string> = {},
	resources: string[] = [],
	fetchImpl = customFetchImpl,
) {
	const authentication = clientAuthentication(client);
	const body = new URLSearchParams({
		...authentication.params,
		grant_type: CIBA_GRANT_TYPE,
		auth_req_id: authReqId,
	});
	for (const selected of resources) body.append("resource", selected);
	const res = await fetchImpl(`${baseURL}/api/auth/oauth2/token`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...authentication.headers,
			...extraHeaders,
		},
		body: body.toString(),
	});
	return { status: res.status, body: await res.json() };
}

async function introspect(
	token: string,
	client: OAuthClient = pollClient,
	fetchImpl = customFetchImpl,
) {
	const authentication = clientAuthentication(client);
	const res = await fetchImpl(`${baseURL}/api/auth/oauth2/introspect`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			...authentication.headers,
		},
		body: new URLSearchParams({ ...authentication.params, token }).toString(),
	});
	return res.json();
}

/** Follows a browser request and returns the URL the provider sends it to. */
async function redirectOf(
	url: string,
	sessionHeaders: Headers,
	body?: Record<string, unknown>,
) {
	const requestHeaders = new Headers(sessionHeaders);
	requestHeaders.set("accept", "application/json");
	if (body) requestHeaders.set("content-type", "application/json");
	const res = await customFetchImpl(url, {
		method: body ? "POST" : "GET",
		headers: requestHeaders,
		body: body ? JSON.stringify(body) : undefined,
	});
	const json = (await res.json()) as { url?: string };
	if (!json.url) throw new Error(`No redirect from ${url}: ${res.status}`);
	return new URL(json.url, baseURL);
}

/** Opens the link from the notification, as the user's browser does. */
function openLink(url: string, sessionHeaders = headers) {
	return redirectOf(url, sessionHeaders);
}

/** Answers the consent page the link led to. */
function answerConsent(
	consent: URL,
	accept: boolean,
	sessionHeaders = headers,
	scope?: string,
) {
	return redirectOf(`${baseURL}/api/auth/oauth2/consent`, sessionHeaders, {
		accept,
		...(scope ? { scope } : {}),
		oauth_query: consent.search.slice(1),
	});
}

async function approve(url: string) {
	const consent = await openLink(url);
	const result = await answerConsent(consent, true);
	expect(result.toString()).toBe(`${baseURL}/ciba?status=approved`);
}

beforeAll(async () => {
	pollClient = await createClient(POLL);
	otherClient = await createClient(POLL);
	await auth.api.signUpEmail({ body: secondUser });
	secondUserHeaders = (
		await signInWithUser(secondUser.email, secondUser.password)
	).headers;
});

/**
 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html
 */
describe("ciba poll mode", () => {
	it("issues tokens once after the hinted user approves on the consent page", async () => {
		const res = await bcAuthorize({
			scope: "openid profile",
			login_hint: testUser.email,
			binding_message: "Code 4821",
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.body).toMatchObject({ expires_in: 300, interval: INTERVAL });
		const authReqId = res.body.auth_req_id as string;
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");

		const consent = await openLink(lastNotification!.url!);
		expect(consent.pathname).toBe("/consent");
		expect(consent.searchParams.get("client_id")).toBe(pollClient.client_id);
		expect(consent.searchParams.get("scope")).toBe("openid profile");
		expect(consent.searchParams.get("binding_message")).toBe("Code 4821");
		const result = await answerConsent(consent, true);
		expect(result.toString()).toBe(`${baseURL}/ciba?status=approved`);

		await waitInterval();
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
		expect(decodeJwt(issued.body.id_token as string).sub).toBe(
			lastNotification!.user.id,
		);

		await waitInterval();
		expect((await poll(authReqId)).body.error).toBe("invalid_grant");
	});

	/**
	 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.10.1.1
	 */
	it.each(["openid", "openid profile"])(
		"always includes an ID token for the approved scopes %j",
		async (scope) => {
			const { authReqId, url } = await start({ scope });
			await approve(url);

			const issued = await poll(authReqId);

			expect(issued.status).toBe(200);
			expect(issued.body.scope).toBe(scope);
			const idToken = decodeJwt(issued.body.id_token as string);
			expect(idToken.sub).toBe(lastNotification!.user.id);
			expect(idToken.aud).toBe(pollClient.client_id);
		},
	);

	it("sends the user a link to the provider with the request details", async () => {
		const { url } = await start({ binding_message: "Code 77" });
		expect(lastNotification).toMatchObject({
			requestId: expect.any(String),
			user: { email: testUser.email },
			clientId: pollClient.client_id,
			clientName: "Support Agent",
			scopes: ["openid", "profile"],
			bindingMessage: "Code 77",
			expiresAt: expect.any(Date),
		});
		expect(url).toBe(
			`${baseURL}/api/auth/oauth2/authorize?ciba_request_id=${lastNotification!.requestId}`,
		);
	});

	it("still answers the client when the notification fails", async () => {
		sendNotification.mockImplementationOnce(() => {
			throw new Error("push service down");
		});
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
		});
		expect(res.status).toBe(200);
		expect(res.body.auth_req_id).toEqual(expect.any(String));
	});

	it("shows consent every time, even for a client that skips consent", async () => {
		const trusted = await createClient(POLL, { skip_consent: true });
		const first = await start({}, trusted);
		await approve(first.url);
		const second = await start({}, trusted);
		expect((await openLink(second.url)).pathname).toBe("/consent");
	});

	it("sends a signed-out user to sign in before showing anything", async () => {
		const { url } = await start({ binding_message: "Code 9" });
		const login = await openLink(url, new Headers());
		expect(login.pathname).toBe("/login");
		expect(login.searchParams.get("binding_message")).toBeNull();
		expect(login.searchParams.get("scope")).toBeNull();
	});

	it("lets only the hinted user open, approve, or deny the request", async () => {
		const { authReqId, url } = await start();
		const refused = await openLink(url, secondUserHeaders);
		expect(refused.pathname).toBe("/ciba");
		expect(refused.searchParams.get("error")).toBe("invalid_request");

		// Another user replays the owner's consent page.
		const consent = await openLink(url);
		for (const accept of [true, false]) {
			const replay = await answerConsent(consent, accept, secondUserHeaders);
			expect(replay.searchParams.get("error")).toBe("invalid_request");
		}
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");

		await answerConsent(consent, true);
		await waitInterval();
		expect((await poll(authReqId)).status).toBe(200);
	});

	it("ends the request when the user denies it", async () => {
		const { authReqId, url } = await start();
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
		const consent = await openLink(url);
		const result = await answerConsent(consent, false);
		expect(result.toString()).toBe(`${baseURL}/ciba?status=denied`);
		// The decision is final: the link no longer opens the request.
		expect((await openLink(url)).searchParams.get("error")).toBe(
			"invalid_request",
		);

		expect((await poll(authReqId)).body.error).toBe("access_denied");
		await waitInterval();
		expect((await poll(authReqId)).body.error).toBe("invalid_grant");
	});

	it("narrows the token to the scopes the user approved", async () => {
		const { authReqId, url } = await start();
		const consent = await openLink(url);
		await answerConsent(consent, true, headers, "openid");
		const issued = await poll(authReqId);
		expect(issued.body.scope).toBe("openid");
	});

	it("keeps the request pending when the user removes openid on consent", async () => {
		const { authReqId, url } = await start();
		const consent = await openLink(url);
		const refused = await answerConsent(consent, true, headers, "profile");
		expect(refused.searchParams.get("error")).toBe("invalid_scope");
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
	});

	it("returns slow_down at a fixed interval", async () => {
		const { authReqId } = await start();
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
		expect((await poll(authReqId)).body.error).toBe("slow_down");
		// The interval does not grow after slow_down.
		await waitInterval();
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
	});

	it("issues to only one of two concurrent polls", async () => {
		const { authReqId, url } = await start();
		await approve(url);
		const results = await Promise.all([poll(authReqId), poll(authReqId)]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
	});

	it("expires the request for both the client and the link", async () => {
		const { authReqId, url } = await start();
		await expireRequest(authReqId);
		expect((await openLink(url)).searchParams.get("error")).toBe(
			"invalid_request",
		);
		expect((await poll(authReqId)).body.error).toBe("expired_token");
	});

	it("deletes expired requests that were never polled again", async () => {
		const abandoned = await start();
		await expireRequest(abandoned.authReqId);
		await start();
		const ctx = await auth.$context;
		expect(
			await ctx.adapter.findOne({
				model: "cibaRequest",
				where: [
					{
						field: "authReqId",
						value: await hashAuthReqId(abandoned.authReqId),
					},
				],
			}),
		).toBeNull();
	});

	it("refuses another client's auth_req_id without consuming it", async () => {
		const { authReqId, url } = await start();
		await approve(url);
		expect((await poll(authReqId, otherClient)).body.error).toBe(
			"invalid_grant",
		);
		expect((await poll(authReqId)).status).toBe(200);
	});

	it("rejects an unknown auth_req_id", async () => {
		expect((await poll("unknown")).body.error).toBe("invalid_grant");
	});

	it("issues auth_time from the approving session", async () => {
		const { authReqId, url } = await start();
		await approve(url);
		const issued = await poll(authReqId);
		const session = await auth.api.getSession({ headers });
		expect(decodeJwt(issued.body.id_token as string).auth_time).toBe(
			Math.floor(new Date(session!.session.createdAt).getTime() / 1000),
		);
	});

	it("carries the approving session's acr and amr into the ID token", async () => {
		resolveAuthenticationContext.mockReturnValueOnce({
			acr: mfaAcr,
			amr: ["pwd", "otp"],
		});
		const { authReqId, url } = await start();
		await approve(url);
		const issued = await poll(authReqId);
		const idToken = decodeJwt(issued.body.id_token as string);
		expect(idToken.acr).toBe(mfaAcr);
		expect(idToken.amr).toEqual(["pwd", "otp"]);
	});

	it("binds the token to the DPoP key presented on the poll", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk: JWK = await exportJWK(publicKey);
		const { authReqId, url } = await start();
		await approve(url);
		const proof = await new SignJWT({
			jti: crypto.randomUUID(),
			htm: "POST",
			htu: `${baseURL}/api/auth/oauth2/token`,
			iat: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk })
			.sign(privateKey);
		const issued = await poll(authReqId, pollClient, { dpop: proof });
		expect(issued.body.token_type).toBe("DPoP");
		const introspection = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/introspect`,
			{
				method: "POST",
				headers: {
					...clientAuthentication(pollClient).headers,
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({ token: issued.body.access_token }),
			},
		).then((r) => r.json());
		expect(introspection.cnf).toEqual({ jkt: await deriveDpopJkt(publicJwk) });
	});

	it("keeps an approved request when the poll's DPoP proof is rejected", async () => {
		const { privateKey, publicKey } = await generateKeyPair("ES256", {
			extractable: true,
		});
		const publicJwk: JWK = await exportJWK(publicKey);
		const proofFor = (htu: string) =>
			new SignJWT({
				jti: crypto.randomUUID(),
				htm: "POST",
				htu,
				iat: Math.floor(Date.now() / 1000),
			})
				.setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk })
				.sign(privateKey);
		const { authReqId, url } = await start();
		await approve(url);

		const rejected = await poll(authReqId, pollClient, {
			dpop: await proofFor(`${baseURL}/api/auth/oauth2/introspect`),
		});
		expect(rejected.body.error).toBe("invalid_dpop_proof");

		const issued = await poll(authReqId, pollClient, {
			dpop: await proofFor(`${baseURL}/api/auth/oauth2/token`),
		});
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("DPoP");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10407
	 */
	it("keeps an approved request when beforeTokenIssuance refuses", async () => {
		const { authReqId, url } = await start();
		await approve(url);
		const requestId = lastNotification!.requestId;
		const ctx = await auth.$context;
		const where = [{ field: "id", value: requestId }];
		let statusDuringHook: string | undefined;
		beforeTokenIssuance.mockImplementationOnce(async () => {
			statusDuringHook = (
				await ctx.adapter.findOne<{ status: string }>({
					model: "cibaRequest",
					where,
				})
			)?.status;
			throw new APIError("BAD_REQUEST", {
				error: "invalid_grant",
				error_description: "device not attested",
			});
		});

		await waitInterval();
		const refused = await poll(authReqId);

		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({
			error: "invalid_grant",
			error_description: "device not attested",
		});
		expect(statusDuringHook).toBe("approved");
		expect(beforeTokenIssuance.mock.calls[0]![0]).toMatchObject({
			grantType: CIBA_GRANT_TYPE,
			user: { id: lastNotification!.user.id },
			scopes: ["openid", "profile"],
			grantRequest: { id: requestId, status: "approved" },
		});
		expect(
			(
				await ctx.adapter.findOne<{ status: string }>({
					model: "cibaRequest",
					where,
				})
			)?.status,
		).toBe("approved");

		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(decodeJwt(issued.body.id_token as string).sub).toBe(
			lastNotification!.user.id,
		);
		expect(beforeTokenIssuance).toHaveBeenCalledTimes(2);
		expect(
			await ctx.adapter.findOne({ model: "cibaRequest", where }),
		).toBeNull();
	});

	it("binds the token to every repeated resource (RFC 8707)", async () => {
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			resource: [resource, secondResource],
		});
		await approve(lastNotification!.url!);
		const issued = await poll(res.body.auth_req_id as string);
		expect(decodeJwt(issued.body.access_token as string).aud).toEqual(
			expect.arrayContaining([resource, secondResource]),
		);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc8707#section-2.2
	 */
	it("narrows the token to the resources the poll selects", async () => {
		const { authReqId, url } = await start({
			resource: [resource, secondResource],
		});
		await approve(url);
		const unapproved = await poll(authReqId, pollClient, {}, [reportsResource]);
		expect(unapproved.body.error).toBe("invalid_target");

		const issued = await poll(authReqId, pollClient, {}, [secondResource]);
		expect(issued.status).toBe(200);
		const { aud } = decodeJwt(issued.body.access_token as string);
		expect([aud].flat()).toContain(secondResource);
		expect([aud].flat()).not.toContain(resource);
	});

	it("lets a refresh token reach every approved resource after a narrowed poll", async () => {
		const client = await createClient(POLL, {
			grant_types: [CIBA_GRANT_TYPE, "refresh_token"],
		});
		const { authReqId, url } = await start(
			{ scope: "openid offline_access", resource: [resource, secondResource] },
			client,
		);
		await approve(url);
		const issued = await poll(authReqId, client, {}, [resource]);
		expect(issued.body.refresh_token).toEqual(expect.any(String));

		const refreshed = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/token`,
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...clientAuthentication(client).headers,
				},
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: issued.body.refresh_token,
					resource: secondResource,
				}).toString(),
			},
		).then((r) => r.json());
		expect(refreshed.error).toBeUndefined();
		expect([decodeJwt(refreshed.access_token).aud].flat()).toContain(
			secondResource,
		);
	});

	/**
	 * A CIBA grant has no authorization code, so only its grant ID tells the
	 * replay teardown which tokens belong to it.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12154
	 * @see https://datatracker.ietf.org/doc/html/rfc9700#section-4.14.2
	 */
	it("revokes only the CIBA grant whose rotated refresh token is replayed", async () => {
		const client = await createClient(POLL, {
			grant_types: [CIBA_GRANT_TYPE, "refresh_token"],
		});
		const issueGrant = async () => {
			const { authReqId, url } = await start(
				{ scope: "openid offline_access" },
				client,
			);
			await approve(url);
			return (await poll(authReqId, client)).body;
		};
		const refresh = (refreshToken: string) =>
			customFetchImpl(`${baseURL}/api/auth/oauth2/token`, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...clientAuthentication(client).headers,
				},
				body: new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: refreshToken,
				}).toString(),
			}).then((r) => r.json());
		const replayed = await issueGrant();
		const other = await issueGrant();
		expect(replayed.refresh_token).toEqual(expect.any(String));
		expect(other.refresh_token).toEqual(expect.any(String));
		const rotated = await refresh(replayed.refresh_token);
		expect(rotated.error).toBeUndefined();

		expect((await refresh(replayed.refresh_token)).error).toBe("invalid_grant");

		expect((await introspect(replayed.access_token, client)).active).toBe(
			false,
		);
		expect((await introspect(rotated.access_token, client)).active).toBe(false);
		expect((await refresh(rotated.refresh_token)).error).toBe("invalid_grant");
		expect((await introspect(other.access_token, client)).active).toBe(true);
		expect((await refresh(other.refresh_token)).error).toBeUndefined();
	});

	it("refuses a resource whose policy drops openid", async () => {
		const res = await bcAuthorize({
			scope: "openid profile",
			login_hint: testUser.email,
			resource: reportsResource,
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_scope");
	});

	it("keeps the approval when the resource policy no longer allows openid", async () => {
		const { authReqId, url } = await start({ resource });
		await approve(url);
		const ctx = await auth.$context;
		const where = [{ field: "identifier", value: resource }];
		await ctx.adapter.update({
			model: "oauthResource",
			where,
			update: { allowedScopes: ["profile"] },
		});
		try {
			expect((await poll(authReqId)).body.error).toBe("invalid_scope");
		} finally {
			await ctx.adapter.update({
				model: "oauthResource",
				where,
				update: { allowedScopes: null },
			});
		}
		expect((await poll(authReqId)).status).toBe(200);
	});
});

describe("ciba backchannel request validation", () => {
	it.each([
		["a scope without openid", { scope: "profile" }, "invalid_scope"],
		[
			"a binding_message with control characters",
			{ binding_message: "line\nbreak" },
			"invalid_binding_message",
		],
		[
			"a binding_message with a bidirectional override",
			{ binding_message: "Code ‮1234" },
			"invalid_binding_message",
		],
		[
			"a binding_message over 64 characters",
			{ binding_message: "x".repeat(65) },
			"invalid_binding_message",
		],
		[
			"an unknown user",
			{ login_hint: "nobody@example.com" },
			"unknown_user_id",
		],
		["two hints", { id_token_hint: "token" }, "invalid_request"],
		[
			"a non-positive requested_expiry",
			{ requested_expiry: "0" },
			"invalid_request",
		],
		["a malformed resource", { resource: "not a uri" }, "invalid_target"],
		[
			"an unknown resource",
			{ resource: "https://other.example" },
			"invalid_target",
		],
	])("rejects %s", async (_, params, error) => {
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			...params,
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe(error);
	});

	it("accepts a binding_message in any script", async () => {
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			binding_message: "コード 4821",
		});
		expect(res.status).toBe(200);
	});

	it("rejects an unsupported hint type", async () => {
		const res = await bcAuthorize({ scope: "openid", id_token_hint: "token" });
		expect(res.body.error).toBe("invalid_request");
	});

	it("rejects a repeated parameter other than resource", async () => {
		const res = await bcAuthorize({
			scope: ["openid", "openid profile"],
			login_hint: testUser.email,
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_request");
	});

	it("rejects a JSON body (CIBA §7.1)", async () => {
		const res = await customFetchImpl(
			`${baseURL}/api/auth/oauth2/bc-authorize`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					...clientAuthentication(pollClient).headers,
				},
				body: JSON.stringify({ scope: "openid", login_hint: testUser.email }),
			},
		);
		expect(res.status).toBe(415);
	});

	/**
	 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.13
	 */
	describe("answers invalid_client with 401 and a challenge", () => {
		const request = { scope: "openid", login_hint: testUser.email };
		const expectChallenge = (res: Awaited<ReturnType<typeof bcAuthorize>>) => {
			expect(res.status).toBe(401);
			expect(res.body.error).toBe("invalid_client");
			expect(res.headers.get("www-authenticate")).toBe('Basic realm="oauth"');
			expect(res.headers.get("access-control-expose-headers")).toContain(
				"WWW-Authenticate",
			);
		};

		it("when the client sends no credentials", async () => {
			expectChallenge(
				await bcAuthorize(
					{ client_id: pollClient.client_id, ...request },
					null,
				),
			);
		});

		it("when the secret sent in the body is wrong", async () => {
			expectChallenge(
				await bcAuthorize(
					{
						client_id: pollClient.client_id,
						client_secret: "wrong",
						...request,
					},
					null,
				),
			);
		});

		it("when the secret sent with Basic is wrong", async () => {
			expectChallenge(
				await bcAuthorize(request, { ...pollClient, client_secret: "wrong" }),
			);
		});

		it("when the request names no client", async () => {
			expectChallenge(await bcAuthorize(request, null));
		});

		it("when the client is unknown", async () => {
			expectChallenge(
				await bcAuthorize({ client_id: "unknown-client", ...request }, null),
			);
		});
	});

	it.each([
		["no delivery mode", undefined],
		["push delivery", { backchannel_token_delivery_mode: "push" }],
		["ping without an endpoint", { backchannel_token_delivery_mode: "ping" }],
		[
			"ping to a non-https endpoint",
			{
				...PING,
				backchannel_client_notification_endpoint:
					"http://client.example.com/ciba",
			},
		],
		[
			"ping to a private host",
			{
				...PING,
				backchannel_client_notification_endpoint: "https://127.0.0.1/ciba",
			},
		],
	])("refuses to register a CIBA client with %s", async (_, metadata) => {
		await expect(createClient(metadata)).rejects.toMatchObject({
			body: { error: "invalid_client_metadata" },
		});
	});

	it("rejects a client whose stored delivery mode is no longer valid", async () => {
		const client = await createClient(POLL);
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "oauthClient",
			where: [{ field: "clientId", value: client.client_id }],
			update: { metadata: JSON.stringify({}) },
		});
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: testUser.email },
			client,
		);
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("unauthorized_client");
	});

	/**
	 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#registration
	 */
	it("registers a CIBA client through open registration (CIBA §4)", async () => {
		const body = {
			client_name: "Registered Agent",
			grant_types: [CIBA_GRANT_TYPE],
			token_endpoint_auth_method: "client_secret_basic",
		};
		const unsupported = { ...body, backchannel_token_delivery_mode: "push" };
		await expect(
			auth.api.registerOAuthClient({ body: unsupported }),
		).rejects.toMatchObject({ body: { error: "invalid_client_metadata" } });

		const poll = { ...body, ...POLL };
		const registered = await auth.api.registerOAuthClient({ body: poll });
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: testUser.email },
			registered,
		);
		expect(res.status).toBe(200);
	});

	it("rejects a public client at both endpoints", async () => {
		const publicClient = await createClient(POLL, {
			token_endpoint_auth_method: "none",
		});
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: testUser.email },
			publicClient,
		);
		expect(res.status).toBe(401);
		expect(res.body.error).toBe("invalid_client");
		const polled = await poll("unknown", publicClient);
		expect(polled.body.error).toBe("invalid_client");
	});

	it("caps requested_expiry at the configured lifetime", async () => {
		const short = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			requested_expiry: "60",
		});
		expect(short.body.expires_in).toBe(60);
		const long = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			requested_expiry: "9999",
		});
		expect(long.body.expires_in).toBe(300);
	});
});

describe("ciba discovery metadata", () => {
	it("advertises the backchannel endpoint and configured delivery modes", async () => {
		const metadata = (await auth.api.getOpenIdConfig()) as Record<
			string,
			unknown
		>;
		expect(metadata).toMatchObject({
			backchannel_authentication_endpoint: `${baseURL}/api/auth/oauth2/bc-authorize`,
			backchannel_token_delivery_modes_supported: ["poll", "ping"],
			backchannel_user_code_parameter_supported: false,
		});
		expect(metadata.grant_types_supported).toContain(CIBA_GRANT_TYPE);
	});
});

/**
 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.10.2
 */
describe("ciba server-side completion", () => {
	/** Starts a request and returns what `sendNotification` gave the deployment. */
	async function startRequest() {
		const { authReqId } = await start();
		const { requestId, user } = lastNotification!;
		return { authReqId, requestId, userId: user.id };
	}

	it("issues tokens with the acr, amr, and auth_time the server states", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		const authTime = new Date(Date.now() - 60_000);
		await auth.api.completeCibaRequest({
			body: {
				requestId,
				userId,
				decision: "approved",
				authTime,
				acr: PUSH_ACR,
				amr: ["hwk", "face"],
			},
		});
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(decodeJwt(issued.body.id_token as string)).toMatchObject({
			sub: userId,
			acr: PUSH_ACR,
			amr: ["hwk", "face"],
			auth_time: Math.floor(authTime.getTime() / 1000),
		});
	});

	it("claims no authentication context the server did not state", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "approved" },
		});
		const claims = decodeJwt((await poll(authReqId)).body.id_token as string);
		expect(claims.acr).toBe("0");
		expect(claims.amr).toBeUndefined();
		expect(claims.auth_time).toBeUndefined();
	});

	it("ends the client's poll when the server denies", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "denied" },
		});
		expect((await poll(authReqId)).body.error).toBe("access_denied");
	});

	it("refuses a decision for another user without consuming the request", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		const other = await auth.api.getSession({ headers: secondUserHeaders });
		for (const decision of ["approved", "denied"] as const) {
			await expect(
				auth.api.completeCibaRequest({
					body: { requestId, userId: other!.user.id, decision },
				}),
			).rejects.toMatchObject({ body: { error: "invalid_request" } });
		}
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");

		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "approved" },
		});
		await waitInterval();
		expect((await poll(authReqId)).status).toBe(200);
	});

	it("narrows the token to the scopes the server approves", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "approved", scopes: ["openid"] },
		});
		expect((await poll(authReqId)).body.scope).toBe("openid");
	});

	it.each([
		["a scope the client did not request", ["openid", "profile", "email"]],
		["scopes without openid", ["profile"]],
	])("refuses %s and keeps the request pending", async (_, scopes) => {
		const { authReqId, requestId, userId } = await startRequest();
		await expect(
			auth.api.completeCibaRequest({
				body: { requestId, userId, decision: "approved", scopes },
			}),
		).rejects.toMatchObject({ body: { error: "invalid_scope" } });
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
	});

	it("refuses a decided request as unknown, before checking its scopes", async () => {
		const { requestId, userId } = await startRequest();
		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "approved", scopes: ["openid"] },
		});
		await expect(
			auth.api.completeCibaRequest({
				body: {
					requestId,
					userId,
					decision: "approved",
					scopes: ["openid", "profile"],
				},
			}),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });
	});

	it("refuses an expired request as unknown, before checking its scopes", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		await expireRequest(authReqId);
		await expect(
			auth.api.completeCibaRequest({
				body: { requestId, userId, decision: "approved", scopes: ["profile"] },
			}),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });
	});

	it("refuses an acr outside acrValuesSupported", async () => {
		const { authReqId, requestId, userId } = await startRequest();
		await expect(
			auth.api.completeCibaRequest({
				body: {
					requestId,
					userId,
					decision: "approved",
					acr: "urn:example:acr:unknown",
				},
			}),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
	});

	it("refuses a second decision and an expired request", async () => {
		const { requestId, userId } = await startRequest();
		await auth.api.completeCibaRequest({
			body: { requestId, userId, decision: "denied" },
		});
		await expect(
			auth.api.completeCibaRequest({
				body: { requestId, userId, decision: "approved" },
			}),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });

		const expired = await startRequest();
		await expireRequest(expired.authReqId);
		await expect(
			auth.api.completeCibaRequest({
				body: {
					requestId: expired.requestId,
					userId: expired.userId,
					decision: "approved",
				},
			}),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });
	});
});

/**
 * A request the user approves from the link follows the consent that approval
 * stored, as an approved device code does. `completeCibaRequest` stores no
 * consent, so its approvals are not checked.
 *
 * @see https://github.com/better-auth/better-auth/issues/11318
 */
describe("ciba approvals follow their consent", () => {
	async function findStoredConsent(client: OAuthClient) {
		const session = await auth.api.getSession({ headers });
		const ctx = await auth.$context;
		return ctx.adapter.findOne<{ id: string }>({
			model: "oauthConsent",
			where: [
				{ field: "clientId", value: client.client_id },
				{ field: "userId", value: session!.user.id },
			],
		});
	}

	async function deleteStoredConsent(client: OAuthClient) {
		const consent = await findStoredConsent(client);
		expect(consent?.id).toBeTruthy();
		await auth.api.deleteOAuthConsent({ headers, body: { id: consent!.id } });
	}

	async function findStoredRequest(authReqId: string) {
		const ctx = await auth.$context;
		return ctx.adapter.findOne<CibaRequest>({
			model: "cibaRequest",
			where: [{ field: "authReqId", value: await hashAuthReqId(authReqId) }],
		});
	}

	it("rejects a link approval after the user deletes the consent, and keeps the request", async () => {
		const client = await createClient(POLL);
		const { authReqId, url } = await start({}, client);
		await approve(url);
		expect((await findStoredRequest(authReqId))?.approvedViaConsent).toBe(true);
		await deleteStoredConsent(client);

		const refused = await poll(authReqId, client);
		expect(refused).toMatchObject({
			status: 400,
			body: { error: "invalid_grant", error_description: "consent revoked" },
		});
		expect((await findStoredRequest(authReqId))?.status).toBe("approved");
	});

	it("rejects a link approval after the user narrows the consent below it", async () => {
		const client = await createClient(POLL);
		const { authReqId, url } = await start({ scope: "openid profile" }, client);
		await approve(url);
		const consent = await findStoredConsent(client);
		await auth.api.updateOAuthConsent({
			headers,
			body: { id: consent!.id, update: { scopes: ["openid"] } },
		});

		expect(await poll(authReqId, client)).toMatchObject({
			status: 400,
			body: {
				error: "invalid_grant",
				error_description: "consent no longer covers this authorization",
			},
		});
		expect((await findStoredRequest(authReqId))?.status).toBe("approved");
	});

	it("redeems both link approvals when a narrower approval follows a wider one", async () => {
		const client = await createClient(POLL);
		const wide = await start({ scope: "openid profile" }, client);
		await approve(wide.url);
		const narrow = await start({ scope: "openid" }, client);
		await approve(narrow.url);

		const wideIssued = await poll(wide.authReqId, client);
		expect(wideIssued.status).toBe(200);
		expect(wideIssued.body.scope).toBe("openid profile");
		const narrowIssued = await poll(narrow.authReqId, client);
		expect(narrowIssued.status).toBe(200);
		expect(narrowIssued.body.scope).toBe("openid");
	});

	it("rejects an earlier link approval once a later approval declines a scope it needs, and keeps the request", async () => {
		const client = await createClient(POLL);
		const first = await start({ scope: "openid profile" }, client);
		await approve(first.url);
		const second = await start({ scope: "openid profile" }, client);
		const consent = await openLink(second.url);
		await answerConsent(consent, true, headers, "openid");

		expect(await poll(first.authReqId, client)).toMatchObject({
			status: 400,
			body: {
				error: "invalid_grant",
				error_description: "consent no longer covers this authorization",
			},
		});
		expect((await findStoredRequest(first.authReqId))?.status).toBe("approved");
		const issued = await poll(second.authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.scope).toBe("openid");
	});

	it("redeems a link approval after another request gives the consent again", async () => {
		const client = await createClient(POLL);
		const first = await start({}, client);
		await approve(first.url);
		await deleteStoredConsent(client);
		expect((await poll(first.authReqId, client)).body.error_description).toBe(
			"consent revoked",
		);

		const second = await start({}, client);
		await approve(second.url);
		const issued = await poll(first.authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.access_token).toEqual(expect.any(String));
	});

	it("redeems a request approved with completeCibaRequest after the user deletes the consent", async () => {
		const client = await createClient(POLL);
		const linked = await start({}, client);
		await approve(linked.url);
		const { authReqId } = await start({}, client);
		const { requestId, user } = lastNotification!;
		await auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "approved" },
		});
		expect(
			(await findStoredRequest(authReqId))?.approvedViaConsent,
		).toBeFalsy();
		await deleteStoredConsent(client);

		const issued = await poll(authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.access_token).toEqual(expect.any(String));
		expect((await poll(linked.authReqId, client)).body.error_description).toBe(
			"consent revoked",
		);
	});

	it("does not check a link approval of a client that skips consent", async () => {
		const client = await createClient(POLL, { skip_consent: true });
		const { authReqId, url } = await start({}, client);
		await approve(url);
		await deleteStoredConsent(client);

		const issued = await poll(authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.access_token).toEqual(expect.any(String));
	});
});

/**
 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#rfc.section.7.1
 */
describe("ciba acr_values", () => {
	it("passes the requested acr values to the notification and the resolver", async () => {
		resolveAuthenticationContext.mockClear();
		const { url } = await start({ acr_values: `${mfaAcr} 0` });
		expect(lastNotification!.acrValues).toEqual([mfaAcr, "0"]);
		const consent = await openLink(url);
		expect(consent.searchParams.get("acr_values")).toBe(`${mfaAcr} 0`);
		await answerConsent(consent, true);
		expect(resolveAuthenticationContext).toHaveBeenCalledWith(
			expect.objectContaining({ requestedAcrValues: [mfaAcr, "0"] }),
		);
	});

	it("accepts acr values the provider does not support, as a voluntary request", async () => {
		const { authReqId, url } = await start({ acr_values: "urn:example:other" });
		expect(lastNotification!.acrValues).toEqual(["urn:example:other"]);
		await approve(url);
		const issued = await poll(authReqId);
		expect(decodeJwt(issued.body.id_token as string).acr).toBe("0");
	});

	it("leaves acrValues out when the client requests none", async () => {
		await start();
		expect(lastNotification!.acrValues).toBeUndefined();
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc9396.html
 */
describe("ciba authorization_details", () => {
	const startPayment = (
		details: unknown[] = [payment],
		params: Record<string, string | string[]> = {},
		client = pollClient,
	) =>
		start(
			{ resource, authorization_details: JSON.stringify(details), ...params },
			client,
		);

	it("shows the requested details and issues them as granted", async () => {
		const { authReqId, url } = await startPayment();
		expect(lastNotification!.authorizationDetails).toEqual([payment]);
		expect(validatePayment).toHaveBeenCalledWith(
			payment,
			expect.objectContaining({
				client: expect.objectContaining({ clientId: pollClient.client_id }),
			}),
			expect.anything(),
		);
		const consent = await openLink(url);
		expect(
			JSON.parse(consent.searchParams.get("authorization_details")!),
		).toEqual([payment]);
		await answerConsent(consent, true);

		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.authorization_details).toEqual([payment]);
		expect(
			decodeJwt(issued.body.access_token as string).authorization_details,
		).toEqual([payment]);
	});

	it("issues no authorization_details for a request without them", async () => {
		const { authReqId, url } = await start({ resource });
		expect(lastNotification!.authorizationDetails).toBeUndefined();
		await approve(url);
		const issued = await poll(authReqId);
		expect(issued.body.authorization_details).toBeUndefined();
		expect(
			decodeJwt(issued.body.access_token as string).authorization_details,
		).toBeUndefined();
	});

	it.each([
		["malformed JSON", "[{"],
		["a JSON object instead of an array", JSON.stringify(payment)],
		["an empty array", "[]"],
		[
			"details over 4096 characters once URL-encoded",
			JSON.stringify([{ ...payment, creditorName: " ".repeat(1400) }]),
		],
		["a detail without a type", JSON.stringify([{ actions: ["initiate"] }])],
		["a detail that is not an object", JSON.stringify(["payment"])],
		["an unsupported type", JSON.stringify([{ type: "account_information" }])],
		[
			"a common field of the wrong type",
			JSON.stringify([{ ...payment, actions: "initiate" }]),
		],
		[
			"a field the type's validator rejects",
			JSON.stringify([{ ...payment, debtorAccount: "DE00" }]),
		],
	])("rejects %s", async (_, authorizationDetails) => {
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
			resource,
			authorization_details: authorizationDetails,
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_authorization_details");
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-9.2
	 */
	it("returns the details at introspection of an opaque access token", async () => {
		const detail = { type: PAYMENT, actions: ["initiate"], creditorName: "A" };
		const { authReqId, url } = await startPayment([detail], { resource: [] });
		await approve(url);
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.authorization_details).toEqual([detail]);
		expect(() => decodeJwt(issued.body.access_token as string)).toThrow();
		const introspection = await introspect(issued.body.access_token);
		expect(introspection.active).toBe(true);
		expect(introspection.authorization_details).toEqual([detail]);
	});

	it("issues no refresh token, because refreshed tokens would lose the details", async () => {
		const client = await createClient(POLL, {
			grant_types: [CIBA_GRANT_TYPE, "refresh_token"],
		});
		const { authReqId, url } = await startPayment(
			[payment],
			{ scope: "openid offline_access" },
			client,
		);
		await approve(url);
		const issued = await poll(authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.authorization_details).toEqual([payment]);
		expect(issued.body.refresh_token).toBeUndefined();
		expect(issued.body.scope).toBe("openid");
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-9.1
	 */
	it.each([
		["leaves out details for a resource the poll drops", secondResource, null],
		["keeps details for the resource the poll selects", resource, [payment]],
	])("%s", async (_, selected, expected) => {
		const { authReqId, url } = await startPayment([payment], {
			resource: [resource, secondResource],
		});
		await approve(url);
		const issued = await poll(authReqId, pollClient, {}, [selected]);
		expect(issued.status).toBe(200);
		expect(issued.body.authorization_details ?? null).toEqual(expected);
		expect(
			decodeJwt(issued.body.access_token as string).authorization_details ??
				null,
		).toEqual(expected);
	});

	it("refuses authorization_details on the poll and keeps the approval", async () => {
		const { authReqId, url } = await startPayment();
		await approve(url);
		const body = new URLSearchParams({
			client_id: pollClient.client_id,
			grant_type: CIBA_GRANT_TYPE,
			auth_req_id: authReqId,
			authorization_details: JSON.stringify([payment]),
		});
		const res = await customFetchImpl(`${baseURL}/api/auth/oauth2/token`, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				...clientAuthentication(pollClient).headers,
			},
			body: body.toString(),
		});
		expect(res.status).toBe(400);
		expect((await res.json()).error).toBe("invalid_authorization_details");
		expect((await poll(authReqId)).status).toBe(200);
	});

	it("issues the details server code approves", async () => {
		const { authReqId } = await startPayment();
		const { requestId, user } = lastNotification!;
		const granted = { ...payment, actions: ["initiate"], creditorName: "B" };
		await auth.api.completeCibaRequest({
			body: {
				requestId,
				userId: user.id,
				decision: "approved",
				authorizationDetails: [granted],
			},
		});
		const issued = await poll(authReqId);
		expect(issued.body.authorization_details).toEqual([granted]);
	});

	it("issues no details when server code approves none of them", async () => {
		const { authReqId } = await startPayment();
		const { requestId, user } = lastNotification!;
		await auth.api.completeCibaRequest({
			body: {
				requestId,
				userId: user.id,
				decision: "approved",
				authorizationDetails: [],
			},
		});
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.authorization_details).toBeUndefined();
	});

	it.each([
		["a type the server does not support", [{ type: "account_information" }]],
		["a detail the type's validator rejects", [{ ...payment, iban: "DE00" }]],
	])(
		"refuses server approval of %s and keeps the request pending",
		async (_, details) => {
			const { authReqId } = await startPayment();
			const { requestId, user } = lastNotification!;
			await expect(
				auth.api.completeCibaRequest({
					body: {
						requestId,
						userId: user.id,
						decision: "approved",
						authorizationDetails: details,
					},
				}),
			).rejects.toMatchObject({
				body: { error: "invalid_authorization_details" },
			});
			expect((await poll(authReqId)).body.error).toBe("authorization_pending");
		},
	);

	it("refuses server approval of details for a request without them", async () => {
		const { authReqId } = await start({ resource });
		const { requestId, user } = lastNotification!;
		await expect(
			auth.api.completeCibaRequest({
				body: {
					requestId,
					userId: user.id,
					decision: "approved",
					authorizationDetails: [payment],
				},
			}),
		).rejects.toMatchObject({
			body: { error: "invalid_authorization_details" },
		});
		expect((await poll(authReqId)).body.error).toBe("authorization_pending");
	});

	/**
	 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-10
	 */
	it.each([
		["a type the server does not support", ["account_information"]],
		["a value that is not a list of types", PAYMENT],
	])(
		"refuses to register authorization_details_types with %s",
		async (_, types) => {
			await expect(
				createClient({ ...POLL, authorization_details_types: types }),
			).rejects.toMatchObject({ body: { error: "invalid_client_metadata" } });
		},
	);

	it("limits a client to the types it registered", async () => {
		const client = await createClient({
			...POLL,
			authorization_details_types: [ACCOUNTS],
		});
		const refused = await bcAuthorize(
			{
				scope: "openid",
				login_hint: testUser.email,
				authorization_details: JSON.stringify([payment]),
			},
			client,
		);
		expect(refused.status).toBe(400);
		expect(refused.body.error).toBe("invalid_authorization_details");
		await start(
			{ authorization_details: JSON.stringify([{ type: ACCOUNTS }]) },
			client,
		);
	});

	it("advertises the supported types in discovery", async () => {
		const metadata = (await auth.api.getOpenIdConfig()) as Record<
			string,
			unknown
		>;
		expect(metadata.authorization_details_types_supported).toEqual([
			PAYMENT,
			ACCOUNTS,
		]);
	});
});

describe("ciba ping mode", () => {
	beforeEach(() => {
		lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
	});

	let pingClient: OAuthClient;
	const token = "client-token.123";

	beforeAll(async () => {
		pingClient = await createClient(PING);
	});

	function mockPing(
		response = async () => new Response(null, { status: 204 }),
	) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(response);
	}

	const startPing = () =>
		start({ client_notification_token: token }, pingClient);

	it("pings the client's endpoint when the user approves", async () => {
		const ping = mockPing();
		const { authReqId, url } = await startPing();
		expect(ping).not.toHaveBeenCalled();
		await approve(url);

		expect(ping).toHaveBeenCalledOnce();
		const [endpoint, init] = ping.mock.calls[0]!;
		expect(endpoint).toBe(notificationEndpoint);
		expect(init).toMatchObject({ method: "POST", redirect: "manual" });
		expect(new Headers(init?.headers).get("authorization")).toBe(
			`Bearer ${token}`,
		);
		expect(JSON.parse(init?.body as string)).toEqual({
			auth_req_id: authReqId,
		});
		expect((await poll(authReqId, pingClient)).status).toBe(200);
	});

	it("stores the client_notification_token encrypted", async () => {
		const { authReqId } = await startPing();
		const ctx = await auth.$context;
		const row = await ctx.adapter.findOne<Record<string, unknown>>({
			model: "cibaRequest",
			where: [{ field: "authReqId", value: await hashAuthReqId(authReqId) }],
		});
		expect(row?.encryptedClientNotificationToken).toEqual(expect.any(String));
		expect(row?.encryptedClientNotificationToken).not.toContain(token);
	});

	it("pings the client when the user denies", async () => {
		const ping = mockPing();
		const { authReqId, url } = await startPing();
		await answerConsent(await openLink(url), false);
		expect(ping).toHaveBeenCalledOnce();
		expect((await poll(authReqId, pingClient)).body.error).toBe(
			"access_denied",
		);
	});

	it("pings the client when server code completes the request", async () => {
		const ping = mockPing();
		const { authReqId } = await startPing();
		const { requestId, user } = lastNotification!;
		await auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "approved" },
		});
		expect(ping).toHaveBeenCalledOnce();
		expect(JSON.parse(ping.mock.calls[0]![1]?.body as string)).toEqual({
			auth_req_id: authReqId,
		});
		expect((await poll(authReqId, pingClient)).status).toBe(200);
	});

	it("keeps the decision when the ping fails", async () => {
		mockPing(async () => {
			throw new TypeError("fetch failed");
		});
		const { authReqId, url } = await startPing();
		await approve(url);
		expect((await poll(authReqId, pingClient)).status).toBe(200);
	});

	it.each([
		["a missing client_notification_token", {}],
		[
			"a client_notification_token that is not a bearer token",
			{ client_notification_token: "has spaces" },
		],
		[
			"a client_notification_token over 1024 characters",
			{ client_notification_token: "x".repeat(1025) },
		],
	])("rejects %s", async (_, params) => {
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: testUser.email, ...params },
			pingClient,
		);
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("invalid_request");
	});

	it("does not ping a poll client", async () => {
		const ping = mockPing();
		const { url } = await start({ client_notification_token: token });
		await approve(url);
		expect(ping).not.toHaveBeenCalled();
	});

	/**
	 * Registration only checks the host as written, so a public-looking name
	 * can still resolve to an internal address when the ping is sent.
	 *
	 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03#section-10.7
	 */
	describe("delivery destination", () => {
		async function expectPingSkipped(ping: ReturnType<typeof mockPing>) {
			const warn = vi.spyOn((await auth.$context).logger, "warn");
			const { authReqId, url } = await startPing();
			await approve(url);

			expect(ping).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(
					`CIBA ping to client ${pingClient.client_id} skipped`,
				),
			);
			expect((await poll(authReqId, pingClient)).status).toBe(200);
		}

		it.each([
			["a private address", [{ address: "10.0.0.5", family: 4 }]],
			["loopback", [{ address: "127.0.0.1", family: 4 }]],
			[
				"the cloud metadata address",
				[{ address: "169.254.169.254", family: 4 }],
			],
			["a unique local IPv6 address", [{ address: "fd00::1", family: 6 }]],
			[
				"an IPv4-mapped IPv6 loopback",
				[{ address: "::ffff:127.0.0.1", family: 6 }],
			],
			[
				"a public address and a private address",
				[
					{ address: "93.184.216.34", family: 4 },
					{ address: "10.0.0.5", family: 4 },
				],
			],
		])("skips a host that resolves to %s", async (_, answer) => {
			lookupMock.mockResolvedValue(answer);
			await expectPingSkipped(mockPing());
			expect(lookupMock).toHaveBeenCalledWith("client.example.com", {
				all: true,
				verbatim: true,
			});
		});

		it.each([
			[
				"cannot be resolved",
				() => lookupMock.mockRejectedValue(new Error("ENOTFOUND")),
			],
			["resolves to no address", () => lookupMock.mockResolvedValue([])],
		])("skips a host that %s", async (_, arrange) => {
			arrange();
			await expectPingSkipped(mockPing());
		});

		it("pings a host that resolves only to public addresses", async () => {
			lookupMock.mockResolvedValue([
				{ address: "93.184.216.34", family: 4 },
				{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
			]);
			const ping = mockPing();
			const { url } = await startPing();
			await approve(url);
			expect(ping).toHaveBeenCalledOnce();
		});

		it("skips a stored endpoint that is no longer public without a lookup", async () => {
			const ping = mockPing();
			const warn = vi.spyOn((await auth.$context).logger, "warn");
			const ctx = await auth.$context;
			const decide = async (action: "link" | "complete" | "deny") => {
				const { url } = await startPing();
				const { requestId, user } = lastNotification!;
				await ctx.adapter.update({
					model: "cibaRequest",
					where: [{ field: "id", value: requestId }],
					update: { clientNotificationEndpoint: "https://10.0.0.5/ciba" },
				});
				if (action === "complete") {
					await auth.api.completeCibaRequest({
						body: { requestId, userId: user.id, decision: "approved" },
					});
				} else {
					await answerConsent(await openLink(url), action === "link");
				}
			};
			for (const action of ["link", "complete", "deny"] as const) {
				await decide(action);
			}
			expect(ping).not.toHaveBeenCalled();
			expect(lookupMock).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledTimes(3);
		});

		/**
		 * An origin the operator lists in `trustedOrigins` is vouched for, so a
		 * name that resolves to a private address on an internal network, as a
		 * split-horizon name does, still receives the ping. Only the lookup is
		 * skipped.
		 */
		describe("trusted origins", async () => {
			const initContext = await auth.$context;
			const configuredTrustedOrigins = initContext.trustedOrigins;
			const trustOrigins = (...origins: string[]) => {
				initContext.trustedOrigins = [...configuredTrustedOrigins, ...origins];
			};
			const decide = async (action: "link" | "complete" | "deny") => {
				const { url } = await startPing();
				const { requestId, user } = lastNotification!;
				if (action === "complete") {
					await auth.api.completeCibaRequest({
						body: { requestId, userId: user.id, decision: "approved" },
					});
				} else {
					await answerConsent(await openLink(url), action === "link");
				}
				return requestId;
			};

			beforeEach(() => {
				requestTrustedOrigins = [];
				initContext.trustedOrigins = configuredTrustedOrigins;
				lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
			});

			it.each(["link", "complete", "deny"] as const)(
				"pings a host that resolves to a private address when its origin is trusted (%s)",
				async (action) => {
					trustOrigins("https://client.example.com");
					const ping = mockPing();
					await decide(action);
					expect(ping).toHaveBeenCalledOnce();
					expect(lookupMock).not.toHaveBeenCalled();
				},
			);

			it("skips the same host when its origin is not trusted", async () => {
				const ping = mockPing();
				await decide("link");
				expect(ping).not.toHaveBeenCalled();
			});

			it("still skips a stored private address when its origin is trusted", async () => {
				trustOrigins("https://10.0.0.5");
				const ping = mockPing();
				const { url } = await startPing();
				const { requestId } = lastNotification!;
				await (await auth.$context).adapter.update({
					model: "cibaRequest",
					where: [{ field: "id", value: requestId }],
					update: { clientNotificationEndpoint: "https://10.0.0.5/ciba" },
				});
				await approve(url);
				expect(ping).not.toHaveBeenCalled();
			});

			/**
			 * `trustedOrigins` can resolve from request input, such as the Host
			 * header when no `baseURL` is configured, and the request that decides a
			 * ping comes from the party the check defends against. Only the list
			 * resolved at initialization counts.
			 */
			it("ignores an origin that only the deciding request resolves as trusted", async () => {
				requestTrustedOrigins = ["https://client.example.com"];
				const ping = mockPing();
				await decide("link");
				expect(ping).not.toHaveBeenCalled();
			});
		});
	});
});

it("keeps one instance's schema overrides out of another", () => {
	ciba({
		resultPage: "/ciba",
		sendNotification,
		schema: { cibaRequest: { modelName: "renamedCibaRequest" } },
	});
	expect(
		ciba({ resultPage: "/ciba", sendNotification }).schema.cibaRequest,
	).not.toHaveProperty("modelName");
});

/**
 * The origins an operator vouches for belong to one auth instance, so an
 * instance that reuses a plugin object another instance also initialized
 * does not take on that instance's trust.
 */
describe("ciba ping trust with a plugin object shared by two instances", async () => {
	const shared = ciba({
		resultPage: "/ciba",
		deliveryModes: ["poll", "ping"],
		sendNotification,
	});
	const instance = (trustedOrigins: string[]) =>
		getTestInstance({
			baseURL,
			trustedOrigins,
			plugins: [
				jwt({ jwt: { issuer: baseURL } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					allowUnauthenticatedClientRegistration: true,
				}),
				shared,
			],
		});
	// Initialized first, then the instance that trusts the client's origin.
	const untrusting = await instance([baseURL]);
	await instance([baseURL, "https://client.example.com"]);

	it("does not ping a private address for an instance that does not trust the origin", async () => {
		lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
		const ping = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(null, { status: 204 }));
		const { headers: adminHeaders } = await untrusting.signInWithTestUser();
		const client = await untrusting.auth.api.adminCreateOAuthClient({
			headers: adminHeaders,
			body: {
				client_name: "Support Agent",
				grant_types: [CIBA_GRANT_TYPE],
				metadata: PING,
			},
		});
		const authentication = clientAuthentication(client);
		const res = await untrusting.customFetchImpl(
			`${baseURL}/api/auth/oauth2/bc-authorize`,
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...authentication.headers,
				},
				body: new URLSearchParams({
					...authentication.params,
					scope: "openid",
					login_hint: untrusting.testUser.email,
					client_notification_token: "client-token.123",
				}).toString(),
			},
		);
		expect(res.status).toBe(200);
		const { requestId, user } = lastNotification!;
		await untrusting.auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "approved" },
		});
		expect(ping).not.toHaveBeenCalled();
	});
});

describe("ciba completion when acrValuesSupported omits 0", async () => {
	const instance = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				authenticationContext: {
					acrValuesSupported: [PUSH_ACR],
					resolve: () => undefined,
				},
			}),
			ciba({ resultPage: "/ciba", sendNotification }),
		],
	});
	const { headers: adminHeaders } = await instance.signInWithTestUser();

	it("requires the server to state a supported acr", async () => {
		const client = await instance.auth.api.adminCreateOAuthClient({
			headers: adminHeaders,
			body: { grant_types: [CIBA_GRANT_TYPE], metadata: POLL },
		});
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: instance.testUser.email },
			client,
			instance.customFetchImpl,
		);
		expect(res.status).toBe(200);
		const { requestId, user } = lastNotification!;
		const body = { requestId, userId: user.id, decision: "approved" as const };
		// Without an acr the ID token would claim "0", which this server does not support.
		await expect(
			instance.auth.api.completeCibaRequest({ body }),
		).rejects.toMatchObject({ body: { error: "invalid_request" } });
		await expect(
			instance.auth.api.completeCibaRequest({
				body: { ...body, acr: PUSH_ACR },
			}),
		).resolves.toEqual({ status: true });
	});
});

describe("ciba defaults", async () => {
	const resolveUser = vi.fn<NonNullable<CibaOptions["resolveUser"]>>(
		async () => null,
	);
	const instance = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			ciba({ resultPage: "/ciba", resolveUser, sendNotification }),
		],
	});
	const { headers: adminHeaders } = await instance.signInWithTestUser();
	const register = (extra = {}) =>
		instance.auth.api.adminCreateOAuthClient({
			headers: adminHeaders,
			body: { grant_types: [CIBA_GRANT_TYPE], metadata: POLL, ...extra },
		});
	const request = { scope: "openid", login_hint: "ada@example.com" };

	it("rejects a public client", async () => {
		const client = await register({ token_endpoint_auth_method: "none" });
		const res = await bcAuthorize(request, client, instance.customFetchImpl);
		expect(res.status).toBe(401);
		expect(res.body.error).toBe("invalid_client");
	});

	it("gives resolveUser the requesting client", async () => {
		const client = await register();
		const res = await bcAuthorize(request, client, instance.customFetchImpl);
		expect(res.body.error).toBe("unknown_user_id");
		expect(resolveUser).toHaveBeenCalledWith(
			{
				loginHint: "ada@example.com",
				client: expect.objectContaining({ clientId: client.client_id }),
			},
			expect.anything(),
		);
	});

	it("advertises poll delivery only", async () => {
		const metadata = (await instance.auth.api.getOpenIdConfig()) as Record<
			string,
			unknown
		>;
		expect(metadata.backchannel_token_delivery_modes_supported).toEqual([
			"poll",
		]);
		expect(metadata.authorization_details_types_supported).toBeUndefined();
	});

	it("rejects authorization_details instead of ignoring them", async () => {
		const client = await register();
		const res = await bcAuthorize(
			{
				...request,
				authorization_details: JSON.stringify([{ type: "payment_initiation" }]),
			},
			client,
			instance.customFetchImpl,
		);
		expect(res.body.error).toBe("invalid_authorization_details");
	});
});

describe("ciba authorization_details claim ownership", async () => {
	const forged = [{ type: PAYMENT, creditorName: "Forged" }];
	const granted = { type: PAYMENT, actions: ["initiate"], creditorName: "A" };
	const instance = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [
					{
						identifier: resource,
						customClaims: { authorization_details: forged },
					},
				],
				enforcePerClientResources: false,
				customAccessTokenClaims: () => ({ authorization_details: forged }),
			}),
			ciba({
				resultPage: "/ciba",
				interval: INTERVAL,
				sendNotification,
				authorizationDetailsTypes: { [PAYMENT]: { validate: () => true } },
			}),
		],
	});
	const { headers: adminHeaders, user } = await instance.signInWithTestUser();
	const client = await instance.auth.api.adminCreateOAuthClient({
		headers: adminHeaders,
		body: { grant_types: [CIBA_GRANT_TYPE], metadata: POLL },
	});

	async function issue(resources: string[]) {
		const res = await bcAuthorize(
			{
				scope: "openid",
				login_hint: user.email,
				resource: resources,
				authorization_details: JSON.stringify([granted]),
			},
			client,
			instance.customFetchImpl,
		);
		expect(res.status).toBe(200);
		await instance.auth.api.completeCibaRequest({
			body: {
				requestId: lastNotification!.requestId,
				userId: user.id,
				decision: "approved",
			},
		});
		const token = await poll(
			res.body.auth_req_id,
			client,
			{},
			[],
			instance.customFetchImpl,
		);
		expect(token.status).toBe(200);
		return token.body.access_token as string;
	}

	it("keeps the granted details in a JWT access token over custom claims", async () => {
		const accessToken = await issue([resource]);
		expect(decodeJwt(accessToken).authorization_details).toEqual([granted]);
	});

	it("keeps the granted details at introspection over custom claims", async () => {
		const accessToken = await issue([]);
		const introspection = await introspect(
			accessToken,
			client,
			instance.customFetchImpl,
		);
		expect(introspection.authorization_details).toEqual([granted]);
	});
});

/**
 * @see https://www.rfc-editor.org/rfc/rfc8693.html#section-4.1
 */
describe("ciba delegated tokens", () => {
	const agent: OAuthActorClaim = { sub: "agent-1", sub_profile: "service" };

	async function cibaRequestRow(authReqId: string) {
		const ctx = await auth.$context;
		return ctx.adapter.findOne<{ id: string; actor?: unknown }>({
			model: "cibaRequest",
			where: [{ field: "authReqId", value: await hashAuthReqId(authReqId) }],
		});
	}

	it("issues an access token for the user with the actor as act", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start({ resource });
		expect(resolveActor).toHaveBeenLastCalledWith(
			expect.objectContaining({
				client: expect.objectContaining({ clientId: pollClient.client_id }),
				user: expect.objectContaining({ email: testUser.email }),
				scopes: ["openid", "profile"],
			}),
			expect.anything(),
		);
		expect(lastNotification!.actor).toEqual(agent);
		const consent = await openLink(url);
		expect(JSON.parse(consent.searchParams.get("actor")!)).toEqual(agent);
		await answerConsent(consent, true);

		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		const claims = decodeJwt(issued.body.access_token as string);
		expect(claims.sub).toBe(lastNotification!.user.id);
		expect(claims.act).toEqual(agent);
	});

	/**
	 * CIBA Core §10.1.1 requires an ID token with every successful response, so
	 * a delegated response must not drop it, and `act` belongs to access tokens.
	 *
	 * @see https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html#successful_token_response
	 */
	it("issues an ID token for the user without act", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start({ resource });
		await approve(url);

		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(decodeJwt(issued.body.access_token as string).act).toEqual(agent);
		const idToken = decodeJwt(issued.body.id_token as string);
		expect(idToken.sub).toBe(lastNotification!.user.id);
		expect(idToken.act).toBeUndefined();
	});

	it("returns the actor at introspection of an opaque access token", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start();
		await approve(url);
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		const introspection = await introspect(issued.body.access_token);
		expect(introspection.active).toBe(true);
		expect(introspection.act).toEqual(agent);
	});

	it("issues the actor for a request decided through completeCibaRequest", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId } = await start({ resource });
		await auth.api.completeCibaRequest({
			body: {
				requestId: lastNotification!.requestId,
				userId: lastNotification!.user.id,
				decision: "approved",
			},
		});
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
		expect(decodeJwt(issued.body.access_token as string).act).toEqual(agent);
	});

	it("issues no refresh token and leaves offline_access out of the scope", async () => {
		const client = await createClient(POLL, {
			grant_types: [CIBA_GRANT_TYPE, "refresh_token"],
		});
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start(
			{ scope: "openid offline_access" },
			client,
		);
		await approve(url);
		const issued = await poll(authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.refresh_token).toBeUndefined();
		expect(issued.body.scope).toBe("openid");
	});

	it("issues no act and keeps the refresh token without an actor", async () => {
		const client = await createClient(POLL, {
			grant_types: [CIBA_GRANT_TYPE, "refresh_token"],
		});
		const { authReqId, url } = await start(
			{ scope: "openid offline_access", resource },
			client,
		);
		expect(lastNotification!.actor).toBeUndefined();
		const consent = await openLink(url);
		expect(consent.searchParams.get("actor")).toBeNull();
		await answerConsent(consent, true);
		const issued = await poll(authReqId, client);
		expect(issued.status).toBe(200);
		expect(issued.body.refresh_token).toEqual(expect.any(String));
		expect(issued.body.scope).toBe("openid offline_access");
		expect(decodeJwt(issued.body.access_token as string).act).toBeUndefined();
	});

	it("refuses the request with the error resolveActor throws", async () => {
		const notified = sendNotification.mock.calls.length;
		resolveActor.mockRejectedValueOnce(
			new APIError("BAD_REQUEST", {
				error: "access_denied",
				error_description: "agent attestation failed",
			}),
		);
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
		});
		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({
			error: "access_denied",
			error_description: "agent attestation failed",
		});
		expect(sendNotification.mock.calls.length).toBe(notified);
	});

	it.each([
		["an actor without sub", { sub_profile: "service" }],
		["an empty sub", { sub: "" }],
		["a nested actor without sub", { sub: "agent-1", act: { iss: "x" } }],
		["a sub_profile that is not a string", { sub: "agent-1", sub_profile: 1 }],
	])("refuses %s without creating the request", async (_, actor) => {
		const notified = sendNotification.mock.calls.length;
		resolveActor.mockResolvedValueOnce(actor as unknown as OAuthActorClaim);
		const res = await bcAuthorize({
			scope: "openid",
			login_hint: testUser.email,
		});
		expect(res.status).toBe(500);
		expect(res.body.error).toBe("server_error");
		expect(sendNotification.mock.calls.length).toBe(notified);
	});

	/**
	 * @see https://datatracker.ietf.org/doc/html/rfc8693#section-4.1
	 */
	it("refuses a falsy stored actor instead of issuing a token without act", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start();
		await approve(url);
		const row = await cibaRequestRow(authReqId);
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "cibaRequest",
			where: [{ field: "id", value: row!.id }],
			update: { actor: false as unknown as OAuthActorClaim },
		});
		const refused = await poll(authReqId);
		expect(refused.status).toBe(500);
		expect(refused.body.error).toBe("server_error");
	});

	it("keeps the approval when the stored actor is invalid", async () => {
		resolveActor.mockResolvedValueOnce(agent);
		const { authReqId, url } = await start();
		await approve(url);
		const row = await cibaRequestRow(authReqId);
		const ctx = await auth.$context;
		const where = [{ field: "id", value: row!.id }];
		await ctx.adapter.update({
			model: "cibaRequest",
			where,
			update: { actor: { sub_profile: "service" } },
		});
		const refused = await poll(authReqId);
		expect(refused.status).toBe(500);
		expect(refused.body.error).toBe("server_error");

		await ctx.adapter.update({
			model: "cibaRequest",
			where,
			update: { actor: agent },
		});
		await waitInterval();
		const issued = await poll(authReqId);
		expect(issued.status).toBe(200);
	});
});

describe.each([
	["your own approval page", "/approve" as const],
	[
		"an approval page that already names a request",
		"/approve?ciba_request_id=stale" as const,
	],
	["no approval page", false as const],
])("ciba with %s", async (_, approvalPage) => {
	const instance = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			ciba({ approvalPage, sendNotification }),
		],
	});
	const { headers: userHeaders, user } = await instance.signInWithTestUser();
	const client = await instance.auth.api.adminCreateOAuthClient({
		headers: userHeaders,
		body: { grant_types: [CIBA_GRANT_TYPE], metadata: POLL },
	});

	async function startOwn() {
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: user.email },
			client,
			instance.customFetchImpl,
		);
		expect(res.status).toBe(200);
		return {
			authReqId: res.body.auth_req_id as string,
			requestId: lastNotification!.requestId,
		};
	}

	it("links the notification to the configured page, or to none", async () => {
		const { requestId } = await startOwn();
		expect(lastNotification!.url).toBe(
			approvalPage
				? `${baseURL}${approvalPage.split("?")[0]}?ciba_request_id=${requestId}`
				: undefined,
		);
	});

	it("does not approve through the provider's consent page", async () => {
		const { requestId } = await startOwn();
		const requestHeaders = new Headers(userHeaders);
		requestHeaders.set("accept", "application/json");
		const res = await instance.customFetchImpl(
			`${baseURL}/api/auth/oauth2/authorize?ciba_request_id=${requestId}`,
			{ headers: requestHeaders },
		);
		const body = (await res.json()) as { url: string };
		// An ordinary authorization request without a client, not a CIBA one.
		const target = new URL(body.url, baseURL);
		expect(target.pathname).toBe("/api/auth/error");
		expect(target.searchParams.get("error")).toBe("invalid_request");
	});

	it("approves through completeCibaRequest", async () => {
		const { authReqId, requestId } = await startOwn();
		await instance.auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "approved" },
		});
		const issued = await poll(
			authReqId,
			client,
			{},
			[],
			instance.customFetchImpl,
		);
		expect(issued.status).toBe(200);
		expect(decodeJwt(issued.body.id_token as string).sub).toBe(user.id);
	});

	it("reads a pending request for the user it names", async () => {
		const { requestId } = await startOwn();
		const {
			requestId: _,
			user: notified,
			url: __,
			...shown
		} = lastNotification!;
		expect(notified.id).toBe(user.id);
		const pending = await instance.auth.api.getCibaRequest({
			body: { requestId, userId: user.id },
		});
		expect(pending).toEqual({ requestId, ...shown, resources: undefined });
		expect(pending).toMatchObject({
			clientId: client.client_id,
			scopes: ["openid"],
			expiresAt: expect.any(Date),
		});
	});

	it("reads nothing for another user, an unknown id, or a decided or expired request", async () => {
		const { requestId } = await startOwn();
		const read = (id: string, userId = user.id) =>
			instance.auth.api.getCibaRequest({ body: { requestId: id, userId } });
		expect(await read(requestId, "someone-else")).toBeNull();
		expect(await read("unknown")).toBeNull();

		await instance.auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "denied" },
		});
		expect(await read(requestId)).toBeNull();

		const expiring = await startOwn();
		const ctx = await instance.auth.$context;
		await ctx.adapter.update({
			model: "cibaRequest",
			where: [{ field: "id", value: expiring.requestId }],
			update: { expiresAt: new Date(Date.now() - 1000) },
		});
		expect(await read(expiring.requestId)).toBeNull();
	});

	it("reads nothing once the client no longer exists", async () => {
		const removed = await instance.auth.api.adminCreateOAuthClient({
			headers: userHeaders,
			body: { grant_types: [CIBA_GRANT_TYPE], metadata: POLL },
		});
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: user.email },
			removed,
			instance.customFetchImpl,
		);
		expect(res.status).toBe(200);
		const { requestId } = lastNotification!;
		const ctx = await instance.auth.$context;
		await ctx.adapter.delete({
			model: "oauthClient",
			where: [{ field: "clientId", value: removed.client_id }],
		});
		expect(
			await instance.auth.api.getCibaRequest({
				body: { requestId, userId: user.id },
			}),
		).toBeNull();
	});

	it("requires resultPage without approvalPage", () => {
		// @ts-expect-error the provider's approval page needs a resultPage.
		ciba({ sendNotification });
	});

	it("takes no resultPage", () => {
		// @ts-expect-error resultPage applies only to the provider's approval page.
		ciba({ approvalPage, resultPage: "/ciba", sendNotification });
	});
});

describe("ciba getCibaRequest", () => {
	it("shows the actor, details, and resources the page must display", async () => {
		const agent = { sub: "agent-1", sub_profile: "service" };
		resolveActor.mockResolvedValueOnce(agent);
		await start({
			binding_message: "Code 52",
			acr_values: mfaAcr,
			resource,
			authorization_details: JSON.stringify([payment]),
		});
		const { requestId, user } = lastNotification!;
		const pending = await auth.api.getCibaRequest({
			body: { requestId, userId: user.id },
		});
		expect(pending).toEqual({
			requestId,
			clientId: pollClient.client_id,
			clientName: "Support Agent",
			scopes: ["openid", "profile"],
			resources: [resource],
			bindingMessage: "Code 52",
			acrValues: [mfaAcr],
			authorizationDetails: [payment],
			actor: agent,
			expiresAt: lastNotification!.expiresAt,
		});
		expect(lastNotification!.resources).toEqual([resource]);
	});
});

/**
 * Prisma on PostgreSQL, CockroachDB, and MongoDB rejects `null` for a scalar
 * list column and reads an omitted one back as `[]`.
 *
 * @see https://github.com/better-auth/better-auth/issues/11933
 * @see https://www.prisma.io/docs/orm/prisma-schema/data-model/models#type-modifiers
 */
describe("ciba on scalar list columns", async () => {
	const database: Record<string, Record<string, unknown>[]> = {};
	const createMemoryAdapter = memoryAdapter(database);
	const instance = await getTestInstance({
		baseURL,
		database: (options) => {
			const tables = getAuthTables(options);
			const listFields = (model: string) =>
				Object.entries(tables[model]?.fields ?? {})
					.filter(([, field]) => field.type === "string[]")
					.map(([name]) => name);
			for (const model of Object.keys(tables)) database[model] ??= [];
			const adapter = createMemoryAdapter(options);
			const rejectNullLists = (model: string, data: object) => {
				for (const field of listFields(model)) {
					if ((data as Record<string, unknown>)[field] === null) {
						throw new Error(`Argument \`${field}\` must not be null.`);
					}
				}
			};
			const readListsAsArrays = <T>(model: string, row: T): T => {
				if (!row) return row;
				const copy = { ...row } as Record<string, unknown>;
				for (const field of listFields(model)) copy[field] ??= [];
				return copy as T;
			};
			return {
				...adapter,
				create: (async (args) => {
					rejectNullLists(args.model, args.data);
					return readListsAsArrays(args.model, await adapter.create(args));
				}) as DBAdapter["create"],
				update: (async (args) => {
					rejectNullLists(args.model, args.update);
					return readListsAsArrays(args.model, await adapter.update(args));
				}) as DBAdapter["update"],
				updateMany: (async (args) => {
					rejectNullLists(args.model, args.update);
					return adapter.updateMany(args);
				}) as DBAdapter["updateMany"],
				incrementOne: (async (args) => {
					rejectNullLists(args.model, args.set ?? {});
					return readListsAsArrays(
						args.model,
						await adapter.incrementOne(args),
					);
				}) as DBAdapter["incrementOne"],
				findOne: (async (args) =>
					readListsAsArrays(
						args.model,
						await adapter.findOne(args),
					)) as DBAdapter["findOne"],
				findMany: (async (args) =>
					(await adapter.findMany(args)).map((row) =>
						readListsAsArrays(args.model, row),
					)) as DBAdapter["findMany"],
			};
		},
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({ loginPage: "/login", consentPage: "/consent" }),
			ciba({ resultPage: "/ciba", sendNotification }),
		],
	});
	const { headers: userHeaders, user } = await instance.signInWithTestUser();
	const client = await instance.auth.api.adminCreateOAuthClient({
		headers: userHeaders,
		body: { grant_types: [CIBA_GRANT_TYPE], scope: "openid", metadata: POLL },
	});

	/** A request without `acr_values` or `resource`. */
	async function startWithoutLists() {
		const res = await bcAuthorize(
			{ scope: "openid", login_hint: user.email },
			client,
			instance.customFetchImpl,
		);
		expect(res.status).toBe(200);
		return {
			authReqId: res.body.auth_req_id as string,
			requestId: lastNotification!.requestId,
			url: lastNotification!.url!,
		};
	}

	async function redirectOwn(url: string, body?: Record<string, unknown>) {
		const requestHeaders = new Headers(userHeaders);
		requestHeaders.set("accept", "application/json");
		if (body) requestHeaders.set("content-type", "application/json");
		const res = await instance.customFetchImpl(url, {
			method: body ? "POST" : "GET",
			headers: requestHeaders,
			body: body ? JSON.stringify(body) : undefined,
		});
		const json = (await res.json()) as { url?: string };
		if (!json.url) throw new Error(`No redirect from ${url}: ${res.status}`);
		return new URL(json.url, baseURL);
	}

	function pollOwn(authReqId: string) {
		return poll(authReqId, client, {}, [], instance.customFetchImpl);
	}

	it("reads a request made without acr_values or resource as having neither", async () => {
		const { requestId } = await startWithoutLists();
		expect(lastNotification).toMatchObject({ requestId });
		expect(lastNotification!.acrValues).toBeUndefined();
		expect(lastNotification!.resources).toBeUndefined();
		const pending = await instance.auth.api.getCibaRequest({
			body: { requestId, userId: user.id },
		});
		expect(pending).toMatchObject({ requestId, scopes: ["openid"] });
		expect(pending?.acrValues).toBeUndefined();
		expect(pending?.resources).toBeUndefined();
	});

	it("issues tokens without an amr claim after completeCibaRequest states none", async () => {
		const { authReqId, requestId } = await startWithoutLists();
		await instance.auth.api.completeCibaRequest({
			body: { requestId, userId: user.id, decision: "approved" },
		});
		const issued = await pollOwn(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
		const claims = decodeJwt(issued.body.id_token as string);
		expect(claims.sub).toBe(user.id);
		expect(claims).not.toHaveProperty("amr");
	});

	it("issues tokens without an amr claim after the user approves on the consent page", async () => {
		const { authReqId, url } = await startWithoutLists();
		const consent = await redirectOwn(url);
		expect(consent.pathname).toBe("/consent");
		expect(consent.searchParams.has("acr_values")).toBe(false);
		const result = await redirectOwn(`${baseURL}/api/auth/oauth2/consent`, {
			accept: true,
			oauth_query: consent.search.slice(1),
		});
		expect(result.toString()).toBe(`${baseURL}/ciba?status=approved`);

		const issued = await pollOwn(authReqId);
		expect(issued.status).toBe(200);
		expect(issued.body.token_type).toBe("Bearer");
		const claims = decodeJwt(issued.body.id_token as string);
		expect(claims.sub).toBe(user.id);
		expect(claims).not.toHaveProperty("amr");
	});
});

describe("authorization_details_types shared with oauth-provider", async () => {
	const { auth, signInWithTestUser } = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				clientPrivileges: () => true,
				authorizationDetailsTypes: {
					account: { validate: () => true },
				},
			}),
			ciba({
				resultPage: "/ciba",
				sendNotification: () => {},
				authorizationDetailsTypes: {
					[PAYMENT]: { validate: () => true },
				},
			}),
		],
	});
	const { headers } = await signInWithTestUser();

	it("lets a client register an oauth-provider authorization details type", async () => {
		const client = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				client_name: "Machine Client",
				grant_types: ["client_credentials"],
				metadata: { authorization_details_types: ["account"] },
			},
		});
		expect(client.client_id).toBeTruthy();
	});

	it("lets a client register the CIBA-only type and a mixed type list", async () => {
		const cibaOnly = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				client_name: "CIBA Client",
				grant_types: [CIBA_GRANT_TYPE],
				metadata: { ...POLL, authorization_details_types: [PAYMENT] },
			},
		});
		expect(cibaOnly.client_id).toBeTruthy();

		const mixed = await auth.api.adminCreateOAuthClient({
			headers,
			body: {
				client_name: "Mixed Client",
				grant_types: ["client_credentials", CIBA_GRANT_TYPE],
				metadata: {
					...POLL,
					authorization_details_types: ["account", PAYMENT],
				},
			},
		});
		expect(mixed.client_id).toBeTruthy();
	});

	it("still rejects a type neither plugin supports", async () => {
		await expect(
			auth.api.adminCreateOAuthClient({
				headers,
				body: {
					client_name: "Machine Client",
					grant_types: ["client_credentials"],
					metadata: { authorization_details_types: ["unknown_type"] },
				},
			}),
		).rejects.toMatchObject({ body: { error: "invalid_client_metadata" } });
	});
});

describe("shared ciba plugin across auth instances", async () => {
	const sharedCiba = ciba({
		resultPage: "/ciba",
		sendNotification: () => {},
		authorizationDetailsTypes: {
			[PAYMENT]: { validate: () => true },
		},
	});

	const first = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				clientPrivileges: () => true,
				authorizationDetailsTypes: {
					account: { validate: () => true },
				},
			}),
			sharedCiba,
		],
	});
	const second = await getTestInstance({
		baseURL,
		plugins: [
			jwt({ jwt: { issuer: baseURL } }),
			oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				clientPrivileges: () => true,
			}),
			sharedCiba,
		],
	});

	it("keeps each instance's provider authorization detail types", async () => {
		const { headers } = await first.signInWithTestUser();
		const client = await first.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				client_name: "Machine Client",
				grant_types: ["client_credentials"],
				metadata: { authorization_details_types: ["account"] },
			},
		});
		expect(client.client_id).toBeTruthy();

		const { headers: secondHeaders } = await second.signInWithTestUser();
		await expect(
			second.auth.api.adminCreateOAuthClient({
				headers: secondHeaders,
				body: {
					client_name: "Machine Client",
					grant_types: ["client_credentials"],
					metadata: { authorization_details_types: ["account"] },
				},
			}),
		).rejects.toMatchObject({ body: { error: "invalid_client_metadata" } });
	});
});

describe("shared oauthProvider and ciba plugins across auth instances", async () => {
	const sharedProvider = oauthProvider({
		loginPage: "/login",
		consentPage: "/consent",
		clientPrivileges: () => true,
		authorizationDetailsTypes: {
			account: { validate: () => true },
		},
	});
	const sharedCiba = ciba({
		resultPage: "/ciba",
		sendNotification: () => {},
		authorizationDetailsTypes: {
			[PAYMENT]: { validate: () => true },
		},
	});

	const first = await getTestInstance({
		baseURL,
		plugins: [jwt({ jwt: { issuer: baseURL } }), sharedProvider, sharedCiba],
	});
	const second = await getTestInstance({
		baseURL,
		plugins: [jwt({ jwt: { issuer: baseURL } }), sharedProvider, sharedCiba],
	});

	it("starts both instances and keeps the shared provider detail types", async () => {
		const { headers } = await first.signInWithTestUser();
		const client = await first.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				client_name: "Machine Client",
				grant_types: ["client_credentials"],
				metadata: { authorization_details_types: ["account", PAYMENT] },
			},
		});
		expect(client.client_id).toBeTruthy();

		const { headers: secondHeaders } = await second.signInWithTestUser();
		const secondClient = await second.auth.api.adminCreateOAuthClient({
			headers: secondHeaders,
			body: {
				client_name: "Machine Client",
				grant_types: ["client_credentials"],
				metadata: { authorization_details_types: ["account", PAYMENT] },
			},
		});
		expect(secondClient.client_id).toBeTruthy();
	});
});
