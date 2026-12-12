import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import type { DBFieldAttribute } from "@better-auth/core/db";
import { chunkArray, findAllPages } from "@better-auth/core/db/internal";
import { filterOutputFields } from "@better-auth/core/utils/db";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { base64Url } from "@better-auth/utils/base64";
import type { AuthContext } from "better-auth";
import {
	APIError,
	createAuthEndpoint,
	sessionMiddleware,
} from "better-auth/api";
import * as z from "zod";
import { DEFAULT_MAX_SAML_METADATA_SIZE } from "../constants";
import {
	assertDomainClaimsMigrated,
	removeProviderClaims,
	writeProviderDomains,
} from "../domain-claims";
import {
	DiscoveryError,
	mapDiscoveryErrorToAPIError,
	validateOIDCEndpointUrls,
} from "../oidc";
import {
	migrateOIDCConfig,
	readOIDCConfig,
	serializeOIDCConfig,
	UNREADABLE_CLIENT_SECRET,
} from "../oidc/client-secret";
import { computeSSOProviderReference } from "../provider-reference";
import {
	getSAMLPostAssertionConsumerServiceUrls,
	resolveSigningCerts,
	validateCertSources,
	validateConfigAlgorithms,
} from "../saml";
import { parseSAMLServiceProviderMetadata } from "../saml/response-binding";
import type {
	Member,
	OIDCConfig,
	SAMLConfig,
	SAMLIdentityProviderMetadata,
	SSOOptions,
} from "../types";
import {
	assertSSOAsyncContextSupport,
	assertSSONativeTransactionSupport,
} from "../user-resolution";
import {
	maskClientId,
	normalizePem,
	parseCertificate,
	safeJsonParse,
} from "../utils";
import {
	assertSAMLIdentityProviderAuthority,
	assertSAMLMetadataSize,
	assertSAMLServiceProviderMetadataPolicy,
	createIdP,
} from "./helpers";
import {
	getUpdateSSOProviderBodySchema,
	parseSSOProviderAdditionalFields,
} from "./schemas";

interface SSOProviderRecord {
	[key: string]: unknown;
	id: string;
	providerId: string;
	issuer: string;
	domain: string;
	organizationId?: string | null;
	domainVerified?: boolean;
	domainClaimVersion?: string | null;
	userId: string;
	oidcConfig?: string | null;
	samlConfig?: string | null;
}

type ProviderIdentitySnapshot = {
	id?: string | undefined;
	providerId: string;
	issuer: string;
	userId?: string | undefined;
	oidcConfig?: OIDCConfig | string | null | undefined;
	samlConfig?: SAMLConfig | string | null | undefined;
};

const ADMIN_ROLES = ["owner", "admin"];
const OIDC_IDENTITY_BOUNDARY_FIELDS = [
	"authorizationEndpoint",
	"clientId",
	"discoveryEndpoint",
	"jwksEndpoint",
	"tokenEndpoint",
	"userInfoEndpoint",
] as const;
const SAML_IDENTITY_BOUNDARY_FIELDS = ["audience"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`;
	}

	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
			.join(",")}}`;
	}

	return JSON.stringify(value) ?? String(value);
}

function identityValueChanged(current: unknown, updated: unknown): boolean {
	return stableStringify(current) !== stableStringify(updated);
}

function hasChangedField<T extends object>(
	current: T | null | undefined,
	updated: T | null | undefined,
	fields: readonly (keyof T)[],
): boolean {
	return fields.some((field) =>
		identityValueChanged(current?.[field], updated?.[field]),
	);
}

function oidcIdentityBoundaryChanged(
	current: OIDCConfig,
	updated: OIDCConfig,
): boolean {
	return hasChangedField(current, updated, OIDC_IDENTITY_BOUNDARY_FIELDS);
}

/**
 * Signing certificates are reported apart from the identity boundary: they
 * change who can sign assertions, so the mutation guard treats them as an
 * authentication-boundary change, but they do not change which IdP identities
 * linked accounts belong to.
 */
function samlBoundaryChanges(
	current: SAMLConfig,
	updated: SAMLConfig,
): { identity: boolean; trustAnchors: boolean } {
	const currentIdentityProvider = createIdP(current).entityMeta;
	const updatedIdentityProvider = createIdP(updated).entityMeta;
	let currentServiceProvider: ReturnType<
		typeof parseSAMLServiceProviderMetadata
	> | null;
	let updatedServiceProvider: ReturnType<
		typeof parseSAMLServiceProviderMetadata
	> | null;
	try {
		currentServiceProvider = current.spMetadata?.metadata
			? parseSAMLServiceProviderMetadata(current.spMetadata.metadata)
			: null;
		updatedServiceProvider = updated.spMetadata?.metadata
			? parseSAMLServiceProviderMetadata(updated.spMetadata.metadata)
			: null;
	} catch {
		return { identity: true, trustAnchors: true };
	}
	const effectiveIdentityBoundary = (config: SAMLConfig) => {
		const identityProvider =
			config === current ? currentIdentityProvider : updatedIdentityProvider;
		const serviceProvider =
			config === current ? currentServiceProvider : updatedServiceProvider;
		return {
			idpEntityId: identityProvider.getEntityID(),
			idpRedirectService: identityProvider.getSingleSignOnService("redirect"),
			idpPostService: identityProvider.getSingleSignOnService("post"),
			spEntityId:
				serviceProvider?.entityID ??
				config.spMetadata?.entityID ??
				config.issuer,
			spNameIDFormat:
				serviceProvider?.nameIDFormats.at(0) ?? config.identifierFormat,
			// Without SP metadata, the ACS is always the providerId-derived route.
			spPostServices: serviceProvider
				? getSAMLPostAssertionConsumerServiceUrls(config.spMetadata?.metadata)
				: [],
			wantAssertionsSigned:
				serviceProvider?.wantAssertionsSigned ??
				config.wantAssertionsSigned === true,
		};
	};
	const trustAnchors = (
		identityProvider: ReturnType<typeof createIdP>["entityMeta"],
	) => {
		const certificates = identityProvider.getX509Certificate("signing");
		return (
			Array.isArray(certificates)
				? certificates
				: certificates
					? [certificates]
					: []
		)
			.map((certificate) => normalizePem(certificate) ?? certificate)
			.sort();
	};
	return {
		identity:
			hasChangedField(current, updated, SAML_IDENTITY_BOUNDARY_FIELDS) ||
			identityValueChanged(
				effectiveIdentityBoundary(current),
				effectiveIdentityBoundary(updated),
			),
		trustAnchors: identityValueChanged(
			trustAnchors(currentIdentityProvider),
			trustAnchors(updatedIdentityProvider),
		),
	};
}

function parseConfigSnapshot<T>(
	config: T | string | null | undefined,
	configType: "SAML" | "OIDC",
): T | undefined {
	if (!config) {
		return undefined;
	}
	if (typeof config === "string") {
		return parseAndValidateConfig<T>(config, configType);
	}
	return config;
}

function ssoProviderAuthBoundaryChanged(
	current: ProviderIdentitySnapshot,
	updated: ProviderIdentitySnapshot,
): boolean {
	if (identityValueChanged(current.issuer, updated.issuer)) {
		return true;
	}

	const currentSamlConfig = parseConfigSnapshot<SAMLConfig>(
		current.samlConfig,
		"SAML",
	);
	const updatedSamlConfig = parseConfigSnapshot<SAMLConfig>(
		updated.samlConfig,
		"SAML",
	);
	if (currentSamlConfig) {
		if (!updatedSamlConfig) {
			return true;
		}
		// An unchanged config skips the metadata parses on every sign-in.
		if (identityValueChanged(currentSamlConfig, updatedSamlConfig)) {
			const changes = samlBoundaryChanges(currentSamlConfig, updatedSamlConfig);
			if (changes.identity || changes.trustAnchors) {
				return true;
			}
		}
	}

	const currentOidcConfig = parseConfigSnapshot<OIDCConfig>(
		current.oidcConfig,
		"OIDC",
	);
	const updatedOidcConfig = parseConfigSnapshot<OIDCConfig>(
		updated.oidcConfig,
		"OIDC",
	);
	return Boolean(
		currentOidcConfig &&
			(!updatedOidcConfig ||
				oidcIdentityBoundaryChanged(currentOidcConfig, updatedOidcConfig)),
	);
}

async function lockSSOProviderRow(
	context: AuthContext,
	provider: Pick<SSOProviderRecord, "providerId"> &
		Partial<Pick<SSOProviderRecord, "id">>,
): Promise<SSOProviderRecord | null> {
	const where = [
		...(provider.id ? [{ field: "id", value: provider.id }] : []),
		{ field: "providerId", value: provider.providerId },
	];
	const trx = await getCurrentAdapter(context.adapter);
	return trx.update<SSOProviderRecord>({
		model: "ssoProvider",
		where,
		update: { providerId: provider.providerId },
	});
}

async function guardSSOProviderMutation(
	options: SSOOptions | undefined,
	mutation:
		| { action: "update"; isAuthenticationBoundaryChange: boolean }
		| { action: "delete" },
	provider: SSOProviderRecord,
	database: Awaited<ReturnType<typeof getCurrentAdapter>>,
	logger: AuthContext["logger"],
): Promise<void> {
	if (!options?.guardProviderMutation) return;
	const oidcConfig = provider.oidcConfig
		? parseConfigSnapshot<OIDCConfig>(provider.oidcConfig, "OIDC")
		: undefined;
	const samlConfig = provider.samlConfig
		? parseConfigSnapshot<SAMLConfig>(provider.samlConfig, "SAML")
		: undefined;
	const providerReference = await computeSSOProviderReference({
		...provider,
		organizationId: provider.organizationId ?? undefined,
		oidcConfig,
		samlConfig,
	});
	try {
		await options.guardProviderMutation(
			{
				...mutation,
				provider: {
					id: provider.id,
					providerId: provider.providerId,
					organizationId: provider.organizationId ?? null,
				},
				providerReference,
			},
			{ database },
		);
	} catch {
		try {
			logger.error("SSO provider mutation guard rejected the mutation");
		} catch {
			// A custom logger must not change the stable conflict response.
		}
		throw new APIError("CONFLICT", {
			code: "SSO_PROVIDER_MUTATION_REJECTED",
			message: "SSO provider mutation is not allowed",
		});
	}
}

async function assertProviderMutationGuardCapabilities(
	options: SSOOptions | undefined,
	adapter: AuthContext["adapter"],
): Promise<void> {
	if (!options?.guardProviderMutation) return;
	assertSSONativeTransactionSupport(adapter, {
		code: "SSO_PROVIDER_MUTATION_GUARD_REQUIRES_NATIVE_TRANSACTIONS",
		message:
			"SSO provider mutation guards require a database adapter with native transaction support",
	});
	await assertSSOAsyncContextSupport({
		code: "SSO_PROVIDER_MUTATION_GUARD_REQUIRES_ASYNC_CONTEXT",
		message:
			"SSO provider mutation guards require database transaction async context support",
	});
}

export async function lockSSOProviderForAccountLink(
	ctx: { context: AuthContext },
	provider: ProviderIdentitySnapshot,
) {
	if (typeof provider.id !== "string") {
		return;
	}
	const lockedProvider = await lockSSOProviderRow(ctx.context, {
		id: provider.id,
		providerId: provider.providerId,
	});
	if (!lockedProvider) {
		throw new APIError("CONFLICT", {
			code: "SSO_PROVIDER_CHANGED",
			message: "SSO provider changed while account linking was in progress",
		});
	}

	if (ssoProviderAuthBoundaryChanged(provider, lockedProvider)) {
		throw new APIError("CONFLICT", {
			code: "SSO_PROVIDER_CHANGED",
			message: "SSO provider changed while account linking was in progress",
		});
	}
}

function getSSOProviderAdditionalFields(options?: SSOOptions) {
	return (options?.schema?.ssoProvider?.additionalFields ?? {}) as Record<
		string,
		DBFieldAttribute
	>;
}

export function filterSSOProviderAdditionalFields<
	T extends Record<string, unknown>,
>(provider: T, options?: SSOOptions) {
	return filterOutputFields(provider, {
		...getSSOProviderAdditionalFields(options),
		domainClaimVersion: { type: "string", returned: false },
	});
}

function getReturnedSSOProviderAdditionalFields(
	provider: Record<string, unknown>,
	options?: SSOOptions,
) {
	const additionalFields = getSSOProviderAdditionalFields(options);
	const result: Record<string, unknown> = {};
	for (const key in additionalFields) {
		if (additionalFields[key]?.returned === false) {
			continue;
		}
		if (key in provider) {
			result[key] = provider[key];
		}
	}
	return result;
}

export function hasOrgAdminRole(member: Pick<Member, "role">): boolean {
	return member.role.split(",").some((r) => ADMIN_ROLES.includes(r.trim()));
}

type ParsedCert = ReturnType<typeof parseCertificate>;
type SanitizedCert = ParsedCert | { error: string };

function parseCertOrError(cert: string): SanitizedCert {
	try {
		return parseCertificate(cert);
	} catch {
		return { error: "Failed to parse certificate" };
	}
}

function sanitizeSigningCerts(config: SAMLConfig): SanitizedCert[] | undefined {
	const certs = resolveSigningCerts(config);
	if (certs === undefined) return undefined;
	return certs.map(parseCertOrError);
}

async function isOrgAdmin(
	ctx: {
		context: {
			adapter: {
				findOne: <T>(query: {
					model: string;
					where: { field: string; value: string }[];
				}) => Promise<T | null>;
			};
		};
	},
	userId: string,
	organizationId: string,
): Promise<boolean> {
	const member = await ctx.context.adapter.findOne<Member>({
		model: "member",
		where: [
			{ field: "userId", value: userId },
			{ field: "organizationId", value: organizationId },
		],
	});
	return member ? hasOrgAdminRole(member) : false;
}

async function batchCheckOrgAdmin(
	ctx: {
		context: AuthContext;
	},
	userId: string,
): Promise<Set<string>> {
	const members = await findAllPages<Member>(
		ctx.context.adapter,
		{
			model: "member",
			where: [{ field: "userId", value: userId }],
		},
		{
			defaultPageSize:
				ctx.context.options.advanced?.database?.defaultFindManyLimit,
		},
	);

	const adminOrgIds = new Set<string>();
	for (const member of members) {
		if (hasOrgAdminRole(member)) {
			adminOrgIds.add(member.organizationId);
		}
	}

	return adminOrgIds;
}

function sanitizeProvider(
	provider: {
		[key: string]: unknown;
		providerId: string;
		issuer: string;
		domain: string;
		organizationId?: string | null;
		domainVerified?: boolean;
		oidcConfig?: string | OIDCConfig | null;
		samlConfig?: string | SAMLConfig | null;
	},
	baseURL: string,
	options?: SSOOptions,
) {
	let oidcConfig: OIDCConfig | null = null;
	let samlConfig: SAMLConfig | null = null;

	try {
		oidcConfig = safeJsonParse<OIDCConfig>(provider.oidcConfig as string);
	} catch {
		oidcConfig = null;
	}

	try {
		samlConfig = safeJsonParse<SAMLConfig>(provider.samlConfig as string);
	} catch {
		samlConfig = null;
	}

	const type = samlConfig ? "saml" : "oidc";
	const returnedAdditionalFields = getReturnedSSOProviderAdditionalFields(
		provider,
		options,
	);

	return {
		...returnedAdditionalFields,
		providerId: provider.providerId,
		type,
		issuer: provider.issuer,
		domain: provider.domain,
		organizationId: provider.organizationId || null,
		domainVerified: provider.domainVerified ?? false,
		oidcConfig: oidcConfig
			? {
					discoveryEndpoint: oidcConfig.discoveryEndpoint,
					clientIdLastFour: maskClientId(oidcConfig.clientId),
					pkce: oidcConfig.pkce,
					authorizationEndpoint: oidcConfig.authorizationEndpoint,
					tokenEndpoint: oidcConfig.tokenEndpoint,
					userInfoEndpoint: oidcConfig.userInfoEndpoint,
					jwksEndpoint: oidcConfig.jwksEndpoint,
					scopes: oidcConfig.scopes,
					tokenEndpointAuthentication: oidcConfig.tokenEndpointAuthentication,
				}
			: undefined,
		samlConfig: samlConfig
			? {
					entryPoint: samlConfig.entryPoint,
					callbackUrl: samlConfig.callbackUrl,
					idpInitiatedCallbackUrl: samlConfig.idpInitiatedCallbackUrl,
					audience: samlConfig.audience,
					wantAssertionsSigned: samlConfig.wantAssertionsSigned,
					authnRequestsSigned: samlConfig.authnRequestsSigned,
					identifierFormat: samlConfig.identifierFormat,
					signatureAlgorithm: samlConfig.signatureAlgorithm,
					digestAlgorithm: samlConfig.digestAlgorithm,
					certificate: sanitizeSigningCerts(samlConfig),
				}
			: undefined,
		spMetadataUrl: `${baseURL}/sso/saml2/sp/metadata?providerId=${encodeURIComponent(provider.providerId)}`,
	};
}

export const listSSOProviders = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/providers",
		{
			method: "GET",
			use: [sessionMiddleware],
			metadata: {
				openapi: {
					operationId: "listSSOProviders",
					summary: "List SSO providers",
					description: "Returns a list of SSO providers the user has access to",
					responses: {
						"200": {
							description:
								"List of SSO providers. The `certificate` field is an array of parsed certificates for SAML providers, or absent when certs live inside `idpMetadata.metadata`.",
						},
					},
				},
			},
		},
		async (ctx) => {
			const userId = ctx.context.session.user.id;

			const defaultPageSize =
				ctx.context.options.advanced?.database?.defaultFindManyLimit;
			const userProviders = (
				await findAllPages<SSOProviderRecord>(
					ctx.context.adapter,
					{
						model: "ssoProvider",
						where: [{ field: "userId", value: userId }],
					},
					{ defaultPageSize },
				)
			).filter((p) => p.userId === userId);

			let accessibleProviders = userProviders;

			if (ctx.context.hasPlugin("organization")) {
				const adminOrgIds = await batchCheckOrgAdmin(ctx, userId);

				const orgAccessibleProviders: SSOProviderRecord[] = [];
				for (const organizationIds of chunkArray([...adminOrgIds])) {
					const chunk = await findAllPages<SSOProviderRecord>(
						ctx.context.adapter,
						{
							model: "ssoProvider",
							where: [
								{
									field: "organizationId",
									value: organizationIds,
									operator: "in",
								},
							],
						},
						{ defaultPageSize },
					);
					for (const provider of chunk) {
						if (
							provider.organizationId &&
							adminOrgIds.has(provider.organizationId)
						) {
							orgAccessibleProviders.push(provider);
						}
					}
				}

				accessibleProviders = [
					...userProviders.filter((p) => !p.organizationId),
					...orgAccessibleProviders,
				];
			}

			const providers = accessibleProviders.map((p) =>
				sanitizeProvider(p, ctx.context.baseURL, options),
			);

			return ctx.json({ providers });
		},
	);
};

const getSSOProviderQuerySchema = z.object({
	providerId: z.string(),
});

export async function checkProviderAccess(
	ctx: {
		context: AuthContext & {
			session: { user: { id: string } };
		};
	},
	providerId: string,
) {
	const userId = ctx.context.session.user.id;

	const provider = await ctx.context.adapter.findOne<SSOProviderRecord>({
		model: "ssoProvider",
		where: [{ field: "providerId", value: providerId }],
	});

	if (!provider) {
		throw new APIError("NOT_FOUND", {
			message: "Provider not found",
		});
	}

	let hasAccess = false;
	if (provider.organizationId) {
		if (ctx.context.hasPlugin("organization")) {
			hasAccess = await isOrgAdmin(ctx, userId, provider.organizationId);
		} else {
			hasAccess = provider.userId === userId;
		}
	} else {
		hasAccess = provider.userId === userId;
	}

	if (!hasAccess) {
		throw new APIError("FORBIDDEN", {
			message: "You don't have access to this provider",
		});
	}

	return provider;
}

export const getSSOProvider = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/get-provider",
		{
			method: "GET",
			use: [sessionMiddleware],
			query: getSSOProviderQuerySchema,
			metadata: {
				openapi: {
					operationId: "getSSOProvider",
					summary: "Get SSO provider details",
					description: "Returns sanitized details for a specific SSO provider",
					responses: {
						"200": {
							description:
								"SSO provider details. The `certificate` field is an array of parsed certificates for SAML providers, or absent when certs live inside `idpMetadata.metadata`.",
						},
						"404": {
							description: "Provider not found",
						},
						"403": {
							description: "Access denied",
						},
					},
				},
			},
		},
		async (ctx) => {
			const { providerId } = ctx.query;

			const provider = await checkProviderAccess(ctx, providerId);

			return ctx.json(sanitizeProvider(provider, ctx.context.baseURL, options));
		},
	);
};

function parseAndValidateConfig<T>(
	configString: string | null | undefined,
	configType: "SAML" | "OIDC",
): T {
	let config: T | null = null;
	try {
		config = safeJsonParse<T>(configString as string);
	} catch {
		config = null;
	}
	if (!config) {
		throw new APIError("BAD_REQUEST", {
			message: `Cannot update ${configType} config for a provider that doesn't have ${configType} configured`,
		});
	}
	return config;
}

type SAMLConfigUpdate = Omit<
	Partial<SAMLConfig>,
	"idpInitiatedCallbackUrl" | "idpMetadata" | "spMetadata"
> & {
	idpInitiatedCallbackUrl?: string | null | undefined;
	idpMetadata?: Partial<SAMLIdentityProviderMetadata> | undefined;
	spMetadata?: Partial<NonNullable<SAMLConfig["spMetadata"]>> | undefined;
};

function mergeSAMLIdentityProviderMetadata(
	current: SAMLIdentityProviderMetadata,
	updates: Partial<SAMLIdentityProviderMetadata> | undefined,
): SAMLIdentityProviderMetadata {
	if (!updates) {
		return current;
	}

	const config = { idpMetadata: { ...current, ...updates } };
	assertSAMLIdentityProviderAuthority(config);
	return config.idpMetadata;
}

function mergeSAMLConfig(
	current: SAMLConfig,
	updates: SAMLConfigUpdate,
	issuer: string,
): SAMLConfig {
	return {
		...current,
		...updates,
		issuer,
		entryPoint: updates.entryPoint ?? current.entryPoint,
		cert: updates.cert ?? current.cert,
		spMetadata: updates.spMetadata
			? { ...current.spMetadata, ...updates.spMetadata }
			: current.spMetadata,
		idpMetadata: mergeSAMLIdentityProviderMetadata(
			current.idpMetadata,
			updates.idpMetadata,
		),
		mapping: updates.mapping ?? current.mapping,
		audience: updates.audience ?? current.audience,
		callbackUrl: updates.callbackUrl ?? current.callbackUrl,
		idpInitiatedCallbackUrl:
			updates.idpInitiatedCallbackUrl === null
				? undefined
				: (updates.idpInitiatedCallbackUrl ?? current.idpInitiatedCallbackUrl),
		wantAssertionsSigned:
			updates.wantAssertionsSigned ?? current.wantAssertionsSigned,
		authnRequestsSigned:
			updates.authnRequestsSigned ?? current.authnRequestsSigned,
		identifierFormat: updates.identifierFormat ?? current.identifierFormat,
		signatureAlgorithm:
			updates.signatureAlgorithm ?? current.signatureAlgorithm,
		digestAlgorithm: updates.digestAlgorithm ?? current.digestAlgorithm,
	};
}

function mergeOIDCConfig(
	current: OIDCConfig,
	updates: Partial<OIDCConfig>,
	issuer: string,
): OIDCConfig {
	return {
		...current,
		...updates,
		issuer,
		pkce: updates.pkce ?? current.pkce ?? true,
		clientId: updates.clientId ?? current.clientId,
		clientSecret: updates.clientSecret ?? current.clientSecret,
		discoveryEndpoint: updates.discoveryEndpoint ?? current.discoveryEndpoint,
		mapping: updates.mapping ?? current.mapping,
		scopes: updates.scopes ?? current.scopes,
		authorizationEndpoint:
			updates.authorizationEndpoint ?? current.authorizationEndpoint,
		tokenEndpoint: updates.tokenEndpoint ?? current.tokenEndpoint,
		userInfoEndpoint: updates.userInfoEndpoint ?? current.userInfoEndpoint,
		jwksEndpoint: updates.jwksEndpoint ?? current.jwksEndpoint,
		tokenEndpointAuthentication:
			updates.tokenEndpointAuthentication ??
			current.tokenEndpointAuthentication,
		privateKeyId: updates.privateKeyId ?? current.privateKeyId,
		privateKeyAlgorithm:
			updates.privateKeyAlgorithm ?? current.privateKeyAlgorithm,
	};
}

export const updateSSOProvider = (options: SSOOptions) => {
	const updateBodySchema = getUpdateSSOProviderBodySchema(options);

	return createAuthEndpoint(
		"/sso/update-provider",
		{
			method: "POST",
			use: [sessionMiddleware],
			body: updateBodySchema,
			metadata: {
				openapi: {
					operationId: "updateSSOProvider",
					summary: "Update SSO provider",
					description:
						"Partially update an SSO provider. A supplied OIDC or SAML mapping replaces the entire previous mapping. If the domain changes, domainVerified is reset to false.",
					responses: {
						"200": {
							description:
								"SSO provider updated successfully. The `certificate` field is an array of parsed certificates for SAML providers, or absent when certs live inside `idpMetadata.metadata`.",
						},
						"404": {
							description: "Provider not found",
						},
						"403": {
							description: "Access denied",
						},
					},
				},
			},
		},
		async (ctx) => {
			const { providerId, ...body } = ctx.body;

			const { issuer, domain, samlConfig, oidcConfig } = body;
			const additionalFields = parseSSOProviderAdditionalFields(
				options,
				body,
				"update",
			);
			if (
				!issuer &&
				!domain &&
				!samlConfig &&
				!oidcConfig &&
				Object.keys(additionalFields).length === 0
			) {
				throw new APIError("BAD_REQUEST", {
					message: "No fields provided for update",
				});
			}

			const authorizedProvider = await checkProviderAccess(ctx, providerId);
			await assertProviderMutationGuardCapabilities(
				options,
				ctx.context.adapter,
			);

			const fullProvider = await runWithTransaction(
				ctx.context.adapter,
				async () => {
					const trx = await getCurrentAdapter(ctx.context.adapter);
					const existingProvider = await lockSSOProviderRow(ctx.context, {
						id: authorizedProvider.id,
						providerId,
					});
					if (!existingProvider) {
						throw new APIError("NOT_FOUND", {
							message: "Provider not found",
						});
					}
					const updateData: Partial<SSOProviderRecord> = {
						...additionalFields,
					};
					let providerIdentityBoundaryChanged =
						body.issuer !== undefined &&
						body.issuer !== existingProvider.issuer;
					let trustAnchorsChanged = false;

					if (body.issuer !== undefined) {
						updateData.issuer = body.issuer;
					}

					const newDomain =
						body.domain !== existingProvider.domain ? body.domain : undefined;
					if (newDomain !== undefined) {
						updateData.domainVerified = false;
					}

					if (body.samlConfig) {
						const maxMetadataSize =
							options?.saml?.maxMetadataSize ?? DEFAULT_MAX_SAML_METADATA_SIZE;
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

						if (
							body.samlConfig.signatureAlgorithm !== undefined ||
							body.samlConfig.digestAlgorithm !== undefined
						) {
							validateConfigAlgorithms(
								{
									signatureAlgorithm: body.samlConfig.signatureAlgorithm,
									digestAlgorithm: body.samlConfig.digestAlgorithm,
								},
								options?.saml?.algorithms,
							);
						}

						const currentSamlConfig = parseAndValidateConfig<SAMLConfig>(
							existingProvider.samlConfig,
							"SAML",
						);

						const updatedSamlConfig = mergeSAMLConfig(
							currentSamlConfig,
							body.samlConfig,
							updateData.issuer ||
								currentSamlConfig.issuer ||
								existingProvider.issuer,
						);

						validateCertSources(updatedSamlConfig);
						assertSAMLIdentityProviderAuthority(updatedSamlConfig);
						assertSAMLServiceProviderMetadataPolicy(updatedSamlConfig);
						const changes = samlBoundaryChanges(
							currentSamlConfig,
							updatedSamlConfig,
						);
						if (changes.identity) {
							providerIdentityBoundaryChanged = true;
						}
						trustAnchorsChanged = changes.trustAnchors;

						updateData.samlConfig = JSON.stringify(updatedSamlConfig);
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

						const currentOidcConfig = await readOIDCConfig(
							ctx.context,
							options,
							existingProvider.oidcConfig,
							// A replaced secret is not decrypted, so a provider whose old
							// secret is unreadable can still be given a new one.
							{
								decryptSecret: body.oidcConfig.clientSecret === undefined,
								providerId,
							},
						).catch((error: unknown) => {
							if (isAPIError(error)) throw error;
							return null;
						});
						if (!currentOidcConfig) {
							throw new APIError("BAD_REQUEST", {
								message:
									"Cannot update OIDC config for a provider that doesn't have OIDC configured",
							});
						}

						const updatedOidcConfig = mergeOIDCConfig(
							currentOidcConfig,
							body.oidcConfig,
							updateData.issuer ||
								currentOidcConfig.issuer ||
								existingProvider.issuer,
						);

						// Validate: clientSecret is required for non-private_key_jwt auth
						if (
							updatedOidcConfig.tokenEndpointAuthentication !==
								"private_key_jwt" &&
							!updatedOidcConfig.clientSecret
						) {
							throw new APIError("BAD_REQUEST", {
								message:
									"clientSecret is required when using client_secret_basic or client_secret_post authentication",
							});
						}
						// Validate: private_key_jwt requires a key source at runtime
						if (
							updatedOidcConfig.tokenEndpointAuthentication ===
								"private_key_jwt" &&
							!options?.resolvePrivateKey &&
							!options?.defaultSSO?.some(
								(p: Record<string, unknown>) =>
									p.providerId === providerId &&
									"privateKey" in p &&
									p.privateKey,
							)
						) {
							throw new APIError("BAD_REQUEST", {
								message:
									"private_key_jwt authentication requires either a resolvePrivateKey callback or a privateKey in defaultSSO",
							});
						}

						if (
							oidcIdentityBoundaryChanged(currentOidcConfig, updatedOidcConfig)
						) {
							providerIdentityBoundaryChanged = true;
						}

						updateData.oidcConfig = await serializeOIDCConfig(
							ctx.context,
							options,
							updatedOidcConfig,
						);
					}

					await guardSSOProviderMutation(
						options,
						{
							action: "update",
							isAuthenticationBoundaryChange:
								providerIdentityBoundaryChanged || trustAnchorsChanged,
						},
						existingProvider,
						trx,
						ctx.context.logger,
					);

					if (providerIdentityBoundaryChanged) {
						const linkedAccount = await trx.findOne<{ id: string }>({
							model: "account",
							where: [{ field: "providerId", value: providerId }],
						});
						if (linkedAccount) {
							// TODO(next): move SSO account links to immutable provider instance
							// ids, then expose explicit relinking for identity-boundary changes.
							throw new APIError("CONFLICT", {
								message:
									"Cannot change SSO provider identity fields while linked accounts exist",
							});
						}
					}

					if (newDomain !== undefined) {
						await assertDomainClaimsMigrated(trx);
						await writeProviderDomains(
							ctx.context.adapter,
							existingProvider,
							newDomain,
							updateData,
							!!options?.domainVerification?.enabled,
						);
					} else if (Object.keys(updateData).length) {
						await trx.update({
							model: "ssoProvider",
							where: [{ field: "id", value: existingProvider.id }],
							update: updateData,
						});
					}

					const updatedProvider = await trx.findOne<SSOProviderRecord>({
						model: "ssoProvider",
						where: [{ field: "providerId", value: providerId }],
					});

					if (!updatedProvider) {
						throw new APIError("NOT_FOUND", {
							message: "Provider not found after update",
						});
					}

					return updatedProvider;
				},
			);

			return ctx.json(
				sanitizeProvider(fullProvider, ctx.context.baseURL, options),
			);
		},
	);
};

export const deleteSSOProvider = (options?: SSOOptions) => {
	return createAuthEndpoint(
		"/sso/delete-provider",
		{
			method: "POST",
			use: [sessionMiddleware],
			body: z.object({
				providerId: z.string(),
			}),
			metadata: {
				openapi: {
					operationId: "deleteSSOProvider",
					summary: "Delete SSO provider",
					description: "Deletes an SSO provider",
					responses: {
						"200": {
							description: "SSO provider deleted successfully",
						},
						"404": {
							description: "Provider not found",
						},
						"403": {
							description: "Access denied",
						},
					},
				},
			},
		},
		async (ctx) => {
			const { providerId } = ctx.body;

			const authorizedProvider = await checkProviderAccess(ctx, providerId);
			await assertProviderMutationGuardCapabilities(
				options,
				ctx.context.adapter,
			);

			await runWithTransaction(ctx.context.adapter, async () => {
				const trx = await getCurrentAdapter(ctx.context.adapter);
				const existingProvider = await lockSSOProviderRow(ctx.context, {
					id: authorizedProvider.id,
					providerId,
				});
				if (!existingProvider) {
					throw new APIError("NOT_FOUND", {
						message: "Provider not found",
					});
				}
				await guardSSOProviderMutation(
					options,
					{ action: "delete" },
					existingProvider,
					trx,
					ctx.context.logger,
				);
				await trx.deleteMany({
					model: "account",
					where: [{ field: "providerId", value: providerId }],
				});
				await trx.delete({
					model: "ssoProvider",
					where: [
						{ field: "id", value: existingProvider.id },
						{ field: "providerId", value: providerId },
					],
				});
				await removeProviderClaims(trx, existingProvider.id);
			});

			return ctx.json({ success: true });
		},
	);
};

const DEFAULT_MIGRATION_BATCH_SIZE = 100;
const MAX_MIGRATION_BATCH_SIZE = 1000;
const MIGRATION_CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;
const migrationCursorDecoder = new TextDecoder("utf-8", { fatal: true });

type MigrationCursor = {
	offset: number;
	id: string;
	providerId: string;
};

function encodeMigrationCursor(cursor: MigrationCursor): string {
	return base64Url.encode(
		JSON.stringify([cursor.offset, cursor.id, cursor.providerId]),
		{ padding: false },
	);
}

function decodeMigrationCursor(raw: string): MigrationCursor | null {
	if (!MIGRATION_CURSOR_PATTERN.test(raw) || raw.length % 4 === 1) {
		return null;
	}
	try {
		const decoded = migrationCursorDecoder.decode(base64Url.decode(raw));
		const parsed: unknown = JSON.parse(decoded);
		if (!Array.isArray(parsed) || parsed.length !== 3) {
			return null;
		}
		const [offset, id, providerId] = parsed;
		if (
			typeof offset !== "number" ||
			!Number.isSafeInteger(offset) ||
			offset < 1 ||
			!Number.isSafeInteger(offset + MAX_MIGRATION_BATCH_SIZE) ||
			typeof id !== "string" ||
			id.length === 0 ||
			typeof providerId !== "string"
		) {
			return null;
		}
		const cursor = { offset, id, providerId };
		return encodeMigrationCursor(cursor) === raw ? cursor : null;
	} catch {
		return null;
	}
}

const migrateSSOClientSecretsBodySchema = z.object({
	/**
	 * Providers to scan in this call. Defaults to 100, at most 1000.
	 */
	limit: z.number().int().min(1).max(MAX_MIGRATION_BATCH_SIZE).optional(),
	/**
	 * Opaque `nextCursor` from the previous call.
	 */
	cursor: z
		.string()
		.refine((value) => decodeMigrationCursor(value) !== null, "Invalid cursor")
		.optional(),
});

type ClientSecretMigrationFailure = {
	providerId: string;
	reason: "client_secret_unreadable" | "invalid_config" | "error";
};

/**
 * Stores every OIDC client secret the way `storeClientSecret` is currently
 * set.
 * Server only. Call it repeatedly with `nextCursor` until it returns `null`,
 * and restart with `cursor` unset if it throws
 * `SSO_CLIENT_SECRET_MIGRATION_CURSOR_STALE`.
 */
export const migrateSSOClientSecrets = (options?: SSOOptions) => {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: migrateSSOClientSecretsBodySchema,
		},
		async (ctx) => {
			const limit = ctx.body.limit ?? DEFAULT_MIGRATION_BATCH_SIZE;
			const parsedCursor =
				ctx.body.cursor !== undefined
					? decodeMigrationCursor(ctx.body.cursor)
					: null;
			const offset = parsedCursor?.offset ?? 0;
			// The row lock only holds inside a real transaction. Without one, a
			// concurrent update could be overwritten by the migrated snapshot.
			assertSSONativeTransactionSupport(ctx.context.adapter, {
				code: "SSO_CLIENT_SECRET_MIGRATION_REQUIRES_NATIVE_TRANSACTIONS",
				message:
					"Migrating SSO client secrets requires a database adapter with native transaction support",
			});
			await assertSSOAsyncContextSupport({
				code: "SSO_CLIENT_SECRET_MIGRATION_REQUIRES_ASYNC_CONTEXT",
				message:
					"Migrating SSO client secrets requires database transaction async context support",
			});
			const rows = await ctx.context.adapter.findMany<SSOProviderRecord>({
				model: "ssoProvider",
				// Offset paging avoids collation mismatches between `ORDER BY` and
				// `>` across adapters (for example SQL Server varchar columns with
				// Unicode parameters). Overlapping by one row verifies the previous
				// page boundary in application code so concurrent deletes or inserts
				// cannot silently skip a provider.
				sortBy: { field: "providerId", direction: "asc" },
				limit: parsedCursor ? limit + 1 : limit,
				offset: parsedCursor ? offset - 1 : 0,
			});
			let providers = rows;
			if (parsedCursor) {
				const [anchor, ...rest] = rows;
				if (
					!anchor ||
					anchor.id !== parsedCursor.id ||
					anchor.providerId !== parsedCursor.providerId
				) {
					throw new APIError("CONFLICT", {
						code: "SSO_CLIENT_SECRET_MIGRATION_CURSOR_STALE",
						message:
							"SSO providers changed during client secret migration; restart with cursor unset",
					});
				}
				providers = rest;
			}

			let migrated = 0;
			let unchanged = 0;
			const failed: ClientSecretMigrationFailure[] = [];
			for (const provider of providers) {
				let outcome:
					| "migrated"
					| "unchanged"
					| ClientSecretMigrationFailure["reason"];
				try {
					outcome = await migrateProviderClientSecret(
						ctx.context,
						options,
						provider,
					);
				} catch (error) {
					outcome =
						isAPIError(error) && error.body?.code === UNREADABLE_CLIENT_SECRET
							? "client_secret_unreadable"
							: "error";
					if (outcome === "error") {
						// The error may carry the secret, from a custom `encrypt` or a
						// failed write, so only its name is logged.
						ctx.context.logger.error(
							`Failed to migrate the OIDC client secret of SSO provider ${JSON.stringify(provider.providerId)}: ${error instanceof Error ? error.name : typeof error}`,
						);
					}
				}
				if (outcome === "migrated") migrated++;
				else if (outcome === "unchanged") unchanged++;
				else failed.push({ providerId: provider.providerId, reason: outcome });
			}

			const lastProvider = providers.at(-1);
			return ctx.json({
				scanned: providers.length,
				migrated,
				unchanged,
				failed,
				nextCursor:
					providers.length === limit && lastProvider
						? encodeMigrationCursor({
								offset: offset + providers.length,
								id: lastProvider.id,
								providerId: lastProvider.providerId,
							})
						: null,
			});
		},
	);
};

async function migrateProviderClientSecret(
	context: AuthContext,
	options: SSOOptions | undefined,
	provider: SSOProviderRecord,
): Promise<"migrated" | "unchanged" | "invalid_config"> {
	return runWithTransaction(context.adapter, async () => {
		// Re-read under the row lock so a concurrent update is not overwritten.
		const locked = await lockSSOProviderRow(context, provider);
		if (!locked) return "unchanged";
		const result = await migrateOIDCConfig(
			context,
			options,
			locked.oidcConfig as string | null | undefined,
			locked.providerId,
		);
		if (result.status !== "migrated") return result.status;
		const trx = await getCurrentAdapter(context.adapter);
		await trx.update({
			model: "ssoProvider",
			where: [{ field: "id", value: locked.id }],
			update: { oidcConfig: result.oidcConfig },
		});
		return "migrated";
	});
}
