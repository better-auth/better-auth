import type { BetterAuthOptions } from "@better-auth/core";
import { sso } from "@better-auth/sso";
import { createTestSuite } from "@better-auth/test-utils/adapter";
import { expect, vi } from "vitest";

const baseURL = "http://localhost:3000";

function makeOidcConfig(id: string) {
	return JSON.stringify({
		clientId: `client-${id}`,
		clientSecret: `secret-${id}`,
		authorizationEndpoint: `https://idp.example.com/${id}/authorize`,
		tokenEndpoint: `https://idp.example.com/${id}/token`,
		jwksEndpoint: `https://idp.example.com/${id}/jwks`,
		discoveryEndpoint: `https://idp.example.com/${id}/.well-known/openid-configuration`,
		skipDiscovery: true,
	});
}

export interface SSODomainLookupTestSuiteOptions {
	/**
	 * Whether the adapter honors `mode: "insensitive"` for suffix predicates
	 * past the default `findMany` page. Defaults to `true`.
	 */
	insensitiveSuffixLookup?: boolean;
}

/**
 * Verifies SSO domain fallback lookup across real database adapters:
 * - within the default page, legacy JS matching handles mixed-case domains and
 *   non-ASCII whitespace regardless of adapter case-sensitivity support;
 * - past the default page, suffix queries resolve mixed-case domains where the
 *   adapter honors `mode: "insensitive"`.
 */
export function ssoDomainLookupTestSuite(
	suiteOptions: SSODomainLookupTestSuiteOptions = {},
) {
	const insensitiveSuffixLookup = suiteOptions.insensitiveSuffixLookup ?? true;
	const ssoBetterAuthOptions: BetterAuthOptions = {
		baseURL,
		trustedOrigins: ["https://idp.example.com"],
		emailAndPassword: { enabled: true },
		plugins: [sso()],
	};

	return createTestSuite(
		"sso-domain-lookup",
		{},
		({ getAuth, insertRandom, modifyBetterAuthOptions }) => {
			async function setup() {
				await modifyBetterAuthOptions(ssoBetterAuthOptions, false);
				const auth = await getAuth();
				const context = await auth.$context;
				const [user] = await insertRandom("user");

				const signInByEmail = async (email: string) => {
					const response = await auth.handler(
						new Request(`${baseURL}/api/auth/sign-in/sso`, {
							method: "POST",
							headers: {
								"content-type": "application/json",
							},
							body: JSON.stringify({
								email,
								callbackURL: "/dashboard",
							}),
						}),
					);
					const body = (await response.json()) as {
						url?: string;
						redirect?: boolean;
						message?: string;
					};
					return { status: response.status, body };
				};

				return { adapter: context.adapter, userId: user.id, signInByEmail };
			}

			return {
				"resolves a legacy-page provider with a non-breaking space and mixed-case domain":
					{
						migrateBetterAuth: ssoBetterAuthOptions,
						async test() {
							const { adapter, userId, signInByEmail } = await setup();

							await adapter.create({
								model: "ssoProvider",
								data: {
									providerId: "sso-legacy-nbsp",
									issuer: "https://idp.example.com/sso-legacy-nbsp",
									domain: "other.org,\u00a0Example.COM",
									userId,
									oidcConfig: makeOidcConfig("sso-legacy-nbsp"),
								},
							});

							const { status, body } = await signInByEmail(
								"user@team.example.com",
							);
							expect(status).toBe(200);
							expect(body.redirect).toBe(true);
							expect(body.url).toContain(
								"https://idp.example.com/sso-legacy-nbsp/authorize",
							);
						},
					},
				"resolves a mixed-case domain past row 100 according to adapter insensitive-mode support":
					{
						migrateBetterAuth: ssoBetterAuthOptions,
						async test() {
							const { adapter, userId, signInByEmail } = await setup();

							for (let i = 0; i < 100; i++) {
								const providerId = `000-filler-${String(i).padStart(3, "0")}`;
								await adapter.create({
									model: "ssoProvider",
									data: {
										providerId,
										issuer: `https://idp.example.com/${providerId}`,
										domain: `filler-${i}.invalid`,
										userId,
										oidcConfig: makeOidcConfig(providerId),
									},
								});
							}

							await adapter.create({
								model: "ssoProvider",
								data: {
									providerId: "zz-mixed-case",
									issuer: "https://idp.example.com/zz-mixed-case",
									domain: "Mixed.Example.NET",
									userId,
									oidcConfig: makeOidcConfig("zz-mixed-case"),
								},
							});

							const originalFindMany = adapter.findMany.bind(adapter);
							const findManySpy = vi
								.spyOn(adapter, "findMany")
								.mockImplementation(async (params) => {
									if (params.model === "ssoProvider" && !params.where) {
										const pageLimit = params.limit ?? 100;
										const rows = (await originalFindMany({
											...params,
											limit: pageLimit + 1,
										})) as Array<{ providerId?: string }>;
										return rows
											.filter((row) => row.providerId !== "zz-mixed-case")
											.slice(0, pageLimit) as never;
									}
									return originalFindMany(params);
								});

							try {
								const { status, body } = await signInByEmail(
									"user@team.mixed.example.net",
								);
								const suffixCalls = findManySpy.mock.calls
									.map(([params]) => params)
									.filter(
										(params) =>
											params.model === "ssoProvider" &&
											Boolean(params.where?.length),
									);
								expect(suffixCalls.length).toBeGreaterThan(0);

								if (insensitiveSuffixLookup) {
									expect(status).toBe(200);
									expect(body.redirect).toBe(true);
									expect(body.url).toContain(
										"https://idp.example.com/zz-mixed-case/authorize",
									);
								} else {
									expect(status).toBe(404);
									expect(body.message).toBe("No provider found for the issuer");
								}
							} finally {
								findManySpy.mockRestore();
							}
						},
					},
			};
		},
	)();
}
