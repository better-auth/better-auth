import type { AuthContext, BetterAuthPlugin, Verification } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { XMLValidator } from "fast-xml-parser";
import { SAML_SESSION_BY_ID_PREFIX } from "./constants";
import { migrateSSODomainClaims } from "./domain-claims";
import { assignOrganizationByDomain } from "./linking";
import { createOIDCJWKSCache } from "./oidc";
import {
	requestDomainVerification,
	verifyDomain,
} from "./routes/domain-verification";
import { findSAMLSessionRecord } from "./routes/helpers";
import {
	deleteSSOProvider,
	getSSOProvider,
	listSSOProviders,
	migrateSSOClientSecrets,
	updateSSOProvider,
} from "./routes/providers";
import {
	acsEndpoint,
	callbackSSO,
	callbackSSOShared,
	initiateSLO,
	registerSSOProvider,
	signInSSO,
	sloEndpoint,
	spMetadata,
} from "./routes/sso";
import { saml } from "./samlify";

export {
	DEFAULT_CLOCK_SKEW_MS,
	DEFAULT_MAX_SAML_METADATA_SIZE,
	DEFAULT_MAX_SAML_RESPONSE_SIZE,
} from "./constants";
export {
	deriveSAMLIdentityProviderEntityID,
	deriveSAMLServiceProviderPolicy,
	type SAMLServiceProviderPolicy,
} from "./routes/helpers";
export {
	type AlgorithmValidationOptions,
	DataEncryptionAlgorithm,
	type DeprecatedAlgorithmBehavior,
	DigestAlgorithm,
	KeyEncryptionAlgorithm,
	SignatureAlgorithm,
} from "./saml";
export {
	type SAMLConditions,
	type TimestampValidationOptions,
	validateSAMLTimestamp,
} from "./saml/timestamp";

import type {
	InferSSOProvider,
	OIDCConfig,
	SAMLConfig,
	SAMLIdentityProviderMetadata,
	SAMLSessionRecord,
	SSOOIDCUserResolutionInput,
	SSOOptions,
	SSOProvider,
	SSOProviderMutationGuardContext,
	SSOProviderMutationGuardInput,
	SSOProviderReference,
	SSOProviderSchema,
	SSOProviderUserProfile,
	SSOSAMLUserResolutionInput,
	SSOUserResolution,
	SSOUserResolutionContext,
	SSOUserResolutionInput,
} from "./types";
import { safeJsonParse } from "./utils";
import { PACKAGE_VERSION } from "./version";

export type {
	OIDCConfig,
	SAMLConfig,
	SAMLIdentityProviderMetadata,
	SSOOIDCUserResolutionInput,
	SSOOptions,
	SSOProvider,
	SSOProviderMutationGuardContext,
	SSOProviderMutationGuardInput,
	SSOProviderReference,
	SSOProviderUserProfile,
	SSOSAMLUserResolutionInput,
	SSOUserResolution,
	SSOUserResolutionContext,
	SSOUserResolutionInput,
};

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		sso: {
			creator: typeof sso;
		};
	}
}

export {
	computeDiscoveryUrl,
	type DiscoverOIDCConfigParams,
	DiscoveryError,
	type DiscoveryErrorCode,
	discoverOIDCConfig,
	fetchDiscoveryDocument,
	type HydratedOIDCConfig,
	needsRuntimeDiscovery,
	normalizeDiscoveryUrls,
	normalizeUrl,
	type OIDCDiscoveryDocument,
	REQUIRED_DISCOVERY_FIELDS,
	type RequiredDiscoveryField,
	selectTokenEndpointAuthMethod,
	validateDiscoveryDocument,
	validateDiscoveryUrl,
} from "./oidc";

const fastValidator = {
	async validate(xml: string) {
		const isValid = XMLValidator.validate(xml, {
			allowBooleanAttributes: true,
		});
		if (isValid === true) return "SUCCESS_VALIDATE_XML";
		throw "ERR_INVALID_XML";
	},
};

saml.setSchemaValidator(fastValidator);

type DomainVerificationEndpoints = {
	requestDomainVerification: ReturnType<typeof requestDomainVerification>;
	verifyDomain: ReturnType<typeof verifyDomain>;
};

type SSOEndpoints<O extends SSOOptions> = {
	spMetadata: ReturnType<typeof spMetadata>;
	registerSSOProvider: ReturnType<typeof registerSSOProvider<O>>;
	signInSSO: ReturnType<typeof signInSSO>;
	callbackSSO: ReturnType<typeof callbackSSO>;
	callbackSSOShared: ReturnType<typeof callbackSSOShared>;
	acsEndpoint: ReturnType<typeof acsEndpoint>;
	sloEndpoint: ReturnType<typeof sloEndpoint>;
	initiateSLO: ReturnType<typeof initiateSLO>;
	listSSOProviders: ReturnType<typeof listSSOProviders>;
	getSSOProvider: ReturnType<typeof getSSOProvider>;
	updateSSOProvider: ReturnType<typeof updateSSOProvider>;
	deleteSSOProvider: ReturnType<typeof deleteSSOProvider>;
	migrateSSODomainClaims: typeof migrateSSODomainClaims;
	migrateSSOClientSecrets: ReturnType<typeof migrateSSOClientSecrets>;
};

export type SSOPlugin<O extends SSOOptions> = {
	id: "sso";
	version: string;
	endpoints: SSOEndpoints<O> &
		(O extends { domainVerification: { enabled: true } }
			? DomainVerificationEndpoints
			: {});
	schema: SSOProviderSchema<O>;
	$Infer: {
		SSOProvider: InferSSOProvider<O>;
	};
	options: NoInfer<O>;
};

/**
 * SAML endpoint paths that should skip origin check validation.
 * These endpoints receive POST requests from external Identity Providers,
 * which won't have a matching Origin header.
 */
const SAML_SKIP_ORIGIN_CHECK_PATHS = [
	"/sso/saml2/sp/acs", // SAML ACS endpoint (prefix matches /sp/acs/:providerId)
	"/sso/saml2/sp/slo", // SAML SLO endpoint (prefix matches /sp/slo/:providerId)
];

const SSO_PROVIDER_BUILT_IN_FIELD_KEYS = [
	"id",
	"issuer",
	"oidcConfig",
	"samlConfig",
	"userId",
	"providerId",
	"organizationId",
	"domain",
	"domainVerified",
	"domainClaimVersion",
] as const;

const SSO_PROVIDER_RESPONSE_FIELD_KEYS = [
	"type",
	"spMetadataUrl",
	"redirectURI",
	"domainVerificationToken",
] as const;

const SSO_PROVIDER_BUILT_IN_FIELD_KEY_SET = new Set<string>(
	SSO_PROVIDER_BUILT_IN_FIELD_KEYS,
);

const SSO_PROVIDER_RESPONSE_FIELD_KEY_SET = new Set<string>(
	SSO_PROVIDER_RESPONSE_FIELD_KEYS,
);

type SSOProviderBuiltInFieldKey =
	(typeof SSO_PROVIDER_BUILT_IN_FIELD_KEYS)[number];

function getSSOProviderBuiltInFieldName(
	options: SSOOptions | undefined,
	key: SSOProviderBuiltInFieldKey,
) {
	const fieldNames = options?.fields as
		| Partial<Record<SSOProviderBuiltInFieldKey, string>>
		| undefined;
	const schemaFieldNames = options?.schema?.ssoProvider?.fields as
		| Partial<Record<SSOProviderBuiltInFieldKey, string>>
		| undefined;
	return fieldNames?.[key] ?? schemaFieldNames?.[key] ?? key;
}

function assertNoAdditionalFieldCollisions(options?: SSOOptions) {
	const additionalFields = options?.schema?.ssoProvider?.additionalFields ?? {};
	const builtInFieldNames = new Set(
		SSO_PROVIDER_BUILT_IN_FIELD_KEYS.map((key) =>
			getSSOProviderBuiltInFieldName(options, key),
		),
	);
	for (const [key, field] of Object.entries(additionalFields)) {
		if (SSO_PROVIDER_BUILT_IN_FIELD_KEY_SET.has(key)) {
			throw new Error(
				`ssoProvider additional field "${key}" conflicts with a built-in field`,
			);
		}
		if (SSO_PROVIDER_RESPONSE_FIELD_KEY_SET.has(key)) {
			throw new Error(
				`ssoProvider additional field "${key}" conflicts with a returned provider field`,
			);
		}
		const fieldName = field.fieldName ?? key;
		if (builtInFieldNames.has(fieldName)) {
			throw new Error(
				`ssoProvider additional field "${key}" maps to built-in field "${fieldName}"`,
			);
		}
	}
}

/**
 * SLO records are written with the session's expiry at sign-in. Move it when a
 * refresh extends the session, so expired-row cleanup doesn't drop them early.
 */
async function extendSAMLSessionRecords(
	ctx: AuthContext,
	session: { id: string; expiresAt: Date },
) {
	const lookupKey = `${SAML_SESSION_BY_ID_PREFIX}${session.id}`;
	const lookup = await ctx.internalAdapter.findVerificationValue(lookupKey);
	const expiresAt = new Date(session.expiresAt);
	if (!lookup || new Date(lookup.expiresAt) >= expiresAt) return;
	const isOwnRecord = (record: Verification) =>
		safeJsonParse<SAMLSessionRecord>(record.value)?.sessionId === session.id;
	const latest = await ctx.internalAdapter.findVerificationValue(lookup.value);
	const secondaryStorageOnly =
		ctx.options.secondaryStorage && !ctx.options.verification?.storeInDatabase;
	if (latest && secondaryStorageOnly) {
		// Secondary storage keeps one record per key, written by the latest sign-in.
		if (isOwnRecord(latest)) {
			await ctx.internalAdapter.updateVerificationByIdentifier(lookup.value, {
				expiresAt,
			});
		}
	} else if (latest) {
		// Every sign-in with the same NameID adds a row under this identifier, and
		// an update by identifier may change another session's row. A cached copy
		// needs no write: once it expires, reads fall back to these rows.
		const record = await findSAMLSessionRecord(
			ctx,
			latest.identifier,
			lookup.value,
			isOwnRecord,
		);
		if (record) {
			await ctx.adapter.update({
				model: "verification",
				where: [{ field: "id", value: record.id }],
				update: { expiresAt },
			});
		}
	}
	// Lookup row last: it gates the early return, so a failed write retries.
	await ctx.internalAdapter.updateVerificationByIdentifier(lookupKey, {
		expiresAt,
	});
}

export function sso<
	O extends SSOOptions & {
		domainVerification?: { enabled: true };
	},
>(
	options?: O | undefined,
): {
	id: "sso";
	version: string;
	endpoints: SSOEndpoints<O> & DomainVerificationEndpoints;
	schema: SSOProviderSchema<O>;
	$Infer: {
		SSOProvider: InferSSOProvider<O>;
	};
	options: NoInfer<O>;
};

export function sso<O extends SSOOptions>(
	options?: O | undefined,
): {
	id: "sso";
	version: string;
	endpoints: SSOEndpoints<O>;
	schema: SSOProviderSchema<O>;
	$Infer: {
		SSOProvider: InferSSOProvider<O>;
	};
	options: NoInfer<O>;
};

export function sso<O extends SSOOptions>(
	options?: O | undefined,
): BetterAuthPlugin {
	assertNoAdditionalFieldCollisions(options);
	const optionsWithStore = options as O;

	let endpoints = {
		spMetadata: spMetadata(optionsWithStore),
		registerSSOProvider: registerSSOProvider(optionsWithStore),
		signInSSO: signInSSO(optionsWithStore),
		callbackSSO: callbackSSO(optionsWithStore),
		callbackSSOShared: callbackSSOShared(optionsWithStore),
		acsEndpoint: acsEndpoint(optionsWithStore),
		sloEndpoint: sloEndpoint(optionsWithStore),
		initiateSLO: initiateSLO(optionsWithStore),
		listSSOProviders: listSSOProviders(optionsWithStore),
		getSSOProvider: getSSOProvider(optionsWithStore),
		updateSSOProvider: updateSSOProvider(optionsWithStore),
		deleteSSOProvider: deleteSSOProvider(optionsWithStore),
		migrateSSOClientSecrets: migrateSSOClientSecrets(optionsWithStore),
		migrateSSODomainClaims,
	};

	if (options?.domainVerification?.enabled) {
		const domainVerificationEndpoints = {
			requestDomainVerification: requestDomainVerification(optionsWithStore),
			verifyDomain: verifyDomain(optionsWithStore),
		};

		endpoints = {
			...endpoints,
			...domainVerificationEndpoints,
		};
	}

	return {
		id: "sso",
		version: PACKAGE_VERSION,
		init(ctx) {
			const existing = ctx.skipOriginCheck;
			const existingPaths = Array.isArray(existing) ? existing : [];
			return {
				context: {
					...(existing !== true && {
						skipOriginCheck: [
							...existingPaths,
							...SAML_SKIP_ORIGIN_CHECK_PATHS,
						],
					}),
					ssoOIDCJWKSCache: createOIDCJWKSCache(),
				},
				options: {
					databaseHooks: {
						session: {
							update: {
								async after(session) {
									if (!options?.saml?.enableSingleLogout) return;
									await extendSAMLSessionRecords(ctx, session).catch(
										(error: unknown) =>
											ctx.logger.warn("Failed to extend SAML session records", {
												error,
											}),
									);
								},
							},
						},
					},
				},
			};
		},
		endpoints,
		hooks: {
			before: [
				{
					matcher(context) {
						return context.path === "/sign-out";
					},
					handler: createAuthMiddleware(async (ctx) => {
						if (!options?.saml?.enableSingleLogout) {
							return;
						}
						const session = await getSessionFromCtx(ctx);
						if (!session?.session?.id) {
							return;
						}
						const sessionLookupKey = `${SAML_SESSION_BY_ID_PREFIX}${session.session.id}`;
						const sessionLookup =
							await ctx.context.internalAdapter.findVerificationValue(
								sessionLookupKey,
							);
						if (sessionLookup?.value) {
							await ctx.context.internalAdapter
								.deleteVerificationByIdentifier(sessionLookup.value)
								.catch(() => {});
							await ctx.context.internalAdapter
								.deleteVerificationByIdentifier(sessionLookupKey)
								.catch(() => {});
						}
					}),
				},
			],
			after: [
				{
					matcher(context) {
						return context.path?.startsWith("/callback/") ?? false;
					},
					handler: createAuthMiddleware(async (ctx) => {
						const newSession = ctx.context.newSession;
						if (!newSession?.user) {
							return;
						}

						if (!ctx.context.hasPlugin("organization")) {
							return;
						}

						await assignOrganizationByDomain(ctx, {
							user: newSession.user,
							provisioningOptions: options?.organizationProvisioning,
							domainVerification: options?.domainVerification,
						});
					}),
				},
			],
		},
		schema: {
			ssoProvider: {
				modelName:
					options?.modelName ??
					options?.schema?.ssoProvider?.modelName ??
					"ssoProvider",
				fields: {
					issuer: {
						type: "string",
						required: true,
						fieldName:
							options?.fields?.issuer ??
							options?.schema?.ssoProvider?.fields?.issuer ??
							"issuer",
					},
					oidcConfig: {
						type: "string",
						required: false,
						fieldName:
							options?.fields?.oidcConfig ??
							options?.schema?.ssoProvider?.fields?.oidcConfig ??
							"oidcConfig",
					},
					samlConfig: {
						type: "string",
						required: false,
						fieldName:
							options?.fields?.samlConfig ??
							options?.schema?.ssoProvider?.fields?.samlConfig ??
							"samlConfig",
					},
					userId: {
						type: "string",
						references: {
							model: "user",
							field: "id",
						},
						fieldName:
							options?.fields?.userId ??
							options?.schema?.ssoProvider?.fields?.userId ??
							"userId",
					},
					providerId: {
						type: "string",
						required: true,
						unique: true,
						fieldName:
							options?.fields?.providerId ??
							options?.schema?.ssoProvider?.fields?.providerId ??
							"providerId",
					},
					organizationId: {
						type: "string",
						required: false,
						fieldName:
							options?.fields?.organizationId ??
							options?.schema?.ssoProvider?.fields?.organizationId ??
							"organizationId",
					},
					domain: {
						type: "string",
						required: true,
						fieldName:
							options?.fields?.domain ??
							options?.schema?.ssoProvider?.fields?.domain ??
							"domain",
					},
					...(options?.domainVerification?.enabled
						? {
								domainVerified: {
									type: "boolean",
									required: false,
									fieldName:
										options?.schema?.ssoProvider?.fields?.domainVerified ??
										"domainVerified",
								},
							}
						: {}),
					domainClaimVersion: {
						type: "string",
						required: false,
						index: true,
						returned: false,
						input: false,
						fieldName: options?.schema?.ssoProvider?.fields?.domainClaimVersion,
					},
					...(options?.schema?.ssoProvider?.additionalFields ?? {}),
				},
			},
			ssoDomainClaim: {
				indexes: [{ fields: ["reservationKey"], unique: true }],
				modelName:
					options?.schema?.ssoDomainClaim?.modelName ?? "ssoDomainClaim",
				fields: {
					providerId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "ssoProvider",
							field: "id",
							onDelete: "cascade",
						},
						fieldName: options?.schema?.ssoDomainClaim?.fields?.providerId,
					},
					domainKey: {
						type: "string",
						required: true,
						index: true,
						fieldName: options?.schema?.ssoDomainClaim?.fields?.domainKey,
					},
					sourceVersion: {
						type: "string",
						required: false,
						fieldName: options?.schema?.ssoDomainClaim?.fields?.sourceVersion,
					},
					reservationKey: {
						type: "string",
						required: true,
						fieldName: options?.schema?.ssoDomainClaim?.fields?.reservationKey,
					},
				},
			},
		} as unknown as SSOProviderSchema<O>,
		$Infer: {
			SSOProvider: {} as InferSSOProvider<O>,
		},
		options: options as NoInfer<O>,
	} satisfies BetterAuthPlugin;
}
