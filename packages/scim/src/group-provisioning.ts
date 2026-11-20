import { HIDE_METADATA } from "@better-auth/core/api";
import type { DBAdapter, Where } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import * as z from "zod";
import {
	canonicalizeSCIMAttributeNamesWithTable,
	canonicalizeSCIMResourceAttributeNames,
} from "./attribute-names";
import type {
	SCIMAttributeProjection,
	SCIMCollectionQueryInput,
	SCIMEqualityFilter,
	SCIMFilterCombinator,
	SCIMGroupFilterAttribute,
} from "./collection-query";
import {
	parseSCIMAttributeProjection,
	parseSCIMCollectionQuery,
	scimAttributeProjectionQuerySchema,
	scimCollectionQuerySchema,
} from "./collection-query";
import type { SCIMConnection } from "./configuration";
import type { SCIMConnectionMiddleware } from "./connection-authentication";
import { fenceActiveSCIMConnection } from "./connection-state";
import { SCIM_MAX_GROUP_MEMBERS } from "./group-schemas";
import {
	acquireSCIMGroupMutationLock,
	findSCIMGroup,
	runGroupMutationTransaction,
} from "./group-state";
import type { SCIMPatchValueTarget } from "./null-attributes";
import { expandSCIMPatchNullValues } from "./null-attributes";
import type { ResolvedSCIMPatchOptions } from "./patch-limits";
import {
	createSCIMPatchBudget,
	DEFAULT_SCIM_PATCH_OPTIONS,
} from "./patch-limits";
import { GROUP_MEMBER_NAME_TABLE, parseSCIMGroupPatchPath } from "./patch-path";
import type { SCIMGroup, SCIMGroupMember, SCIMUser } from "./persistence";
import { chunkSCIMIds, SCIM_UNBOUNDED_ROW_LIMIT } from "./persistence";
import type { SCIMProjectionCoordinator } from "./projection";
import { projectSCIMResourceAttributes } from "./resource-attribute-projection";
import { createSCIMOrderKey, createScopedKey } from "./resource-key";
import { SCIM_RESOURCE_SCHEMA_REGISTRY } from "./resource-schema-registry";
import { runSCIMWriteWithUniquenessCheck } from "./resource-uniqueness";
import { createSCIMError, SCIMErrorOpenAPISchemas } from "./scim-error";
import {
	createSCIMOpenAPIContent,
	defineSCIMEndpointMetadata,
	getResourceURL,
	SCIM_REQUEST_MEDIA_TYPES,
} from "./scim-metadata";

const {
	inputSchema: APIGroupSchema,
	openAPISchema: OpenAPIGroupResourceSchema,
	schemaId: SCIM_GROUP_SCHEMA,
} = SCIM_RESOURCE_SCHEMA_REGISTRY.Group;
const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
function requireGroupAttributeProjection(
	input: SCIMCollectionQueryInput,
): SCIMAttributeProjection {
	const projection = parseSCIMAttributeProjection("Group", input);
	if (!projection.ok) {
		throw createSCIMError("BAD_REQUEST", {
			detail: projection.error.detail,
			scimType: projection.error.scimType,
		});
	}
	return projection.value;
}

const patchSCIMGroupBodySchema = z.object({
	schemas: z
		.array(z.literal(SCIM_PATCH_SCHEMA))
		.length(1, "schemas must contain only the PatchOp schema"),
	// An empty array is a valid no-op PATCH (Microsoft Entra sends one).
	Operations: z.array(
		z.object({
			op: z
				.string()
				.toLowerCase()
				.default("replace")
				.pipe(z.enum(["replace", "add", "remove"])),
			path: z.string().optional(),
			value: z.unknown().optional(),
		}),
	),
});

function createGroupExternalIdKey(
	connectionId: string,
	externalId?: string,
): string | undefined {
	if (!externalId) return undefined;
	return createScopedKey(["scim-group-external-id", connectionId, externalId]);
}

function createGroupDisplayNameKey(
	connectionId: string,
	displayName: string,
): string {
	return createScopedKey([
		"scim-group-display-name",
		connectionId,
		displayName.toLowerCase(),
	]);
}

function createGroupMembershipKey(
	connectionId: string,
	groupId: string,
	scimUserId: string,
): string {
	return createScopedKey([
		"scim-group-member",
		connectionId,
		groupId,
		scimUserId,
	]);
}

function createGroupCollectionWhere(
	connectionId: string,
	filters: readonly SCIMEqualityFilter<SCIMGroupFilterAttribute>[],
): Where[] {
	const where: Where[] = [{ field: "connectionId", value: connectionId }];
	for (const filter of filters) {
		switch (filter.attribute) {
			case "id":
				where.push({ field: "id", value: filter.value });
				break;
			case "displayName":
				where.push({
					field: "displayNameKey",
					value: createGroupDisplayNameKey(connectionId, filter.value),
				});
				break;
			case "externalId":
				where.push({
					field: "externalIdKey",
					value: createGroupExternalIdKey(connectionId, filter.value) ?? "",
				});
				break;
		}
	}

	return where;
}

async function queryFilteredSCIMGroups(
	adapter: Pick<DBAdapter, "count" | "findMany">,
	connectionId: string,
	filters: readonly SCIMEqualityFilter<SCIMGroupFilterAttribute>[],
	combinator: SCIMFilterCombinator,
	pagination: { count: number; offset: number },
) {
	// Evaluate `or` as the ordered union of connection-scoped equalities so
	// totalResults and pagination stay exact without a mixed adapter OR.
	if (combinator !== "or" || filters.length <= 1) {
		const where = createGroupCollectionWhere(connectionId, filters);
		const totalResults = await adapter.count({
			model: "scimGroup",
			where,
		});
		const groups =
			pagination.count === 0
				? []
				: await adapter.findMany<SCIMGroup>({
						model: "scimGroup",
						where,
						limit: pagination.count,
						offset: pagination.offset,
						sortBy: { field: "orderKey", direction: "asc" },
					});
		return { totalResults, groups };
	}

	const matches = new Map<string, SCIMGroup>();
	for (const filter of filters) {
		const rows = await adapter.findMany<SCIMGroup>({
			model: "scimGroup",
			where: createGroupCollectionWhere(connectionId, [filter]),
			limit: SCIM_UNBOUNDED_ROW_LIMIT,
		});
		for (const row of rows) matches.set(row.id, row);
	}
	const groups = [...matches.values()].sort((left, right) =>
		left.orderKey.localeCompare(right.orderKey),
	);
	return {
		totalResults: groups.length,
		groups:
			pagination.count === 0
				? []
				: groups.slice(pagination.offset, pagination.offset + pagination.count),
	};
}

async function assertGroupConnectionDomainStable(
	adapter: Pick<DBAdapter, "findOne">,
	connection: SCIMConnection,
): Promise<void> {
	const mismatched = await adapter.findOne<SCIMGroup>({
		model: "scimGroup",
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

async function assertExternalIdAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	connectionId: string,
	externalIdKey?: string,
	excludeGroupId?: string,
): Promise<void> {
	if (!externalIdKey) return;
	const existingGroup = await adapter.findOne<SCIMGroup>({
		model: "scimGroup",
		where: [
			{ field: "connectionId", value: connectionId },
			{ field: "externalIdKey", value: externalIdKey },
		],
	});
	if (existingGroup && existingGroup.id !== excludeGroupId) {
		throw createSCIMError("CONFLICT", {
			detail: "SCIM Group externalId already exists",
			scimType: "uniqueness",
		});
	}
}

async function assertDisplayNameAvailable(
	adapter: Pick<DBAdapter, "findOne">,
	connectionId: string,
	displayNameKey: string,
	excludeGroupId?: string,
): Promise<void> {
	const existingGroup = await adapter.findOne<SCIMGroup>({
		model: "scimGroup",
		where: [
			{ field: "connectionId", value: connectionId },
			{ field: "displayNameKey", value: displayNameKey },
		],
	});
	if (existingGroup && existingGroup.id !== excludeGroupId) {
		throw createSCIMError("CONFLICT", {
			detail: "SCIM Group displayName already exists",
			scimType: "uniqueness",
		});
	}
}

function normalizeGroupMemberIds(
	members: Array<{
		value?: string;
		type?: string;
	}>,
): string[] {
	const memberIds = new Set<string>();
	for (const member of members) {
		if (
			!member.value?.trim() ||
			(member.type !== undefined && member.type.toLowerCase() !== "user")
		) {
			throw createSCIMError("BAD_REQUEST", {
				detail: "Group members must reference a SCIM User",
				scimType: "invalidValue",
			});
		}
		memberIds.add(member.value);
	}
	return [...memberIds];
}

function assertGroupMemberCount(memberCount: number): void {
	if (memberCount <= SCIM_MAX_GROUP_MEMBERS) return;
	throw createSCIMError("BAD_REQUEST", {
		detail: `Groups cannot contain more than ${SCIM_MAX_GROUP_MEMBERS} direct members`,
		scimType: "invalidValue",
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPatchMemberIds(value: unknown): string[] {
	if (!Array.isArray(value)) {
		throw createSCIMError("BAD_REQUEST", {
			detail: "members must be an array",
			scimType: "invalidValue",
		});
	}
	assertGroupMemberCount(value.length);
	const members = value.map((member) => {
		if (!isRecord(member)) {
			throw createSCIMError("BAD_REQUEST", {
				detail: "Group members must reference a SCIM User",
				scimType: "invalidValue",
			});
		}
		return {
			value: typeof member.value === "string" ? member.value : undefined,
			type: typeof member.type === "string" ? member.type : undefined,
		};
	});
	return normalizeGroupMemberIds(members);
}

/**
 * Enforce Group PATCH aggregate bounds (operation count, path length, target
 * count, value depth) and optionally canonicalize attribute names in a single
 * linear pass before Zod schema validation.
 */
export function prepareSCIMGroupPatchBody(
	body: unknown,
	limits: ResolvedSCIMPatchOptions,
	options: { canonicalize: boolean },
): unknown {
	if (!isRecord(body) || !Array.isArray(body.Operations)) return body;
	const budget = createSCIMPatchBudget(limits);
	budget.checkOperationsCount(body.Operations.length);

	let changed = false;
	const normalizedOperations: unknown[] = [];

	for (const operation of body.Operations) {
		if (!isRecord(operation)) {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}
		if (operation.path !== undefined && typeof operation.path !== "string") {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}

		const rawPath = operation.path;
		if (rawPath !== undefined) {
			budget.checkPathLength(rawPath);
		}
		const trimmedPath = rawPath?.trim();

		if (trimmedPath) {
			const parsed = parseSCIMGroupPatchPath(trimmedPath, limits.maxPathLength);
			budget.chargeTargets(
				Array.isArray(operation.value)
					? Math.max(1, operation.value.length)
					: 1,
			);
			if (operation.value !== undefined) {
				budget.inspectValue(operation.value);
			}
			const nextValue =
				options.canonicalize && parsed.ok && parsed.target.kind === "members"
					? canonicalizeSCIMAttributeNamesWithTable(
							operation.value,
							GROUP_MEMBER_NAME_TABLE,
						)
					: operation.value;
			if (nextValue !== operation.value) {
				changed = true;
				normalizedOperations.push({ ...operation, value: nextValue });
			} else {
				normalizedOperations.push(operation);
			}
			continue;
		}

		if (operation.value !== undefined) {
			budget.inspectValue(operation.value);
		}
		if (!isRecord(operation.value)) {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}

		const entries = Object.entries(operation.value);
		if (entries.length === 0) {
			budget.chargeTargets(1);
		} else {
			for (const [key, entryValue] of entries) {
				budget.checkPathLength(key);
				budget.chargeTargets(
					Array.isArray(entryValue) ? Math.max(1, entryValue.length) : 1,
				);
			}
		}

		const nextValue = options.canonicalize
			? canonicalizeSCIMResourceAttributeNames("Group", operation.value)
			: operation.value;
		if (nextValue !== operation.value) {
			changed = true;
			normalizedOperations.push({ ...operation, value: nextValue });
		} else {
			normalizedOperations.push(operation);
		}
	}

	return changed ? { ...body, Operations: normalizedOperations } : body;
}

function resolveSCIMGroupPatchValueTarget(
	path: string,
	maxPathLength: number,
): SCIMPatchValueTarget {
	const parsed = parseSCIMGroupPatchPath(path, maxPathLength);
	if (!parsed.ok) return { kind: "value" };
	if (parsed.target.kind === "members") return { kind: "entries" };
	// A pathless Group PATCH ignores `schemas` and `meta`, so their null values are ignored too.
	if (parsed.target.kind === "readOnly") {
		const lower = parsed.target.rawPath.trim().toLowerCase();
		if (lower === "schemas" || lower === "meta") {
			return { kind: "readOnly" };
		}
	}
	return { kind: "value" };
}

interface CompiledSCIMGroupPatch {
	readonly displayName: string;
	readonly externalId: string | undefined;
	readonly membershipReset: boolean;
	readonly desiredMembershipByUserId: ReadonlyMap<string, boolean>;
	readonly addedMemberIdsToValidate: readonly string[];
}

function readPatchString(value: unknown, attribute: string): string {
	const scalar = Array.isArray(value) && value.length === 1 ? value[0] : value;
	if (typeof scalar !== "string" || !scalar.trim()) {
		throw createSCIMError("BAD_REQUEST", {
			detail: `${attribute} must be a non-empty string`,
			scimType: "invalidValue",
		});
	}
	return scalar.trim();
}

/**
 * Reduce all Group PATCH operations into a single algebraic plan in one linear
 * pass before opening a transaction or acquiring locks.
 */
function compileSCIMGroupPatch(
	group: SCIMGroup,
	rawOperations: z.infer<typeof patchSCIMGroupBodySchema>["Operations"],
	limits: ResolvedSCIMPatchOptions,
): CompiledSCIMGroupPatch {
	const budget = createSCIMPatchBudget(limits);
	budget.checkOperationsCount(rawOperations.length);

	const operations = expandSCIMPatchNullValues(rawOperations, (path) =>
		resolveSCIMGroupPatchValueTarget(path, limits.maxPathLength),
	);

	let displayName = group.displayName;
	let externalId = group.externalId ?? undefined;
	let membershipReset = false;
	const desiredMembershipByUserId = new Map<string, boolean>();
	const addedMemberIdsToValidate = new Set<string>();

	function applyMemberAddition(memberIds: readonly string[]): void {
		budget.chargeTargets(Math.max(1, memberIds.length));
		for (const memberId of memberIds) {
			desiredMembershipByUserId.set(memberId, true);
			addedMemberIdsToValidate.add(memberId);
		}
	}

	function applyMemberReplacement(memberIds: readonly string[]): void {
		budget.chargeTargets(Math.max(1, memberIds.length));
		membershipReset = true;
		desiredMembershipByUserId.clear();
		for (const memberId of memberIds) {
			desiredMembershipByUserId.set(memberId, true);
			addedMemberIdsToValidate.add(memberId);
		}
	}

	function applyMemberRemoval(memberIds: readonly string[]): void {
		budget.chargeTargets(Math.max(1, memberIds.length));
		if (membershipReset) {
			for (const memberId of memberIds) {
				desiredMembershipByUserId.delete(memberId);
			}
			return;
		}
		for (const memberId of memberIds) {
			desiredMembershipByUserId.set(memberId, false);
		}
	}

	function applyParsedAttribute(
		op: "add" | "remove" | "replace",
		rawPath: string,
		value: unknown,
	): void {
		budget.checkPathLength(rawPath);
		const parsed = parseSCIMGroupPatchPath(rawPath, limits.maxPathLength);
		if (!parsed.ok) {
			throw createSCIMError("BAD_REQUEST", {
				detail: parsed.detail,
				scimType: "invalidPath",
			});
		}

		switch (parsed.target.kind) {
			case "readOnly":
				throw createSCIMError("BAD_REQUEST", {
					detail: `${rawPath} is read-only`,
					scimType: "mutability",
				});
			case "displayName":
				budget.chargeTargets(1);
				if (op === "remove") {
					throw createSCIMError("BAD_REQUEST", {
						detail: "displayName is required and cannot be removed",
						scimType: "mutability",
					});
				}
				displayName = readPatchString(value, "displayName");
				return;
			case "externalId":
				budget.chargeTargets(1);
				externalId =
					op === "remove" ? undefined : readPatchString(value, "externalId");
				return;
			case "members":
				if (op === "add") {
					applyMemberAddition(readPatchMemberIds(value));
					return;
				}
				if (op === "replace") {
					applyMemberReplacement(readPatchMemberIds(value));
					return;
				}
				if (value === undefined) {
					budget.chargeTargets(1);
					membershipReset = true;
					desiredMembershipByUserId.clear();
					return;
				}
				applyMemberRemoval(readPatchMemberIds(value));
				return;
			case "memberByValue":
				if (op !== "remove") {
					throw createSCIMError("BAD_REQUEST", {
						detail: "Unsupported Group PATCH path",
						scimType: "invalidPath",
					});
				}
				applyMemberRemoval([parsed.target.memberId]);
				return;
		}
	}

	for (const operation of operations) {
		const path = operation.path?.trim();
		if (path) {
			applyParsedAttribute(operation.op, path, operation.value);
			continue;
		}
		if (operation.op === "remove") {
			throw createSCIMError("BAD_REQUEST", {
				detail: "A pathless remove operation has no target",
				scimType: "noTarget",
			});
		}
		if (!isRecord(operation.value)) {
			throw createSCIMError("BAD_REQUEST", {
				detail: "A pathless Group PATCH value must be an object",
				scimType: "invalidValue",
			});
		}
		for (const [attribute, value] of Object.entries(operation.value)) {
			budget.checkPathLength(attribute);
			const normalizedAttribute = attribute.toLowerCase();
			if (normalizedAttribute === "id") {
				budget.chargeTargets(1);
				if (value !== group.id) {
					throw createSCIMError("BAD_REQUEST", {
						detail: "A Group PATCH cannot change id",
						scimType: "mutability",
					});
				}
				continue;
			}
			if (normalizedAttribute === "schemas" || normalizedAttribute === "meta") {
				budget.chargeTargets(1);
				continue;
			}
			applyParsedAttribute(operation.op, attribute, value);
		}
	}

	if (membershipReset) {
		assertGroupMemberCount(desiredMembershipByUserId.size);
	}

	return {
		displayName,
		externalId,
		membershipReset,
		desiredMembershipByUserId,
		addedMemberIdsToValidate: [...addedMemberIdsToValidate],
	};
}

async function assertConnectionOwnsUsers(
	adapter: Pick<DBAdapter, "findMany">,
	connectionId: string,
	scimUserIds: string[],
): Promise<void> {
	if (scimUserIds.length === 0) return;
	const scimUserById = await findSCIMUsersByIds<Pick<SCIMUser, "id">>(
		adapter,
		connectionId,
		scimUserIds,
		["id"],
	);
	if (scimUserById.size !== scimUserIds.length) {
		throw createSCIMError("BAD_REQUEST", {
			detail: "One or more Group members are invalid",
			scimType: "invalidValue",
		});
	}
}

async function findPersistedGroupMemberships(
	adapter: Pick<DBAdapter, "findMany">,
	connectionId: string,
	groupId: string,
): Promise<SCIMGroupMember[]> {
	return adapter.findMany<SCIMGroupMember>({
		model: "scimGroupMember",
		where: [
			{ field: "connectionId", value: connectionId },
			{ field: "groupId", value: groupId },
		],
		limit: SCIM_UNBOUNDED_ROW_LIMIT,
	});
}

async function findTargetedGroupMemberships(
	adapter: Pick<DBAdapter, "findMany">,
	connectionId: string,
	groupId: string,
	targetedUserIds: readonly string[],
): Promise<SCIMGroupMember[]> {
	const existingMemberships: SCIMGroupMember[] = [];
	for (const chunk of chunkSCIMIds(targetedUserIds)) {
		existingMemberships.push(
			...(await adapter.findMany<SCIMGroupMember>({
				model: "scimGroupMember",
				where: [
					{ field: "connectionId", value: connectionId },
					{ field: "groupId", value: groupId },
					{ field: "scimUserId", value: chunk, operator: "in" },
				],
				limit: chunk.length,
			})),
		);
	}
	return existingMemberships;
}

interface ComputedGroupMembershipDelta {
	readonly addedSCIMUserIds: readonly string[];
	readonly removedMemberships: readonly SCIMGroupMember[];
	readonly retainedSCIMUserIds?: readonly string[];
}

async function computeIncrementalGroupMembershipDelta(
	adapter: Pick<DBAdapter, "count" | "findMany">,
	input: {
		connectionId: string;
		groupId: string;
		desiredMembershipByUserId: ReadonlyMap<string, boolean>;
	},
): Promise<ComputedGroupMembershipDelta> {
	const targetedUserIds = [...input.desiredMembershipByUserId.keys()];
	if (targetedUserIds.length === 0) {
		return { addedSCIMUserIds: [], removedMemberships: [] };
	}
	const existingMemberships = await findTargetedGroupMemberships(
		adapter,
		input.connectionId,
		input.groupId,
		targetedUserIds,
	);
	const existingByUserId = new Set(
		existingMemberships.map((membership) => membership.scimUserId),
	);
	const removedMemberships = existingMemberships.filter(
		(membership) =>
			input.desiredMembershipByUserId.get(membership.scimUserId) === false,
	);
	const addedSCIMUserIds: string[] = [];
	for (const [scimUserId, desired] of input.desiredMembershipByUserId) {
		if (desired && !existingByUserId.has(scimUserId)) {
			addedSCIMUserIds.push(scimUserId);
		}
	}
	if (addedSCIMUserIds.length > 0) {
		const existingMemberCount = await adapter.count({
			model: "scimGroupMember",
			where: [
				{ field: "connectionId", value: input.connectionId },
				{ field: "groupId", value: input.groupId },
			],
		});
		assertGroupMemberCount(
			existingMemberCount + addedSCIMUserIds.length - removedMemberships.length,
		);
	}
	return { addedSCIMUserIds, removedMemberships };
}

function computeReplaceGroupMembershipDelta(
	existingMemberships: readonly SCIMGroupMember[],
	desiredSCIMUserIds: readonly string[],
): ComputedGroupMembershipDelta {
	assertGroupMemberCount(desiredSCIMUserIds.length);
	const existingMemberIds = new Set(
		existingMemberships.map((membership) => membership.scimUserId),
	);
	const requestedMemberIds = new Set(desiredSCIMUserIds);
	const removedMemberships = existingMemberships.filter(
		(membership) => !requestedMemberIds.has(membership.scimUserId),
	);
	const addedSCIMUserIds: string[] = [];
	const retainedSCIMUserIds: string[] = [];
	for (const scimUserId of desiredSCIMUserIds) {
		if (existingMemberIds.has(scimUserId)) {
			retainedSCIMUserIds.push(scimUserId);
		} else {
			addedSCIMUserIds.push(scimUserId);
		}
	}
	return { addedSCIMUserIds, removedMemberships, retainedSCIMUserIds };
}

async function deleteGroupMemberships(
	adapter: Pick<DBAdapter, "deleteMany">,
	connectionId: string,
	groupId: string,
	memberships: readonly SCIMGroupMember[],
) {
	const scimUserIds = memberships.map((membership) => membership.scimUserId);
	for (const chunk of chunkSCIMIds(scimUserIds)) {
		await adapter.deleteMany({
			model: "scimGroupMember",
			where: [
				{ field: "connectionId", value: connectionId },
				{ field: "groupId", value: groupId },
				{
					field: "scimUserId",
					value: chunk,
					operator: "in",
				},
			],
		});
	}
}

async function applyGroupMembershipDelta(
	adapter: Pick<DBAdapter, "create" | "deleteMany">,
	input: {
		connectionId: string;
		groupId: string;
		delta: ComputedGroupMembershipDelta;
		createdAt: Date;
	},
) {
	await deleteGroupMemberships(
		adapter,
		input.connectionId,
		input.groupId,
		input.delta.removedMemberships,
	);

	const addedMemberships: SCIMGroupMember[] = [];
	for (const scimUserId of input.delta.addedSCIMUserIds) {
		const membership = await adapter.create<
			Omit<SCIMGroupMember, "id">,
			SCIMGroupMember
		>({
			model: "scimGroupMember",
			data: {
				connectionId: input.connectionId,
				groupId: input.groupId,
				scimUserId,
				membershipKey: createGroupMembershipKey(
					input.connectionId,
					input.groupId,
					scimUserId,
				),
				createdAt: input.createdAt,
			},
		});
		addedMemberships.push(membership);
	}

	return {
		addedMemberships,
		removedMemberships: input.delta.removedMemberships,
	};
}

function createGroupResourceBase(baseURL: string, group: SCIMGroup) {
	return {
		schemas: [SCIM_GROUP_SCHEMA],
		id: group.id,
		...(group.externalId ? { externalId: group.externalId } : {}),
		displayName: group.displayName,
		meta: {
			resourceType: "Group",
			created: group.createdAt,
			lastModified: group.updatedAt,
			location: getResourceURL(
				`/scim/v2/Groups/${encodeURIComponent(group.id)}`,
				baseURL,
			),
		},
	};
}

type SCIMGroupMemberUser = Pick<SCIMUser, "id" | "displayName">;

function createGroupResourceFromMemberships(
	baseURL: string,
	group: SCIMGroup,
	memberships: readonly SCIMGroupMember[],
	scimUserById: ReadonlyMap<string, SCIMGroupMemberUser>,
) {
	if (memberships.length > SCIM_MAX_GROUP_MEMBERS) {
		throw createSCIMError("INTERNAL_SERVER_ERROR", {
			detail: "Persisted SCIM Group membership exceeds the server limit",
		});
	}
	const members = memberships.flatMap((membership) => {
		const scimUser = scimUserById.get(membership.scimUserId);
		return scimUser
			? [
					{
						value: scimUser.id,
						$ref: getResourceURL(
							`/scim/v2/Users/${encodeURIComponent(scimUser.id)}`,
							baseURL,
						),
						display: scimUser.displayName,
						type: "User" as const,
					},
				]
			: [];
	});

	return {
		...createGroupResourceBase(baseURL, group),
		members,
	};
}

async function findSCIMUsersForMemberships(
	adapter: Pick<DBAdapter, "findMany">,
	connectionId: string,
	memberships: readonly SCIMGroupMember[],
): Promise<Map<string, SCIMGroupMemberUser>> {
	return findSCIMUsersByIds<SCIMGroupMemberUser>(
		adapter,
		connectionId,
		[...new Set(memberships.map((membership) => membership.scimUserId))],
		["id", "displayName"],
	);
}

async function findSCIMUsersByIds<
	Row extends Pick<SCIMUser, "id"> = SCIMGroupMemberUser,
>(
	adapter: Pick<DBAdapter, "findMany">,
	connectionId: string,
	scimUserIds: readonly string[],
	select: (keyof Row & string)[],
): Promise<Map<string, Row>> {
	const scimUsers: Row[] = [];
	for (const chunk of chunkSCIMIds(scimUserIds)) {
		scimUsers.push(
			...(await adapter.findMany<Row>({
				model: "scimUser",
				where: [
					{ field: "connectionId", value: connectionId },
					{ field: "id", value: chunk, operator: "in" },
				],
				select,
				limit: chunk.length,
			})),
		);
	}
	return new Map(scimUsers.map((scimUser) => [scimUser.id, scimUser]));
}

async function createGroupResource(
	adapter: Pick<DBAdapter, "findMany">,
	baseURL: string,
	group: SCIMGroup,
) {
	const memberships = await adapter.findMany<SCIMGroupMember>({
		model: "scimGroupMember",
		where: [
			{ field: "connectionId", value: group.connectionId },
			{ field: "groupId", value: group.id },
		],
		limit: SCIM_MAX_GROUP_MEMBERS + 1,
		sortBy: { field: "createdAt", direction: "asc" },
	});
	if (memberships.length > SCIM_MAX_GROUP_MEMBERS) {
		throw createSCIMError("INTERNAL_SERVER_ERROR", {
			detail: "Persisted SCIM Group membership exceeds the server limit",
		});
	}
	const scimUserById = await findSCIMUsersForMemberships(
		adapter,
		group.connectionId,
		memberships,
	);
	return createGroupResourceFromMemberships(
		baseURL,
		group,
		memberships,
		scimUserById,
	);
}

function projectionRequestsGroupMembers(
	projection: SCIMAttributeProjection,
): boolean {
	if (projection.mode === "default") return true;
	if (projection.mode === "exclude") {
		return !projection.excludedAttributes.has("members");
	}
	return [...projection.attributes].some(
		(attribute) => attribute === "members" || attribute.startsWith("members."),
	);
}

async function createProjectedGroupResource(
	adapter: Pick<DBAdapter, "findMany">,
	baseURL: string,
	group: SCIMGroup,
	projection: SCIMAttributeProjection,
) {
	const resource = projectionRequestsGroupMembers(projection)
		? await createGroupResource(adapter, baseURL, group)
		: { ...createGroupResourceBase(baseURL, group), members: [] };
	return projectSCIMResourceAttributes(resource, projection);
}

async function createProjectedGroupResources(
	adapter: Pick<DBAdapter, "findMany">,
	baseURL: string,
	groups: readonly SCIMGroup[],
	projection: SCIMAttributeProjection,
) {
	if (!projectionRequestsGroupMembers(projection)) {
		return groups.map((group) =>
			projectSCIMResourceAttributes(
				{ ...createGroupResourceBase(baseURL, group), members: [] },
				projection,
			),
		);
	}
	const [firstGroup] = groups;
	if (!firstGroup) return [];

	const maximumMembershipRows = groups.length * SCIM_MAX_GROUP_MEMBERS;
	const memberships = await adapter.findMany<SCIMGroupMember>({
		model: "scimGroupMember",
		where: [
			{ field: "connectionId", value: firstGroup.connectionId },
			{
				field: "groupId",
				value: groups.map((group) => group.id),
				operator: "in",
			},
		],
		limit: maximumMembershipRows + 1,
		sortBy: { field: "createdAt", direction: "asc" },
	});
	if (memberships.length > maximumMembershipRows) {
		throw createSCIMError("INTERNAL_SERVER_ERROR", {
			detail: "Persisted SCIM Group membership exceeds the server limit",
		});
	}
	const membershipsByGroupId = new Map<string, SCIMGroupMember[]>();
	for (const membership of memberships) {
		const groupMemberships = membershipsByGroupId.get(membership.groupId) ?? [];
		groupMemberships.push(membership);
		membershipsByGroupId.set(membership.groupId, groupMemberships);
	}
	for (const groupMemberships of membershipsByGroupId.values()) {
		if (groupMemberships.length > SCIM_MAX_GROUP_MEMBERS) {
			throw createSCIMError("INTERNAL_SERVER_ERROR", {
				detail: "Persisted SCIM Group membership exceeds the server limit",
			});
		}
	}
	const scimUserById = await findSCIMUsersForMemberships(
		adapter,
		firstGroup.connectionId,
		memberships,
	);

	return groups.map((group) =>
		projectSCIMResourceAttributes(
			createGroupResourceFromMemberships(
				baseURL,
				group,
				membershipsByGroupId.get(group.id) ?? [],
				scimUserById,
			),
			projection,
		),
	);
}

export function createSCIMGroup(
	authMiddleware: SCIMConnectionMiddleware,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Groups",
		{
			method: "POST",
			disableBody: true,
			body: APIGroupSchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Create SCIM Group",
					responses: {
						"201": {
							description: "SCIM Group resource",
							content: createSCIMOpenAPIContent(OpenAPIGroupResourceSchema),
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
			const attributeProjection = requireGroupAttributeProjection(
				ctx.query ?? {},
			);
			await assertGroupConnectionDomainStable(adapter, connection);
			const displayName = ctx.body.displayName.trim();
			if (!displayName) {
				throw createSCIMError("BAD_REQUEST", {
					detail: "displayName cannot be empty",
					scimType: "invalidValue",
				});
			}
			const scimUserIds = normalizeGroupMemberIds(ctx.body.members ?? []);
			assertGroupMemberCount(scimUserIds.length);
			const externalIdKey = createGroupExternalIdKey(
				connection.id,
				ctx.body.externalId,
			);
			const displayNameKey = createGroupDisplayNameKey(
				connection.id,
				displayName,
			);
			await assertDisplayNameAvailable(adapter, connection.id, displayNameKey);
			await assertExternalIdAvailable(adapter, connection.id, externalIdKey);
			await assertConnectionOwnsUsers(adapter, connection.id, scimUserIds);
			const group = await runSCIMWriteWithUniquenessCheck(
				() =>
					runGroupMutationTransaction(adapter, async (trx) => {
						await assertDisplayNameAvailable(
							trx,
							connection.id,
							displayNameKey,
						);
						await assertExternalIdAvailable(trx, connection.id, externalIdKey);
						await assertConnectionOwnsUsers(trx, connection.id, scimUserIds);
						const now = new Date();
						const createdGroup = await trx.create<
							Omit<SCIMGroup, "id">,
							SCIMGroup
						>({
							model: "scimGroup",
							data: {
								connectionId: connection.id,
								provisioningDomainId: connection.provisioningDomainId,
								revision: 0,
								displayName,
								displayNameKey,
								externalId: ctx.body.externalId,
								externalIdKey,
								orderKey: createSCIMOrderKey(now),
								createdAt: now,
								updatedAt: now,
							},
						});
						await projection.acquireUserLocks({
							database: trx,
							provisioningDomainId: connection.provisioningDomainId,
							connectionId: connection.id,
							scimUserIds,
						});
						// Re-verify ownership under subject locks against concurrent User deletion.
						await assertConnectionOwnsUsers(trx, connection.id, scimUserIds);
						await applyGroupMembershipDelta(trx, {
							connectionId: connection.id,
							groupId: createdGroup.id,
							delta: {
								addedSCIMUserIds: scimUserIds,
								removedMemberships: [],
							},
							createdAt: now,
						});
						await projection.reconcileUsers({
							database: trx,
							auth: ctx.context,
							provisioningDomainId: connection.provisioningDomainId,
							scimUserIds,
							subjectLocksAcquired: true,
						});
						await fenceActiveSCIMConnection(trx, connection.id);
						return createdGroup;
					}),
				async () => {
					await assertDisplayNameAvailable(
						adapter,
						connection.id,
						displayNameKey,
					);
					await assertExternalIdAvailable(
						adapter,
						connection.id,
						externalIdKey,
					);
				},
			);

			const completeResource = createGroupResourceBase(
				ctx.context.baseURL,
				group,
			);
			const resource = await createProjectedGroupResource(
				adapter,
				ctx.context.baseURL,
				group,
				attributeProjection,
			);
			ctx.setStatus(201);
			ctx.setHeader("location", completeResource.meta.location);
			ctx.setHeader("content-location", completeResource.meta.location);
			return ctx.json(resource);
		},
	);
}

export function getSCIMGroup(authMiddleware: SCIMConnectionMiddleware) {
	return createAuthEndpoint(
		"/scim/v2/Groups/:groupId",
		{
			method: "GET",
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Get SCIM Group",
					responses: {
						"200": {
							description: "SCIM Group resource",
							content: createSCIMOpenAPIContent(OpenAPIGroupResourceSchema),
						},
						...SCIMErrorOpenAPISchemas,
					},
				},
			}),
			use: [authMiddleware],
		},
		async (ctx) => {
			const attributeProjection = requireGroupAttributeProjection(
				ctx.query ?? {},
			);
			const adapter: DBAdapter = ctx.context.adapter;
			const group = await findSCIMGroup(
				adapter,
				ctx.context.scimConnection,
				ctx.params.groupId,
			);
			if (!group) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM Group not found",
				});
			}

			const resource = await createProjectedGroupResource(
				adapter,
				ctx.context.baseURL,
				group,
				attributeProjection,
			);

			return ctx.json(resource);
		},
	);
}

export function listSCIMGroups(authMiddleware: SCIMConnectionMiddleware) {
	return createAuthEndpoint(
		"/scim/v2/Groups",
		{
			method: "GET",
			query: scimCollectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "List SCIM Groups",
					responses: {
						"200": {
							description: "SCIM Group list",
							content: createSCIMOpenAPIContent({
								type: "object",
								properties: {
									totalResults: { type: "number" },
									itemsPerPage: { type: "number" },
									startIndex: { type: "number" },
									Resources: {
										type: "array",
										items: OpenAPIGroupResourceSchema,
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
			const parsedQuery = parseSCIMCollectionQuery("Group", ctx.query ?? {});
			if (!parsedQuery.ok) {
				throw createSCIMError("BAD_REQUEST", {
					detail: parsedQuery.error.detail,
					scimType: parsedQuery.error.scimType,
				});
			}
			const adapter: DBAdapter = ctx.context.adapter;
			await assertGroupConnectionDomainStable(
				adapter,
				ctx.context.scimConnection,
			);
			const {
				filters,
				filterCombinator,
				pagination,
				projection: attributeProjection,
			} = parsedQuery.value;
			const { totalResults, groups } = await queryFilteredSCIMGroups(
				adapter,
				ctx.context.scimConnection.id,
				filters,
				filterCombinator,
				pagination,
			);
			const resources = await createProjectedGroupResources(
				adapter,
				ctx.context.baseURL,
				groups,
				attributeProjection,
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

export function replaceSCIMGroup(
	authMiddleware: SCIMConnectionMiddleware,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Groups/:groupId",
		{
			method: "PUT",
			disableBody: true,
			body: APIGroupSchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Replace SCIM Group",
					responses: {
						"200": {
							description: "SCIM Group resource",
							content: createSCIMOpenAPIContent(OpenAPIGroupResourceSchema),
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
			const attributeProjection = requireGroupAttributeProjection(
				ctx.query ?? {},
			);
			const group = await findSCIMGroup(
				adapter,
				connection,
				ctx.params.groupId,
			);
			if (!group) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM Group not found",
				});
			}

			const displayName = ctx.body.displayName.trim();
			if (!displayName) {
				throw createSCIMError("BAD_REQUEST", {
					detail: "displayName cannot be empty",
					scimType: "invalidValue",
				});
			}
			const scimUserIds = normalizeGroupMemberIds(ctx.body.members ?? []);
			assertGroupMemberCount(scimUserIds.length);
			const externalIdKey = createGroupExternalIdKey(
				connection.id,
				ctx.body.externalId,
			);
			const displayNameKey = createGroupDisplayNameKey(
				connection.id,
				displayName,
			);
			await assertDisplayNameAvailable(
				adapter,
				connection.id,
				displayNameKey,
				group.id,
			);
			await assertExternalIdAvailable(
				adapter,
				connection.id,
				externalIdKey,
				group.id,
			);
			await assertConnectionOwnsUsers(adapter, connection.id, scimUserIds);
			const updatedGroup = await runSCIMWriteWithUniquenessCheck(
				() =>
					runGroupMutationTransaction(adapter, async (trx) => {
						const currentGroup = await acquireSCIMGroupMutationLock(
							trx,
							connection,
							group.id,
						);
						const updatedAt = new Date();
						await assertDisplayNameAvailable(
							trx,
							connection.id,
							displayNameKey,
							currentGroup.id,
						);
						await assertExternalIdAvailable(
							trx,
							connection.id,
							externalIdKey,
							currentGroup.id,
						);
						await assertConnectionOwnsUsers(trx, connection.id, scimUserIds);
						const currentMemberships = await findPersistedGroupMemberships(
							trx,
							connection.id,
							currentGroup.id,
						);
						const delta = computeReplaceGroupMembershipDelta(
							currentMemberships,
							scimUserIds,
						);
						const metadataChanged =
							displayName !== currentGroup.displayName ||
							(ctx.body.externalId ?? undefined) !==
								(currentGroup.externalId ?? undefined);
						const affectedSCIMUserIds = new Set([
							...(metadataChanged ? scimUserIds : []),
							...delta.addedSCIMUserIds,
							...delta.removedMemberships.map(
								(membership) => membership.scimUserId,
							),
						]);
						await projection.acquireUserLocks({
							database: trx,
							provisioningDomainId: connection.provisioningDomainId,
							connectionId: connection.id,
							scimUserIds: [...affectedSCIMUserIds],
						});
						await assertConnectionOwnsUsers(trx, connection.id, [
							...delta.addedSCIMUserIds,
						]);
						await applyGroupMembershipDelta(trx, {
							connectionId: connection.id,
							groupId: currentGroup.id,
							delta,
							createdAt: updatedAt,
						});

						const updated = await trx.update<SCIMGroup>({
							model: "scimGroup",
							where: [
								{ field: "id", value: currentGroup.id },
								{ field: "connectionId", value: connection.id },
							],
							update: {
								displayName,
								displayNameKey,
								externalId: ctx.body.externalId ?? null,
								externalIdKey: externalIdKey ?? null,
								updatedAt,
							},
						});
						if (!updated) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM Group not found",
							});
						}
						await projection.reconcileUsers({
							database: trx,
							auth: ctx.context,
							provisioningDomainId: connection.provisioningDomainId,
							scimUserIds: [...affectedSCIMUserIds],
							subjectLocksAcquired: true,
						});
						await fenceActiveSCIMConnection(trx, connection.id);
						return updated;
					}),
				async () => {
					await assertDisplayNameAvailable(
						adapter,
						connection.id,
						displayNameKey,
						group.id,
					);
					await assertExternalIdAvailable(
						adapter,
						connection.id,
						externalIdKey,
						group.id,
					);
				},
			);

			const completeResource = createGroupResourceBase(
				ctx.context.baseURL,
				updatedGroup,
			);
			const resource = await createProjectedGroupResource(
				adapter,
				ctx.context.baseURL,
				updatedGroup,
				attributeProjection,
			);
			ctx.setHeader("location", completeResource.meta.location);
			return ctx.json(resource);
		},
	);
}

export function patchSCIMGroup(
	authMiddleware: SCIMConnectionMiddleware,
	projection: SCIMProjectionCoordinator,
	patchLimits: ResolvedSCIMPatchOptions = DEFAULT_SCIM_PATCH_OPTIONS,
) {
	return createAuthEndpoint(
		"/scim/v2/Groups/:groupId",
		{
			method: "PATCH",
			disableBody: true,
			body: patchSCIMGroupBodySchema,
			query: scimAttributeProjectionQuerySchema.optional(),
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Patch SCIM Group",
					responses: {
						"200": {
							description: "Updated SCIM Group resource",
							content: createSCIMOpenAPIContent(OpenAPIGroupResourceSchema),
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
			const query = ctx.query ?? {};
			const attributeProjection = requireGroupAttributeProjection(query);
			const group = await findSCIMGroup(
				adapter,
				connection,
				ctx.params.groupId,
			);
			if (!group) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM Group not found",
				});
			}

			// Compile and validate ownership, uniqueness, and cardinality before opening a transaction or locking.
			const initialCompiled = compileSCIMGroupPatch(
				group,
				ctx.body.Operations,
				patchLimits,
			);
			const initialDisplayNameKey = createGroupDisplayNameKey(
				connection.id,
				initialCompiled.displayName,
			);
			const initialExternalIdKey = createGroupExternalIdKey(
				connection.id,
				initialCompiled.externalId,
			);
			if (initialCompiled.displayName !== group.displayName) {
				await assertDisplayNameAvailable(
					adapter,
					connection.id,
					initialDisplayNameKey,
					group.id,
				);
			}
			if (initialCompiled.externalId !== (group.externalId ?? undefined)) {
				await assertExternalIdAvailable(
					adapter,
					connection.id,
					initialExternalIdKey,
					group.id,
				);
			}
			await assertConnectionOwnsUsers(adapter, connection.id, [
				...initialCompiled.addedMemberIdsToValidate,
			]);
			if (
				!initialCompiled.membershipReset &&
				initialCompiled.desiredMembershipByUserId.size > 0
			) {
				await computeIncrementalGroupMembershipDelta(adapter, {
					connectionId: connection.id,
					groupId: group.id,
					desiredMembershipByUserId: initialCompiled.desiredMembershipByUserId,
				});
			}

			let attemptedKeys:
				| { displayNameKey: string; externalIdKey: string | undefined }
				| undefined;
			const updatedGroup = await runSCIMWriteWithUniquenessCheck(
				() =>
					runGroupMutationTransaction(adapter, async (trx) => {
						attemptedKeys = undefined;
						const preLockGroup = await findSCIMGroup(trx, connection, group.id);
						if (!preLockGroup) {
							throw createSCIMError("NOT_FOUND", {
								detail: "SCIM Group not found",
							});
						}
						const preLockCompiled =
							preLockGroup.revision === group.revision
								? initialCompiled
								: compileSCIMGroupPatch(
										preLockGroup,
										ctx.body.Operations,
										patchLimits,
									);
						const preLockMetadataChanged =
							preLockCompiled.displayName !== preLockGroup.displayName ||
							preLockCompiled.externalId !==
								(preLockGroup.externalId ?? undefined);
						if (!preLockMetadataChanged && !preLockCompiled.membershipReset) {
							if (preLockCompiled.desiredMembershipByUserId.size === 0) {
								await fenceActiveSCIMConnection(trx, connection.id);
								return preLockGroup;
							}
							const preLockDelta = await computeIncrementalGroupMembershipDelta(
								trx,
								{
									connectionId: connection.id,
									groupId: preLockGroup.id,
									desiredMembershipByUserId:
										preLockCompiled.desiredMembershipByUserId,
								},
							);
							if (
								preLockDelta.addedSCIMUserIds.length === 0 &&
								preLockDelta.removedMemberships.length === 0
							) {
								await fenceActiveSCIMConnection(trx, connection.id);
								return preLockGroup;
							}
						}

						const currentGroup = await acquireSCIMGroupMutationLock(
							trx,
							connection,
							group.id,
						);
						const updatedAt = new Date();
						const compiled =
							currentGroup.revision === group.revision + 1
								? initialCompiled
								: compileSCIMGroupPatch(
										currentGroup,
										ctx.body.Operations,
										patchLimits,
									);
						const metadataChanged =
							compiled.displayName !== currentGroup.displayName ||
							compiled.externalId !== (currentGroup.externalId ?? undefined);
						const displayNameKey = createGroupDisplayNameKey(
							connection.id,
							compiled.displayName,
						);
						const externalIdKey = createGroupExternalIdKey(
							connection.id,
							compiled.externalId,
						);
						if (metadataChanged) {
							attemptedKeys = { displayNameKey, externalIdKey };
							await assertDisplayNameAvailable(
								trx,
								connection.id,
								displayNameKey,
								currentGroup.id,
							);
							await assertExternalIdAvailable(
								trx,
								connection.id,
								externalIdKey,
								currentGroup.id,
							);
						}

						await assertConnectionOwnsUsers(trx, connection.id, [
							...compiled.addedMemberIdsToValidate,
						]);

						let delta: ComputedGroupMembershipDelta;
						let affectedSCIMUserIds: Set<string>;
						if (compiled.membershipReset) {
							const currentMemberships = await findPersistedGroupMemberships(
								trx,
								connection.id,
								currentGroup.id,
							);
							const desiredMemberIds = [
								...compiled.desiredMembershipByUserId.keys(),
							];
							delta = computeReplaceGroupMembershipDelta(
								currentMemberships,
								desiredMemberIds,
							);
							affectedSCIMUserIds = new Set([
								...(metadataChanged ? desiredMemberIds : []),
								...delta.addedSCIMUserIds,
								...delta.removedMemberships.map(
									(membership) => membership.scimUserId,
								),
							]);
						} else if (metadataChanged) {
							// Metadata changes require reconciling all retained members too.
							const currentMemberships = await findPersistedGroupMemberships(
								trx,
								connection.id,
								currentGroup.id,
							);
							const desiredMemberSet = new Set(
								currentMemberships.map((membership) => membership.scimUserId),
							);
							for (const [
								scimUserId,
								desired,
							] of compiled.desiredMembershipByUserId) {
								if (desired) desiredMemberSet.add(scimUserId);
								else desiredMemberSet.delete(scimUserId);
							}
							const desiredMemberIds = [...desiredMemberSet];
							delta = computeReplaceGroupMembershipDelta(
								currentMemberships,
								desiredMemberIds,
							);
							affectedSCIMUserIds = new Set([
								...desiredMemberIds,
								...delta.removedMemberships.map(
									(membership) => membership.scimUserId,
								),
							]);
						} else {
							delta = await computeIncrementalGroupMembershipDelta(trx, {
								connectionId: connection.id,
								groupId: currentGroup.id,
								desiredMembershipByUserId: compiled.desiredMembershipByUserId,
							});
							affectedSCIMUserIds = new Set([
								...delta.addedSCIMUserIds,
								...delta.removedMemberships.map(
									(membership) => membership.scimUserId,
								),
							]);
						}

						const membershipChanged =
							delta.addedSCIMUserIds.length > 0 ||
							delta.removedMemberships.length > 0;
						const resourceChanged = metadataChanged || membershipChanged;

						let mutationResult = currentGroup;
						if (resourceChanged) {
							await projection.acquireUserLocks({
								database: trx,
								provisioningDomainId: connection.provisioningDomainId,
								connectionId: connection.id,
								scimUserIds: [...affectedSCIMUserIds],
							});
							if (delta.addedSCIMUserIds.length > 0) {
								await assertConnectionOwnsUsers(trx, connection.id, [
									...delta.addedSCIMUserIds,
								]);
							}
							if (membershipChanged) {
								await applyGroupMembershipDelta(trx, {
									connectionId: connection.id,
									groupId: currentGroup.id,
									delta,
									createdAt: updatedAt,
								});
							}
							const update: Partial<
								Pick<
									SCIMGroup,
									| "displayName"
									| "displayNameKey"
									| "externalId"
									| "externalIdKey"
									| "updatedAt"
								>
							> = metadataChanged
								? {
										displayName: compiled.displayName,
										displayNameKey,
										externalId: compiled.externalId ?? null,
										externalIdKey: externalIdKey ?? null,
										updatedAt,
									}
								: { updatedAt };
							const updated = await trx.update<SCIMGroup>({
								model: "scimGroup",
								where: [
									{ field: "id", value: currentGroup.id },
									{ field: "connectionId", value: connection.id },
								],
								update,
							});
							if (!updated) {
								throw createSCIMError("NOT_FOUND", {
									detail: "SCIM Group not found",
								});
							}
							await projection.reconcileUsers({
								database: trx,
								auth: ctx.context,
								provisioningDomainId: connection.provisioningDomainId,
								scimUserIds: [...affectedSCIMUserIds],
								subjectLocksAcquired: true,
							});
							mutationResult = updated;
						}
						await fenceActiveSCIMConnection(trx, connection.id);
						return mutationResult;
					}),
				async () => {
					if (!attemptedKeys) return;
					await assertDisplayNameAvailable(
						adapter,
						connection.id,
						attemptedKeys.displayNameKey,
						group.id,
					);
					await assertExternalIdAvailable(
						adapter,
						connection.id,
						attemptedKeys.externalIdKey,
						group.id,
					);
				},
			);

			const completeResource = createGroupResourceBase(
				ctx.context.baseURL,
				updatedGroup,
			);
			ctx.setHeader("location", completeResource.meta.location);
			return ctx.json(
				await createProjectedGroupResource(
					adapter,
					ctx.context.baseURL,
					updatedGroup,
					attributeProjection,
				),
			);
		},
	);
}

export function deleteSCIMGroup(
	authMiddleware: SCIMConnectionMiddleware,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint(
		"/scim/v2/Groups/:groupId",
		{
			method: "DELETE",
			disableBody: true,
			metadata: defineSCIMEndpointMetadata({
				...HIDE_METADATA,
				allowedMediaTypes: SCIM_REQUEST_MEDIA_TYPES,
				openapi: {
					summary: "Delete SCIM Group",
					responses: {
						"204": {
							description: "SCIM Group deleted",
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
			const group = await findSCIMGroup(
				adapter,
				connection,
				ctx.params.groupId,
			);
			if (!group) {
				throw createSCIMError("NOT_FOUND", {
					detail: "SCIM Group not found",
				});
			}

			await runGroupMutationTransaction(adapter, async (trx) => {
				const currentGroup = await acquireSCIMGroupMutationLock(
					trx,
					connection,
					group.id,
				);
				const memberships = await findPersistedGroupMemberships(
					trx,
					connection.id,
					currentGroup.id,
				);
				await projection.acquireUserLocks({
					database: trx,
					provisioningDomainId: connection.provisioningDomainId,
					connectionId: connection.id,
					scimUserIds: memberships.map((membership) => membership.scimUserId),
				});
				await trx.deleteMany({
					model: "scimGroupMember",
					where: [
						{ field: "connectionId", value: connection.id },
						{ field: "groupId", value: currentGroup.id },
					],
				});
				await trx.delete<SCIMGroup>({
					model: "scimGroup",
					where: [
						{ field: "id", value: currentGroup.id },
						{ field: "connectionId", value: connection.id },
					],
				});
				await projection.reconcileUsers({
					database: trx,
					auth: ctx.context,
					provisioningDomainId: connection.provisioningDomainId,
					scimUserIds: memberships.map((membership) => membership.scimUserId),
					subjectLocksAcquired: true,
				});
				await fenceActiveSCIMConnection(trx, connection.id);
			});

			ctx.setStatus(204);
			return;
		},
	);
}
