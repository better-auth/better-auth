import { APIError } from "better-auth/api";
import { applySetCookies } from "better-auth/cookies";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import { postLoginClearedParam } from "./signed-query";
import type { OAuthOptions, Scope } from "./types";

const baseURL = "http://localhost:3000";
const redirectURI = "https://client.example.com/callback";

async function createPostLoginTestInstance() {
	const shouldRedirect =
		vi.fn<NonNullable<OAuthOptions<Scope[]>["postLogin"]>["shouldRedirect"]>();
	const instance = await getTestInstance(
		{
			baseURL,
			plugins: [
				organization(),
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					scopes: ["openid", "read:organization"],
					postLogin: {
						page: "/select-organization",
						shouldRedirect,
						consentReferenceId: ({ session }) => {
							if (typeof session.activeOrganizationId !== "string") {
								throw new APIError("BAD_REQUEST", {
									message: "Select an organization",
								});
							}

							return session.activeOrganizationId;
						},
					},
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { auth, signInWithTestUser } = instance;
	const { headers } = await signInWithTestUser();
	const organizations = [];

	for (const slug of ["first", "second"]) {
		const organization = await auth.api.createOrganization({
			headers,
			body: { name: slug, slug, keepCurrentActiveOrganization: true },
		});
		if (!organization) throw new Error("Organization was not created");

		organizations.push(organization);
	}

	shouldRedirect.mockImplementation(
		async ({ session, headers, isContinuation }) => {
			const memberships = await auth.api.listOrganizations({ headers });
			const hasActiveOrganization = memberships.some(
				(organization) => organization.id === session.activeOrganizationId,
			);

			return (
				!hasActiveOrganization || (!isContinuation && memberships.length > 1)
			);
		},
	);

	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: { redirect_uris: [redirectURI] },
	});
	const query = new URLSearchParams({
		client_id: oauthClient.client_id,
		redirect_uri: redirectURI,
		response_type: "code",
		scope: "openid read:organization",
		state: "organization-selection",
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
	});

	async function authorize(requestHeaders = headers) {
		const response = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
				headers: requestHeaders,
			}),
		);
		return new URL(response.headers.get("location") ?? "", baseURL);
	}

	return { ...instance, headers, organizations, shouldRedirect, authorize };
}

/** @see https://github.com/better-auth/better-auth/issues/11093 */
describe("post-login organization selection", () => {
	it("continues to consent for a multi-organization user and asks again on a new grant", async () => {
		const { auth, client, headers, organizations, shouldRedirect, authorize } =
			await createPostLoginTestInstance();
		const selection = await authorize();

		expect(selection.pathname).toBe("/select-organization");
		expect(selection.searchParams.get(postLoginClearedParam)).toBeNull();

		await auth.api.setActiveOrganization({
			headers,
			body: { organizationId: organizations[1]!.id },
		});
		const continuation = await client.oauth2.continue({
			postLogin: true,
			oauth_query: selection.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const consent = new URL(continuation.url, baseURL);

		expect(consent.pathname).toBe("/consent");
		expect(shouldRedirect).toHaveBeenLastCalledWith(
			expect.objectContaining({ isContinuation: true }),
		);

		const result = await client.oauth2.consent({
			accept: true,
			oauth_query: consent.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const callback = new URL(result.url);

		expect(callback.origin + callback.pathname).toBe(redirectURI);
		expect(callback.searchParams.get("code")).toBeTruthy();
		expect(callback.searchParams.get("state")).toBe("organization-selection");
		const { adapter } = await auth.$context;
		const savedConsent = await adapter.findOne<{ referenceId: string }>({
			model: "oauthConsent",
			where: [{ field: "referenceId", value: organizations[1]!.id }],
		});
		expect(savedConsent?.referenceId).toBe(organizations[1]!.id);

		expect((await authorize()).pathname).toBe("/select-organization");
		expect(shouldRedirect).toHaveBeenLastCalledWith(
			expect.objectContaining({ isContinuation: false }),
		);
	});

	it("keeps the selection page when continuation has no selected organization", async () => {
		const { client, headers, authorize } = await createPostLoginTestInstance();
		const selection = await authorize();
		const continuation = await client.oauth2.continue({
			postLogin: true,
			oauth_query: selection.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const redirect = new URL(continuation.url, baseURL);

		expect(redirect.pathname).toBe("/select-organization");
		expect(redirect.searchParams.get("code")).toBeNull();
		expect(redirect.searchParams.get(postLoginClearedParam)).toBeNull();
	});
});

describe("post-login gates on a sign-in that resumes authorization", () => {
	function signInRequest(
		loginPage: URL,
		body: { email: string; password: string },
		cookie = "",
	) {
		return new Request(`${baseURL}/api/auth/sign-in/email`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: baseURL,
				cookie,
			},
			body: JSON.stringify({
				...body,
				oauth_query: loginPage.search.slice(1),
			}),
		});
	}

	it("reads the signed-in session's organizations to choose the selection page", async () => {
		const { auth, testUser, authorize } = await createPostLoginTestInstance();
		const loginPage = await authorize(new Headers());
		expect(loginPage.pathname).toBe("/login");

		const response = await auth.handler(
			signInRequest(loginPage, {
				email: testUser.email,
				password: testUser.password,
			}),
		);
		expect(response.status).toBe(200);
		const { url } = await response.json();

		expect(new URL(url, baseURL).pathname).toBe("/select-organization");
	});

	async function signInWhileSignedIn(options: {
		cookieCache: boolean;
		appCookies?: string;
		rememberMe?: boolean;
	}) {
		const seen: { gate: string; sessionId: string; headers: Headers }[] = [];
		const { auth, testUser } = await getTestInstance({
			baseURL,
			session: { cookieCache: { enabled: options.cookieCache } },
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					signup: {
						page: "/sign-up",
						shouldRedirect: ({ session, headers }) => {
							seen.push({ gate: "signup", sessionId: session.id, headers });
							return false;
						},
					},
					postLogin: {
						page: "/select-organization",
						shouldRedirect: ({ session, headers }) => {
							seen.push({
								gate: "postLogin",
								sessionId: session.id,
								headers,
							});
							return false;
						},
						consentReferenceId: () => undefined,
					},
				}),
			],
		});
		const previousSignIn = await auth.api.signInEmail({
			body: {
				email: testUser.email,
				password: testUser.password,
				rememberMe: options.rememberMe ?? true,
			},
			asResponse: true,
		});
		const previousCookies = new Headers();
		applySetCookies(previousCookies, previousSignIn.headers.getSetCookie());
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers: previousCookies,
			body: { redirect_uris: [redirectURI] },
		});
		const nextUser = await auth.api.signUpEmail({
			body: {
				email: "next-user@test.com",
				password: "password1234",
				name: "Next User",
			},
		});
		const query = new URLSearchParams({
			client_id: oauthClient.client_id,
			redirect_uri: redirectURI,
			response_type: "code",
			scope: "openid",
			state: "resume",
			code_challenge: "a".repeat(43),
			code_challenge_method: "S256",
		});
		const login = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`),
		);
		const loginPage = new URL(login.headers.get("location") ?? "", baseURL);
		expect(loginPage.pathname).toBe("/login");

		const cookie = [previousCookies.get("cookie"), options.appCookies]
			.filter(Boolean)
			.join("; ");
		const response = await auth.handler(
			signInRequest(
				loginPage,
				{ email: "next-user@test.com", password: "password1234" },
				cookie,
			),
		);
		expect(response.status).toBe(200);

		return { auth, seen, nextUser, response, cookie };
	}

	it.for([{ cookieCache: false }, { cookieCache: true }])(
		"gives the gates headers of the session that just signed in (cookie cache $cookieCache)",
		async ({ cookieCache }) => {
			const { auth, seen, nextUser } = await signInWhileSignedIn({
				cookieCache,
			});

			const gates = await Promise.all(
				seen.map(async ({ gate, sessionId, headers }) => {
					const fromHeaders = await auth.api.getSession({ headers });
					return {
						gate,
						userId: fromHeaders?.user.id,
						sameSession: fromHeaders?.session.id === sessionId,
					};
				}),
			);

			expect(gates).toEqual([
				{ gate: "signup", userId: nextUser.user.id, sameSession: true },
				{ gate: "postLogin", userId: nextUser.user.id, sameSession: true },
			]);
		},
	);

	it("keeps the request's other cookies as sent and replaces only the cookies the sign-in sets", async () => {
		const appCookies = [
			"app_pref=a/b+c=",
			'legacy={"x":1,"y":2}',
			"spaced=hello world",
		];
		const { seen, response } = await signInWhileSignedIn({
			cookieCache: false,
			appCookies: appCookies.join("; "),
		});
		const sessionCookie = response.headers
			.getSetCookie()
			.find((line) => line.startsWith("better-auth.session_token="))
			?.split(";")[0];
		const gateCookies = seen
			.find(({ gate }) => gate === "postLogin")
			?.headers.get("cookie")
			?.split("; ");

		expect(sessionCookie).toBeDefined();
		expect(gateCookies).toContain(sessionCookie);
		expect(
			gateCookies?.filter((pair) => !pair.startsWith("better-auth.")),
		).toEqual(appCookies);
	});

	it("leaves out the cookies the sign-in expires", async () => {
		const { seen, cookie } = await signInWhileSignedIn({
			cookieCache: false,
			rememberMe: false,
		});
		const gateCookieNames = seen
			.find(({ gate }) => gate === "postLogin")
			?.headers.get("cookie")
			?.split("; ")
			.map((pair) => pair.split("=")[0]);

		expect(cookie).toContain("better-auth.dont_remember=");
		expect(gateCookieNames).toContain("better-auth.session_token");
		expect(gateCookieNames).not.toContain("better-auth.dont_remember");
	});
});

describe.each([
	["undefined", undefined],
	["an empty string", ""],
])("consent without a reference (%s)", (_, noReference) => {
	async function createNoReferenceTestInstance() {
		const instance = await getTestInstance(
			{
				baseURL,
				plugins: [
					jwt(),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						scopes: ["openid", "read", "write"],
						postLogin: {
							page: "/select-organization",
							shouldRedirect: () => false,
							consentReferenceId: () => noReference,
						},
					}),
				],
			},
			{ clientOptions: { plugins: [oauthProviderClient()] } },
		);
		const { auth, signInWithTestUser } = instance;
		const { headers, user } = await signInWithTestUser();
		const oauthClient = await auth.api.adminCreateOAuthClient({
			headers,
			body: { redirect_uris: [redirectURI] },
		});
		const { adapter } = await auth.$context;
		async function storeConsent(
			referenceId: string,
			scopes: string[],
			id?: string,
		) {
			await adapter.create({
				model: "oauthConsent",
				forceAllowId: id !== undefined,
				data: {
					...(id ? { id } : {}),
					clientId: oauthClient.client_id,
					userId: user.id,
					referenceId,
					scopes,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});
		}
		await storeConsent("org_1", ["read"]);

		async function authorize(scope: string) {
			const query = new URLSearchParams({
				client_id: oauthClient.client_id,
				redirect_uri: redirectURI,
				response_type: "code",
				scope,
				state: "no-reference",
				code_challenge: "a".repeat(43),
				code_challenge_method: "S256",
			});
			const response = await auth.handler(
				new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
					headers,
				}),
			);
			return new URL(response.headers.get("location") ?? "", baseURL);
		}

		async function findConsents() {
			return adapter.findMany<{
				referenceId?: string | null;
				scopes: string[];
			}>({
				model: "oauthConsent",
				where: [{ field: "clientId", value: oauthClient.client_id }],
			});
		}

		return { ...instance, headers, authorize, findConsents, storeConsent };
	}

	it("asks for consent instead of reusing another reference's consent", async () => {
		const { authorize } = await createNoReferenceTestInstance();
		const redirect = await authorize("read");

		expect(redirect.pathname).toBe("/consent");
		expect(redirect.searchParams.get("code")).toBeNull();
	});

	it("reuses consent saved with an empty reference", async () => {
		const { authorize, storeConsent } = await createNoReferenceTestInstance();
		await storeConsent("", ["read"]);
		const redirect = await authorize("read");

		expect(redirect.origin + redirect.pathname).toBe(redirectURI);
		expect(redirect.searchParams.get("code")).toBeTruthy();
	});

	it("finds consent without a reference past the first page of consents", async () => {
		const { authorize, storeConsent } = await createNoReferenceTestInstance();
		await Promise.all(
			Array.from({ length: 100 }, (_, i) => {
				const index = String(i).padStart(3, "0");
				return storeConsent(`org_${index}`, ["read"], `consent-${index}`);
			}),
		);
		await storeConsent("", ["read"], "consent-zzz");
		const redirect = await authorize("read");

		expect(redirect.origin + redirect.pathname).toBe(redirectURI);
		expect(redirect.searchParams.get("code")).toBeTruthy();
	});

	it("stores the approval without changing another reference's consent", async () => {
		const { client, headers, authorize, findConsents } =
			await createNoReferenceTestInstance();
		const consentPage = await authorize("read write");
		expect(consentPage.pathname).toBe("/consent");

		const result = await client.oauth2.consent({
			accept: true,
			oauth_query: consentPage.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const callback = new URL(result.url);
		expect(callback.origin + callback.pathname).toBe(redirectURI);
		expect(callback.searchParams.get("code")).toBeTruthy();

		const consents = await findConsents();
		expect(consents).toHaveLength(2);
		expect(consents.find((c) => c.referenceId === "org_1")?.scopes).toEqual([
			"read",
		]);
		expect(consents.find((c) => !c.referenceId)?.scopes).toEqual([
			"read",
			"write",
		]);
	});
});
