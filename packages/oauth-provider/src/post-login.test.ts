import { APIError } from "better-auth/api";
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

async function createPostLoginTestInstance(options?: { resources?: string[] }) {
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
					...(options?.resources
						? {
								resources: options.resources,
								enforcePerClientResources: false,
							}
						: {}),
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
	const { headers, user } = await signInWithTestUser();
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
	for (const resource of options?.resources ?? []) {
		query.append("resource", resource);
	}

	async function authorize(requestHeaders = headers) {
		const response = await auth.handler(
			new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
				headers: requestHeaders,
			}),
		);
		return new URL(response.headers.get("location") ?? "", baseURL);
	}

	return {
		...instance,
		headers,
		user,
		organizations,
		shouldRedirect,
		authorize,
	};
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

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13265
	 */
	it("continues to consent after a router folds repeated ba_param and resource keys into JSON arrays", async () => {
		const requestedResources = [
			"https://api-a.example.com",
			"https://api-b.example.com",
		];
		const { auth, client, headers, organizations, authorize } =
			await createPostLoginTestInstance({ resources: requestedResources });
		const selection = await authorize();
		expect(selection.searchParams.getAll("resource")).toEqual(
			requestedResources,
		);

		const folded = new URLSearchParams();
		for (const key of new Set(selection.searchParams.keys())) {
			const values = selection.searchParams.getAll(key);
			folded.set(key, values.length > 1 ? JSON.stringify(values) : values[0]!);
		}
		expect(folded.getAll("resource")).toEqual([
			JSON.stringify(requestedResources),
		]);
		const foldedWithPageParam = new URLSearchParams(folded);
		foldedWithPageParam.set("tab", "orgs");

		await auth.api.setActiveOrganization({
			headers,
			body: { organizationId: organizations[1]!.id },
		});

		vi.stubGlobal("window", {
			location: { search: `?${foldedWithPageParam.toString()}` },
		});
		try {
			const continuation = await client.oauth2.continue({
				postLogin: true,
				fetchOptions: { headers, throw: true },
			});
			const consent = new URL(continuation.url, baseURL);
			expect(consent.pathname).toBe("/consent");
			expect(consent.searchParams.getAll("resource")).toEqual(
				requestedResources,
			);
		} finally {
			vi.unstubAllGlobals();
		}

		// Also verify submitting a router-folded signed query directly to /oauth2/continue
		// so server-side unfolding of both `ba_param` and repeated `resource` is exercised.
		const directContinuation = await client.oauth2.continue({
			postLogin: true,
			oauth_query: folded.toString(),
			fetchOptions: { headers, throw: true },
		});
		const directConsent = new URL(directContinuation.url, baseURL);
		expect(directConsent.pathname).toBe("/consent");
		expect(directConsent.searchParams.getAll("resource")).toEqual(
			requestedResources,
		);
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

describe("post-login gate re-evaluation on continuation", () => {
	it("re-runs postLogin on consent accept after membership loss and withholds consent and code", async () => {
		const {
			auth,
			client,
			headers,
			user,
			organizations,
			shouldRedirect,
			authorize,
		} = await createPostLoginTestInstance();
		const selection = await authorize();
		expect(selection.pathname).toBe("/select-organization");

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
		expect(consent.searchParams.get(postLoginClearedParam)).toBeTruthy();

		// Remove the user's membership in the active organization while sitting on /consent
		const { adapter } = await auth.$context;
		await adapter.deleteMany({
			model: "member",
			where: [
				{ field: "organizationId", value: organizations[1]!.id },
				{ field: "userId", value: user.id },
			],
		});

		shouldRedirect.mockClear();
		const result = await client.oauth2.consent({
			accept: true,
			oauth_query: consent.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const redirected = new URL(result.url, baseURL);

		expect(redirected.pathname).toBe("/select-organization");
		expect(redirected.searchParams.get("code")).toBeNull();
		expect(shouldRedirect).toHaveBeenCalledWith(
			expect.objectContaining({ isContinuation: true }),
		);

		const savedConsent = await adapter.findOne({
			model: "oauthConsent",
			where: [{ field: "referenceId", value: organizations[1]!.id }],
		});
		expect(savedConsent).toBeNull();
	});

	it("re-runs postLogin on /oauth2/continue even when given a consent-page query", async () => {
		const {
			auth,
			client,
			headers,
			user,
			organizations,
			shouldRedirect,
			authorize,
		} = await createPostLoginTestInstance();
		const selection = await authorize();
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
		expect(consent.searchParams.get(postLoginClearedParam)).toBeTruthy();

		const { adapter } = await auth.$context;
		await adapter.deleteMany({
			model: "member",
			where: [
				{ field: "organizationId", value: organizations[1]!.id },
				{ field: "userId", value: user.id },
			],
		});

		shouldRedirect.mockClear();
		const replay = await client.oauth2.continue({
			postLogin: true,
			oauth_query: consent.search.slice(1),
			fetchOptions: { headers, throw: true },
		});
		const redirected = new URL(replay.url, baseURL);

		expect(redirected.pathname).toBe("/select-organization");
		expect(redirected.searchParams.get("code")).toBeNull();
		expect(shouldRedirect).toHaveBeenCalledWith(
			expect.objectContaining({ isContinuation: true }),
		);
	});

	it("passes isContinuation: false when consent is submitted from a different session", async () => {
		const {
			auth,
			client,
			headers,
			organizations,
			shouldRedirect,
			authorize,
			signInWithTestUser,
		} = await createPostLoginTestInstance();
		const selection = await authorize();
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

		// Sign in a second session for the same user and select an organization on it
		const { headers: otherSessionHeaders } = await signInWithTestUser();
		await auth.api.setActiveOrganization({
			headers: otherSessionHeaders,
			body: { organizationId: organizations[0]!.id },
		});

		shouldRedirect.mockClear();
		const result = await client.oauth2.consent({
			accept: true,
			oauth_query: consent.search.slice(1),
			fetchOptions: { headers: otherSessionHeaders, throw: true },
		});
		const redirected = new URL(result.url, baseURL);

		expect(redirected.pathname).toBe("/select-organization");
		expect(redirected.searchParams.get("code")).toBeNull();
		expect(shouldRedirect).toHaveBeenCalledWith(
			expect.objectContaining({ isContinuation: false }),
		);
	});
});
