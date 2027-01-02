import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { VerifiedReauthentication } from "better-auth/api";
import { getTestInstance } from "better-auth/test";
import { OAuth2Server } from "oauth2-mock-server";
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
import { sso } from ".";
import { SignatureAlgorithm } from "./saml";
import { IDP_CERTIFICATE, IDP_PRIVATE_KEY } from "./saml-test-keys";
import { saml } from "./samlify";
import type { SSOOptions } from "./types";

const ORIGIN = "http://localhost:3000";
const BASE_URL = `${ORIGIN}/api/auth`;
const PROVIDER_ID = "workforce";
const SUBJECT = "employee-1";

type DefaultProvider = NonNullable<SSOOptions["defaultSSO"]>[number];

function readRedirect(response: Response) {
	const location = new URL(response.headers.get("location") ?? "", ORIGIN);
	return {
		path: location.pathname,
		error: location.searchParams.get("error"),
		setsSession: (response.headers.get("set-cookie") ?? "").includes(
			"session_token=",
		),
	};
}

async function setup(provider: DefaultProvider, options: SSOOptions = {}) {
	const onVerified = vi.fn<(input: VerifiedReauthentication) => void>();
	const instance = await getTestInstance({
		trustedOrigins: [provider.oidcConfig?.issuer ?? ORIGIN],
		plugins: [
			sso({
				defaultSSO: [provider],
				reauthentication: {
					getContext(ctx) {
						const action = ctx.headers?.get("x-confirm-action");
						return action ? { data: { action } } : null;
					},
					onVerified,
				},
				...options,
			}),
		],
	});
	const { auth, db } = instance;
	const { headers } = await instance.signInWithTestUser();
	const current = await auth.api.getSession({ headers });
	if (!current) throw new Error("test user has no session");

	return {
		...instance,
		headers,
		current,
		onVerified,
		countSessions: async () => (await db.findMany({ model: "session" })).length,
		linkAccount: (userId = current.user.id) =>
			db.create({
				model: "account",
				data: {
					providerId: PROVIDER_ID,
					accountId: SUBJECT,
					userId,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			}),
		/** Starts a flow and returns the provider URL and the browser's cookies. */
		async start({
			reauthenticate = true,
			headers: browser = headers,
			body = {},
		}: {
			reauthenticate?: boolean;
			headers?: Headers;
			body?: Record<string, unknown>;
		} = {}) {
			const requestHeaders = new Headers(browser);
			requestHeaders.set("content-type", "application/json");
			requestHeaders.set("origin", ORIGIN);
			if (reauthenticate) {
				requestHeaders.set("x-confirm-action", "close-account");
			}
			const response = await auth.handler(
				new Request(`${BASE_URL}/sign-in/sso`, {
					method: "POST",
					headers: requestHeaders,
					body: JSON.stringify({
						providerId: PROVIDER_ID,
						callbackURL: "/settings",
						errorCallbackURL: "/confirm-failed",
						...body,
					}),
				}),
			);
			const result: { url?: string; code?: string } = await response.json();
			const flowCookies = response.headers
				.getSetCookie()
				.map((cookie) => cookie.split(";")[0]);
			const withFlowCookies = (session: Headers) =>
				new Headers({
					cookie: [session.get("cookie"), ...flowCookies]
						.filter(Boolean)
						.join("; "),
				});
			return { ...result, status: response.status, withFlowCookies };
		},
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12184
 */
describe("OIDC reauthentication", () => {
	const identityProvider = new OAuth2Server();
	let claims: Record<string, unknown> = {};
	let nonce: string | null = null;

	beforeAll(async () => {
		await identityProvider.issuer.keys.generate("RS256");
		identityProvider.service.on("beforeTokenSigning", (token) => {
			Object.assign(token.payload, {
				sub: SUBJECT,
				email: "test@test.com",
				nonce,
				auth_time: Math.floor(Date.now() / 1000),
				...claims,
			});
		});
		identityProvider.service.on("beforeUserinfo", (response) => {
			response.body = { sub: SUBJECT, email: "test@test.com" };
		});
		await identityProvider.start(undefined, "127.0.0.1");
	});

	afterAll(async () => {
		await identityProvider.stop();
	});

	beforeEach(() => {
		claims = {};
		nonce = null;
	});

	function setupOIDC(options?: SSOOptions) {
		const issuer = identityProvider.issuer.url!;
		return setup(
			{
				domain: "example.com",
				providerId: PROVIDER_ID,
				oidcConfig: {
					issuer,
					clientId: "client",
					clientSecret: "secret",
					pkce: true,
					discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
				},
			},
			options,
		);
	}

	type Test = Awaited<ReturnType<typeof setupOIDC>>;

	async function finish(
		t: Test,
		flow: Awaited<ReturnType<Test["start"]>>,
		browser = t.headers,
	) {
		const url = new URL(flow.url ?? "");
		nonce = url.searchParams.get("nonce");
		const authorization = await fetch(url, { redirect: "manual" });
		const callback = authorization.headers.get("location") ?? "";
		return readRedirect(
			await t.auth.handler(
				new Request(callback, { headers: flow.withFlowCookies(browser) }),
			),
		);
	}

	it("asks the provider for a new authentication and confirms the current session", async () => {
		const t = await setupOIDC();
		await t.linkAccount();
		const sessions = await t.countSessions();

		const flow = await t.start({
			body: { scopes: ["email"], additionalParams: { prompt: "none" } },
		});
		const { searchParams } = new URL(flow.url ?? "");
		expect(searchParams.get("prompt")).toBe("login");
		expect(searchParams.get("max_age")).toBe("0");
		expect(searchParams.get("nonce")).toBeTruthy();
		expect(searchParams.get("scope")).toBe("openid email");
		expect(searchParams.get("login_hint")).toBe(t.current.user.email);

		await expect(finish(t, flow)).resolves.toEqual({
			path: "/settings",
			error: null,
			setsSession: false,
		});
		expect(t.onVerified).toHaveBeenCalledOnce();
		expect(t.onVerified.mock.calls[0]?.[0]).toMatchObject({
			method: "oidc",
			session: { id: t.current.session.id },
			user: { id: t.current.user.id },
			authenticatedAt: expect.any(Date),
			account: { providerId: PROVIDER_ID, accountId: SUBJECT },
			data: { action: "close-account" },
		});
		expect(await t.countSessions()).toBe(sessions);
	});

	it("still signs in when the request is not a reauthentication", async () => {
		const t = await setupOIDC();
		await t.linkAccount();
		const flow = await t.start({ reauthenticate: false });
		const { searchParams } = new URL(flow.url ?? "");
		expect(searchParams.has("prompt")).toBe(false);
		expect(searchParams.has("nonce")).toBe(false);

		await expect(finish(t, flow)).resolves.toEqual({
			path: "/settings",
			error: null,
			setsSession: true,
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses to start without a session", async () => {
		const t = await setupOIDC();

		await expect(t.start({ headers: new Headers() })).resolves.toMatchObject({
			status: 401,
			code: "REAUTHENTICATION_SESSION_REQUIRED",
		});
	});

	it.each([
		["is missing", undefined],
		["is a string", String(Math.floor(Date.now() / 1000))],
		["is older than the request", Math.floor(Date.now() / 1000) - 600],
		["is in the future", Math.floor(Date.now() / 1000) + 600],
	])("refuses an ID token whose auth_time %s", async (_name, auth_time) => {
		const t = await setupOIDC();
		await t.linkAccount();
		claims = { auth_time };

		await expect(finish(t, await t.start())).resolves.toEqual({
			path: "/confirm-failed",
			error: "REAUTHENTICATION_NOT_FRESH",
			setsSession: false,
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses an ID token with another nonce", async () => {
		const t = await setupOIDC();
		await t.linkAccount();
		claims = { nonce: "another-flow" };

		await expect(finish(t, await t.start())).resolves.toEqual({
			path: "/confirm-failed",
			error: "invalid_provider",
			setsSession: false,
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses an account that is not linked, and does not link it", async () => {
		const t = await setupOIDC();

		await expect(finish(t, await t.start())).resolves.toMatchObject({
			error: "REAUTHENTICATION_ACCOUNT_MISMATCH",
			setsSession: false,
		});
		expect(
			await t.db.findMany({
				model: "account",
				where: [{ field: "providerId", value: PROVIDER_ID }],
			}),
		).toEqual([]);
	});

	it("refuses an account that belongs to another user", async () => {
		const t = await setupOIDC();
		const other = await t.auth.api.signUpEmail({
			body: {
				email: "other@example.com",
				password: "password1234",
				name: "Other",
			},
		});
		await t.linkAccount(other.user.id);

		await expect(finish(t, await t.start())).resolves.toMatchObject({
			error: "REAUTHENTICATION_ACCOUNT_MISMATCH",
			setsSession: false,
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses to finish with another session", async () => {
		const t = await setupOIDC();
		await t.linkAccount();
		const other = await t.signInWithTestUser();

		await expect(
			finish(t, await t.start(), other.headers),
		).resolves.toMatchObject({ error: "REAUTHENTICATION_SESSION_MISMATCH" });
		expect(t.onVerified).not.toHaveBeenCalled();
	});
});

const IDP_ENTITY_ID = "https://idp.example.com/saml";
const SP_ENTITY_ID = `${BASE_URL}/sso/saml2/sp/metadata`;
const ACS_URL = `${BASE_URL}/sso/saml2/sp/acs/${PROVIDER_ID}`;

interface AssertionSpec {
	requestId: string;
	nameID?: string;
	authnInstant?: string | null;
	/** `InResponseTo` inside the signed assertion. */
	subjectInResponseTo?: string;
	signed?: "assertion" | "response";
}

function buildSAMLResponse({
	requestId,
	nameID = SUBJECT,
	authnInstant = new Date().toISOString(),
	subjectInResponseTo = requestId,
	signed = "assertion",
}: AssertionSpec) {
	const now = new Date().toISOString();
	const notBefore = new Date(Date.now() - 60_000).toISOString();
	const notOnOrAfter = new Date(Date.now() + 300_000).toISOString();
	const xml = [
		`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}" Destination="${ACS_URL}" InResponseTo="${requestId}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
		`<saml:Assertion ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}">`,
		`<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
		`<saml:Subject><saml:NameID>${nameID}</saml:NameID>`,
		`<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`,
		`<saml:SubjectConfirmationData NotOnOrAfter="${notOnOrAfter}" Recipient="${ACS_URL}" InResponseTo="${subjectInResponseTo}"/>`,
		`</saml:SubjectConfirmation></saml:Subject>`,
		`<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">`,
		`<saml:AudienceRestriction><saml:Audience>${SP_ENTITY_ID}</saml:Audience></saml:AudienceRestriction>`,
		`</saml:Conditions>`,
		authnInstant === null
			? ""
			: `<saml:AuthnStatement AuthnInstant="${authnInstant}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`,
		`<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>test@test.com</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`,
		`</saml:Assertion></samlp:Response>`,
	].join("");
	const parent =
		signed === "assertion"
			? "/*[local-name(.)='Response']/*[local-name(.)='Assertion']"
			: "/*[local-name(.)='Response']";
	const signature = saml.SamlLib.constructSAMLSignature({
		rawSamlMessage: xml,
		isMessageSigned: signed === "response",
		referenceTagXPath: signed === "assertion" ? parent : undefined,
		privateKey: IDP_PRIVATE_KEY,
		signatureAlgorithm: SignatureAlgorithm.RSA_SHA256,
		signingCert: saml.Utility.normalizeCerString(IDP_CERTIFICATE),
		isBase64Output: false,
		signatureConfig: {
			prefix: "ds",
			location: {
				reference: `${parent}/*[local-name(.)='Issuer']`,
				action: "after",
			},
		},
	});
	return Buffer.from(signature).toString("base64");
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12184
 */
describe("SAML reauthentication", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function setupSAML(
		options?: SSOOptions,
		{ authnRequestsSigned = true }: { authnRequestsSigned?: boolean } = {},
	) {
		return setup(
			{
				domain: "example.com",
				providerId: PROVIDER_ID,
				samlConfig: {
					issuer: SP_ENTITY_ID,
					entryPoint: "https://idp.example.com/sso",
					cert: IDP_CERTIFICATE,
					callbackUrl: `${ORIGIN}/dashboard`,
					authnRequestsSigned,
					privateKey: IDP_PRIVATE_KEY,
					idpMetadata: { entityID: IDP_ENTITY_ID },
					spMetadata: { entityID: SP_ENTITY_ID },
				},
			},
			options,
		);
	}

	type Test = Awaited<ReturnType<typeof setupSAML>>;

	function readRequest(url = "") {
		const { searchParams } = new URL(url);
		const xml = inflateRawSync(
			Buffer.from(searchParams.get("SAMLRequest") ?? "", "base64"),
		).toString();
		return {
			xml,
			isSigned: searchParams.has("Signature"),
			requestId: /\sID="([^"]+)"/.exec(xml)?.[1] ?? "",
			relayState: searchParams.get("RelayState") ?? "",
		};
	}

	/** Posts the response like an IdP does: across sites, without cookies. */
	async function postResponse(
		t: Test,
		url: string | undefined,
		spec: Omit<AssertionSpec, "requestId"> = {},
	) {
		const { requestId, relayState } = readRequest(url);
		return t.auth.handler(
			new Request(ACS_URL, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					SAMLResponse: buildSAMLResponse({ requestId, ...spec }),
					RelayState: relayState,
				}),
			}),
		);
	}

	async function follow(t: Test, response: Response, browser = t.headers) {
		const location = response.headers.get("location") ?? "";
		return readRedirect(
			await t.auth.handler(new Request(location, { headers: browser })),
		);
	}

	it("sends a signed ForceAuthn request and confirms the current session", async () => {
		const t = await setupSAML();
		await t.linkAccount();
		const sessions = await t.countSessions();

		const { url } = await t.start();
		const request = readRequest(url);
		expect(request.xml).toContain('ForceAuthn="true"');
		expect(request.isSigned).toBe(true);

		const authnInstant = new Date().toISOString();
		const posted = await postResponse(t, url, { authnInstant });
		expect(readRedirect(posted)).toEqual({
			path: "/api/auth/sso/saml2/reauthenticate",
			error: null,
			setsSession: false,
		});
		expect(t.onVerified).not.toHaveBeenCalled();

		await expect(follow(t, posted)).resolves.toEqual({
			path: "/settings",
			error: null,
			setsSession: false,
		});
		expect(t.onVerified).toHaveBeenCalledOnce();
		expect(t.onVerified.mock.calls[0]?.[0]).toMatchObject({
			method: "saml",
			session: { id: t.current.session.id },
			user: { id: t.current.user.id },
			authenticatedAt: new Date(authnInstant),
			account: { providerId: PROVIDER_ID, accountId: SUBJECT },
			data: { action: "close-account" },
		});
		expect(await t.countSessions()).toBe(sessions);
	});

	it("still signs in when the request is not a reauthentication", async () => {
		const t = await setupSAML();
		await t.linkAccount();
		const { url } = await t.start({ reauthenticate: false });
		expect(readRequest(url).xml).not.toContain("ForceAuthn");

		expect(readRedirect(await postResponse(t, url))).toEqual({
			path: "/settings",
			error: null,
			setsSession: true,
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it("refuses to finish in a browser that does not hold the session, then finishes in the right one", async () => {
		const t = await setupSAML();
		await t.linkAccount();
		const other = await t.signInWithTestUser();
		const { url } = await t.start();
		const posted = await postResponse(t, url);

		for (const browser of [new Headers(), other.headers]) {
			await expect(follow(t, posted, browser)).resolves.toMatchObject({
				path: "/confirm-failed",
				error: "REAUTHENTICATION_SESSION_MISMATCH",
			});
		}
		expect(t.onVerified).not.toHaveBeenCalled();

		await expect(follow(t, posted)).resolves.toMatchObject({ error: null });
		await expect(follow(t, posted)).resolves.toMatchObject({
			error: "REAUTHENTICATION_INVALID",
		});
		expect(t.onVerified).toHaveBeenCalledOnce();
	});

	it("expires a verified response that is not finished in time", async () => {
		const t = await setupSAML();
		await t.linkAccount();
		const { url } = await t.start();
		const posted = await postResponse(t, url);
		vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });

		await expect(follow(t, posted)).resolves.toMatchObject({
			error: "REAUTHENTICATION_INVALID",
		});
		expect(t.onVerified).not.toHaveBeenCalled();
	});

	it.each<[string, () => Omit<AssertionSpec, "requestId">, string]>([
		[
			"reuses an earlier authentication",
			() => ({ authnInstant: new Date(Date.now() - 120_000).toISOString() }),
			"REAUTHENTICATION_NOT_FRESH",
		],
		[
			"has no AuthnStatement",
			() => ({ authnInstant: null }),
			"REAUTHENTICATION_INVALID",
		],
		[
			"was issued for another request",
			() => ({ subjectInResponseTo: "_another-request" }),
			"REAUTHENTICATION_INVALID",
		],
		[
			"is not signed itself",
			() => ({ signed: "response" }),
			"SAML_ASSERTION_SIGNATURE_REQUIRED",
		],
		[
			"names an account that is not linked",
			() => ({ nameID: "employee-2" }),
			"REAUTHENTICATION_ACCOUNT_MISMATCH",
		],
	])("refuses an assertion that %s", async (_name, spec, error) => {
		const t = await setupSAML();
		await t.linkAccount();
		const { url } = await t.start();

		expect(readRedirect(await postResponse(t, url, spec()))).toEqual({
			path: "/confirm-failed",
			error,
			setsSession: false,
		});
	});

	it.each([
		["AuthnRequests are not signed", undefined, false],
		[
			"InResponseTo validation is off",
			{ saml: { enableInResponseToValidation: false } },
			true,
		],
	])(
		"refuses to start when %s",
		async (_name, options, authnRequestsSigned) => {
			const t = await setupSAML(options, { authnRequestsSigned });

			await expect(t.start()).resolves.toMatchObject({
				status: 400,
				code: "REAUTHENTICATION_NOT_SUPPORTED",
			});
			await expect(t.start({ reauthenticate: false })).resolves.toMatchObject({
				status: 200,
			});
		},
	);
});
