import { BetterAuthError } from "@better-auth/core/error";
import type { BetterAuthPlugin, Status } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { statusCodes } from "better-call";
import { normalizeSCIMUserEntraCompatibilityRequestBody } from "./active-normalization";
import {
	canonicalizeSCIMResourceAttributeNames,
	canonicalizeSCIMSearchRequestAttributeNames,
} from "./attribute-names";
import type { SCIMOptions } from "./configuration";
import {
	areValidSCIMScopes,
	createSCIMConnectionAuthenticator,
	isValidSCIMConnectionIdentifier,
	isValidSCIMCredentialId,
} from "./connection-authentication";
import { createDecommissionSCIMConnectionEndpoint } from "./connection-decommission";
import {
	getSCIMResourceType,
	getSCIMResourceTypes,
	getSCIMSchema,
	getSCIMSchemas,
	getSCIMServiceProviderConfig,
} from "./discovery";
import {
	createSCIMGroup,
	deleteSCIMGroup,
	getSCIMGroup,
	listSCIMGroups,
	patchSCIMGroup,
	prepareSCIMGroupPatchBody,
	replaceSCIMGroup,
	searchSCIMGroups,
} from "./group-provisioning";
import { normalizeMicrosoftEntraGroupSchema } from "./group-schemas";
import {
	acquireActiveSCIMUserLink,
	createSCIMIdentityCoordinator,
} from "./identity";
import {
	createSCIMManagedConnectionEndpoints,
	managedSCIMSchema,
	resolveManagedConnectionOptions,
	SCIM_MANAGED_CONNECTION_ID_PREFIX,
} from "./managed-connections";
import { stripSCIMResourceNullAttributes } from "./null-attributes";
import {
	assertBoundedPatchJsonBytes,
	readBoundedSCIMRequestBody,
	resolveSCIMPatchOptions,
	SCIM_MIN_RESOURCE_DOCUMENT_BYTES,
} from "./patch-limits";
import {
	createReconcileSCIMProjectionEndpoint,
	createSCIMProjectionCoordinator,
} from "./projection";
import { createSCIMError, SCIM_RESPONSE_MARKER } from "./scim-error";
import { SCIM_MEDIA_TYPE } from "./scim-metadata";
import {
	SCIM_NATIVE_TRANSACTION_MESSAGE,
	supportsNativeSCIMTransactions,
} from "./transaction";
import { prepareSCIMUserPatchBody } from "./user-patch";
import {
	createSCIMUser,
	deleteSCIMUser,
	getSCIMUser,
	listSCIMUsers,
	patchSCIMUser,
	replaceSCIMUser,
	searchSCIMUsers,
} from "./user-provisioning";
import { PACKAGE_VERSION } from "./version";

const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

function isSCIMRoutePath(path: string | undefined): path is string {
	return path === "/scim/v2" || path?.startsWith("/scim/v2/") === true;
}

function resolveSCIMBasePath(ctx: {
	baseURL?: string;
	options?: { basePath?: string };
}): string {
	if (ctx.baseURL) {
		try {
			return new URL(ctx.baseURL).pathname.replace(/\/+$/, "");
		} catch {
			// Fall back to options.basePath when ctx.baseURL is not an absolute URL.
		}
	}
	const configured = ctx.options?.basePath ?? "/api/auth";
	const prefixed = configured.startsWith("/") ? configured : `/${configured}`;
	return prefixed.replace(/\/+$/, "");
}

function resolveSCIMRelativeRequestPath(
	requestUrl: string,
	ctx: { baseURL?: string; options?: { basePath?: string } },
): string | undefined {
	let pathname: string;
	try {
		pathname = new URL(requestUrl).pathname;
	} catch {
		return undefined;
	}
	const basePath = resolveSCIMBasePath(ctx);
	if (basePath === "") return pathname;
	if (pathname === basePath) return "/";
	if (pathname.startsWith(`${basePath}/`)) {
		return pathname.slice(basePath.length);
	}
	return undefined;
}

const SCIM_PUBLIC_DISCOVERY_PATHS = new Set([
	"/scim/v2/ServiceProviderConfig",
	"/scim/v2/Schemas",
	"/scim/v2/Schemas/:schemaId",
	"/scim/v2/ResourceTypes",
	"/scim/v2/ResourceTypes/:resourceTypeId",
]);

const SCIM_METHOD_BY_OPERATION_ID: Readonly<Record<string, string>> = {
	createSCIMUser: "POST",
	listSCIMUsers: "GET",
	getSCIMUser: "GET",
	replaceSCIMUser: "PUT",
	patchSCIMUser: "PATCH",
	deleteSCIMUser: "DELETE",
	createSCIMGroup: "POST",
	listSCIMGroups: "GET",
	getSCIMGroup: "GET",
	replaceSCIMGroup: "PUT",
	patchSCIMGroup: "PATCH",
	deleteSCIMGroup: "DELETE",
	getSCIMServiceProviderConfig: "GET",
	getSCIMSchemas: "GET",
	getSCIMSchema: "GET",
	getSCIMResourceTypes: "GET",
	getSCIMResourceType: "GET",
};

function resolveSCIMHookMethod(ctx: {
	method?: string;
	request?: Request;
	operationId?: unknown;
}): string {
	const mappedMethod =
		typeof ctx.operationId === "string"
			? SCIM_METHOD_BY_OPERATION_ID[ctx.operationId]
			: undefined;
	const raw = mappedMethod ?? ctx.request?.method ?? ctx.method ?? "";
	return raw.toUpperCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSCIMErrorBody(value: unknown): boolean {
	return (
		isRecord(value) &&
		Array.isArray(value.schemas) &&
		value.schemas.includes(SCIM_ERROR_SCHEMA)
	);
}

interface APIErrorLike {
	body: unknown;
	message: string;
	status: keyof typeof statusCodes | Status;
	statusCode: number;
}

function isAPIErrorLike(value: unknown): value is APIErrorLike {
	const isStatus =
		isRecord(value) &&
		((typeof value.status === "string" && value.status in statusCodes) ||
			(typeof value.status === "number" &&
				Object.values(statusCodes).includes(value.status)));
	return (
		isStatus &&
		typeof value.statusCode === "number" &&
		typeof value.message === "string" &&
		"body" in value
	);
}
function createSCIMErrorResponse(
	status: "BAD_REQUEST" | "UNSUPPORTED_MEDIA_TYPE" | "NOT_IMPLEMENTED",
	detail: string,
	scimType?: "invalidSyntax" | "invalidValue",
) {
	const error = createSCIMError(status, {
		detail,
		...(scimType ? { scimType } : {}),
	});
	return new Response(JSON.stringify(error.body), {
		status: error.statusCode,
		headers: { "content-type": SCIM_MEDIA_TYPE },
	});
}

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		scim: {
			creator: typeof scim;
		};
	}
}

function validateConnections(options: SCIMOptions): void {
	const authenticationProvided = options.authentication !== undefined;
	const managedConnectionsProvided = options.managedConnections !== undefined;
	const hasBearerTokenVerifier =
		typeof options.authentication?.verifyBearerToken === "function";
	if (authenticationProvided && !hasBearerTokenVerifier) {
		throw new BetterAuthError(
			"SCIM authentication requires a callable verifyBearerToken.",
		);
	}
	if (managedConnectionsProvided) {
		if (
			typeof options.managedConnections?.credentialHashSecret !== "string" ||
			options.managedConnections.credentialHashSecret.length < 32
		) {
			throw new BetterAuthError(
				"SCIM managed credentialHashSecret must contain at least 32 characters.",
			);
		}
		const maxActiveCredentials =
			options.managedConnections.maxActiveCredentials ?? 5;
		if (
			!Number.isInteger(maxActiveCredentials) ||
			maxActiveCredentials < 1 ||
			maxActiveCredentials > 100
		) {
			throw new BetterAuthError(
				"SCIM managed maxActiveCredentials must be an integer between 1 and 100.",
			);
		}
		const lastUsedWriteIntervalSeconds =
			options.managedConnections.lastUsedWriteIntervalSeconds ?? 300;
		if (
			!Number.isInteger(lastUsedWriteIntervalSeconds) ||
			lastUsedWriteIntervalSeconds < 0
		) {
			throw new BetterAuthError(
				"SCIM managed lastUsedWriteIntervalSeconds must be a non-negative integer.",
			);
		}
	}
	if (
		options.connections.length === 0 &&
		!hasBearerTokenVerifier &&
		!managedConnectionsProvided
	) {
		throw new BetterAuthError(
			"The scim plugin requires a provisioning connection, bearer token verifier, or managed connection catalog.",
		);
	}

	const connectionIds = new Set<string>();
	const bearerTokens = new Set<string>();
	for (const connection of options.connections) {
		if (!isValidSCIMConnectionIdentifier(connection.id)) {
			throw new BetterAuthError(
				"SCIM connection ids must be trimmed and contain between 1 and 255 characters.",
			);
		}
		if (connection.id.startsWith(SCIM_MANAGED_CONNECTION_ID_PREFIX)) {
			throw new BetterAuthError(
				`Static SCIM connection ids cannot use the reserved "${SCIM_MANAGED_CONNECTION_ID_PREFIX}" prefix.`,
			);
		}
		if (connection.credentials.length === 0 && !hasBearerTokenVerifier) {
			throw new BetterAuthError(
				"SCIM connections require a static credential or bearer token verifier.",
			);
		}
		if (
			connection.provisioningDomainId !== undefined &&
			!isValidSCIMConnectionIdentifier(connection.provisioningDomainId)
		) {
			throw new BetterAuthError(
				"SCIM provisioning domain ids must be trimmed and contain between 1 and 255 characters.",
			);
		}
		if (connectionIds.has(connection.id)) {
			throw new BetterAuthError("SCIM connection ids must be unique.");
		}
		connectionIds.add(connection.id);

		const credentialIds = new Set<string>();
		for (const credential of connection.credentials) {
			if (!isValidSCIMCredentialId(credential.id)) {
				throw new BetterAuthError(
					"SCIM credential ids must be trimmed and contain between 1 and 255 characters.",
				);
			}
			if (credentialIds.has(credential.id)) {
				throw new BetterAuthError(
					"SCIM credential ids must be unique within a connection.",
				);
			}
			credentialIds.add(credential.id);
			if (!credential.token || /\s/.test(credential.token)) {
				throw new BetterAuthError(
					"SCIM bearer tokens cannot be empty or contain whitespace.",
				);
			}
			if (credential.scopes && !areValidSCIMScopes(credential.scopes)) {
				throw new BetterAuthError(
					"SCIM credential scopes must be non-empty, unique, and supported.",
				);
			}
			if (
				credential.expiresAt !== undefined &&
				(!(credential.expiresAt instanceof Date) ||
					Number.isNaN(credential.expiresAt.getTime()))
			) {
				throw new BetterAuthError(
					"SCIM credential expiry must be a valid Date.",
				);
			}
			if (bearerTokens.has(credential.token)) {
				throw new BetterAuthError("SCIM bearer tokens must be unique.");
			}
			bearerTokens.add(credential.token);
		}
	}
}

/**
 * Adds an inbound SCIM 2.0 service provider to Better Auth.
 *
 * Every configured connection owns an isolated set of SCIM resources. The
 * plugin does not require the organization plugin and never represents a
 * provisioned identity as an authentication account.
 */
function createSCIMPlugin(options: SCIMOptions) {
	const patchLimits = resolveSCIMPatchOptions(options.patch);
	const authenticator = createSCIMConnectionAuthenticator(options);
	const connectionMiddleware = authenticator.middleware;
	const identity = createSCIMIdentityCoordinator(options);
	const projection = createSCIMProjectionCoordinator(options);
	const managedConnectionEndpoints = createSCIMManagedConnectionEndpoints(
		options.managedConnections
			? resolveManagedConnectionOptions(options.managedConnections)
			: undefined,
		projection,
		identity,
	);

	return {
		id: "scim",
		version: PACKAGE_VERSION,
		init(ctx) {
			if (supportsNativeSCIMTransactions(ctx.adapter)) return;
			ctx.logger.error(
				`${SCIM_NATIVE_TRANSACTION_MESSAGE} SCIM routes and SCIM connection changes will return 501.`,
			);
		},
		async onRequest(request, ctx) {
			if (!isSCIMRoutePath(resolveSCIMRelativeRequestPath(request.url, ctx))) {
				return;
			}
			if (!supportsNativeSCIMTransactions(ctx.adapter)) {
				return {
					response: createSCIMErrorResponse(
						"NOT_IMPLEMENTED",
						SCIM_NATIVE_TRANSACTION_MESSAGE,
					),
				};
			}
			if (request.method === "DELETE") {
				return {
					request: new Request(request.url, {
						method: "DELETE",
						headers: request.headers,
						signal: request.signal,
					}),
				};
			}
			return;
		},
		endpoints: {
			...managedConnectionEndpoints,
			decommissionSCIMConnection: createDecommissionSCIMConnectionEndpoint(
				projection,
				identity,
			),
			reconcileSCIMProjection: createReconcileSCIMProjectionEndpoint(
				options,
				projection,
			),
			createSCIMGroup: createSCIMGroup(connectionMiddleware, projection),
			deleteSCIMGroup: deleteSCIMGroup(connectionMiddleware, projection),
			getSCIMGroup: getSCIMGroup(connectionMiddleware),
			listSCIMGroups: listSCIMGroups(connectionMiddleware),
			searchSCIMGroups: searchSCIMGroups(connectionMiddleware),
			patchSCIMGroup: patchSCIMGroup(
				connectionMiddleware,
				projection,
				patchLimits,
			),
			replaceSCIMGroup: replaceSCIMGroup(connectionMiddleware, projection),
			createSCIMUser: createSCIMUser(
				connectionMiddleware,
				identity,
				projection,
			),
			deleteSCIMUser: deleteSCIMUser(
				connectionMiddleware,
				identity,
				projection,
			),
			getSCIMUser: getSCIMUser(connectionMiddleware),
			listSCIMUsers: listSCIMUsers(connectionMiddleware),
			searchSCIMUsers: searchSCIMUsers(connectionMiddleware),
			patchSCIMUser: patchSCIMUser(
				connectionMiddleware,
				identity,
				projection,
				patchLimits,
			),
			replaceSCIMUser: replaceSCIMUser(
				connectionMiddleware,
				identity,
				projection,
			),
			getSCIMServiceProviderConfig,
			getSCIMSchemas,
			getSCIMSchema,
			getSCIMResourceTypes,
			getSCIMResourceType,
		},
		async onResponse(response) {
			if (response.headers.get(SCIM_RESPONSE_MARKER) !== "1") return;
			const headers = new Headers(response.headers);
			headers.delete(SCIM_RESPONSE_MARKER);
			headers.set("content-type", SCIM_MEDIA_TYPE);
			return {
				response: new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers,
				}),
			};
		},
		hooks: {
			before: [
				{
					matcher: (context) => isSCIMRoutePath(context.path),
					handler: createAuthMiddleware(async (ctx) => {
						if (!supportsNativeSCIMTransactions(ctx.context.adapter)) {
							throw createSCIMError("NOT_IMPLEMENTED", {
								detail: SCIM_NATIVE_TRANSACTION_MESSAGE,
							});
						}
						const routePath = ctx.path;
						if (SCIM_PUBLIC_DISCOVERY_PATHS.has(routePath)) return;

						const method = resolveSCIMHookMethod(
							ctx as {
								method?: string;
								request?: Request;
								operationId?: unknown;
							},
						);
						await authenticator.authenticate({
							path: routePath,
							method,
							headers: ctx.headers,
							setHeader: ctx.setHeader,
							context: ctx.context,
						});

						if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
							return;
						}

						const isUserRoute =
							routePath === "/scim/v2/Users" ||
							routePath === "/scim/v2/Users/:userId";
						const isGroupRoute =
							routePath === "/scim/v2/Groups" ||
							routePath === "/scim/v2/Groups/:groupId";
						const isCollectionSearch =
							method === "POST" &&
							(routePath === "/scim/v2/Users/.search" ||
								routePath === "/scim/v2/Groups/.search");
						if (!isUserRoute && !isGroupRoute && !isCollectionSearch) return;

						const httpRequest = ctx.request;
						const readFromHttpRequest =
							httpRequest !== undefined && ctx.body === undefined;
						let rawBody: unknown = ctx.body;
						if (readFromHttpRequest) {
							const mediaType = httpRequest.headers
								.get("content-type")
								?.split(";", 1)[0]
								?.trim()
								.toLowerCase();
							if (
								mediaType !== "application/json" &&
								mediaType !== SCIM_MEDIA_TYPE
							) {
								throw createSCIMError("UNSUPPORTED_MEDIA_TYPE", {
									detail:
										"SCIM requests must use application/scim+json or application/json",
								});
							}
							const maxBytes =
								method === "PATCH"
									? patchLimits.maxDocumentBytes
									: Math.max(
											patchLimits.maxDocumentBytes,
											SCIM_MIN_RESOURCE_DOCUMENT_BYTES,
										);
							rawBody = await readBoundedSCIMRequestBody(httpRequest, maxBytes);
						} else if (method === "PATCH") {
							assertBoundedPatchJsonBytes(
								rawBody,
								patchLimits.maxDocumentBytes,
							);
						}

						let normalizedBody = rawBody;
						if (isCollectionSearch) {
							normalizedBody =
								canonicalizeSCIMSearchRequestAttributeNames(normalizedBody);
						} else if (method === "PATCH") {
							if (isGroupRoute) {
								const groupNormalization = normalizeMicrosoftEntraGroupSchema(
									normalizedBody,
									false,
								);
								if (!groupNormalization.ok) {
									throw createSCIMError("BAD_REQUEST", {
										detail: groupNormalization.detail,
										scimType: "invalidValue",
									});
								}
								normalizedBody = groupNormalization.body;
							}
							normalizedBody = isUserRoute
								? prepareSCIMUserPatchBody(normalizedBody, patchLimits, {
										canonicalize: readFromHttpRequest,
									})
								: prepareSCIMGroupPatchBody(normalizedBody, patchLimits, {
										canonicalize: readFromHttpRequest,
									});
							if (readFromHttpRequest && isUserRoute) {
								normalizedBody = normalizeSCIMUserEntraCompatibilityRequestBody(
									method,
									normalizedBody,
								);
							}
						} else if (readFromHttpRequest) {
							normalizedBody = stripSCIMResourceNullAttributes(
								canonicalizeSCIMResourceAttributeNames(
									isUserRoute ? "User" : "Group",
									normalizedBody,
								),
							);
							if (isGroupRoute) {
								const groupNormalization = normalizeMicrosoftEntraGroupSchema(
									normalizedBody,
									method === "POST" &&
										options.compatibility?.microsoftEntra
											?.acceptLegacyGroupSchema === true,
								);
								if (!groupNormalization.ok) {
									throw createSCIMError("BAD_REQUEST", {
										detail: groupNormalization.detail,
										scimType: "invalidValue",
									});
								}
								normalizedBody = groupNormalization.body;
							} else {
								normalizedBody = normalizeSCIMUserEntraCompatibilityRequestBody(
									method,
									normalizedBody,
								);
							}
						}

						if (readFromHttpRequest || normalizedBody !== rawBody) {
							return {
								context: {
									body: normalizedBody,
								},
							};
						}
					}),
				},
			],
			after: [
				{
					matcher: (context) => isSCIMRoutePath(context.path),
					handler: createAuthMiddleware(async (ctx) => {
						ctx.setHeader(SCIM_RESPONSE_MARKER, "1");
						const returned: unknown = ctx.context.returned;
						if (!isAPIErrorLike(returned) || isSCIMErrorBody(returned.body)) {
							return;
						}
						const body: unknown = returned.body;
						const detail =
							isRecord(body) && typeof body.message === "string"
								? body.message
								: returned.message;
						const validationError =
							returned.statusCode === 400 &&
							isRecord(body) &&
							body.code === "VALIDATION_ERROR";
						throw createSCIMError(returned.status, {
							detail,
							...(validationError ? { scimType: "invalidValue" as const } : {}),
						});
					}),
				},
			],
		},
		schema: {
			...(options.managedConnections ? managedSCIMSchema : {}),
			scimConnectionBinding: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					connectionKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					provisioningDomainId: {
						type: "string",
						required: true,
					},
					createdAt: {
						type: "date",
						required: true,
					},
					decommissionedAt: {
						type: "date",
						required: false,
					},
					decommissionStatus: {
						type: "string",
						required: true,
						defaultValue: "active",
					},
					decommissionCursorUserId: {
						type: "string",
						required: false,
						returned: false,
					},
					decommissionReconciledUserCount: {
						type: "number",
						required: true,
						defaultValue: 0,
					},
					decommissionBatchCount: {
						type: "number",
						required: true,
						defaultValue: 0,
					},
					decommissionRevision: {
						type: "number",
						required: true,
						defaultValue: 0,
						returned: false,
					},
					decommissionCompletedAt: {
						type: "date",
						required: false,
					},
					decommissionLeaseId: {
						type: "string",
						required: false,
						returned: false,
					},
					decommissionLeaseExpiresAt: {
						type: "date",
						required: false,
						returned: false,
					},
				},
			},
			scimIdentityTombstone: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					provisioningDomainId: {
						type: "string",
						required: true,
						index: true,
					},
					externalId: {
						type: "string",
						required: true,
					},
					externalIdKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					userId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "user",
							field: "id",
						},
					},
					profile: {
						type: "string",
						required: true,
					},
					deletedAt: {
						type: "date",
						required: true,
					},
				},
			},
			scimSubject: {
				fields: {
					userId: {
						type: "string",
						required: true,
						unique: true,
						references: {
							model: "user",
							field: "id",
						},
					},
					profileSourceId: {
						type: "string",
						required: false,
						index: true,
					},
					revision: {
						type: "number",
						required: true,
					},
					createdAt: {
						type: "date",
						required: true,
					},
					updatedAt: {
						type: "date",
						required: true,
					},
				},
			},
			scimUser: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					provisioningDomainId: {
						type: "string",
						required: true,
						index: true,
					},
					userId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "user",
							field: "id",
						},
					},
					connectionUserKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					userName: {
						type: "string",
						required: true,
					},
					userNameKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					primaryEmail: {
						type: "string",
						required: true,
					},
					workEmailValueIndex: {
						type: "string",
						required: true,
						returned: false,
					},
					emailValueIndex: {
						type: "string",
						required: true,
						returned: false,
					},
					displayName: {
						type: "string",
						required: true,
					},
					formattedName: {
						type: "string",
						required: true,
					},
					givenName: {
						type: "string",
						required: false,
					},
					familyName: {
						type: "string",
						required: false,
					},
					serializedEmails: {
						type: "string",
						required: true,
						returned: false,
					},
					serializedAttributes: {
						type: "string",
						required: false,
						returned: false,
					},
					externalId: {
						type: "string",
						required: false,
					},
					externalIdKey: {
						type: "string",
						required: false,
						unique: true,
						returned: false,
					},
					active: {
						type: "boolean",
						required: true,
					},
					orderKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					createdAt: {
						type: "date",
						required: true,
					},
					updatedAt: {
						type: "date",
						required: true,
					},
				},
			},
			scimProjectionGrant: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					provisioningDomainId: {
						type: "string",
						required: true,
						index: true,
					},
					scimUserId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "scimUser",
							field: "id",
						},
					},
					userId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "user",
							field: "id",
						},
					},
					sourceKind: {
						type: "string",
						required: true,
					},
					sourceId: {
						type: "string",
						required: true,
					},
					sourceValue: {
						type: "string",
						required: false,
					},
					role: {
						type: "string",
						required: true,
					},
					grantKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					createdAt: {
						type: "date",
						required: true,
					},
					updatedAt: {
						type: "date",
						required: true,
					},
				},
			},
			scimGroup: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					provisioningDomainId: {
						type: "string",
						required: true,
						index: true,
					},
					revision: {
						type: "number",
						required: true,
						defaultValue: 0,
						returned: false,
					},
					displayName: {
						type: "string",
						required: true,
					},
					displayNameKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					externalId: {
						type: "string",
						required: false,
					},
					externalIdKey: {
						type: "string",
						required: false,
						unique: true,
						returned: false,
					},
					orderKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					createdAt: {
						type: "date",
						required: true,
					},
					updatedAt: {
						type: "date",
						required: true,
					},
				},
			},
			scimGroupMember: {
				fields: {
					connectionId: {
						type: "string",
						required: true,
						index: true,
					},
					groupId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "scimGroup",
							field: "id",
						},
					},
					scimUserId: {
						type: "string",
						required: true,
						index: true,
						references: {
							model: "scimUser",
							field: "id",
						},
					},
					membershipKey: {
						type: "string",
						required: true,
						unique: true,
						returned: false,
					},
					createdAt: {
						type: "date",
						required: true,
					},
				},
			},
		},
		options,
	} satisfies BetterAuthPlugin;
}

/** The Better Auth plugin returned by {@link scim}. */
export type SCIMPlugin = ReturnType<typeof createSCIMPlugin>;

/** The server endpoints installed by the SCIM plugin. */
export type SCIMEndpoints = SCIMPlugin["endpoints"];

/**
 * Adds an inbound SCIM 2.0 service provider to Better Auth.
 *
 * Every configured connection owns an isolated set of SCIM resources. The
 * plugin does not require the organization plugin and never represents a
 * provisioned identity as an authentication account.
 */
export function scim(options: SCIMOptions): SCIMPlugin {
	validateConnections(options);
	resolveSCIMPatchOptions(options.patch);
	return createSCIMPlugin(options);
}

export type {
	SCIMAuthenticationOptions,
	SCIMAuthorizationSource,
	SCIMBearerCredentialOptions,
	SCIMBearerTokenVerification,
	SCIMBearerTokenVerificationContext,
	SCIMBearerTokenVerificationInput,
	SCIMCanonicalAddress,
	SCIMCanonicalEmail,
	SCIMCanonicalEntitlement,
	SCIMCanonicalManager,
	SCIMCanonicalName,
	SCIMCanonicalPhoneNumber,
	SCIMCanonicalRole,
	SCIMCanonicalUser,
	SCIMCompatibilityOptions,
	SCIMConnection,
	SCIMConnectionDecommissionStatus,
	SCIMConnectionOptions,
	SCIMDeclaredConnectionVerificationResult,
	SCIMEmail,
	SCIMEnterpriseUser,
	SCIMGroupAuthorizationSource,
	SCIMIdentity,
	SCIMIdentityResolution,
	SCIMIdentityResolutionContext,
	SCIMIdentityResolutionInput,
	SCIMIdentitySource,
	SCIMIdentityState,
	SCIMManagedBearerPrincipal,
	SCIMManagedConnectionOptions,
	SCIMMicrosoftEntraCompatibilityOptions,
	SCIMName,
	SCIMOAuthBearerPrincipal,
	SCIMOptions,
	SCIMPatchOptions,
	SCIMPrincipal,
	SCIMProjectedRoleGrant,
	SCIMProjectedUserState,
	SCIMProjection,
	SCIMResolvedConnectionVerificationResult,
	SCIMRoleExistenceInput,
	SCIMRoleMappingInput,
	SCIMRoleProjection,
	SCIMScope,
	SCIMStaticBearerPrincipal,
	SCIMTransactionContext,
} from "./configuration";
export type {
	SCIMActiveUserLink,
	SCIMActiveUserLinkContext,
	SCIMUserExternalIdReference,
} from "./identity";
export type {
	SCIMManagedConnection,
	SCIMManagedConnectionEvent,
	SCIMManagedConnectionEventType,
	SCIMManagedConnectionStatus,
	SCIMManagedCredential,
	SCIMManagedCredentialStatus,
} from "./managed-connections";
export { SCIM_MANAGED_CREATION_REQUEST_ID_CONFLICT } from "./managed-connections";
export { SCIM_REQUIRES_NATIVE_TRANSACTIONS } from "./transaction";
export { acquireActiveSCIMUserLink };
