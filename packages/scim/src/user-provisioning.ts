import { HIDE_METADATA } from "@better-auth/core/api";
import type {
	AuthContext,
	DBAdapter,
	DBTransactionAdapter,
	User,
	Where,
} from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import type {
	SCIMAttributeProjection,
	SCIMCollectionQueryInput,
	SCIMEqualityFilter,
	SCIMFilterCombinator,
	SCIMUserFilterAttribute,
} from "./collection-query";
import {
	parseSCIMAttributeProjection,
	parseSCIMCollectionQuery,
	scimAttributeProjectionQuerySchema,
	scimCollectionQuerySchema,
} from "./collection-query";
import type { SCIMConnection, SCIMIdentityResolution } from "./configuration";
import type { SCIMConnectionMiddleware } from "./connection-authentication";
import { fenceActiveSCIMConnection } from "./connection-state";
import {
	acquireSCIMGroupMutationLocks,
	markSCIMGroupsModified,
	runGroupMutationTransaction,
	throwConcurrentSCIMGroupMutation,
} from "./group-state";
import type { SCIMIdentityCoordinator } from "./identity";
import {
	concurrentIdentityMutation,
	runIdentityMutationTransaction,
} from "./identity";
import type { ResolvedSCIMPatchOptions } from "./patch-limits";
import { DEFAULT_SCIM_PATCH_OPTIONS } from "./patch-limits";
import type {
	SCIMGroup,
	SCIMGroupMember,
	SCIMSubject,
	SCIMUser,
} from "./persistence";
import { SCIM_UNBOUNDED_ROW_LIMIT } from "./persistence";
import type { SCIMProjectionCoordinator } from "./projection";
import { projectSCIMResourceAttributes } from "./resource-attribute-projection";
import {
	createSCIMOrderKey,
	createSCIMUserExternalIdKey,
	createScopedKey,
} from "./resource-key";
import {
	SCIM_ENTERPRISE_USER_SCHEMA_DESCRIPTOR,
	SCIM_RESOURCE_SCHEMA_REGISTRY,
} from "./resource-schema-registry";
import { runSCIMWriteWithUniquenessCheck } from "./resource-uniqueness";
import { createSCIMError, SCIMErrorOpenAPISchemas } from "./scim-error";
import {
	createSCIMOpenAPIContent,
	defineSCIMEndpointMetadata,
	getResourceURL,
	SCIM_REQUEST_MEDIA_TYPES,
} from "./scim-metadata";
import {
	readSCIMUserAttributes,
	serializeSCIMUserAttributes,
} from "./user-attributes";
import { serializeSCIMEmails } from "./user-email";
import {
	applySCIMUserPatch,
	patchSCIMUserBodySchema,
	scimUserPatchChangesState,
} from "./user-patch";
import type { CanonicalSCIMUserProfile } from "./user-profile";
import {
	createCanonicalSCIMUserProfile,
	createSCIMEmailValueIndex,
	createSCIMEmailValueToken,
} from "./user-profile";

const { inputSchema: APIUserSchema, openAPISchema: OpenAPIUserResourceSchema } =
	SCIM_RESOURCE_SCHEMA_REGISTRY.User;

function requireUserAttributeProjection(
	input: SCIMCollectionQueryInput,
): SCIMAttributeProjection {
	const projection = parseSCIMAttributeProjection("User", input);
	if (!projection.ok) {
		throw createSCIMError("BAD_REQUEST", {
			detail: projection.error.detail,
			scimType: projection.error.scimType,
		});
	}
	return projection.value;
}

function createUserNameKey(connectionId: string, userName: string): string {
	return createScopedKey(["scim-user-name", connectionId, userName]);
}

function createExternalIdKey(
	connectionId: string,
	externalId?: string,
): string | undefined {
	if (!externalId) return undefined;
	return createSCIMUserExternalIdKey(connectionId, externalId);
}

function createConnectionUserKey(connectionId: string, userId: string): string {
	return createScopedKey(["scim-user", connectionId, userId]);
}

function areMembershipGroupsLocked(
	memberships: readonly SCIMGroupMember[],
	lockedGroups: readonly SCIMGroup[],
): boolean {
	const membershipGroupIds = new Set(
		memberships.map((membership) => membership.groupId),
	);
	return (
		membershipGroupIds.size === lockedGroups.length &&
		lockedGroups.every((group) => membershipGroupIds.has(group.id))
	);
}

function createUserCollectionWhere(
	connectionId: string,
	filters: readonly SCIMEqualityFilter<SCIMUserFilterAttribute>[],
): Where[] {
	const where: Where[] = [{ field: "connectionId", value: connectionId }];
	for (const filter of filters) {
		switch (filter.attribute) {
			case "id":
				where.push({ field: "id", value: filter.value });
				break;
			case "userName":
				where.push({
					field: "userNameKey",
					value: createUserNameKey(connectionId, filter.value.toLowerCase()),
				});
				break;
			case "externalId":
				where.push({
					field: "externalIdKey",
					value: createExternalIdKey(connectionId, filter.value) ?? "",
				});
				break;
			case "emails.value":
				where.push({
					field: "emailValueIndex",
					value: `|${createSCIMEmailValueToken(filter.value)}|`,
					operator: "contains",
				});
				break;
			case "emails.work.value":
				where.push({
					field: "workEmailValueIndex",
					value: `|${createSCIMEmailValueToken(filter.value)}|`,
					operator: "contains",
				});
				break;
		}
	}

	return where;
}

async function queryFilteredSCIMUsers(
	adapter: Pick<DBAdapter, "count" | "findMany">,
	connectionId: string,
	filters: readonly SCIMEqualityFilter<SCIMUserFilterAttribute>[],
	combinator: SCIMFilterCombinator,
	pagination: { count: number; offset: number },
) {
	// Adapter where[] can AND a connection scope with an OR group on SQL
	// adapters, but that mix is not portable enough for collection counts.
	// Each equality stays connection-scoped; the page is the ordered union.
	if (combinator !== "or" || filters.length <= 1) {
		const where = createUserCollectionWhere(connectionId, filters);
		const totalResults = await adapter.count({
			model: "scimUser",
			where,
		});
		const scimUsers =
			pagination.count === 0
				? []
				: await adapter.findMany<SCIMUser>({
						model: "scimUser",
						where,
						limit: pagination.count,
						offset: pagination.offset,
						sortBy: { field: "orderKey", direction: "asc" },
					});
		return { totalResults, scimUsers };
	}

	const matches = new Map<string, SCIMUser>();
	for (const filter of filters) {
		const rows = await adapter.findMany<SCIMUser>({
			model: "scimUser",
			where: createUserCollectionWhere(connectionId, [filter]),
			limit: SCIM_UNBOUNDED_ROW_LIMIT,
		});
		for (const row of rows) matches.set(row.id, row);
	}
	const scimUsers = [...matches.values()].sort((left, right) =>
		left.orderKey.localeCompare(right.orderKey),
	);
	return {
		totalResults: scimUsers.length,
		scimUsers:
			pagination.count === 0
				? []
				: scimUsers.slice(
						pagination.offset,
						pagination.offset + pagination.count,
					),
	};
}

function createUserResource(baseURL: string, scimUser: SCIMUser) {
	const {
		[SCIM_ENTERPRISE_USER_SCHEMA_DESCRIPTOR.canonicalAttribute]: enterprise,
		...attributes
	} = readSCIMUserAttributes(scimUser);
	return {
		...attributes,
		id: scimUser.id,
		...(scimUser.externalId ? { externalId: scimUser.externalId } : {}),
		userName: scimUser.userName,
		displayName: scimUser.displayName,
		active: scimUser.active,
		...(enterprise
			? {
					[SCIM_ENTERPRISE_USER_SCHEMA_DESCRIPTOR.responseAttribute]:
						enterprise,
				}
			: {}),
		meta: {
			resourceType: "User",
			created: scimUser.createdAt,
			lastModified: scimUser.updatedAt,
			location: getResourceURL(
				`/scim/v2/Users/${encodeURIComponent(scimUser.id)}`,
				baseURL,
			),
		},
	};
}

async function findSCIMUser(
	adapter: Pick<DBAdapter, "findOne">,
	connection: SCIMConnection,
	scimUserId: string,
) {
	const scimUser = await adapter.findOne<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "id", value: scimUserId },
			{ field: "connectionId", value: connection.id },
		],
	});
	if (
		scimUser &&
		scimUser.provisioningDomainId !== connection.provisioningDomainId
	) {
		throw createSCIMError("CONFLICT", {
			detail:
				"The connection provisioningDomainId changed after resources were created",
		});
	}
	return scimUser;
}

async function findSCIMUserByExternalIdKey(
	adapter: Pick<DBAdapter, "findOne">,
	connection: SCIMConnection,
	externalIdKey: string,
) {
	const scimUser = await adapter.findOne<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "connectionId", value: connection.id },
			{ field: "externalIdKey", value: externalIdKey },
		],
	});
	if (
		scimUser &&
		scimUser.provisioningDomainId !== connection.provisioningDomainId
	) {
		throw createSCIMError("CONFLICT", {
			detail:
				"The connection provisioningDomainId changed after resources were created",
		});
	}
	return scimUser;
}

async function assertSCIMUserReplacementPreconditions(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connectionId: string;
		source: SCIMUser;
		email?: string;
		userNameKey?: string;
		externalIdKey?: string;
		subject?: SCIMSubject | null;
	},
): Promise<SCIMSubject | null> {
	if (input.userNameKey !== undefined || input.externalIdKey !== undefined) {
		await assertSCIMUserKeysAvailable(adapter, {
			connectionId: input.connectionId,
			userNameKey: input.userNameKey,
			externalIdKey: input.externalIdKey,
			excludeSCIMUserId: input.source.id,
		});
	}
	const subject =
		input.subject !== undefined
			? input.subject
			: await adapter.findOne<SCIMSubject>({
					model: "scimSubject",
					where: [{ field: "userId", value: input.source.userId }],
				});
	if (subject?.profileSourceId === input.source.id) {
		const user = await adapter.findOne<User>({
			model: "user",
			where: [{ field: "id", value: input.source.userId }],
		});
		if (!user) {
			throw createSCIMError("CONFLICT", {
				detail: "The linked Better Auth User no longer exists",
			});
		}
		if (input.email !== undefined) {
			await assertBetterAuthEmailAvailable(
				adapter,
				input.email,
				input.source.userId,
			);
		}
	}
	return subject;
}

async function assertSCIMUserPatchPreconditions(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connectionId: string;
		source: SCIMUser;
		patch: Pick<SCIMUser, "userName" | "primaryEmail"> & {
			externalId?: string;
		};
		subject?: SCIMSubject | null;
	},
): Promise<SCIMSubject | null> {
	const nextUserNameKey = createUserNameKey(
		input.connectionId,
		input.patch.userName.toLowerCase(),
	);
	const nextExternalIdKey = createExternalIdKey(
		input.connectionId,
		input.patch.externalId,
	);
	return assertSCIMUserReplacementPreconditions(adapter, {
		connectionId: input.connectionId,
		source: input.source,
		userNameKey:
			nextUserNameKey !== input.source.userNameKey
				? nextUserNameKey
				: undefined,
		externalIdKey:
			nextExternalIdKey !== (input.source.externalIdKey ?? undefined)
				? nextExternalIdKey
				: undefined,
		email:
			input.patch.primaryEmail !== input.source.primaryEmail
				? input.patch.primaryEmail
				: undefined,
		subject: input.subject,
	});
}

async function assertLinkedSCIMUserAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connectionId: string;
		resolution: Extract<SCIMIdentityResolution, { action: "link" }>;
		email: string;
	},
): Promise<{
	linkedUser: User;
	subject: SCIMSubject | null;
}> {
	const linkedUser = await adapter.findOne<User>({
		model: "user",
		where: [{ field: "id", value: input.resolution.userId }],
	});
	if (!linkedUser) {
		throw createSCIMError("CONFLICT", {
			detail: "The resolved Better Auth User does not exist",
		});
	}
	await assertConnectionUserAvailable(
		adapter,
		input.connectionId,
		linkedUser.id,
	);
	const subject = await adapter.findOne<SCIMSubject>({
		model: "scimSubject",
		where: [{ field: "userId", value: linkedUser.id }],
	});
	if (input.resolution.profile === "manage") {
		if (subject?.profileSourceId) {
			throw createSCIMError("CONFLICT", {
				detail: "Another SCIM source already manages this User profile",
				scimType: "uniqueness",
			});
		}
		await assertBetterAuthEmailAvailable(adapter, input.email, linkedUser.id);
	}
	return { linkedUser, subject };
}

async function assertResolvedSCIMUserAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connectionId: string;
		resolution: SCIMIdentityResolution;
		email: string;
	},
): Promise<void> {
	if (input.resolution.action === "create") {
		await assertBetterAuthEmailAvailable(adapter, input.email);
		return;
	}
	await assertLinkedSCIMUserAvailable(adapter, {
		connectionId: input.connectionId,
		resolution: input.resolution,
		email: input.email,
	});
}

/**
 * Replaces a retained SCIM User's writable state in place and reconciles the
 * linked Better Auth User. Returns `null` when the guarded source row no longer
 * matches.
 */
async function replaceSCIMUserSource(
	trx: DBTransactionAdapter,
	input: {
		auth: AuthContext;
		connection: SCIMConnection;
		identity: SCIMIdentityCoordinator;
		projection: SCIMProjectionCoordinator;
		source: SCIMUser;
		sourceGuard?: Where[];
		profile: CanonicalSCIMUserProfile;
		userNameKey: string;
		externalId: string | undefined;
		externalIdKey: string | undefined;
		active: boolean;
	},
): Promise<SCIMUser | null> {
	const { auth, connection, identity, projection, source, profile } = input;
	const subjectBeforeLock = await assertSCIMUserReplacementPreconditions(trx, {
		connectionId: connection.id,
		source,
		email: profile.primaryEmail,
		userNameKey: input.userNameKey,
		externalIdKey: input.externalIdKey,
	});
	const updatedAt = new Date();
	const subject = subjectBeforeLock
		? await identity.acquireSubjectRevision(trx, subjectBeforeLock, updatedAt)
		: await identity.acquireSubject(trx, source.userId, updatedAt);
	const lockedSource = await findSCIMUser(trx, connection, source.id);
	if (!lockedSource) return null;
	if (lockedSource.userId !== source.userId) {
		throw createSCIMError("CONFLICT", {
			detail: "The SCIM User identity changed concurrently",
		});
	}
	if (
		input.sourceGuard?.some(
			(clause) => Reflect.get(lockedSource, clause.field) !== clause.value,
		)
	) {
		return null;
	}
	await assertSCIMUserKeysAvailable(trx, {
		connectionId: connection.id,
		userNameKey: input.userNameKey,
		externalIdKey: input.externalIdKey,
		excludeSCIMUserId: lockedSource.id,
	});
	if (subject.profileSourceId === lockedSource.id) {
		await updateManagedBetterAuthUser(trx, auth.internalAdapter, {
			userId: lockedSource.userId,
			email: profile.primaryEmail,
			name: profile.displayName,
			updatedAt,
		});
	}

	const updatedSource = await trx.update<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "id", value: lockedSource.id },
			{ field: "connectionId", value: connection.id },
			...(input.sourceGuard ?? []),
		],
		update: {
			userName: profile.userName,
			userNameKey: input.userNameKey,
			primaryEmail: profile.primaryEmail,
			workEmailValueIndex: createSCIMEmailValueIndex(profile.emails, "work"),
			emailValueIndex: createSCIMEmailValueIndex(profile.emails),
			displayName: profile.displayName,
			formattedName: profile.formattedName,
			givenName: profile.name.givenName ?? null,
			familyName: profile.name.familyName ?? null,
			serializedEmails: serializeSCIMEmails(profile.emails),
			serializedAttributes: serializeSCIMUserAttributes(profile.attributes),
			externalId: input.externalId ?? null,
			externalIdKey: input.externalIdKey ?? null,
			active: input.active,
			updatedAt,
		},
	});
	if (!updatedSource) return null;

	await projection.reconcileUser({
		database: trx,
		auth,
		provisioningDomainId: connection.provisioningDomainId,
		scimUserId: updatedSource.id,
	});
	await identity.reconcileUser({ database: trx, auth, subject });
	await fenceActiveSCIMConnection(trx, connection.id);
	return updatedSource;
}

/**
 * Reprovisions the inactive SCIM User that owns a connection-scoped
 * `externalId`, keeping its resource ID and Better Auth User link. Like a
 * deleted-resource tombstone, the exact `externalId` identifies the directory
 * subject, so `identity.resolveUser` does not run. Returns `null` when no
 * inactive source owns the `externalId`.
 */
async function reprovisionInactiveSCIMUser(
	adapter: DBAdapter,
	input: Omit<Parameters<typeof replaceSCIMUserSource>[1], "source"> & {
		externalIdKey: string;
	},
): Promise<SCIMUser | null> {
	const { connection, externalIdKey } = input;
	const retainedSource = await findSCIMUserByExternalIdKey(
		adapter,
		connection,
		externalIdKey,
	);
	if (!retainedSource || retainedSource.active) return null;

	await assertSCIMUserReplacementPreconditions(adapter, {
		connectionId: connection.id,
		source: retainedSource,
		email: input.profile.primaryEmail,
		userNameKey: input.userNameKey,
		externalIdKey,
	});

	return runSCIMWriteWithUniquenessCheck(
		() =>
			runIdentityMutationTransaction(adapter, async (trx) => {
				const source = await findSCIMUserByExternalIdKey(
					trx,
					connection,
					externalIdKey,
				);
				if (!source) return null;
				if (source.active) {
					throw createSCIMError("CONFLICT", {
						detail: "SCIM User externalId already exists",
						scimType: "uniqueness",
					});
				}
				const reprovisionedSource = await replaceSCIMUserSource(trx, {
					...input,
					source,
					sourceGuard: [
						{ field: "externalIdKey", value: externalIdKey },
						{ field: "active", value: false },
					],
				});
				return reprovisionedSource ?? concurrentIdentityMutation();
			}),
		() =>
			assertSCIMUserUpdateAvailable(adapter, {
				connection,
				source: retainedSource,
				email: input.profile.primaryEmail,
				userNameKey: input.userNameKey,
				externalIdKey,
			}),
	);
}

/**
 * Rechecks a failed in-place update against committed state, so a
 * concurrent `userName`, `externalId`, or managed email claim surfaces as SCIM
 * uniqueness instead of a storage error.
 */
async function assertSCIMUserUpdateAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connection: SCIMConnection;
		source: SCIMUser;
		email: string;
		userNameKey: string;
		externalIdKey: string | undefined;
	},
): Promise<void> {
	await assertSCIMUserKeysAvailable(adapter, {
		connectionId: input.connection.id,
		userNameKey: input.userNameKey,
		externalIdKey: input.externalIdKey,
		excludeSCIMUserId: input.source.id,
	});
	const subject = await adapter.findOne<SCIMSubject>({
		model: "scimSubject",
		where: [{ field: "userId", value: input.source.userId }],
	});
	if (subject?.profileSourceId === input.source.id) {
		await assertBetterAuthEmailAvailable(
			adapter,
			input.email,
			input.source.userId,
		);
	}
}

async function requireSCIMSubject(
	adapter: Pick<DBAdapter, "findOne">,
	userId: string,
): Promise<SCIMSubject> {
	const subject = await adapter.findOne<SCIMSubject>({
		model: "scimSubject",
		where: [{ field: "userId", value: userId }],
	});
	if (!subject) {
		throw createSCIMError("INTERNAL_SERVER_ERROR", {
			detail: "The SCIM User subject is missing",
		});
	}
	return subject;
}

async function assertConnectionUserAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	connectionId: string,
	userId: string,
): Promise<void> {
	const existing = await adapter.findOne<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "connectionId", value: connectionId },
			{
				field: "connectionUserKey",
				value: createConnectionUserKey(connectionId, userId),
			},
		],
	});
	if (existing) {
		throw createSCIMError("CONFLICT", {
			detail:
				"This connection already provisions the resolved Better Auth User",
			scimType: "uniqueness",
		});
	}
}

async function assertUserConnectionDomainStable(
	adapter: Pick<DBAdapter, "findOne">,
	connection: SCIMConnection,
): Promise<void> {
	const mismatched = await adapter.findOne<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "connectionId", value: connection.id },
			{
				field: "provisioningDomainId",
				value: connection.provisioningDomainId,
				operator: "ne",
			},
		],
	});
	if (mismatched) {
		throw createSCIMError("CONFLICT", {
			detail:
				"The connection provisioningDomainId changed after resources were created",
		});
	}
}

async function assertSCIMUserKeysAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	input: {
		connectionId: string;
		userNameKey?: string;
		externalIdKey?: string;
		excludeSCIMUserId?: string;
	},
): Promise<void> {
	if (input.userNameKey !== undefined) {
		const existingUserName = await adapter.findOne<SCIMUser>({
			model: "scimUser",
			where: [
				{ field: "connectionId", value: input.connectionId },
				{ field: "userNameKey", value: input.userNameKey },
			],
		});
		if (existingUserName && existingUserName.id !== input.excludeSCIMUserId) {
			throw createSCIMError("CONFLICT", {
				detail: "SCIM User userName already exists",
				scimType: "uniqueness",
			});
		}
	}

	if (!input.externalIdKey) return;
	const existingExternalId = await adapter.findOne<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "connectionId", value: input.connectionId },
			{ field: "externalIdKey", value: input.externalIdKey },
		],
	});
	if (existingExternalId && existingExternalId.id !== input.excludeSCIMUserId) {
		throw createSCIMError("CONFLICT", {
			detail: "SCIM User externalId already exists",
			scimType: "uniqueness",
		});
	}
}

async function assertBetterAuthEmailAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	email: string,
	excludeUserId?: string,
): Promise<void> {
	const existingUser = await adapter.findOne<User>({
		model: "user",
		where: [{ field: "email", value: email }],
	});
	if (existingUser && existingUser.id !== excludeUserId) {
		throw createSCIMError("CONFLICT", {
			detail: "A Better Auth User already uses this email",
			scimType: "uniqueness",
		});
	}
}

async function updateManagedBetterAuthUser(
	adapter: Pick<DBAdapter, "findOne">,
	internalAdapter: AuthContext["internalAdapter"],
	input: {
		userId: string;
		email: string;
		name: string;
		updatedAt: Date;
	},
): Promise<User> {
	const user = await adapter.findOne<User>({
		model: "user",
		where: [{ field: "id", value: input.userId }],
	});
	if (!user) {
		throw createSCIMError("CONFLICT", {
			detail: "The linked Better Auth User no longer exists",
		});
	}
	await assertBetterAuthEmailAvailable(adapter, input.email, user.id);
	const updatedUser = await internalAdapter.updateUser(user.id, {
		email: input.email,
		name: input.name,
		...(user.email !== input.email ? { emailVerified: false } : {}),
		updatedAt: input.updatedAt,
	});
	if (!updatedUser) {
		throw createSCIMError("CONFLICT", {
			detail: "The linked Better Auth User no longer exists",
		});
	}
	return updatedUser;
}

export function createSCIMUser(
	authMiddleware: SCIMConnectionMiddleware,
	identity: SCIMIdentityCoordinator,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Users",
		{
			method: "POST",
			disableBody: true,
			body: APIUserSchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Create SCIM User",
					responses: {
						"201": {
							description:
								"SCIM User resource, created or reprovisioned from an inactive User with the same externalId",
							content: createSCIMOpenAPIContent(OpenAPIUserResourceSchema),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const adapter: DBAdapter = ctx.context.adapter;
			const connection = ctx.context.scimConnection;
			const attributeProjection = requireUserAttributeProjection(
				ctx.query ?? {},
			);
			const profile = createCanonicalSCIMUserProfile(ctx.body);
			const active = ctx.body.active !== false;
			const userNameKey = createUserNameKey(
				connection.id,
				profile.userName.toLowerCase(),
			);
			const externalIdKey = createExternalIdKey(
				connection.id,
				ctx.body.externalId,
			);
			await assertUserConnectionDomainStable(adapter, connection);

			const reprovisionedSCIMUser = externalIdKey
				? await reprovisionInactiveSCIMUser(adapter, {
						auth: ctx.context,
						connection,
						identity,
						projection,
						profile,
						userNameKey,
						externalId: ctx.body.externalId,
						externalIdKey,
						active,
					})
				: null;
			if (reprovisionedSCIMUser) {
				const completeResource = createUserResource(
					ctx.context.baseURL,
					reprovisionedSCIMUser,
				);
				ctx.setStatus(201);
				ctx.setHeader("location", completeResource.meta.location);
				ctx.setHeader("content-location", completeResource.meta.location);
				return ctx.json(
					projectSCIMResourceAttributes(completeResource, attributeProjection),
				);
			}

			await assertSCIMUserKeysAvailable(adapter, {
				connectionId: connection.id,
				userNameKey,
				externalIdKey,
			});
			const resolvedIdentity = await identity.resolveUser(
				{
					connectionId: connection.id,
					provisioningDomainId: connection.provisioningDomainId,
					resource: {
						...profile.attributes,
						...(ctx.body.externalId ? { externalId: ctx.body.externalId } : {}),
						userName: profile.userName,
						primaryEmail: profile.primaryEmail,
						displayName: profile.displayName,
						active,
					},
				},
				{ database: adapter },
			);
			const { resolution } = resolvedIdentity;
			await assertResolvedSCIMUserAvailable(adapter, {
				connectionId: connection.id,
				resolution,
				email: profile.primaryEmail,
			});

			const scimUser = await runSCIMWriteWithUniquenessCheck(
				() =>
					runIdentityMutationTransaction(
						adapter,
						async (trx) => {
							await assertSCIMUserKeysAvailable(trx, {
								connectionId: connection.id,
								userNameKey,
								externalIdKey,
							});

							const managesProfile =
								resolution.action === "create" ||
								resolution.profile === "manage";
							const now = new Date();
							let user: User;
							let subject: SCIMSubject;
							if (resolution.action === "create") {
								await assertBetterAuthEmailAvailable(trx, profile.primaryEmail);
								user = await ctx.context.internalAdapter.createUser(
									{ email: profile.primaryEmail, name: profile.displayName },
									{ method: "scim" },
								);
								await assertConnectionUserAvailable(
									trx,
									connection.id,
									user.id,
								);
								subject = await identity.acquireSubject(trx, user.id, now);
							} else {
								const { linkedUser, subject: subjectBeforeLock } =
									await assertLinkedSCIMUserAvailable(trx, {
										connectionId: connection.id,
										resolution,
										email: profile.primaryEmail,
									});
								subject = subjectBeforeLock
									? await identity.acquireSubjectRevision(
											trx,
											subjectBeforeLock,
											now,
										)
									: await identity.acquireSubject(trx, linkedUser.id, now);
								const lockedUser = await trx.findOne<User>({
									model: "user",
									where: [{ field: "id", value: linkedUser.id }],
								});
								if (!lockedUser) {
									throw createSCIMError("CONFLICT", {
										detail: "The resolved Better Auth User does not exist",
									});
								}
								user = lockedUser;
								await assertSCIMUserKeysAvailable(trx, {
									connectionId: connection.id,
									userNameKey,
									externalIdKey,
								});
								await assertConnectionUserAvailable(
									trx,
									connection.id,
									user.id,
								);
								if (managesProfile && subject.profileSourceId) {
									throw createSCIMError("CONFLICT", {
										detail:
											"Another SCIM source already manages this User profile",
										scimType: "uniqueness",
									});
								}
							}
							const createdSCIMUser = await trx.create<
								Omit<SCIMUser, "id">,
								SCIMUser
							>({
								model: "scimUser",
								data: {
									connectionId: connection.id,
									provisioningDomainId: connection.provisioningDomainId,
									userId: user.id,
									connectionUserKey: createConnectionUserKey(
										connection.id,
										user.id,
									),
									userName: profile.userName,
									userNameKey,
									primaryEmail: profile.primaryEmail,
									workEmailValueIndex: createSCIMEmailValueIndex(
										profile.emails,
										"work",
									),
									emailValueIndex: createSCIMEmailValueIndex(profile.emails),
									displayName: profile.displayName,
									formattedName: profile.formattedName,
									givenName: profile.name.givenName,
									familyName: profile.name.familyName,
									serializedEmails: serializeSCIMEmails(profile.emails),
									serializedAttributes: serializeSCIMUserAttributes(
										profile.attributes,
									),
									externalId: ctx.body.externalId,
									externalIdKey,
									active,
									orderKey: createSCIMOrderKey(now),
									createdAt: now,
									updatedAt: now,
								},
							});

							if (managesProfile) {
								subject = await identity.claimProfileSource(
									trx,
									subject,
									createdSCIMUser.id,
									now,
								);
								if (resolution.action === "link") {
									await updateManagedBetterAuthUser(
										trx,
										ctx.context.internalAdapter,
										{
											userId: user.id,
											email: profile.primaryEmail,
											name: profile.displayName,
											updatedAt: now,
										},
									);
								}
							}
							await identity.consumeTombstone(
								trx,
								resolvedIdentity.tombstoneId,
							);

							await projection.reconcileUser({
								database: trx,
								auth: ctx.context,
								provisioningDomainId: connection.provisioningDomainId,
								scimUserId: createdSCIMUser.id,
							});
							await identity.reconcileUser({
								database: trx,
								auth: ctx.context,
								subject,
							});
							await fenceActiveSCIMConnection(trx, connection.id);
							return createdSCIMUser;
						},
						resolution.action === "link"
							? { subjectCreationUserId: resolution.userId }
							: undefined,
					),
				async () => {
					await assertSCIMUserKeysAvailable(adapter, {
						connectionId: connection.id,
						userNameKey,
						externalIdKey,
					});
					await assertResolvedSCIMUserAvailable(adapter, {
						connectionId: connection.id,
						resolution,
						email: profile.primaryEmail,
					});
				},
			);

			const completeResource = createUserResource(
				ctx.context.baseURL,
				scimUser,
			);
			const resource = projectSCIMResourceAttributes(
				completeResource,
				attributeProjection,
			);
			ctx.setStatus(201);
			ctx.setHeader("location", completeResource.meta.location);
			ctx.setHeader("content-location", completeResource.meta.location);
			return ctx.json(resource);
		},
	);
}

export function getSCIMUser(authMiddleware: SCIMConnectionMiddleware) {
	return createAuthEndpoint(
		"/scim/v2/Users/:userId",
		{
			method: "GET",
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Get SCIM User",
					responses: {
						"200": {
							description: "SCIM User resource",
							content: createSCIMOpenAPIContent(OpenAPIUserResourceSchema),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const attributeProjection = requireUserAttributeProjection(
				ctx.query ?? {},
			);
			const adapter: DBAdapter = ctx.context.adapter;
			const scimUser = await findSCIMUser(
				adapter,
				ctx.context.scimConnection,
				ctx.params.userId,
			);
			if (!scimUser) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM User not found",
				});
			}

			return ctx.json(
				projectSCIMResourceAttributes(
					createUserResource(ctx.context.baseURL, scimUser),
					attributeProjection,
				),
			);
		},
	);
}

export function listSCIMUsers(authMiddleware: SCIMConnectionMiddleware) {
	return createAuthEndpoint(
		"/scim/v2/Users",
		{
			method: "GET",
			query: scimCollectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "List SCIM Users",
					responses: {
						"200": {
							description: "SCIM User list",
							content: createSCIMOpenAPIContent({
								type: "object",
								properties: {
									totalResults: { type: "number" },
									itemsPerPage: { type: "number" },
									startIndex: { type: "number" },
									Resources: {
										type: "array",
										items: OpenAPIUserResourceSchema,
									},
								},
							}),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const parsedQuery = parseSCIMCollectionQuery("User", ctx.query ?? {});
			if (!parsedQuery.ok) {
				throw createSCIMError("BAD_REQUEST", {
					detail: parsedQuery.error.detail,
					scimType: parsedQuery.error.scimType,
				});
			}
			const adapter: DBAdapter = ctx.context.adapter;
			await assertUserConnectionDomainStable(
				adapter,
				ctx.context.scimConnection,
			);
			const {
				filters,
				filterCombinator,
				pagination,
				projection: attributeProjection,
			} = parsedQuery.value;
			const { totalResults, scimUsers } = await queryFilteredSCIMUsers(
				adapter,
				ctx.context.scimConnection.id,
				filters,
				filterCombinator,
				pagination,
			);

			const resources = scimUsers.map((scimUser) =>
				projectSCIMResourceAttributes(
					createUserResource(ctx.context.baseURL, scimUser),
					attributeProjection,
				),
			);

			return ctx.json({
				schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
				totalResults,
				startIndex: pagination.startIndex,
				itemsPerPage: resources.length,
				Resources: resources,
			});
		},
	);
}

export function replaceSCIMUser(
	authMiddleware: SCIMConnectionMiddleware,
	identity: SCIMIdentityCoordinator,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Users/:userId",
		{
			method: "PUT",
			disableBody: true,
			body: APIUserSchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Replace SCIM User",
					responses: {
						"200": {
							description: "SCIM User resource",
							content: createSCIMOpenAPIContent(OpenAPIUserResourceSchema),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const adapter: DBAdapter = ctx.context.adapter;
			const connection = ctx.context.scimConnection;
			const attributeProjection = requireUserAttributeProjection(
				ctx.query ?? {},
			);
			const scimUser = await findSCIMUser(
				adapter,
				connection,
				ctx.params.userId,
			);
			if (!scimUser) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM User not found",
				});
			}

			const profile = createCanonicalSCIMUserProfile(ctx.body);
			const userNameKey = createUserNameKey(
				connection.id,
				profile.userName.toLowerCase(),
			);
			const externalIdKey = createExternalIdKey(
				connection.id,
				ctx.body.externalId,
			);
			await assertSCIMUserReplacementPreconditions(adapter, {
				connectionId: connection.id,
				source: scimUser,
				email: profile.primaryEmail,
				userNameKey,
				externalIdKey,
			});

			const active = ctx.body.active !== false;
			const updatedSCIMUser = await runSCIMWriteWithUniquenessCheck(
				() =>
					runIdentityMutationTransaction(adapter, async (trx) => {
						const currentSource = await findSCIMUser(
							trx,
							connection,
							scimUser.id,
						);
						if (!currentSource) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM User not found",
							});
						}
						const updatedSource = await replaceSCIMUserSource(trx, {
							auth: ctx.context,
							connection,
							identity,
							projection,
							source: currentSource,
							profile,
							userNameKey,
							externalId: ctx.body.externalId,
							externalIdKey,
							active,
						});
						if (!updatedSource) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM User not found",
							});
						}
						return updatedSource;
					}),
				() =>
					assertSCIMUserUpdateAvailable(adapter, {
						connection,
						source: scimUser,
						email: profile.primaryEmail,
						userNameKey,
						externalIdKey,
					}),
			);

			const completeResource = createUserResource(
				ctx.context.baseURL,
				updatedSCIMUser,
			);
			ctx.setHeader("location", completeResource.meta.location);
			return ctx.json(
				projectSCIMResourceAttributes(completeResource, attributeProjection),
			);
		},
	);
}

function scimUserMatchesSnapshot(left: SCIMUser, right: SCIMUser): boolean {
	return (
		left.userId === right.userId &&
		left.userName === right.userName &&
		left.primaryEmail === right.primaryEmail &&
		left.displayName === right.displayName &&
		left.formattedName === right.formattedName &&
		left.givenName === right.givenName &&
		left.familyName === right.familyName &&
		left.serializedEmails === right.serializedEmails &&
		left.serializedAttributes === right.serializedAttributes &&
		left.externalId === right.externalId &&
		left.active === right.active &&
		left.updatedAt.getTime() === right.updatedAt.getTime()
	);
}

export function patchSCIMUser(
	authMiddleware: SCIMConnectionMiddleware,
	identity: SCIMIdentityCoordinator,
	projection: SCIMProjectionCoordinator,
	patchLimits: ResolvedSCIMPatchOptions = DEFAULT_SCIM_PATCH_OPTIONS,
) {
	return createAuthEndpoint(
		"/scim/v2/Users/:userId",
		{
			method: "PATCH",
			disableBody: true,
			body: patchSCIMUserBodySchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Patch SCIM User",
					responses: {
						"200": {
							description: "Updated SCIM User resource",
							content: createSCIMOpenAPIContent(OpenAPIUserResourceSchema),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const adapter: DBAdapter = ctx.context.adapter;
			const query = ctx.query ?? {};
			const attributeProjection = requireUserAttributeProjection(query);
			const connection = ctx.context.scimConnection;
			const scimUser = await findSCIMUser(
				adapter,
				connection,
				ctx.params.userId,
			);
			if (!scimUser) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM User not found",
				});
			}

			// Validate and compute the PATCH delta before opening a transaction or locking the subject.
			const initialAttributes = readSCIMUserAttributes(scimUser);
			const initialPatch = applySCIMUserPatch(
				scimUser,
				ctx.body.Operations,
				patchLimits,
				initialAttributes,
			);
			const initialChangesState = scimUserPatchChangesState(
				scimUser,
				initialPatch,
				initialAttributes,
			);
			if (initialChangesState) {
				await assertSCIMUserPatchPreconditions(adapter, {
					connectionId: connection.id,
					source: scimUser,
					patch: initialPatch,
				});
			}

			let attemptedUpdate:
				| Parameters<typeof assertSCIMUserUpdateAvailable>[1]
				| undefined;
			const updatedSCIMUser = await runSCIMWriteWithUniquenessCheck(
				() =>
					runIdentityMutationTransaction(adapter, async (trx) => {
						attemptedUpdate = undefined;
						const sourceBeforeLock = await findSCIMUser(
							trx,
							connection,
							scimUser.id,
						);
						if (!sourceBeforeLock) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM User not found",
							});
						}
						const sameAsInitial = scimUserMatchesSnapshot(
							scimUser,
							sourceBeforeLock,
						);
						let preLockPatch = initialPatch;
						let preLockChangesState = initialChangesState;
						if (!sameAsInitial) {
							const preLockAttributes =
								readSCIMUserAttributes(sourceBeforeLock);
							preLockPatch = applySCIMUserPatch(
								sourceBeforeLock,
								ctx.body.Operations,
								patchLimits,
								preLockAttributes,
							);
							preLockChangesState = scimUserPatchChangesState(
								sourceBeforeLock,
								preLockPatch,
								preLockAttributes,
							);
						}
						if (!preLockChangesState) {
							await fenceActiveSCIMConnection(trx, connection.id);
							return sourceBeforeLock;
						}
						const subjectBeforeLock = await requireSCIMSubject(
							trx,
							sourceBeforeLock.userId,
						);
						await assertSCIMUserPatchPreconditions(trx, {
							connectionId: connection.id,
							source: sourceBeforeLock,
							patch: preLockPatch,
							subject: subjectBeforeLock,
						});
						const updatedAt = new Date();
						const subject = await identity.acquireSubjectRevision(
							trx,
							subjectBeforeLock,
							updatedAt,
						);
						const currentSource = await findSCIMUser(
							trx,
							connection,
							sourceBeforeLock.id,
						);
						if (!currentSource) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM User not found",
							});
						}
						if (currentSource.userId !== sourceBeforeLock.userId) {
							throw createSCIMError("CONFLICT", {
								detail: "The SCIM User identity changed concurrently",
							});
						}
						let patch = preLockPatch;
						if (!scimUserMatchesSnapshot(sourceBeforeLock, currentSource)) {
							const currentAttributes = readSCIMUserAttributes(currentSource);
							patch = applySCIMUserPatch(
								currentSource,
								ctx.body.Operations,
								patchLimits,
								currentAttributes,
							);
							if (
								!scimUserPatchChangesState(
									currentSource,
									patch,
									currentAttributes,
								)
							) {
								await fenceActiveSCIMConnection(trx, connection.id);
								return currentSource;
							}
						}
						const userNameKey = createUserNameKey(
							connection.id,
							patch.userName.toLowerCase(),
						);
						const externalIdKey = createExternalIdKey(
							connection.id,
							patch.externalId,
						);
						attemptedUpdate = {
							connection,
							source: currentSource,
							email: patch.primaryEmail,
							userNameKey,
							externalIdKey,
						};
						await assertSCIMUserKeysAvailable(trx, {
							connectionId: connection.id,
							userNameKey,
							externalIdKey,
							excludeSCIMUserId: currentSource.id,
						});
						if (subject.profileSourceId === currentSource.id) {
							await updateManagedBetterAuthUser(
								trx,
								ctx.context.internalAdapter,
								{
									userId: currentSource.userId,
									email: patch.primaryEmail,
									name: patch.displayName,
									updatedAt,
								},
							);
						}
						const updatedSCIMUser = await trx.update<SCIMUser>({
							model: "scimUser",
							where: [
								{ field: "id", value: currentSource.id },
								{ field: "connectionId", value: connection.id },
							],
							update: {
								userName: patch.userName,
								userNameKey,
								primaryEmail: patch.primaryEmail,
								workEmailValueIndex: createSCIMEmailValueIndex(
									patch.emails,
									"work",
								),
								emailValueIndex: createSCIMEmailValueIndex(patch.emails),
								displayName: patch.displayName,
								formattedName: patch.formattedName,
								givenName: patch.givenName ?? null,
								familyName: patch.familyName ?? null,
								serializedEmails: serializeSCIMEmails(patch.emails),
								serializedAttributes: serializeSCIMUserAttributes(
									patch.attributes,
								),
								externalId: patch.externalId ?? null,
								externalIdKey: externalIdKey ?? null,
								active: patch.active,
								updatedAt,
							},
						});
						if (!updatedSCIMUser) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM User not found",
							});
						}
						await projection.reconcileUser({
							database: trx,
							auth: ctx.context,
							provisioningDomainId: connection.provisioningDomainId,
							scimUserId: updatedSCIMUser.id,
						});
						await identity.reconcileUser({
							database: trx,
							auth: ctx.context,
							subject,
						});
						await fenceActiveSCIMConnection(trx, connection.id);
						return updatedSCIMUser;
					}),
				async () => {
					if (!attemptedUpdate) return;
					await assertSCIMUserUpdateAvailable(adapter, attemptedUpdate);
				},
			);

			const completeResource = createUserResource(
				ctx.context.baseURL,
				updatedSCIMUser,
			);
			ctx.setHeader("location", completeResource.meta.location);
			return ctx.json(
				projectSCIMResourceAttributes(completeResource, attributeProjection),
			);
		},
	);
}

export function deleteSCIMUser(
	authMiddleware: SCIMConnectionMiddleware,
	identity: SCIMIdentityCoordinator,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Users/:userId",
		{
			method: "DELETE",
			disableBody: true,
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Delete SCIM User",
					responses: {
						"204": {
							description: "SCIM User deleted",
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const adapter: DBAdapter = ctx.context.adapter;
			const scimUser = await findSCIMUser(
				adapter,
				ctx.context.scimConnection,
				ctx.params.userId,
			);
			if (!scimUser) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM User not found",
				});
			}

			await runGroupMutationTransaction(adapter, async (trx) => {
				const sourceBeforeLocks = await findSCIMUser(
					trx,
					ctx.context.scimConnection,
					scimUser.id,
				);
				if (!sourceBeforeLocks) {
					throw createSCIMError("NOT_FOUND", {
						detail: "SCIM User not found",
					});
				}
				const subjectBeforeLocks = await requireSCIMSubject(
					trx,
					sourceBeforeLocks.userId,
				);
				const memberships = await trx.findMany<SCIMGroupMember>({
					model: "scimGroupMember",
					where: [
						{
							field: "connectionId",
							value: ctx.context.scimConnection.id,
						},
						{ field: "scimUserId", value: sourceBeforeLocks.id },
					],
					limit: SCIM_UNBOUNDED_ROW_LIMIT,
				});
				const lockedGroups = await acquireSCIMGroupMutationLocks(
					trx,
					ctx.context.scimConnection,
					memberships.map((membership) => membership.groupId),
				);
				const now = new Date();
				let subject = await identity.acquireSubjectRevision(
					trx,
					subjectBeforeLocks,
					now,
				);
				const currentSource = await findSCIMUser(
					trx,
					ctx.context.scimConnection,
					sourceBeforeLocks.id,
				);
				if (!currentSource) {
					throw createSCIMError("NOT_FOUND", {
						detail: "SCIM User not found",
					});
				}
				if (currentSource.userId !== sourceBeforeLocks.userId) {
					throw createSCIMError("CONFLICT", {
						detail: "The SCIM User identity changed concurrently",
					});
				}
				const lockedMemberships = await trx.findMany<SCIMGroupMember>({
					model: "scimGroupMember",
					where: [
						{
							field: "connectionId",
							value: ctx.context.scimConnection.id,
						},
						{ field: "scimUserId", value: currentSource.id },
					],
					limit: SCIM_UNBOUNDED_ROW_LIMIT,
				});
				if (!areMembershipGroupsLocked(lockedMemberships, lockedGroups)) {
					throwConcurrentSCIMGroupMutation();
				}
				await identity.preserveDeletedSource(trx, {
					source: currentSource,
					subject,
					deletedAt: now,
				});
				await trx.deleteMany({
					model: "scimGroupMember",
					where: [
						{
							field: "connectionId",
							value: ctx.context.scimConnection.id,
						},
						{ field: "scimUserId", value: currentSource.id },
					],
				});
				await markSCIMGroupsModified(
					trx,
					ctx.context.scimConnection.id,
					lockedGroups,
					now,
				);
				await trx.deleteMany({
					model: "scimProjectionGrant",
					where: [{ field: "scimUserId", value: currentSource.id }],
				});
				await trx.delete<SCIMUser>({
					model: "scimUser",
					where: [
						{ field: "id", value: currentSource.id },
						{
							field: "connectionId",
							value: ctx.context.scimConnection.id,
						},
					],
				});
				subject = await identity.clearProfileSource(
					trx,
					subject,
					currentSource.id,
					now,
				);
				await projection.reconcileUser({
					database: trx,
					auth: ctx.context,
					provisioningDomainId: currentSource.provisioningDomainId,
					scimUserId: currentSource.id,
					userId: currentSource.userId,
				});
				await identity.reconcileUser({
					database: trx,
					auth: ctx.context,
					subject,
				});
				await fenceActiveSCIMConnection(trx, ctx.context.scimConnection.id);
			});

			ctx.setStatus(204);
			return;
		},
	);
}
