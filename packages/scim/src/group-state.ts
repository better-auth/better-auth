import {
	getCurrentAdapter,
	getCurrentDBAdapterAsyncLocalStorage,
	runWithTransaction,
} from "@better-auth/core/context";
import { BetterAuthError } from "@better-auth/core/error";
import type { DBAdapter, DBTransactionAdapter } from "better-auth";
import type { SCIMConnection } from "./configuration";
import { isSCIMIdentityMutationConflict } from "./identity";
import type { SCIMGroup } from "./persistence";
import { isSCIMProjectionSubjectConflict } from "./projection";
import { createSCIMError } from "./scim-error";

const SCIM_GROUP_TRANSACTION_ATTEMPTS = 16;
const SCIM_GROUP_RETRY_BASE_DELAY_MS = 5;
const SCIM_GROUP_RETRY_MAX_DELAY_MS = 80;
const SCIM_GROUP_MUTATION_CONFLICT = Symbol("scim-group-mutation-conflict");

function computeGroupMutationRetryDelayMs(attempt: number): number {
	const upperBoundMs = Math.min(
		SCIM_GROUP_RETRY_MAX_DELAY_MS,
		SCIM_GROUP_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
	);
	const lowerBoundMs = upperBoundMs / 2;
	return Math.round(lowerBoundMs + Math.random() * lowerBoundMs);
}

async function waitForRetry(delayMs: number): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, delayMs);
	});
}

type SCIMGroupMutationConflict = BetterAuthError & {
	[SCIM_GROUP_MUTATION_CONFLICT]: true;
};

export function throwConcurrentSCIMGroupMutation(): never {
	const error = new BetterAuthError(
		"The SCIM Group changed concurrently; retry the request.",
	) as SCIMGroupMutationConflict;
	error[SCIM_GROUP_MUTATION_CONFLICT] = true;
	throw error;
}

function isSCIMGroupMutationConflict(
	error: unknown,
): error is SCIMGroupMutationConflict {
	return (
		error instanceof BetterAuthError && SCIM_GROUP_MUTATION_CONFLICT in error
	);
}

async function hasActiveAmbientTransaction(): Promise<boolean> {
	try {
		const storage = await getCurrentDBAdapterAsyncLocalStorage();
		return Boolean(storage.getStore()?.isTransactionActive);
	} catch {
		return false;
	}
}

export async function runGroupMutationTransaction<Result>(
	adapter: DBAdapter,
	callback: (transaction: DBTransactionAdapter) => Promise<Result>,
): Promise<Result> {
	if (await hasActiveAmbientTransaction()) {
		// Joining an ambient transaction cannot obtain a fresh snapshot on retry;
		// let conflicts escape so the outer transaction owner can abort and retry.
		return runWithTransaction(adapter, async () =>
			callback(await getCurrentAdapter(adapter)),
		);
	}

	for (let attempt = 1; attempt <= SCIM_GROUP_TRANSACTION_ATTEMPTS; attempt++) {
		try {
			return await runWithTransaction(adapter, async () =>
				callback(await getCurrentAdapter(adapter)),
			);
		} catch (error) {
			if (
				!isSCIMIdentityMutationConflict(error) &&
				!isSCIMProjectionSubjectConflict(error) &&
				!isSCIMGroupMutationConflict(error)
			) {
				throw error;
			}
			if (attempt < SCIM_GROUP_TRANSACTION_ATTEMPTS) {
				await waitForRetry(computeGroupMutationRetryDelayMs(attempt));
			}
		}
	}

	throw createSCIMError("CONFLICT", {
		detail: "The SCIM Group changed concurrently; retry the request",
	});
}

export async function findSCIMGroup(
	adapter: Pick<DBAdapter, "findOne">,
	connection: SCIMConnection,
	groupId: string,
): Promise<SCIMGroup | null> {
	const group = await adapter.findOne<SCIMGroup>({
		model: "scimGroup",
		where: [
			{ field: "id", value: groupId },
			{ field: "connectionId", value: connection.id },
		],
	});
	if (group && group.provisioningDomainId !== connection.provisioningDomainId) {
		throw createSCIMError("CONFLICT", {
			detail:
				"The connection provisioningDomainId changed after resources were created",
		});
	}
	return group;
}

export async function acquireSCIMGroupMutationLock(
	database: DBTransactionAdapter,
	connection: SCIMConnection,
	groupId: string,
	missingGroup: "not-found" | "conflict" = "not-found",
): Promise<SCIMGroup> {
	// Acquire the row lock and advance the Group revision in one statement
	// without pinning a pre-lock revision. On row-locking databases such as
	// PostgreSQL READ COMMITTED and MySQL, concurrent mutations on the same
	// Group block on the row lock and then observe the latest committed row
	// instead of failing a stale revision predicate.
	const lockedGroup = await database.incrementOne<SCIMGroup>({
		model: "scimGroup",
		where: [
			{ field: "id", value: groupId },
			{ field: "connectionId", value: connection.id },
			{
				field: "provisioningDomainId",
				value: connection.provisioningDomainId,
			},
		],
		increment: { revision: 1 },
	});
	if (lockedGroup) return lockedGroup;

	// Distinguish a missing/deleted Group from a provisioningDomainId mismatch
	// or a transient adapter contention miss without mutating mismatched rows.
	const group = await findSCIMGroup(database, connection, groupId);
	if (!group) {
		if (missingGroup === "conflict") throwConcurrentSCIMGroupMutation();
		throw createSCIMError("NOT_FOUND", {
			detail: "SCIM Group not found",
		});
	}
	throwConcurrentSCIMGroupMutation();
}

export async function acquireSCIMGroupMutationLocks(
	database: DBTransactionAdapter,
	connection: SCIMConnection,
	groupIds: readonly string[],
): Promise<SCIMGroup[]> {
	const groups: SCIMGroup[] = [];
	for (const groupId of [...new Set(groupIds)].sort()) {
		groups.push(
			await acquireSCIMGroupMutationLock(
				database,
				connection,
				groupId,
				"conflict",
			),
		);
	}
	return groups;
}

export async function markSCIMGroupsModified(
	database: DBTransactionAdapter,
	connectionId: string,
	groups: readonly SCIMGroup[],
	updatedAt: Date,
): Promise<void> {
	for (const group of groups) {
		const updatedGroup = await database.incrementOne<SCIMGroup>({
			model: "scimGroup",
			where: [
				{ field: "id", value: group.id },
				{ field: "connectionId", value: connectionId },
				{ field: "revision", value: group.revision },
			],
			increment: {},
			set: { updatedAt },
		});
		if (!updatedGroup) throwConcurrentSCIMGroupMutation();
	}
}
