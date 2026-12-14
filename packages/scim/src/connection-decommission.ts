import { getCurrentAdapter } from "@better-auth/core/context";
import { BetterAuthError } from "@better-auth/core/error";
import { generateId } from "@better-auth/core/utils/id";
import type { AuthContext, DBAdapter } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import * as z from "zod";
import {
	createSCIMConnectionKey,
	findOrCreateSCIMConnectionBinding,
} from "./connection-state";
import type { SCIMIdentityCoordinator } from "./identity";
import type { SCIMConnectionBinding } from "./persistence";
import type { SCIMProjectionCoordinator } from "./projection";
import {
	findSCIMProjectionDomainBatch,
	reconcileSCIMProjectionDomainBatch,
	runProjectionBatchTransaction,
} from "./projection";
import { assertNativeSCIMTransactions } from "./transaction";

const SCIM_DECOMMISSION_LEASE_DURATION_MS = 5 * 60 * 1000;

const decommissionConnectionBodySchema = z.object({
	connectionId: z.string().trim().min(1).max(255),
	provisioningDomainId: z.string().trim().min(1).max(255).optional(),
});

function createDecommissionResult(binding: SCIMConnectionBinding) {
	if (binding.decommissionStatus === "active") {
		throw new BetterAuthError(
			`SCIM connection "${binding.connectionId}" has not started decommissioning.`,
		);
	}
	return {
		connectionId: binding.connectionId,
		provisioningDomainId: binding.provisioningDomainId,
		status: binding.decommissionStatus,
		decommissionedAt: binding.decommissionedAt ?? null,
		completedAt: binding.decommissionCompletedAt ?? null,
		retryAfter:
			binding.decommissionStatus === "reconciling"
				? (binding.decommissionLeaseExpiresAt ?? null)
				: null,
		reconciledUsers: binding.decommissionReconciledUserCount,
		batches: binding.decommissionBatchCount,
	};
}

function assertProvisioningDomainBinding(
	binding: SCIMConnectionBinding,
	provisioningDomainId: string,
): void {
	if (binding.provisioningDomainId === provisioningDomainId) return;
	throw new BetterAuthError(
		`SCIM connection "${binding.connectionId}" is already bound to provisioning domain "${binding.provisioningDomainId}".`,
	);
}

async function findOrCreateConnectionBinding(
	database: Pick<DBAdapter, "create" | "findOne">,
	connectionId: string,
	provisioningDomainId?: string,
): Promise<SCIMConnectionBinding> {
	const completedAt = new Date();
	return findOrCreateSCIMConnectionBinding(
		database,
		connectionId,
		provisioningDomainId,
		completedAt,
		{
			decommissionStatus: "complete",
			decommissionedAt: completedAt,
			decommissionCompletedAt: completedAt,
		},
		(binding) => {
			if (provisioningDomainId) {
				assertProvisioningDomainBinding(binding, provisioningDomainId);
			}
		},
	);
}

async function findConnectionBinding(
	database: Pick<DBAdapter, "findOne">,
	connectionId: string,
): Promise<SCIMConnectionBinding> {
	const binding = await database.findOne<SCIMConnectionBinding>({
		model: "scimConnectionBinding",
		where: [
			{
				field: "connectionKey",
				value: createSCIMConnectionKey(connectionId),
			},
		],
	});
	if (binding) return binding;
	throw new BetterAuthError(
		`SCIM connection "${connectionId}" has no persisted binding.`,
	);
}

async function acquireDecommissionLease(
	database: DBAdapter,
	connectionId: string,
	provisioningDomainId?: string,
): Promise<{
	binding: SCIMConnectionBinding;
	leaseId?: string;
}> {
	const currentDatabase = await getCurrentAdapter(database);
	const leaseId = generateId(32);
	for (let attempt = 0; attempt < 10; attempt++) {
		const binding =
			attempt === 0
				? await findOrCreateConnectionBinding(
						currentDatabase,
						connectionId,
						provisioningDomainId,
					)
				: await findConnectionBinding(currentDatabase, connectionId);
		if (provisioningDomainId) {
			assertProvisioningDomainBinding(binding, provisioningDomainId);
		}
		if (binding.decommissionStatus === "complete") return { binding };

		const now = new Date();
		const activeLease =
			binding.decommissionStatus === "reconciling" &&
			binding.decommissionLeaseId &&
			binding.decommissionLeaseExpiresAt &&
			binding.decommissionLeaseExpiresAt.getTime() > now.getTime();
		if (activeLease) return { binding };

		const acquired = await currentDatabase.incrementOne<SCIMConnectionBinding>({
			model: "scimConnectionBinding",
			where: [
				{ field: "id", value: binding.id },
				{
					field: "decommissionRevision",
					value: binding.decommissionRevision,
				},
				{
					field: "decommissionStatus",
					value: binding.decommissionStatus,
				},
			],
			increment: { decommissionRevision: 1 },
			set: {
				decommissionStatus: "reconciling",
				decommissionedAt: binding.decommissionedAt ?? now,
				decommissionCompletedAt: null,
				decommissionLeaseId: leaseId,
				decommissionLeaseExpiresAt: new Date(
					now.getTime() + SCIM_DECOMMISSION_LEASE_DURATION_MS,
				),
			},
		});
		if (acquired) return { binding: acquired, leaseId };
	}

	throw new BetterAuthError(
		`SCIM connection "${connectionId}" changed repeatedly while decommissioning; retry the operation.`,
	);
}

async function releaseDecommissionLease(input: {
	database: DBAdapter;
	bindingId: string;
	leaseId: string;
}): Promise<void> {
	const currentDatabase = await getCurrentAdapter(input.database);
	for (let attempt = 0; attempt < 3; attempt++) {
		const binding = await currentDatabase.findOne<SCIMConnectionBinding>({
			model: "scimConnectionBinding",
			where: [{ field: "id", value: input.bindingId }],
		});
		if (
			!binding ||
			binding.decommissionStatus === "complete" ||
			binding.decommissionLeaseId !== input.leaseId
		) {
			return;
		}
		const released = await currentDatabase.incrementOne<SCIMConnectionBinding>({
			model: "scimConnectionBinding",
			where: [
				{ field: "id", value: binding.id },
				{
					field: "decommissionRevision",
					value: binding.decommissionRevision,
				},
				{ field: "decommissionLeaseId", value: input.leaseId },
			],
			increment: { decommissionRevision: 1 },
			set: {
				decommissionLeaseId: null,
				decommissionLeaseExpiresAt: null,
			},
		});
		if (released) return;
	}
}

/**
 * Renews the lease and holds the binding write through the current transaction.
 * The write prevents an expired-lease takeover while reconciliation callbacks run.
 */
async function lockAndRenewDecommissionLease(input: {
	database: Pick<DBAdapter, "incrementOne">;
	binding: SCIMConnectionBinding;
	leaseId: string;
}): Promise<SCIMConnectionBinding> {
	const renewed = await input.database.incrementOne<SCIMConnectionBinding>({
		model: "scimConnectionBinding",
		where: [
			{ field: "id", value: input.binding.id },
			{
				field: "decommissionRevision",
				value: input.binding.decommissionRevision,
			},
			{ field: "decommissionStatus", value: "reconciling" },
			{ field: "decommissionLeaseId", value: input.leaseId },
		],
		increment: {},
		set: {
			decommissionLeaseExpiresAt: new Date(
				Date.now() + SCIM_DECOMMISSION_LEASE_DURATION_MS,
			),
		},
	});
	if (renewed) return renewed;
	throw new BetterAuthError(
		`SCIM connection "${input.binding.connectionId}" decommission lease changed before reconciliation.`,
	);
}

async function reconcileDecommissionedConnection(input: {
	database: DBAdapter;
	auth: AuthContext;
	projection: SCIMProjectionCoordinator;
	identity: SCIMIdentityCoordinator;
	binding: SCIMConnectionBinding;
	leaseId: string;
}): Promise<SCIMConnectionBinding> {
	try {
		while (true) {
			const checkpoint = await runProjectionBatchTransaction(
				input.database,
				async (trx) => {
					const storedBinding = await trx.findOne<SCIMConnectionBinding>({
						model: "scimConnectionBinding",
						where: [{ field: "id", value: input.binding.id }],
					});
					if (!storedBinding) {
						throw new BetterAuthError(
							`SCIM connection "${input.binding.connectionId}" binding disappeared during decommissioning.`,
						);
					}
					if (storedBinding.decommissionStatus === "complete") {
						return storedBinding;
					}
					if (storedBinding.decommissionLeaseId !== input.leaseId) {
						throw new BetterAuthError(
							`SCIM connection "${storedBinding.connectionId}" decommission lease was taken over by another worker.`,
						);
					}
					const batch = await findSCIMProjectionDomainBatch({
						database: trx,
						provisioningDomainId: storedBinding.provisioningDomainId,
						cursorUserId: storedBinding.decommissionCursorUserId,
					});
					if (batch) {
						// Resource mutations lock subjects before fencing the connection.
						// Keep the same order here so provisioning and retirement cannot deadlock.
						await input.projection.acquireUserLocks({
							database: trx,
							provisioningDomainId: storedBinding.provisioningDomainId,
							scimUserIds: batch.scimUserIds,
						});
					}
					const binding = await lockAndRenewDecommissionLease({
						database: trx,
						binding: storedBinding,
						leaseId: input.leaseId,
					});
					if (!batch) {
						const completed = await trx.incrementOne<SCIMConnectionBinding>({
							model: "scimConnectionBinding",
							where: [
								{ field: "id", value: binding.id },
								{
									field: "decommissionRevision",
									value: binding.decommissionRevision,
								},
								{ field: "decommissionLeaseId", value: input.leaseId },
							],
							increment: { decommissionRevision: 1 },
							set: {
								decommissionStatus: "complete",
								decommissionCompletedAt: new Date(),
								decommissionLeaseId: null,
								decommissionLeaseExpiresAt: null,
							},
						});
						if (completed) return completed;
						throw new BetterAuthError(
							`SCIM connection "${binding.connectionId}" decommission checkpoint changed concurrently.`,
						);
					}

					await reconcileSCIMProjectionDomainBatch({
						database: trx,
						auth: input.auth,
						projection: input.projection,
						identity: input.identity,
						provisioningDomainId: binding.provisioningDomainId,
						batch,
						subjectLocksAcquired: true,
					});
					const now = new Date();
					const set: Partial<SCIMConnectionBinding> = {
						decommissionCursorUserId: batch.cursorUserId,
						...(batch.hasMore
							? {
									decommissionLeaseExpiresAt: new Date(
										now.getTime() + SCIM_DECOMMISSION_LEASE_DURATION_MS,
									),
								}
							: {
									decommissionStatus: "complete" as const,
									decommissionCompletedAt: now,
									decommissionLeaseId: null,
									decommissionLeaseExpiresAt: null,
								}),
					};
					const advanced = await trx.incrementOne<SCIMConnectionBinding>({
						model: "scimConnectionBinding",
						where: [
							{ field: "id", value: binding.id },
							{
								field: "decommissionRevision",
								value: binding.decommissionRevision,
							},
							{ field: "decommissionLeaseId", value: input.leaseId },
						],
						increment: {
							decommissionRevision: 1,
							decommissionReconciledUserCount: batch.userIds.length,
							decommissionBatchCount: 1,
						},
						set,
					});
					if (advanced) return advanced;
					throw new BetterAuthError(
						`SCIM connection "${binding.connectionId}" decommission checkpoint changed concurrently.`,
					);
				},
			);
			if (checkpoint.decommissionStatus === "complete") return checkpoint;
		}
	} catch (error) {
		try {
			await releaseDecommissionLease({
				database: input.database,
				bindingId: input.binding.id,
				leaseId: input.leaseId,
			});
		} catch {
			// Preserve the operation error. An unreleased lease remains recoverable
			// through its persisted expiry.
		}
		throw error;
	}
}

/**
 * Permanently retires one connection through the leased canonical
 * reconciliation saga.
 */
export async function decommissionSCIMConnection(input: {
	database: DBAdapter;
	auth: AuthContext;
	projection: SCIMProjectionCoordinator;
	identity: SCIMIdentityCoordinator;
	connectionId: string;
	provisioningDomainId?: string;
}) {
	const acquired = await acquireDecommissionLease(
		input.database,
		input.connectionId,
		input.provisioningDomainId,
	);
	if (!acquired.leaseId) {
		return createDecommissionResult(acquired.binding);
	}
	const binding = await reconcileDecommissionedConnection({
		database: input.database,
		auth: input.auth,
		projection: input.projection,
		identity: input.identity,
		binding: acquired.binding,
		leaseId: acquired.leaseId,
	});
	return createDecommissionResult(binding);
}

/**
 * Creates the trusted server API for permanently retiring one connection.
 * A provisioning domain may be supplied to retain a terminal binding before
 * the connection's first authenticated request.
 */
export function createDecommissionSCIMConnectionEndpoint(
	projection: SCIMProjectionCoordinator,
	identity: SCIMIdentityCoordinator,
) {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: decommissionConnectionBodySchema,
		},
		async (ctx) => {
			assertNativeSCIMTransactions(ctx.context.adapter);
			return ctx.json(
				await decommissionSCIMConnection({
					database: ctx.context.adapter,
					auth: ctx.context,
					projection,
					identity,
					connectionId: ctx.body.connectionId,
					provisioningDomainId: ctx.body.provisioningDomainId,
				}),
			);
		},
	);
}
