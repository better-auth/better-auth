import { HIDE_METADATA } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { findAllPages } from "@better-auth/core/db/internal";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import type { ClientAssertionSigningAlgorithm } from "@better-auth/core/oauth2";
import {
	authorizationCodeRequest,
	CLIENT_ASSERTION_SIGNING_ALGORITHMS,
	createAuthorizationURL,
	createPrivateKeyJwtClientAssertionGetter,
	getOAuth2Tokens,
	parseStringBoolean,
} from "@better-auth/core/oauth2";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { appendQueryParams } from "@better-auth/core/utils/url";
import type {
	DBAdapter,
	DBTransactionAdapter,
	TokenEndpointAuth,
} from "better-auth";
import {
	APIError,
	addOAuthServerContext,
	createAuthEndpoint,
	getSessionFromCtx,
	sessionMiddleware,
} from "better-auth/api";
import {
	deleteSessionCookie,
	setAccountCookie,
	setSessionCookie,
} from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import {
	additionalAuthorizationParamsSchema,
	generateState,
	handleOAuthUserInfo,
	parseState,
} from "better-auth/oauth2";
import type { BindingContext } from "samlify/types/src/entity";
import type { RequestInfo } from "samlify/types/src/types";
import * as z from "zod";
import * as constants from "../constants";
import { assignOrganizationFromProvider } from "../linking";
import type { HydratedOIDCConfig } from "../oidc";
import {
	DiscoveryError,
	discoverOIDCConfig,
	ensureRuntimeDiscovery,
	fetchOIDCEndpoint,
	getOIDCJWKSCache,
	mapDiscoveryErrorToAPIError,
	validateOIDCEndpointUrls,
	validateOIDCIdToken,
} from "../oidc";
import {
	readOIDCConfig,
	serializeOIDCConfig,
	UNREADABLE_CLIENT_SECRET,
} from "../oidc/client-secret";
import type { SSOProviderReference } from "../provider-reference";
import {
	computeSSOProviderReference,
	isCurrentSSOProviderReference,
	parseSSOProviderReference,
	SSO_PROVIDER_STATE_KEY,
} from "../provider-reference";
import { validateCertSources, validateConfigAlgorithms } from "../saml";
import { SAML_ERROR_CODES } from "../saml/error-codes";
import { generateRelayState } from "../saml-state";
import type {
	AuthnRequestRecord,
	InferSSOProvider,
	Member,
	OIDCConfig,
	ResolvePrivateKeyResult,
	SAMLConfig,
	SAMLSessionRecord,
	SSOOptions,
	SSOProvider,
	SSOProviderAdditionalFieldsInput,
} from "../types";
import {
	assertSSOUserResolutionAsyncContextSupport,
	assertSSOUserResolutionNativeTransactionSupport,
	assertSSOUserResolutionSessionStorage,
	getFailedSSOAuthenticationResult,
	requireSuccessfulSSOAuthentication,
	resolveSSOUser,
} from "../user-resolution";
import {
	domainMatches,
	parseProviderDomains,
	safeJsonParse,
	validateEmailDomain,
} from "../utils";
import { getVerificationIdentifier } from "./domain-verification";
import {
	assertSAMLIdentityProviderAuthority,
	assertSAMLMetadataSize,
	assertSAMLServiceProviderMetadataPolicy,
	createIdP,
	createSAMLPostForm,
	createSP,
	findSAMLProvider,
	findSAMLSessionRecord,
} from "./helpers";
import {
	filterSSOProviderAdditionalFields,
	hasOrgAdminRole,
	lockSSOProviderForAccountLink,
} from "./providers";
import {
	buildSAMLRedirectUrl,
	getSAMLRedirectCandidates,
	getSafeRedirectUrl,
	processSAMLResponse,
} from "./saml-pipeline";
import {
	getRegisterSSOProviderBodySchema,
	parseSSOProviderAdditionalFields,
} from "./schemas";

const BUILT_IN_ACCOUNT_PROVIDER_IDS = [
	"credential",
	"email-otp",
	"magic-link",
	"phone-number",
	"anonymous",
	"siwe",
] as const;

/**
 * Builds the OIDC redirect URI. Uses the shared `redirectURI` option
 * when set, otherwise falls back to `/sso/callback/:providerId`.
 */
function getOIDCRedirectURI(
	baseURL: string,
	providerId: string,
	options?: SSOOptions,
): string {
	if (options?.redirectURI?.trim()) {
		try {
			// Full URL — use as-is
			new URL(options.redirectURI);
			return options.redirectURI;
		} catch {
			// Relative path — append to baseURL
			const path = options.redirectURI.startsWith("/")
				? options.redirectURI
				: `/${options.redirectURI}`;
			return `${baseURL}${path}`;
		}
	}
	return `${baseURL}/sso/callback/${providerId}`;
}

const spMetadataQuerySchema = z.object({
	providerId: z.string(),
});

export const spMetadata = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/saml2/sp/metadata",
		{
			method: "GET",
			query: spMetadataQuerySchema,
			metadata: {
				openapi: {
					operationId: "getSSOServiceProviderMetadata",
					summary: "Get Service Provider metadata",
					description: "Returns the SAML metadata for the Service Provider",
					responses: {
						"200": {
							description: "SAML metadata in XML format",
						},
					},
				},
			},
		},
		async (ctx) => {
			const provider = await findSAMLProvider(
				ctx.query.providerId,
				options,
				ctx.context.adapter,
			);
			if (!provider) {
				throw new APIError("NOT_FOUND", {
					message: "No provider found for the given providerId",
				});
			}

			const parsedSamlConfig = provider.samlConfig;
			if (!parsedSamlConfig) {
				throw new APIError("BAD_REQUEST", {
					message: "Invalid SAML configuration",
				});
			}

			const sp = createSP(
				parsedSamlConfig,
				ctx.context.baseURL,
				ctx.query.providerId,
				options?.saml?.enableSingleLogout
					? {
							sloOptions: {
								wantLogoutRequestSigned: options?.saml?.wantLogoutRequestSigned,
								wantLogoutResponseSigned:
									options?.saml?.wantLogoutResponseSigned,
							},
						}
					: undefined,
			);
			return new Response(sp.getMetadata(), {
				headers: {
					"Content-Type": "application/samlmetadata+xml",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "default-src 'none'; sandbox",
				},
			});
		},
	);
};

export const registerSSOProvider = <O extends SSOOptions>(options: O) => {
	const registerBodySchema = getRegisterSSOProviderBodySchema(options);
	type Body = z.infer<typeof registerBodySchema> &
		SSOProviderAdditionalFieldsInput<O>;

	return createAuthEndpoint(
		"/sso/register",
		{
			method: "POST",
			body: registerBodySchema,
			use: [sessionMiddleware],
			metadata: {
				$Infer: {
					body: {} as Body,
				},
				openapi: {
					operationId: "registerSSOProvider",
					summary: "Register an OIDC provider",
					description:
						"This endpoint is used to register an OIDC provider. This is used to configure the provider and link it to an organization",
					responses: {
						"200": {
							description: "OIDC provider created successfully",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											issuer: {
												type: "string",
												format: "uri",
												description: "The issuer URL of the provider",
											},
											domain: {
												type: "string",
												description:
													"The domain of the provider, used for email matching",
											},
											domainVerified: {
												type: "boolean",
												description:
													"A boolean indicating whether the domain has been verified or not",
											},
											domainVerificationToken: {
												type: "string",
												description:
													"Domain verification token. It can be used to prove ownership over the SSO domain",
											},
											oidcConfig: {
												type: "object",
												properties: {
													issuer: {
														type: "string",
														format: "uri",
														description: "The issuer URL of the provider",
													},
													pkce: {
														type: "boolean",
														description:
															"Whether PKCE is enabled for the authorization flow",
													},
													clientId: {
														type: "string",
														description: "The client ID for the provider",
													},
													clientSecret: {
														type: "string",
														description: "The client secret for the provider",
													},
													authorizationEndpoint: {
														type: "string",
														format: "uri",
														nullable: true,
														description: "The authorization endpoint URL",
													},
													discoveryEndpoint: {
														type: "string",
														format: "uri",
														description: "The discovery endpoint URL",
													},
													userInfoEndpoint: {
														type: "string",
														format: "uri",
														nullable: true,
														description: "The user info endpoint URL",
													},
													scopes: {
														type: "array",
														items: { type: "string" },
														nullable: true,
														description:
															"The scopes requested from the provider",
													},
													tokenEndpoint: {
														type: "string",
														format: "uri",
														nullable: true,
														description: "The token endpoint URL",
													},
													tokenEndpointAuthentication: {
														type: "string",
														enum: ["client_secret_post", "client_secret_basic"],
														nullable: true,
														description:
															"Authentication method for the token endpoint",
													},
													jwksEndpoint: {
														type: "string",
														format: "uri",
														nullable: true,
														description: "The JWKS endpoint URL",
													},
													mapping: {
														type: "object",
														nullable: true,
														properties: {
															email: {
																type: "string",
																description:
																	"Field mapping for email (defaults to 'email')",
															},
															emailVerified: {
																type: "string",
																nullable: true,
																description:
																	"Field mapping for email verification (defaults to 'email_verified')",
															},
															name: {
																type: "string",
																description:
																	"Field mapping for name (defaults to 'name')",
															},
															image: {
																type: "string",
																nullable: true,
																description:
																	"Field mapping for image (defaults to 'picture')",
															},
															extraFields: {
																type: "object",
																additionalProperties: { type: "string" },
																nullable: true,
																description: "Additional field mappings",
															},
														},
													},
												},
												required: [
													"issuer",
													"pkce",
													"clientId",
													"clientSecret",
													"discoveryEndpoint",
												],
												description: "OIDC configuration for the provider",
											},
											organizationId: {
												type: "string",
												nullable: true,
												description: "ID of the linked organization, if any",
											},
											userId: {
												type: "string",
												description:
													"ID of the user who registered the provider",
											},
											providerId: {
												type: "string",
												description: "Unique identifier for the provider",
											},
											redirectURI: {
												type: "string",
												format: "uri",
												description:
													"The redirect URI for the provider callback",
											},
										},
										required: [
											"issuer",
											"domain",
											"oidcConfig",
											"userId",
											"providerId",
											"redirectURI",
										],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const user = ctx.context.session?.user;
			if (!user) {
				throw new APIError("UNAUTHORIZED");
			}

			const limit =
				typeof options?.providersLimit === "function"
					? await options.providersLimit(user)
					: (options?.providersLimit ?? 10);

			if (!limit) {
				throw new APIError("FORBIDDEN", {
					message: "SSO provider registration is disabled",
				});
			}

			const providerCount = await ctx.context.adapter.count({
				model: "ssoProvider",
				where: [{ field: "userId", value: user.id }],
			});

			if (providerCount >= limit) {
				throw new APIError("FORBIDDEN", {
					message: "You have reached the maximum number of SSO providers",
				});
			}

			const body = ctx.body;
			const additionalFields = parseSSOProviderAdditionalFields(
				options,
				body,
				"create",
			);

			if (body.samlConfig) {
				const maxMetadataSize =
					options?.saml?.maxMetadataSize ??
					constants.DEFAULT_MAX_SAML_METADATA_SIZE;
				assertSAMLMetadataSize(
					body.samlConfig.idpMetadata?.metadata,
					"IdP",
					maxMetadataSize,
				);
				assertSAMLMetadataSize(
					body.samlConfig.spMetadata?.metadata,
					"SP",
					maxMetadataSize,
				);
			}

			if (ctx.body.organizationId) {
				const member = await ctx.context.adapter.findOne<Member>({
					model: "member",
					where: [
						{
							field: "userId",
							value: user.id,
						},
						{
							field: "organizationId",
							value: ctx.body.organizationId,
						},
					],
				});
				if (!member) {
					throw new APIError("BAD_REQUEST", {
						message: "You are not a member of the organization",
					});
				}
				if (ctx.context.hasPlugin("organization") && !hasOrgAdminRole(member)) {
					throw new APIError("FORBIDDEN", {
						message:
							"You must be an organization owner or admin to register SSO providers",
					});
				}
			}

			// SSO provider ids currently share the account-linking provider namespace.
			// Reject collisions so a user-registered SSO provider cannot be confused
			// with another account-producing provider.
			// TODO(next): replace providerId account-link ownership with immutable
			// SSO provider instance ids, then remove this cross-plugin slug coupling.
			// Trust for SSO providers is established separately via
			// verified domain ownership, never by this shared namespace.
			const reservedProviderIds = new Set<string>([
				...BUILT_IN_ACCOUNT_PROVIDER_IDS,
				...Object.keys(ctx.context.options.socialProviders ?? {}),
				...ctx.context.socialProviders.map((p) => p.id),
				...ctx.context.trustedProviders,
				...(options?.defaultSSO?.map((p) => p.providerId) ?? []),
			]);
			if (reservedProviderIds.has(body.providerId)) {
				ctx.context.logger.warn(
					`SSO provider registration rejected for reserved providerId: ${body.providerId}`,
				);
				throw new APIError("UNPROCESSABLE_ENTITY", {
					message:
						"This providerId is reserved and cannot be used for an SSO provider",
				});
			}

			const existingProvider = await ctx.context.adapter.findOne({
				model: "ssoProvider",
				where: [
					{
						field: "providerId",
						value: body.providerId,
					},
				],
			});

			if (existingProvider) {
				ctx.context.logger.info(
					`SSO provider creation attempt with existing providerId: ${body.providerId}`,
				);
				throw new APIError("UNPROCESSABLE_ENTITY", {
					message: "SSO provider with this providerId already exists",
				});
			}

			if (body.oidcConfig) {
				try {
					validateOIDCEndpointUrls(
						body.oidcConfig,
						(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
					);
				} catch (error) {
					if (error instanceof DiscoveryError) {
						throw mapDiscoveryErrorToAPIError(error);
					}
					throw error;
				}
			}

			let hydratedOIDCConfig: HydratedOIDCConfig | null = null;
			if (body.oidcConfig && !body.oidcConfig.skipDiscovery) {
				try {
					hydratedOIDCConfig = await discoverOIDCConfig({
						issuer: body.issuer,
						existingConfig: {
							discoveryEndpoint: body.oidcConfig.discoveryEndpoint,
							authorizationEndpoint: body.oidcConfig.authorizationEndpoint,
							tokenEndpoint: body.oidcConfig.tokenEndpoint,
							jwksEndpoint: body.oidcConfig.jwksEndpoint,
							userInfoEndpoint: body.oidcConfig.userInfoEndpoint,
							tokenEndpointAuthentication:
								body.oidcConfig.tokenEndpointAuthentication,
						},
						isTrustedOrigin: (url: string) => ctx.context.isTrustedOrigin(url),
						isConfiguredTrustedOrigin: (url: string) =>
							ctx.context.isConfiguredTrustedOrigin?.(url) === true,
					});
				} catch (error) {
					if (error instanceof DiscoveryError) {
						throw mapDiscoveryErrorToAPIError(error);
					}
					throw error;
				}
			}

			const buildOIDCConfig = () => {
				if (!body.oidcConfig) return null;

				if (body.oidcConfig.skipDiscovery) {
					return JSON.stringify({
						issuer: body.issuer,
						clientId: body.oidcConfig.clientId,
						clientSecret: body.oidcConfig.clientSecret,
						authorizationEndpoint: body.oidcConfig.authorizationEndpoint,
						tokenEndpoint: body.oidcConfig.tokenEndpoint,
						tokenEndpointAuthentication:
							body.oidcConfig.tokenEndpointAuthentication ||
							"client_secret_basic",
						privateKeyId: body.oidcConfig.privateKeyId,
						privateKeyAlgorithm: body.oidcConfig.privateKeyAlgorithm,
						jwksEndpoint: body.oidcConfig.jwksEndpoint,
						pkce: body.oidcConfig.pkce,
						discoveryEndpoint:
							body.oidcConfig.discoveryEndpoint ||
							`${body.issuer}/.well-known/openid-configuration`,
						mapping: body.oidcConfig.mapping,
						scopes: body.oidcConfig.scopes,
						userInfoEndpoint: body.oidcConfig.userInfoEndpoint,
						overrideUserInfo:
							ctx.body.overrideUserInfo ||
							options?.defaultOverrideUserInfo ||
							false,
					});
				}

				if (!hydratedOIDCConfig) return null;

				return JSON.stringify({
					issuer: hydratedOIDCConfig.issuer,
					clientId: body.oidcConfig.clientId,
					clientSecret: body.oidcConfig.clientSecret,
					authorizationEndpoint: hydratedOIDCConfig.authorizationEndpoint,
					tokenEndpoint: hydratedOIDCConfig.tokenEndpoint,
					tokenEndpointAuthentication:
						hydratedOIDCConfig.tokenEndpointAuthentication,
					privateKeyId: body.oidcConfig.privateKeyId,
					privateKeyAlgorithm: body.oidcConfig.privateKeyAlgorithm,
					jwksEndpoint: hydratedOIDCConfig.jwksEndpoint,
					pkce: body.oidcConfig.pkce,
					discoveryEndpoint: hydratedOIDCConfig.discoveryEndpoint,
					mapping: body.oidcConfig.mapping,
					scopes: body.oidcConfig.scopes,
					userInfoEndpoint: hydratedOIDCConfig.userInfoEndpoint,
					overrideUserInfo:
						ctx.body.overrideUserInfo ||
						options?.defaultOverrideUserInfo ||
						false,
				});
			};

			if (body.samlConfig) {
				validateConfigAlgorithms(
					{
						signatureAlgorithm: body.samlConfig.signatureAlgorithm,
						digestAlgorithm: body.samlConfig.digestAlgorithm,
					},
					options?.saml?.algorithms,
				);

				validateCertSources(body.samlConfig);
				assertSAMLIdentityProviderAuthority(body.samlConfig);
				assertSAMLServiceProviderMetadataPolicy({
					...body.samlConfig,
					issuer: body.issuer,
				});

				// Validate that the config has a usable IdP entry point
				const hasIdpMetadata = body.samlConfig.idpMetadata?.metadata;
				let hasEntryPoint = false;
				if (body.samlConfig.entryPoint) {
					try {
						new URL(body.samlConfig.entryPoint);
						hasEntryPoint = true;
					} catch {
						// not a valid URL
					}
				}
				const hasSingleSignOnService =
					body.samlConfig.idpMetadata?.singleSignOnService?.length;
				if (!hasIdpMetadata && !hasEntryPoint && !hasSingleSignOnService) {
					throw new APIError("BAD_REQUEST", {
						message:
							"SAML configuration requires either idpMetadata.metadata (IdP metadata XML), idpMetadata.singleSignOnService, or a valid entryPoint URL",
					});
				}
			}

			const oidcConfigJSON = buildOIDCConfig();
			const oidcConfig = oidcConfigJSON
				? (JSON.parse(oidcConfigJSON) as OIDCConfig)
				: null;
			if (oidcConfig) {
				if (
					oidcConfig.tokenEndpointAuthentication !== "private_key_jwt" &&
					!oidcConfig.clientSecret
				) {
					throw new APIError("BAD_REQUEST", {
						message:
							"clientSecret is required when using client_secret_basic or client_secret_post authentication",
					});
				}
				if (
					oidcConfig.tokenEndpointAuthentication === "private_key_jwt" &&
					!options?.resolvePrivateKey &&
					!options?.defaultSSO?.some(
						(p: Record<string, unknown>) =>
							p.providerId === body.providerId &&
							"privateKey" in p &&
							p.privateKey,
					)
				) {
					throw new APIError("BAD_REQUEST", {
						message:
							"private_key_jwt authentication requires either a resolvePrivateKey callback or a privateKey in defaultSSO",
					});
				}
			}
			const storedOIDCConfig = oidcConfig
				? await serializeOIDCConfig(ctx.context, options, oidcConfig)
				: null;

			let domainVerificationToken: string | undefined;
			let domainVerified: boolean | undefined;

			// A failed registration must not leave the provider behind, or a retry
			// fails as a duplicate. Adapters without transactions do not roll back,
			// so the row this request inserted is removed by its id. A known veto
			// removes it directly. After any other failure, the provider stays only
			// when this request's token is stored, because an after hook can throw
			// once both records exist (inside the write, without AsyncLocalStorage).
			// When that check fails, only the provider is removed: the token row may
			// not be this request's, and a retry writes a fresh one.
			let createdId: string | undefined;
			let tokenVetoed = false;
			const tokenIdentifier = () =>
				getVerificationIdentifier(options, body.providerId);
			const keepProvider = async () => {
				if (tokenVetoed || !domainVerificationToken) return false;
				try {
					const stored =
						await ctx.context.internalAdapter.findVerificationValue(
							tokenIdentifier(),
						);
					return stored?.value === domainVerificationToken;
				} catch {
					return false;
				}
			};
			const provider = await runWithTransaction(
				ctx.context.adapter,
				async () => {
					const created = await (
						await getCurrentAdapter(ctx.context.adapter)
					).create<Record<string, any>, SSOProvider<O> & { id: string }>({
						model: "ssoProvider",
						data: {
							issuer: body.issuer,
							domain: body.domain,
							domainVerified: false,
							...additionalFields,
							oidcConfig: storedOIDCConfig,
							samlConfig: body.samlConfig
								? JSON.stringify({
										issuer: body.issuer,
										entryPoint: body.samlConfig.entryPoint,
										cert: body.samlConfig.cert,
										audience: body.samlConfig.audience,
										callbackUrl: body.samlConfig.callbackUrl,
										idpInitiatedCallbackUrl:
											body.samlConfig.idpInitiatedCallbackUrl,
										idpMetadata: body.samlConfig.idpMetadata,
										spMetadata: body.samlConfig.spMetadata,
										wantAssertionsSigned: body.samlConfig.wantAssertionsSigned,
										authnRequestsSigned: body.samlConfig.authnRequestsSigned,
										signatureAlgorithm: body.samlConfig.signatureAlgorithm,
										digestAlgorithm: body.samlConfig.digestAlgorithm,
										identifierFormat: body.samlConfig.identifierFormat,
										privateKey: body.samlConfig.privateKey,
										mapping: body.samlConfig.mapping,
									})
								: null,
							organizationId: body.organizationId,
							userId: ctx.context.session.user.id,
							providerId: body.providerId,
						},
					});
					createdId = created.id;

					if (options?.domainVerification?.enabled) {
						domainVerified = false;
						domainVerificationToken = generateRandomString(24);

						const verification =
							await ctx.context.internalAdapter.createVerificationValue({
								identifier: tokenIdentifier(),
								value: domainVerificationToken,
								expiresAt: new Date(Date.now() + 3600 * 24 * 7 * 1000), // 1 week
							});
						if (!verification) {
							tokenVetoed = true;
							throw APIError.from(
								"INTERNAL_SERVER_ERROR",
								BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
							);
						}
					}
					return created;
				},
			).catch(async (error: unknown) => {
				if (createdId && !(await keepProvider())) {
					await ctx.context.adapter.deleteMany({
						model: "ssoProvider",
						where: [{ field: "id", value: createdId }],
					});
				}
				throw error;
			});

			type SSOProviderResponse = {
				redirectURI: string;
				oidcConfig: OIDCConfig | null;
				samlConfig: SAMLConfig | null;
			} & Omit<InferSSOProvider<O>, "oidcConfig" | "samlConfig">;

			type SSOProviderReturn = O["domainVerification"] extends { enabled: true }
				? SSOProviderResponse & {
						domainVerified: boolean;
						domainVerificationToken: string;
					}
				: SSOProviderResponse;

			const result = {
				...filterSSOProviderAdditionalFields(
					provider as unknown as Record<string, unknown>,
					options,
				),
				oidcConfig,
				samlConfig: safeJsonParse<SAMLConfig>(
					provider.samlConfig as unknown as string,
				),
				redirectURI: getOIDCRedirectURI(
					ctx.context.baseURL,
					provider.providerId,
					options,
				),
				...(options?.domainVerification?.enabled ? { domainVerified } : {}),
				...(options?.domainVerification?.enabled
					? { domainVerificationToken }
					: {}),
			};

			return ctx.json(result as SSOProviderReturn);
		},
	);
};

type ProviderDomain = {
	providerId: string;
	domain: string;
	domainVerified?: boolean;
};

async function findProviderByDomain(
	adapter: DBAdapter,
	domain: string,
	requireVerified: boolean,
	pageSize?: number,
): Promise<SSOProvider<SSOOptions> | null> {
	const select = ["providerId", "domain"];
	if (requireVerified) select.push("domainVerified");
	const query = { model: "ssoProvider", select };
	const limit = pageSize ?? 100;
	const firstPage = await adapter.findMany<ProviderDomain>({ ...query, limit });
	// Adapters cannot portably trim stored domains. Read only routing fields
	// when more pages could contain another spelling of the same domain.
	const rows =
		firstPage.length < limit
			? firstPage
			: await findAllPages<ProviderDomain>(
					adapter,
					{ ...query, sortBy: { field: "providerId", direction: "asc" } },
					{ defaultPageSize: limit },
				);
	const normalized = domain.toLowerCase();
	const isUsable = (row: ProviderDomain) =>
		!requireVerified || row.domainVerified === true;
	const exact = rows.filter(
		(row) => row.domain.trim().toLowerCase() === normalized,
	);
	const matchesDomain = (row: ProviderDomain) =>
		domainMatches(normalized, row.domain);
	const broader = firstPage.filter(matchesDomain);
	const match =
		exact.find(isUsable) ??
		broader.find(isUsable) ??
		rows.find((row) => isUsable(row) && matchesDomain(row)) ??
		exact[0] ??
		broader[0];
	if (!match) return null;

	const storedDomain = match.domain.trim().toLowerCase();
	const matchedDomains = (parseProviderDomains(match.domain) ?? []).filter(
		(claim) => normalized === claim || normalized.endsWith(`.${claim}`),
	);
	const ambiguous =
		isUsable(match) &&
		rows.some(
			(row) =>
				row.providerId !== match.providerId &&
				isUsable(row) &&
				(row.domain.trim().toLowerCase() === storedDomain ||
					parseProviderDomains(row.domain)?.some((claim) =>
						matchedDomains.includes(claim),
					)),
		);
	if (ambiguous) return null;
	return adapter.findOne<SSOProvider<SSOOptions>>({
		model: "ssoProvider",
		where: [
			{ field: "providerId", value: match.providerId },
			{ field: "domain", value: match.domain },
		],
	});
}

const signInSSOBodySchema = z.object({
	email: z
		.string({})
		.meta({
			description:
				"The email address to sign in with. Used to resolve the provider via the email domain; optional if providerId, domain, or organizationSlug is provided.",
		})
		.optional(),
	organizationSlug: z
		.string({})
		.meta({
			description: "The slug of the organization to sign in with.",
		})
		.optional(),
	providerId: z
		.string({})
		.meta({
			description:
				"The ID of the provider to sign in with. Can be provided instead of email.",
		})
		.optional(),
	domain: z
		.string({})
		.meta({
			description:
				"The email domain of the provider. Can be provided instead of email.",
		})
		.optional(),
	callbackURL: z.string({}).meta({
		description: "The URL to redirect to after successful sign-in.",
	}),
	errorCallbackURL: z
		.string({})
		.meta({
			description: "The URL to redirect to if the sign-in flow fails.",
		})
		.optional(),
	newUserCallbackURL: z
		.string({})
		.meta({
			description:
				"The URL to redirect to after sign-in if the user is newly registered.",
		})
		.optional(),
	scopes: z
		.array(z.string(), {})
		.meta({
			description: "Scopes to request from the provider.",
		})
		.optional(),
	loginHint: z
		.string({})
		.meta({
			description:
				"Login hint to send to the identity provider (e.g., email or identifier). If supported, sent as 'login_hint'.",
		})
		.optional(),
	additionalParams: additionalAuthorizationParamsSchema,
	requestSignUp: z
		.boolean({})
		.meta({
			description:
				"Explicitly request sign-up. Useful when disableImplicitSignUp is true for this provider.",
		})
		.optional(),
	providerType: z
		.enum(["oidc", "saml"])
		.meta({
			description: "The provider protocol to sign in with.",
		})
		.optional(),
});

export const signInSSO = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sign-in/sso",
		{
			method: "POST",
			body: signInSSOBodySchema,
			metadata: {
				openapi: {
					operationId: "signInWithSSO",
					summary: "Sign in with SSO provider",
					description:
						"This endpoint is used to sign in with an SSO provider. It redirects to the provider's authorization URL",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										email: {
											type: "string",
											description:
												"The email address to sign in with. Used to resolve the provider via the email domain; optional if providerId, domain, or organizationSlug is provided.",
										},
										organizationSlug: {
											type: "string",
											description:
												"The slug of the organization to sign in with.",
										},
										providerId: {
											type: "string",
											description:
												"The ID of the provider to sign in with. Can be provided instead of email.",
										},
										domain: {
											type: "string",
											description:
												"The email domain of the provider. Can be provided instead of email.",
										},
										callbackURL: {
											type: "string",
											description:
												"The URL to redirect to after successful sign-in.",
										},
										errorCallbackURL: {
											type: "string",
											description:
												"The URL to redirect to if the sign-in flow fails.",
										},
										newUserCallbackURL: {
											type: "string",
											description:
												"The URL to redirect to after sign-in if the user is newly registered.",
										},
										scopes: {
											type: "array",
											items: { type: "string" },
											description: "Scopes to request from the provider.",
										},
										loginHint: {
											type: "string",
											description:
												"Login hint to send to the identity provider (e.g., email or identifier). If supported, sent as 'login_hint'.",
										},
										additionalParams: {
											type: "object",
											additionalProperties: { type: "string" },
											description:
												"Extra query parameters to append to the OIDC provider authorization URL. RFC 6749 reserved keys (state, client_id, redirect_uri, response_type, code_challenge, code_challenge_method, scope) are rejected. Not supported for SAML providers.",
										},
										requestSignUp: {
											type: "boolean",
											description:
												"Explicitly request sign-up. Useful when disableImplicitSignUp is true for this provider.",
										},
										providerType: {
											type: "string",
											enum: ["oidc", "saml"],
											description: "The provider protocol to sign in with.",
										},
									},
									required: ["callbackURL"],
								},
							},
						},
					},
					responses: {
						"200": {
							description:
								"Authorization URL generated successfully for SSO sign-in",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											url: {
												type: "string",
												format: "uri",
												description:
													"The authorization URL to redirect the user to for SSO sign-in",
											},
											redirect: {
												type: "boolean",
												description:
													"Indicates that the client should redirect to the provided URL",
												enum: [true],
											},
										},
										required: ["url", "redirect"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const body = ctx.body;
			let { email, organizationSlug, providerId, domain } = body;
			if (
				!options?.defaultSSO?.length &&
				!email &&
				!organizationSlug &&
				!domain &&
				!providerId
			) {
				throw new APIError("BAD_REQUEST", {
					message: "email, organizationSlug, domain or providerId is required",
				});
			}
			domain = domain?.trim() || email?.split("@")[1]?.trim();
			let orgId = "";
			if (organizationSlug) {
				orgId = await ctx.context.adapter
					.findOne<{ id: string }>({
						model: "organization",
						where: [
							{
								field: "slug",
								value: organizationSlug,
							},
						],
					})
					.then((res) => {
						if (!res) {
							return "";
						}
						return res.id;
					});
			}
			let provider: SSOProvider<SSOOptions> | null = null;
			if (options?.defaultSSO?.length) {
				// Find matching default SSO provider by providerId
				const matchingDefault = providerId
					? options.defaultSSO.find(
							(defaultProvider) => defaultProvider.providerId === providerId,
						)
					: options.defaultSSO.find(
							(defaultProvider) =>
								domain && domainMatches(domain, defaultProvider.domain),
						);

				if (matchingDefault) {
					provider = {
						issuer:
							matchingDefault.samlConfig?.issuer ||
							matchingDefault.oidcConfig?.issuer ||
							"",
						providerId: matchingDefault.providerId,
						userId: "default",
						oidcConfig: matchingDefault.oidcConfig,
						samlConfig: matchingDefault.samlConfig,
						domain: matchingDefault.domain,
						...(options.domainVerification?.enabled
							? { domainVerified: true }
							: {}),
					} as SSOProvider<SSOOptions>;
				}
			}
			if (!providerId && !orgId && !domain) {
				throw new APIError("BAD_REQUEST", {
					message: "providerId, orgId or domain is required",
				});
			}
			const isUsable = (candidate: SSOProvider<SSOOptions>) =>
				!options?.domainVerification?.enabled ||
				Boolean("domainVerified" in candidate && candidate.domainVerified);
			// Try to find provider in database
			if (!provider) {
				const parseProvider = async (res: SSOProvider<SSOOptions> | null) => {
					if (!res) return null;
					return {
						...res,
						// The authorization URL does not need the client secret.
						oidcConfig:
							(await readOIDCConfig(ctx.context, options, res.oidcConfig, {
								decryptSecret: false,
							})) || undefined,
						samlConfig: res.samlConfig
							? safeJsonParse<SAMLConfig>(
									res.samlConfig as unknown as string,
								) || undefined
							: undefined,
					};
				};

				if (providerId || orgId) {
					// Exact match for providerId or orgId
					provider = await parseProvider(
						await ctx.context.adapter.findOne<SSOProvider<SSOOptions>>({
							model: "ssoProvider",
							where: [
								{
									field: providerId ? "providerId" : "organizationId",
									value: providerId || orgId,
								},
							],
						}),
					);
				} else if (domain) {
					provider = await parseProvider(
						await findProviderByDomain(
							ctx.context.adapter,
							domain,
							!!options?.domainVerification?.enabled,
							ctx.context.options.advanced?.database?.defaultFindManyLimit,
						),
					);
				}
			}

			if (!provider) {
				throw new APIError("NOT_FOUND", {
					message: "No provider found for the issuer",
				});
			}

			if (body.providerType) {
				if (body.providerType === "oidc" && !provider.oidcConfig) {
					throw new APIError("BAD_REQUEST", {
						message: "OIDC provider is not configured",
					});
				}
				if (body.providerType === "saml" && !provider.samlConfig) {
					throw new APIError("BAD_REQUEST", {
						message: "SAML provider is not configured",
					});
				}
			}

			if (!isUsable(provider)) {
				throw new APIError("UNAUTHORIZED", {
					message: "Provider domain has not been verified",
				});
			}

			if (provider.oidcConfig && body.providerType !== "saml") {
				let config = provider.oidcConfig;
				try {
					config = await ensureRuntimeDiscovery(
						provider.oidcConfig,
						provider.issuer,
						(url) => ctx.context.isTrustedOrigin(url),
						(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
					);
				} catch (error) {
					if (error instanceof DiscoveryError) {
						throw mapDiscoveryErrorToAPIError(error);
					}
					throw error;
				}
				if (!config.authorizationEndpoint) {
					throw new APIError("BAD_REQUEST", {
						message: "Invalid OIDC configuration. Authorization URL not found.",
					});
				}
				await addOAuthServerContext({
					[SSO_PROVIDER_STATE_KEY]: await computeSSOProviderReference(provider),
				});
				const state = await generateState(ctx);
				const redirectURI = getOIDCRedirectURI(
					ctx.context.baseURL,
					provider.providerId,
					options,
				);
				const authorizationURL = await createAuthorizationURL({
					id: provider.issuer,
					options: {
						clientId: config.clientId,
						clientSecret: config.clientSecret,
					},
					redirectURI,
					state: state.state,
					codeVerifier: config.pkce ? state.codeVerifier : undefined,
					scopes: ctx.body.scopes ||
						config.scopes || ["openid", "email", "profile", "offline_access"],
					loginHint: ctx.body.loginHint || email,
					authorizationEndpoint: config.authorizationEndpoint,
					additionalParams: ctx.body.additionalParams,
				});
				return ctx.json({
					url: authorizationURL.toString(),
					redirect: true,
				});
			}
			if (provider.samlConfig) {
				if (ctx.body.additionalParams) {
					throw new APIError("BAD_REQUEST", {
						message:
							"additionalParams is not supported for SAML providers; the SAML AuthnRequest is signed and cannot carry caller-supplied query parameters.",
					});
				}
				const parsedSamlConfig =
					typeof provider.samlConfig === "object"
						? provider.samlConfig
						: safeJsonParse<SAMLConfig>(
								provider.samlConfig as unknown as string,
							);
				if (!parsedSamlConfig) {
					throw new APIError("BAD_REQUEST", {
						message: "Invalid SAML configuration",
					});
				}

				if (
					parsedSamlConfig.authnRequestsSigned &&
					!parsedSamlConfig.spMetadata?.privateKey &&
					!parsedSamlConfig.privateKey
				) {
					throw new APIError("BAD_REQUEST", {
						message:
							"authnRequestsSigned is enabled but no privateKey provided in spMetadata or samlConfig",
					});
				}

				const providerReference = await computeSSOProviderReference(provider);
				const { state: relayState } = await generateRelayState(
					ctx,
					undefined,
					providerReference,
				);

				const sp = createSP(
					parsedSamlConfig,
					ctx.context.baseURL,
					provider.providerId,
					{ relayState },
				);
				const idp = createIdP(parsedSamlConfig);
				const loginRequest = sp.createLoginRequest(
					idp,
					"redirect",
				) as BindingContext & {
					entityEndpoint: string;
					type: string;
					id: string;
				};
				if (!loginRequest) {
					throw new APIError("BAD_REQUEST", {
						message: "Invalid SAML request",
					});
				}

				const shouldSaveRequest =
					loginRequest.id &&
					options?.saml?.enableInResponseToValidation !== false;
				if (shouldSaveRequest) {
					const ttl =
						options?.saml?.requestTTL ?? constants.DEFAULT_AUTHN_REQUEST_TTL_MS;
					const record: AuthnRequestRecord = {
						id: loginRequest.id,
						providerId: provider.providerId,
						providerReference,
						createdAt: Date.now(),
						expiresAt: Date.now() + ttl,
					};
					const verification =
						await ctx.context.internalAdapter.createVerificationValue({
							identifier: `${constants.AUTHN_REQUEST_KEY_PREFIX}${record.id}`,
							value: JSON.stringify(record),
							expiresAt: new Date(record.expiresAt),
						});
					if (!verification) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
						);
					}
				}

				return ctx.json({
					url: loginRequest.context,
					redirect: true,
				});
			}
			throw new APIError("BAD_REQUEST", {
				message: "Invalid SSO provider",
			});
		},
	);
};

const callbackSSOQuerySchema = z.object({
	code: z.string().optional(),
	state: z.string().optional(),
	error: z.string().optional(),
	error_description: z.string().optional(),
});

function getStringErrorField(value: unknown, field: string) {
	if (!value || typeof value !== "object") return;
	const fieldValue = (value as Record<string, unknown>)[field];
	return typeof fieldValue === "string" && fieldValue.length > 0
		? fieldValue
		: undefined;
}

function getOIDCErrorDescription(error: unknown, fallback: string): string {
	const nestedError =
		error && typeof error === "object"
			? (error as Record<string, unknown>).error
			: undefined;
	const description =
		getStringErrorField(nestedError, "error_description") ||
		getStringErrorField(error, "error_description") ||
		getStringErrorField(nestedError, "message") ||
		getStringErrorField(error, "message") ||
		getStringErrorField(error, "statusText") ||
		getStringErrorField(nestedError, "error") ||
		getStringErrorField(error, "error");
	if (description) return description;
	if (error && typeof error === "object") {
		const status = (error as Record<string, unknown>).status;
		if (typeof status === "number") return `HTTP ${status}`;
		if (typeof status === "string" && status.length > 0) return status;
	}
	return fallback;
}

/**
 * Core OIDC callback handler logic, shared between the per-provider and
 * shared callback endpoints. Resolves the provider, exchanges the
 * authorization code for tokens, and creates a session.
 *
 * @param stateData - Pre-parsed state data. If not provided, it will be
 *   parsed from the request context.
 */
async function handleOIDCCallback(
	ctx: any,
	options: SSOOptions | undefined,
	providerId: string,
	stateData?: Awaited<ReturnType<typeof parseState>>,
	parsedProviderReference?: SSOProviderReference,
) {
	const { code, error, error_description } = ctx.query;
	if (!stateData) {
		stateData = await parseState(ctx);
	}
	if (!stateData) {
		const errorURL =
			ctx.context.options.onAPIError?.errorURL ||
			`${ctx.context.baseURL}/error`;
		const params = new URLSearchParams({ error: "invalid_state" });
		const redirectURL = appendQueryParams(errorURL, params);

		throw ctx.redirect(redirectURL);
	}
	const providerReference =
		parsedProviderReference ??
		parseSSOProviderReference(
			stateData.serverContext?.[SSO_PROVIDER_STATE_KEY],
		);
	const { callbackURL, errorURL, newUserURL, requestSignUp } = stateData;
	const redirectOIDCError = (error: string, description?: string): never => {
		const baseURL = errorURL || callbackURL;
		const params = new URLSearchParams({ error });
		if (description) params.set("error_description", description);
		const redirectURL = appendQueryParams(baseURL, params);

		throw ctx.redirect(redirectURL);
	};
	if (!code || error) {
		return redirectOIDCError(
			error || "invalid_request",
			error_description || (error ? error : "authorization_code_not_found"),
		);
	}
	let provider: SSOProvider<SSOOptions> | null;
	try {
		provider = await resolveOIDCProvider(ctx, options, providerId, {
			decryptSecret: true,
		});
	} catch (error) {
		if (isAPIError(error) && error.body?.code === UNREADABLE_CLIENT_SECRET) {
			return redirectOIDCError("server_error", "client_secret_unreadable");
		}
		throw error;
	}
	if (!provider) {
		return redirectOIDCError("invalid_provider", "provider not found");
	}
	const acceptedProviderReference =
		providerReference ??
		redirectOIDCError("invalid_state", "missing_sso_provider_reference");
	if (
		!(await isCurrentSSOProviderReference(provider, acceptedProviderReference))
	) {
		return redirectOIDCError(
			"invalid_state",
			"sso_provider_changed_during_authentication",
		);
	}

	if (
		options?.domainVerification?.enabled &&
		!("domainVerified" in provider && provider.domainVerified)
	) {
		throw new APIError("UNAUTHORIZED", {
			message: "Provider domain has not been verified",
		});
	}

	let config = provider.oidcConfig;

	if (!config) {
		return redirectOIDCError("invalid_provider", "provider not found");
	}

	try {
		config = await ensureRuntimeDiscovery(
			config,
			provider.issuer,
			(url) => ctx.context.isTrustedOrigin(url),
			(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
		);
	} catch (error) {
		if (error instanceof DiscoveryError) {
			return redirectOIDCError("discovery_failed", error.message);
		}
		return redirectOIDCError("discovery_failed", "unexpected_discovery_error");
	}
	if (!config.scopes) {
		config = {
			...config,
			scopes: ["openid", "email", "profile", "offline_access"],
		};
	}

	if (!config.tokenEndpoint) {
		return redirectOIDCError("invalid_provider", "token_endpoint_not_found");
	}

	const tokenEndpoint = config.tokenEndpoint;
	let tokenEndpointAuth: TokenEndpointAuth =
		config.tokenEndpointAuthentication === "client_secret_post"
			? { method: "client_secret_post" }
			: { method: "client_secret_basic" };

	if (config.tokenEndpointAuthentication === "private_key_jwt") {
		let resolved: ResolvePrivateKeyResult | undefined;
		let resolvedFromDefault = false;

		const matchingDefault = options?.defaultSSO?.find(
			(p: Record<string, unknown>) =>
				p.providerId === provider.providerId &&
				"privateKey" in p &&
				p.privateKey,
		);
		if (
			matchingDefault &&
			"privateKey" in matchingDefault &&
			matchingDefault.privateKey
		) {
			resolved = matchingDefault.privateKey;
			resolvedFromDefault = true;
		}

		if (!resolved && options?.resolvePrivateKey) {
			resolved = await options.resolvePrivateKey({
				providerId: provider.providerId,
				keyId: config.privateKeyId,
				issuer: config.issuer,
			});
		}

		if (!resolvedFromDefault && resolved?.clientAssertion) {
			if (resolved.privateKeyJwk || resolved.privateKeyPem) {
				ctx.context.logger.error(
					`resolvePrivateKey returned both clientAssertion and private key material for SSO provider "${provider.providerId}". Return one or the other.`,
				);
				return redirectOIDCError(
					"invalid_provider",
					"client_assertion_with_private_key",
				);
			}
			const getCustomAssertion = resolved.clientAssertion;
			tokenEndpointAuth = {
				method: "private_key_jwt",
				getClientAssertion: async (assertionCtx) => {
					try {
						return await getCustomAssertion(assertionCtx);
					} catch (error) {
						ctx.context.logger.error(
							`Failed to build client assertion for SSO provider "${provider.providerId}"`,
							error,
						);
						return redirectOIDCError(
							"invalid_provider",
							"client_assertion_failed",
						);
					}
				},
			};
		} else {
			if (!resolved || (!resolved.privateKeyJwk && !resolved.privateKeyPem)) {
				return redirectOIDCError(
					"invalid_provider",
					"no_private_key_available",
				);
			}

			const rawAlg = config.privateKeyAlgorithm ?? resolved.algorithm;
			const algorithm: ClientAssertionSigningAlgorithm | undefined =
				rawAlg &&
				(CLIENT_ASSERTION_SIGNING_ALGORITHMS as readonly string[]).includes(
					rawAlg,
				)
					? (rawAlg as ClientAssertionSigningAlgorithm)
					: undefined;

			tokenEndpointAuth = {
				method: "private_key_jwt",
				getClientAssertion: createPrivateKeyJwtClientAssertionGetter({
					privateKeyJwk: resolved.privateKeyJwk,
					privateKeyPem: resolved.privateKeyPem,
					kid: config.privateKeyId ?? resolved.kid,
					algorithm,
				}),
			};
		}
	}

	const tokenRequestOptions: {
		clientId: string;
		clientSecret?: string | undefined;
	} = {
		clientId: config.clientId,
	};
	if (tokenEndpointAuth.method !== "private_key_jwt") {
		tokenRequestOptions.clientSecret = config.clientSecret;
	}

	const tokenResponse = await (async () => {
		const { body, headers } = await authorizationCodeRequest({
			code,
			codeVerifier: config.pkce ? stateData.codeVerifier : undefined,
			redirectURI: getOIDCRedirectURI(
				ctx.context.baseURL,
				provider.providerId,
				options,
			),
			options: tokenRequestOptions,
			tokenEndpoint,
			tokenEndpointAuth,
		});
		const { data, error } = await fetchOIDCEndpoint<object>(
			"tokenEndpoint",
			tokenEndpoint,
			{
				method: "POST",
				body,
				headers,
			},
			(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
		);
		if (error) {
			return redirectOIDCError(
				"invalid_provider",
				getOIDCErrorDescription(error, "token_response_error"),
			);
		}
		if (!data) {
			throw new Error("Token endpoint returned an empty response");
		}
		return getOAuth2Tokens(data);
	})().catch((e) => {
		if (isAPIError(e)) {
			throw e;
		}
		ctx.context.logger.error("Error validating authorization code", e);
		if (e instanceof DiscoveryError) {
			return redirectOIDCError("invalid_provider", e.message);
		}
		return redirectOIDCError(
			"invalid_provider",
			getOIDCErrorDescription(e, "token_response_error"),
		);
	});
	if (!tokenResponse) {
		return redirectOIDCError("invalid_provider", "token_response_not_found");
	}
	type OIDCUserInfo = {
		id?: string;
		email?: string;
		name?: string;
		image?: string;
		emailVerified?: boolean;
	} & Record<string, unknown>;
	let userInfo: OIDCUserInfo | null = null;
	const mapping = config.mapping || {};
	const readStringClaim = (
		claims: Record<string, unknown>,
		claim: string,
	): string | undefined => {
		const value = claims[claim];
		return typeof value === "string" && value.length > 0 ? value : undefined;
	};
	// Some IdPs send a list of addresses, such as Azure AD B2C's `emails`.
	const readEmailClaim = (claims: Record<string, unknown>) =>
		[claims[mapping.email || "email"]]
			.flat()
			.find(
				(value): value is string =>
					typeof value === "string" && value.length > 0,
			);
	// The raw, unmapped provider claims, forwarded to the validateUserInfo gate
	// as `source.sso.profile` so a policy can inspect provider-specific fields.
	let rawProfile: Record<string, unknown> | undefined;
	let verifiedIdToken: Awaited<ReturnType<typeof validateOIDCIdToken>> | null =
		null;

	if (tokenResponse.idToken) {
		const jwksEndpoint = config.jwksEndpoint;
		if (!jwksEndpoint) {
			return redirectOIDCError("invalid_provider", "jwks_endpoint_not_found");
		}
		const verified = await validateOIDCIdToken(
			tokenResponse.idToken,
			jwksEndpoint,
			{ audience: config.clientId, issuer: provider.issuer },
			(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
			getOIDCJWKSCache(ctx.context),
		).catch((error) => {
			if (error instanceof DiscoveryError) {
				return redirectOIDCError("invalid_provider", error.message);
			}
			ctx.context.logger.error(error);
			return null;
		});
		if (!verified) {
			return redirectOIDCError("invalid_provider", "token_not_verified");
		}
		if (!readStringClaim(verified.payload, "sub")) {
			return redirectOIDCError("invalid_provider", "id_token_subject_missing");
		}
		verifiedIdToken = verified;
	}
	if (options?.resolveUser && !verifiedIdToken) {
		return redirectOIDCError(
			"invalid_provider",
			"id_token_required_for_user_resolution",
		);
	}

	if (config.userInfoEndpoint) {
		const userInfoResponse = await fetchOIDCEndpoint<Record<string, unknown>>(
			"userInfoEndpoint",
			config.userInfoEndpoint,
			{
				headers: {
					Authorization: `Bearer ${tokenResponse.accessToken}`,
				},
			},
			(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
		).catch((e) => {
			if (e instanceof DiscoveryError) {
				return redirectOIDCError("invalid_provider", e.message);
			}
			throw e;
		});
		if (userInfoResponse.error) {
			return redirectOIDCError(
				"invalid_provider",
				userInfoResponse.error.message ||
					userInfoResponse.error.statusText ||
					"userinfo_response_error",
			);
		}
		const rawUserInfo =
			userInfoResponse.data ??
			redirectOIDCError("invalid_provider", "userinfo_response_not_found");
		if (verifiedIdToken && rawUserInfo.sub !== verifiedIdToken.payload.sub) {
			return redirectOIDCError(
				"invalid_provider",
				"id_token_userinfo_subject_mismatch",
			);
		}
		rawProfile = rawUserInfo;
		userInfo = {
			...Object.fromEntries(
				Object.entries(mapping.extraFields || {}).map(([key, value]) => [
					key,
					rawUserInfo[value],
				]),
			),
			id: readStringClaim(rawUserInfo, "sub"),
			email: readEmailClaim(rawUserInfo),
			emailVerified: options?.trustEmailVerified
				? (parseStringBoolean(
						rawUserInfo[mapping.emailVerified || "email_verified"],
					) ?? false)
				: false,
			name: readStringClaim(rawUserInfo, mapping.name || "name"),
			image: readStringClaim(rawUserInfo, mapping.image || "picture"),
		};
	} else if (verifiedIdToken) {
		const idToken = verifiedIdToken.payload;
		rawProfile = idToken;
		userInfo = {
			...Object.fromEntries(
				Object.entries(mapping.extraFields || {}).map(([key, value]) => [
					key,
					idToken[value],
				]),
			),
			id: idToken.sub,
			email: readEmailClaim(idToken),
			emailVerified: options?.trustEmailVerified
				? (parseStringBoolean(
						idToken[mapping.emailVerified || "email_verified"],
					) ?? false)
				: false,
			name: readStringClaim(idToken, mapping.name || "name"),
			image: readStringClaim(idToken, mapping.image || "picture"),
		};
	} else {
		return redirectOIDCError(
			"invalid_provider",
			"user_info_endpoint_not_found",
		);
	}

	if (!userInfo.email || !userInfo.id) {
		return redirectOIDCError("invalid_provider", "missing_user_info");
	}
	const userInfoEmail = userInfo.email;
	const userInfoId = userInfo.id;
	const providerUserAttributes = Object.fromEntries(
		Object.entries(userInfo).filter(([key]) => key !== "id"),
	);
	const providerUser = {
		...providerUserAttributes,
		email: userInfoEmail,
		name: typeof userInfo.name === "string" ? userInfo.name : "",
		image: typeof userInfo.image === "string" ? userInfo.image : undefined,
		emailVerified: options?.trustEmailVerified
			? userInfo.emailVerified === true
			: false,
	};
	const accountKey = {
		issuer:
			(verifiedIdToken && readStringClaim(verifiedIdToken.payload, "iss")) ||
			provider.issuer,
		accountId: userInfoId,
	};
	const isTrustedProvider =
		"domainVerified" in provider &&
		(provider as { domainVerified?: boolean }).domainVerified === true &&
		validateEmailDomain(userInfoEmail, provider.domain);

	let linked: Awaited<ReturnType<typeof handleOAuthUserInfo>>;
	try {
		if (options?.resolveUser) {
			assertSSOUserResolutionNativeTransactionSupport(ctx.context.adapter);
			assertSSOUserResolutionSessionStorage(ctx.context.options);
			await assertSSOUserResolutionAsyncContextSupport();
		}
		linked = await runWithTransaction(
			ctx.context.adapter,
			async () => {
				await lockSSOProviderForAccountLink(ctx, provider);
				// Only the provider reference is compared here, and it excludes the
				// client secret, so the secret is not decrypted inside the transaction.
				const currentProvider = await resolveOIDCProvider(
					ctx,
					options,
					providerId,
					{
						adapter: await getCurrentAdapter(ctx.context.adapter),
						decryptSecret: false,
					},
				);
				if (
					!currentProvider ||
					!(await isCurrentSSOProviderReference(
						currentProvider,
						acceptedProviderReference,
					))
				) {
					throw new APIError("CONFLICT", {
						code: "SSO_PROVIDER_CHANGED",
						message:
							"SSO provider changed while account linking was in progress",
					});
				}
				const resolution = options?.resolveUser
					? await resolveSSOUser(
							options.resolveUser,
							{
								protocol: "oidc",
								providerId: provider.providerId,
								accountKey,
								providerUser,
								providerClaims: rawProfile ?? {},
								verifiedIdTokenClaims: verifiedIdToken?.payload ?? {},
								providerReference: acceptedProviderReference,
							},
							await getCurrentAdapter(ctx.context.adapter),
							ctx.context.logger,
						)
					: undefined;
				if (resolution?.action === "reject") {
					throw new APIError("FORBIDDEN", {
						code: resolution.code,
						...(resolution.message === undefined
							? {}
							: { message: resolution.message }),
					});
				}
				const authentication = await handleOAuthUserInfo(ctx, {
					userInfo: {
						...providerUser,
						email: providerUser.email,
						name: providerUser.name,
						id: userInfoId,
						image: providerUser.image,
						emailVerified: providerUser.emailVerified,
					},
					account: {
						idToken: tokenResponse.idToken,
						accessToken: tokenResponse.accessToken,
						refreshToken: tokenResponse.refreshToken,
						accountId: userInfoId,
						providerId: provider.providerId,
						accessTokenExpiresAt: tokenResponse.accessTokenExpiresAt,
						refreshTokenExpiresAt: tokenResponse.refreshTokenExpiresAt,
						scope: tokenResponse.scopes?.join(","),
					},
					callbackURL,
					disableSignUp: options?.disableImplicitSignUp && !requestSignUp,
					overrideUserInfo: config.overrideUserInfo,
					source: {
						method: "sso-oidc",
						sso: { providerId: provider.providerId, profile: rawProfile },
					},
					isTrustedProvider,
					// SSO provider ids are user-controlled and live in the same namespace
					// as social providers. Never inherit trust from the global
					// `trustedProviders` list by name — rely solely on the SSO-specific
					// `isTrustedProvider` (verified domain ownership) computed above.
					trustProviderByName: false,
					selectedUser:
						resolution?.action === "link"
							? {
									userId: resolution.userId,
									profile: resolution.profile,
								}
							: undefined,
					deferNonDatabaseWrites: !!options?.resolveUser,
					requireExactAccountBinding: !!options?.resolveUser,
				});
				return options?.resolveUser
					? requireSuccessfulSSOAuthentication(authentication)
					: authentication;
			},
			{
				onAfterCommitHookError(error) {
					ctx.context.logger.error(
						"Committed SSO authentication after-hook failed",
						error,
					);
				},
			},
		);
	} catch (e) {
		const failedAuthentication = getFailedSSOAuthenticationResult(e);
		if (failedAuthentication) {
			linked = failedAuthentication;
		} else if (isAPIError(e) && e.body?.code) {
			return redirectOIDCError(e.body.code, e.body.message);
		} else {
			throw e;
		}
	}
	if (linked.error) {
		return redirectOIDCError(linked.error);
	}
	const { session, user } = linked.data!;

	if (
		options?.provisionUser &&
		(linked.isRegister || options.provisionUserOnEveryLogin)
	) {
		await options.provisionUser({
			user,
			userInfo,
			token: tokenResponse,
			provider,
		});
	}

	await assignOrganizationFromProvider(ctx as any, {
		user,
		profile: {
			providerType: "oidc",
			providerId: provider.providerId,
			accountId: userInfoId,
			email: userInfoEmail,
			emailVerified: Boolean(userInfo.emailVerified),
			rawAttributes: userInfo,
		},
		provider,
		token: tokenResponse,
		provisioningOptions: options?.organizationProvisioning,
	});

	if ("accountCookie" in linked && linked.accountCookie) {
		await setAccountCookie(ctx, linked.accountCookie);
	}
	await setSessionCookie(ctx, {
		session,
		user,
	});
	let toRedirectTo: string;
	try {
		const url = linked.isRegister ? newUserURL || callbackURL : callbackURL;
		toRedirectTo = url.toString();
	} catch {
		toRedirectTo = linked.isRegister ? newUserURL || callbackURL : callbackURL;
	}
	throw ctx.redirect(toRedirectTo);
}

const callbackSSOEndpointConfig = {
	method: "GET" as const,
	query: callbackSSOQuerySchema,
	allowedMediaTypes: [
		"application/x-www-form-urlencoded",
		"application/json",
	] as const,
	metadata: {
		...HIDE_METADATA,
		openapi: {
			operationId: "handleSSOCallback",
			summary: "Callback URL for SSO provider",
			description:
				"This endpoint is used as the callback URL for SSO providers. It handles the authorization code and exchanges it for an access token",
			responses: {
				"302": {
					description: "Redirects to the callback URL",
				},
			},
		},
	},
};

/**
 * Resolves an SSO provider by `providerId`, first checking `options.defaultSSO`
 * and falling back to the `ssoProvider` table. Returns `null` when no match is
 * found so the caller can decide how to react (redirect, silently skip, etc.).
 * With `decryptSecret`, the client secret is decrypted only for the token
 * request: a `private_key_jwt` request never sends it, so a secret kept from an
 * earlier method cannot block sign-in.
 */
async function resolveOIDCProvider(
	ctx: any,
	options: SSOOptions | undefined,
	providerId: string,
	{
		adapter = ctx.context.adapter,
		decryptSecret,
	}: {
		adapter?: DBAdapter | DBTransactionAdapter;
		decryptSecret: boolean;
	},
): Promise<SSOProvider<SSOOptions> | null> {
	const matchingDefault = options?.defaultSSO?.find(
		(defaultProvider) => defaultProvider.providerId === providerId,
	);
	if (matchingDefault) {
		return {
			...matchingDefault,
			issuer: matchingDefault.oidcConfig?.issuer || "",
			userId: "default",
			...(options?.domainVerification?.enabled ? { domainVerified: true } : {}),
		} as SSOProvider<SSOOptions>;
	}
	const res = await adapter.findOne<{ oidcConfig: string }>({
		model: "ssoProvider",
		where: [{ field: "providerId", value: providerId }],
	});
	if (!res) return null;
	const stored = safeJsonParse<OIDCConfig>(res.oidcConfig);
	return {
		...res,
		oidcConfig:
			(await readOIDCConfig(ctx.context, options, stored, {
				decryptSecret:
					decryptSecret &&
					stored?.tokenEndpointAuthentication !== "private_key_jwt",
				providerId,
			})) || undefined,
	} as unknown as SSOProvider<SSOOptions>;
}

/**
 * Restarts the OAuth flow server-side when a stateless callback arrives for
 * an OIDC provider that opted into IDP-initiated flows. Silently returns
 * otherwise, letting the normal handler produce its error redirect.
 */
async function bounceIfIdpInitiated(
	ctx: any,
	options: SSOOptions | undefined,
	providerId: string,
) {
	const provider = await resolveOIDCProvider(ctx, options, providerId, {
		decryptSecret: false,
	});
	if (!provider?.oidcConfig?.allowIdpInitiated) return;

	let config = provider.oidcConfig;
	try {
		config = await ensureRuntimeDiscovery(
			config,
			provider.issuer,
			(url) => ctx.context.isTrustedOrigin(url),
			(url) => ctx.context.isConfiguredTrustedOrigin?.(url) === true,
		);
	} catch (error) {
		ctx.context.logger.error(
			"IDP-initiated bounce skipped: OIDC discovery failed",
			{ providerId: provider.providerId, issuer: provider.issuer, error },
		);
		return;
	}
	if (!config.authorizationEndpoint) {
		ctx.context.logger.error(
			"IDP-initiated bounce skipped: authorizationEndpoint missing after discovery",
			{ providerId: provider.providerId, issuer: provider.issuer },
		);
		return;
	}

	await addOAuthServerContext({
		[SSO_PROVIDER_STATE_KEY]: await computeSSOProviderReference(provider),
	});
	const state = await generateState(ctx);
	const redirectURI = getOIDCRedirectURI(
		ctx.context.baseURL,
		provider.providerId,
		options,
	);
	const authorizationURL = await createAuthorizationURL({
		id: provider.issuer,
		options: {
			clientId: config.clientId,
			clientSecret: config.clientSecret,
		},
		redirectURI,
		state: state.state,
		codeVerifier: config.pkce ? state.codeVerifier : undefined,
		scopes: config.scopes || ["openid", "email", "profile", "offline_access"],
		authorizationEndpoint: config.authorizationEndpoint,
	});
	throw ctx.redirect(authorizationURL.toString());
}

export const callbackSSO = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/callback/:providerId",
		callbackSSOEndpointConfig,
		async (ctx) => {
			const providerId = ctx.params.providerId;
			if (ctx.query.state === undefined && ctx.query.code) {
				await bounceIfIdpInitiated(ctx, options, providerId);
			}
			return handleOIDCCallback(ctx, options, providerId);
		},
	);
};

/**
 * Shared OIDC callback endpoint (no `:providerId` in path).
 * Used when `options.redirectURI` is set — the `providerId` is read from
 * the OAuth state instead of the URL path.
 */
export const callbackSSOShared = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/callback",
		{
			...callbackSSOEndpointConfig,
			metadata: {
				...callbackSSOEndpointConfig.metadata,
				openapi: {
					...callbackSSOEndpointConfig.metadata.openapi,
					operationId: "handleSSOCallbackShared",
					summary: "Shared callback URL for all SSO providers",
					description:
						"This endpoint is used as a shared callback URL for all SSO providers when `redirectURI` is configured. The provider is identified via the OAuth state parameter.",
				},
			},
		},
		async (ctx) => {
			const stateData = await parseState(ctx);
			if (!stateData) {
				const errorURL =
					ctx.context.options.onAPIError?.errorURL ||
					`${ctx.context.baseURL}/error`;
				const params = new URLSearchParams({ error: "invalid_state" });
				const redirectURL = appendQueryParams(errorURL, params);

				throw ctx.redirect(redirectURL);
			}

			const providerReference = parseSSOProviderReference(
				stateData.serverContext?.[SSO_PROVIDER_STATE_KEY],
			);
			if (!providerReference) {
				const errorURL = stateData.errorURL || stateData.callbackURL;
				const params = new URLSearchParams({
					error: "invalid_state",
					error_description: "missing_sso_provider_reference",
				});
				const redirectURL = appendQueryParams(errorURL, params);

				throw ctx.redirect(redirectURL);
			}

			return handleOIDCCallback(
				ctx,
				options,
				providerReference.providerId,
				stateData,
				providerReference,
			);
		},
	);
};

const acsEndpointBodySchema = z.object({
	SAMLResponse: z.string(),
	RelayState: z.string().optional(),
});

export const acsEndpoint = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/saml2/sp/acs/:providerId",
		{
			method: ["GET", "POST"],
			body: acsEndpointBodySchema.optional(),
			query: z
				.object({
					RelayState: z.string().optional(),
				})
				.optional(),
			metadata: {
				...HIDE_METADATA,
				allowedMediaTypes: [
					"application/x-www-form-urlencoded",
					"application/json",
				],
				openapi: {
					operationId: "handleSAMLAssertionConsumerService",
					summary: "SAML Assertion Consumer Service",
					description:
						"Handles SAML responses from IdP after successful authentication. Supports GET for post-auth redirects and POST for SAML response processing.",
					responses: {
						"302": {
							description:
								"Redirects after authentication (success or error with query params)",
						},
						"400": {
							description: "Missing SAMLResponse in POST body",
						},
						"404": {
							description: "SAML provider not found",
						},
					},
				},
			},
		},
		async (ctx) => {
			const { providerId } = ctx.params;
			const currentCallbackPath = `${ctx.context.baseURL}/sso/saml2/sp/acs/${providerId}`;
			const appOrigin = new URL(ctx.context.baseURL).origin;
			let resolvedErrorRedirectUrl: string | undefined;

			// GET: post-auth redirect (e.g., after IdP-initiated flow completes)
			const isGetRequest = ctx.method === "GET" && !ctx.body?.SAMLResponse;
			if (isGetRequest) {
				const session = await getSessionFromCtx(ctx);
				if (!session?.session) {
					const errorURL =
						ctx.context.options.onAPIError?.errorURL || `${appOrigin}/error`;
					const params = new URLSearchParams({ error: "invalid_request" });
					const redirectURL = appendQueryParams(errorURL, params);

					throw ctx.redirect(redirectURL);
				}
				const relayState = ctx.query?.RelayState as string | undefined;
				throw ctx.redirect(
					getSafeRedirectUrl(
						[relayState],
						currentCallbackPath,
						appOrigin,
						(url, settings) => ctx.context.isTrustedOrigin(url, settings),
					),
				);
			}

			// POST: SAML response processing
			if (!ctx.body?.SAMLResponse) {
				throw new APIError("BAD_REQUEST", {
					message: "SAMLResponse is required for POST requests",
				});
			}

			try {
				const safeRedirectUrl = await processSAMLResponse(
					ctx,
					{
						SAMLResponse: ctx.body.SAMLResponse,
						RelayState: ctx.body.RelayState,
						providerId,
						currentCallbackPath,
						onErrorRedirectResolved: (url) => {
							resolvedErrorRedirectUrl = url;
						},
					},
					options,
				);
				throw ctx.redirect(safeRedirectUrl);
			} catch (error) {
				if (
					error instanceof Response ||
					(error &&
						typeof error === "object" &&
						"status" in error &&
						(error as any).status === 302)
				) {
					throw error;
				}
				if (isAPIError(error) && error.statusCode === 400) {
					const errorCode = (error.body?.code || "saml_error").toLowerCase();
					let redirectUrl = resolvedErrorRedirectUrl;
					if (!redirectUrl) {
						let parsedSamlConfig: SAMLConfig | undefined;
						try {
							const provider = await findSAMLProvider(
								providerId,
								options,
								ctx.context.adapter,
							);
							parsedSamlConfig = provider?.samlConfig;
						} catch (providerLookupError) {
							ctx.context.logger.warn(
								"Failed to resolve SAML provider for error redirect",
								{ providerId, error: providerLookupError },
							);
						}
						redirectUrl = getSafeRedirectUrl(
							getSAMLRedirectCandidates(
								undefined,
								parsedSamlConfig,
								options?.saml,
							),
							currentCallbackPath,
							appOrigin,
							(url, settings) => ctx.context.isTrustedOrigin(url, settings),
						);
					}
					throw ctx.redirect(
						buildSAMLRedirectUrl(redirectUrl, {
							error: errorCode,
							error_description: error.message,
						}),
					);
				}
				throw error;
			}
		},
	);
};

const sloSchema = z.object({
	SAMLRequest: z.string().optional(),
	SAMLResponse: z.string().optional(),
	RelayState: z.string().optional(),
	SigAlg: z.string().optional(),
	Signature: z.string().optional(),
});

export const sloEndpoint = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/saml2/sp/slo/:providerId",
		{
			method: ["GET", "POST"],
			body: sloSchema.optional(),
			query: sloSchema.optional(),
			metadata: {
				...HIDE_METADATA,
				allowedMediaTypes: [
					"application/x-www-form-urlencoded",
					"application/json",
				],
			},
		},
		async (ctx) => {
			if (!options?.saml?.enableSingleLogout) {
				throw APIError.from(
					"BAD_REQUEST",
					SAML_ERROR_CODES.SINGLE_LOGOUT_NOT_ENABLED,
				);
			}

			const { providerId } = ctx.params;

			const samlRequest = ctx.body?.SAMLRequest || ctx.query?.SAMLRequest;
			const samlResponse = ctx.body?.SAMLResponse || ctx.query?.SAMLResponse;
			const relayState = ctx.body?.RelayState || ctx.query?.RelayState;
			const appOrigin = new URL(ctx.context.baseURL).origin;
			const safeErrorURL = getSafeRedirectUrl(
				[relayState],
				`${appOrigin}/sso/saml2/sp/slo/${providerId}`,
				appOrigin,
				(url, settings) => ctx.context.isTrustedOrigin(url, settings),
			);

			if (!samlRequest && !samlResponse) {
				const params = new URLSearchParams({
					error: "invalid_request",
					error_description: "missing_logout_data",
				});
				const redirectURL = appendQueryParams(safeErrorURL, params);

				throw ctx.redirect(redirectURL);
			}

			const provider = await findSAMLProvider(
				providerId,
				options,
				ctx.context.adapter,
			);
			if (!provider?.samlConfig) {
				throw APIError.from(
					"NOT_FOUND",
					SAML_ERROR_CODES.SAML_PROVIDER_NOT_FOUND,
				);
			}

			const config = provider.samlConfig as SAMLConfig;
			const sp = createSP(config, ctx.context.baseURL, providerId, {
				clockSkew: options?.saml?.clockSkew,
				sloOptions: {
					wantLogoutRequestSigned: options?.saml?.wantLogoutRequestSigned,
					wantLogoutResponseSigned: options?.saml?.wantLogoutResponseSigned,
				},
			});
			const idp = createIdP(config);

			if (samlResponse) {
				return handleLogoutResponse(ctx, sp, idp, relayState, providerId);
			}

			return handleLogoutRequest(ctx, sp, idp, relayState, providerId);
		},
	);
};

async function handleLogoutResponse(
	ctx: any,
	sp: ReturnType<typeof createSP>,
	idp: ReturnType<typeof createIdP>,
	relayState: string | undefined,
	providerId: string,
) {
	const binding =
		ctx.method === "POST" && ctx.body?.SAMLResponse ? "post" : "redirect";

	let parsed: Awaited<ReturnType<typeof sp.parseLogoutResponse>> | undefined;
	try {
		parsed = await sp.parseLogoutResponse(idp, binding, {
			body: ctx.body,
			query: ctx.query,
		});
	} catch (error) {
		ctx.context.logger.error("LogoutResponse validation failed", { error });
		throw APIError.from(
			"BAD_REQUEST",
			SAML_ERROR_CODES.INVALID_LOGOUT_RESPONSE,
		);
	}

	const extract = parsed?.extract as {
		response?: { inResponseTo?: string };
		status?: string;
		statusCode?: string;
	};

	const statusCode =
		extract?.statusCode ||
		extract?.status ||
		(parsed as any)?.samlContent?.status?.statusCode;
	if (statusCode && statusCode !== constants.SAML_STATUS_SUCCESS) {
		ctx.context.logger.warn("LogoutResponse indicates failure", { statusCode });
		throw APIError.from("BAD_REQUEST", SAML_ERROR_CODES.LOGOUT_FAILED_AT_IDP);
	}

	const inResponseTo = extract?.response?.inResponseTo;
	if (inResponseTo) {
		const key = `${constants.LOGOUT_REQUEST_KEY_PREFIX}${inResponseTo}`;
		const pendingRequest =
			await ctx.context.internalAdapter.findVerificationValue(key);

		if (!pendingRequest) {
			ctx.context.logger.warn(
				"LogoutResponse references unknown or expired request",
				{ inResponseTo },
			);
		}

		await ctx.context.internalAdapter
			.deleteVerificationByIdentifier(key)
			.catch((e: unknown) =>
				ctx.context.logger.warn(
					"Failed to delete logout request verification value",
					e,
				),
			);
	}

	deleteSessionCookie(ctx);

	const appOrigin = new URL(ctx.context.baseURL).origin;
	const safeRedirectUrl = getSafeRedirectUrl(
		[relayState],
		`${appOrigin}/sso/saml2/sp/slo/${providerId}`,
		appOrigin,
		(url, settings) => ctx.context.isTrustedOrigin(url, settings),
	);
	throw ctx.redirect(safeRedirectUrl);
}

async function handleLogoutRequest(
	ctx: any,
	sp: ReturnType<typeof createSP>,
	idp: ReturnType<typeof createIdP>,
	relayState: string | undefined,
	providerId: string,
) {
	const binding =
		ctx.method === "POST" && ctx.body?.SAMLRequest ? "post" : "redirect";

	let parsed: Awaited<ReturnType<typeof sp.parseLogoutRequest>> | undefined;
	try {
		parsed = await sp.parseLogoutRequest(idp, binding, {
			body: ctx.body,
			query: ctx.query,
		});
	} catch (error) {
		ctx.context.logger.error("LogoutRequest validation failed", { error });
		throw APIError.from("BAD_REQUEST", SAML_ERROR_CODES.INVALID_LOGOUT_REQUEST);
	}
	if (!parsed?.extract) {
		throw APIError.from("BAD_REQUEST", SAML_ERROR_CODES.INVALID_LOGOUT_REQUEST);
	}

	const rawNameID: unknown = parsed.extract.nameID;
	const nameID =
		typeof rawNameID === "string" && rawNameID.length > 0
			? rawNameID
			: undefined;
	// samlify returns null (absent), "" (empty element), string (single), or
	// string[] (multiple <SessionIndex> elements, empty elements dropped).
	const rawSessionIndex: unknown = parsed.extract.sessionIndex;
	const hasRequestedSessionIndex =
		rawSessionIndex !== null && rawSessionIndex !== undefined;
	const requestedSessionIndices = Array.isArray(rawSessionIndex)
		? rawSessionIndex.filter(
				(value): value is string =>
					typeof value === "string" && value.length > 0,
			)
		: typeof rawSessionIndex === "string" && rawSessionIndex.length > 0
			? [rawSessionIndex]
			: [];
	const isEmptySessionIndex =
		hasRequestedSessionIndex && requestedSessionIndices.length === 0;

	const matchesRequestedSessionIndex = (storedIndex: string | undefined) =>
		!hasRequestedSessionIndex ||
		(typeof storedIndex === "string" &&
			requestedSessionIndices.includes(storedIndex));

	const parseValidSAMLSessionRecord = (
		rawValue: string,
	): SAMLSessionRecord | null | "parse-error" => {
		let parsedRecord: SAMLSessionRecord | null;
		try {
			parsedRecord = safeJsonParse<SAMLSessionRecord>(rawValue);
		} catch {
			return "parse-error";
		}
		if (
			parsedRecord !== null &&
			typeof parsedRecord === "object" &&
			typeof parsedRecord.sessionId === "string" &&
			parsedRecord.sessionId.length > 0 &&
			typeof parsedRecord.sessionToken === "string" &&
			parsedRecord.sessionToken.length > 0 &&
			(!parsedRecord.providerId || parsedRecord.providerId === providerId) &&
			(!parsedRecord.nameID || parsedRecord.nameID === nameID)
		) {
			return parsedRecord;
		}
		return null;
	};

	const currentSession = await getSessionFromCtx(ctx);
	const key = nameID
		? `${constants.SAML_SESSION_KEY_PREFIX}${providerId}:${nameID}`
		: undefined;
	const stored = key
		? await ctx.context.internalAdapter.findVerificationValue(key)
		: null;
	const secondaryStorageOnly =
		ctx.context.options.secondaryStorage &&
		!ctx.context.options.verification?.storeInDatabase;

	// Resolve the browser session's own SAML record before deleting `key` so a
	// multi-session principal can still match or protect an older session.
	const currentLookupKey = currentSession?.session
		? `${constants.SAML_SESSION_BY_ID_PREFIX}${currentSession.session.id}`
		: undefined;
	let currentBelongsToKey = false;
	let currentOwnRecord:
		| { id: string; identifier: string; data: SAMLSessionRecord }
		| undefined;
	if (currentSession?.session && key && currentLookupKey) {
		const currentLookup =
			await ctx.context.internalAdapter.findVerificationValue(currentLookupKey);
		if (currentLookup?.value === key) {
			currentBelongsToKey = true;
			if (stored && !secondaryStorageOnly) {
				const row = await findSAMLSessionRecord(
					ctx.context,
					stored.identifier,
					key,
					(candidate) => {
						const data = parseValidSAMLSessionRecord(candidate.value);
						return data && data !== "parse-error"
							? data.sessionId === currentSession.session.id
							: false;
					},
				);
				if (row) {
					const parsedRow = parseValidSAMLSessionRecord(row.value);
					if (parsedRow && parsedRow !== "parse-error") {
						currentOwnRecord = {
							id: row.id,
							identifier: row.identifier,
							data: parsedRow,
						};
					}
				}
			}
		}
	}

	async function removeSessionRecord(record: {
		id: string;
		identifier: string;
	}) {
		try {
			if (!secondaryStorageOnly) {
				await ctx.context.adapter.delete({
					model: "verification",
					where: [{ field: "id", value: record.id }],
				});
			}
			await ctx.context.options.secondaryStorage?.delete(
				`verification:${record.identifier}`,
			);
		} catch (error) {
			ctx.context.logger.warn(
				"Failed to delete SAML session record during SLO",
				error,
			);
		}
	}

	let storedSessionToken: string | undefined;
	let storedSessionDeleted = false;

	if (key && stored) {
		const data = parseValidSAMLSessionRecord(stored.value);
		if (data === "parse-error") {
			ctx.context.logger.warn(
				"Failed to parse SAML session record during SLO",
				{ providerId },
			);
		} else if (data) {
			storedSessionToken = data.sessionToken;
			if (matchesRequestedSessionIndex(data.sessionIndex)) {
				try {
					await ctx.context.internalAdapter.deleteSession(data.sessionToken);
				} catch (e: unknown) {
					ctx.context.logger.error("Failed to delete session during SLO", {
						error: e,
					});
					throw e;
				}
				storedSessionDeleted = true;
				await ctx.context.internalAdapter
					.consumeVerificationValue(
						`${constants.SAML_SESSION_BY_ID_PREFIX}${data.sessionId}`,
					)
					.catch((e: unknown) =>
						ctx.context.logger.warn(
							"Failed to delete SAML session lookup during SLO",
							e,
						),
					);
				await removeSessionRecord(stored);
			} else {
				ctx.context.logger.warn(
					"SessionIndex mismatch in LogoutRequest - skipping session deletion",
					{
						providerId,
						requestedSessionIndex: rawSessionIndex,
						storedSessionIndex: data.sessionIndex,
					},
				);
			}
		} else {
			ctx.context.logger.warn(
				"Invalid SAML session record during SLO - skipping session deletion",
				{ providerId },
			);
		}
	}

	if (!isEmptySessionIndex) {
		if (currentSession?.session) {
			const isStoredCurrentSession =
				storedSessionToken !== undefined &&
				currentSession.session.token === storedSessionToken;
			if (isStoredCurrentSession) {
				if (storedSessionDeleted) {
					deleteSessionCookie(ctx);
				}
			} else if (currentBelongsToKey && currentLookupKey) {
				const shouldRevokeCurrent = currentOwnRecord
					? matchesRequestedSessionIndex(currentOwnRecord.data.sessionIndex)
					: !hasRequestedSessionIndex || Boolean(secondaryStorageOnly);
				if (shouldRevokeCurrent) {
					await ctx.context.internalAdapter.deleteSession(
						currentSession.session.token,
					);
					await ctx.context.internalAdapter
						.consumeVerificationValue(currentLookupKey)
						.catch((e: unknown) =>
							ctx.context.logger.warn(
								"Failed to delete SAML session lookup during SLO",
								e,
							),
						);
					if (currentOwnRecord && currentOwnRecord.id !== stored?.id) {
						await removeSessionRecord(currentOwnRecord);
					}
					deleteSessionCookie(ctx);
				}
			} else if (!hasRequestedSessionIndex) {
				await ctx.context.internalAdapter.deleteSession(
					currentSession.session.token,
				);
				deleteSessionCookie(ctx);
			}
		} else if (!hasRequestedSessionIndex) {
			deleteSessionCookie(ctx);
		}
	}

	// Pass the parsed request so samlify links `InResponseTo` and fills the
	// response template (ID, Issuer, IssueInstant, Destination, StatusCode).
	const res = sp.createLogoutResponse(
		idp,
		parsed as unknown as RequestInfo,
		binding,
		relayState || "",
	) as {
		context: string;
		entityEndpoint?: string;
	};

	if (binding === "post" && res.entityEndpoint) {
		return createSAMLPostForm(
			res.entityEndpoint,
			"SAMLResponse",
			res.context,
			relayState,
		);
	}
	throw ctx.redirect(res.context);
}

export const initiateSLO = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/saml2/logout/:providerId",
		{
			method: "POST",
			body: z.object({
				callbackURL: z.string().optional(),
			}),
			use: [sessionMiddleware],
			metadata: HIDE_METADATA,
		},
		async (ctx) => {
			if (!options?.saml?.enableSingleLogout) {
				throw APIError.from(
					"BAD_REQUEST",
					SAML_ERROR_CODES.SINGLE_LOGOUT_NOT_ENABLED,
				);
			}

			const { providerId } = ctx.params;
			const callbackURL = ctx.body.callbackURL || ctx.context.baseURL;

			const provider = await findSAMLProvider(
				providerId,
				options,
				ctx.context.adapter,
			);
			if (!provider?.samlConfig) {
				throw APIError.from(
					"NOT_FOUND",
					SAML_ERROR_CODES.SAML_PROVIDER_NOT_FOUND,
				);
			}

			const config = provider.samlConfig as SAMLConfig;

			const idpHasSLO =
				config.idpMetadata?.singleLogoutService?.length ||
				(config.idpMetadata?.metadata &&
					config.idpMetadata.metadata.includes("SingleLogoutService"));
			if (!idpHasSLO) {
				throw APIError.from(
					"BAD_REQUEST",
					SAML_ERROR_CODES.IDP_SLO_NOT_SUPPORTED,
				);
			}

			const sp = createSP(config, ctx.context.baseURL, providerId, {
				clockSkew: options?.saml?.clockSkew,
				sloOptions: {
					wantLogoutRequestSigned: options?.saml?.wantLogoutRequestSigned,
					wantLogoutResponseSigned: options?.saml?.wantLogoutResponseSigned,
				},
			});
			const idp = createIdP(config);

			const session = ctx.context.session;
			const sessionLookupKey = `${constants.SAML_SESSION_BY_ID_PREFIX}${session.session.id}`;
			const sessionLookup =
				await ctx.context.internalAdapter.findVerificationValue(
					sessionLookupKey,
				);

			let nameID: string | undefined;
			let sessionIndex: string | undefined;
			let samlSessionKey: string | undefined;

			if (sessionLookup) {
				samlSessionKey = sessionLookup.value;
				const stored =
					await ctx.context.internalAdapter.findVerificationValue(
						samlSessionKey,
					);
				if (stored) {
					const data = safeJsonParse<SAMLSessionRecord>(stored.value);
					if (data) {
						nameID = data.nameID;
						sessionIndex = data.sessionIndex;
					}
				}
			}
			if (!nameID) {
				// The SAML account's accountId is the NameID from the assertion.
				// With several, the most recently updated is the newest link.
				const [account] = (
					await ctx.context.internalAdapter.findAccounts(session.user.id)
				)
					.filter((account) => account.providerId === providerId)
					.sort(
						(a, b) =>
							new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
					);
				nameID = account?.accountId ?? session.user.email;
			}

			const logoutRequest = sp.createLogoutRequest(idp, "redirect", {
				logoutNameID: nameID,
				sessionIndex,
				relayState: callbackURL,
			}) as { id: string; context: string };

			const ttl =
				options?.saml?.logoutRequestTTL ??
				constants.DEFAULT_LOGOUT_REQUEST_TTL_MS;
			await ctx.context.internalAdapter.createVerificationValue({
				identifier: `${constants.LOGOUT_REQUEST_KEY_PREFIX}${logoutRequest.id}`,
				value: providerId,
				expiresAt: new Date(Date.now() + ttl),
			});

			if (samlSessionKey) {
				await ctx.context.internalAdapter
					.deleteVerificationByIdentifier(samlSessionKey)
					.catch((e) =>
						ctx.context.logger.warn(
							"Failed to delete SAML session key during logout",
							e,
						),
					);
			}
			await ctx.context.internalAdapter
				.deleteVerificationByIdentifier(sessionLookupKey)
				.catch((e) =>
					ctx.context.logger.warn(
						"Failed to delete session lookup key during logout",
						e,
					),
				);

			await ctx.context.internalAdapter.deleteSession(session.session.token);

			deleteSessionCookie(ctx);

			throw ctx.redirect(logoutRequest.context);
		},
	);
};
