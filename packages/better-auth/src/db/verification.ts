import type {
	GenericEndpointContext,
	InternalAdapter,
} from "@better-auth/core";
import type { Verification } from "@better-auth/core/db";
import {
	encodeDeterministicId,
	isUniqueViolation,
} from "@better-auth/core/db/internal";
import { createHash } from "@better-auth/utils/hash";
import {
	getStorageOption,
	processIdentifier,
} from "./verification-token-storage";

/**
 * Creates a verification value, or returns the one a concurrent request stored
 * first. When verification is stored in the database, the default or `"uuid"`
 * id strategy derives the id from the stored `identifier`, so the primary key
 * keeps one row per identifier even though the schema does not make
 * `identifier` unique. Secondary-only storage is keyed by identifier and does
 * not use a derived id. Resolves to `null` when a `verification.create.before`
 * hook vetoes the create.
 */
export async function createOrFindVerification(
	ctx: GenericEndpointContext,
	data: Parameters<InternalAdapter["createVerificationValue"]>[0],
): Promise<Verification | null> {
	const { internalAdapter } = ctx.context;
	const id = await deriveVerificationId(ctx, data.identifier);
	return internalAdapter
		.createVerificationValue(id ? { ...data, id } : data)
		.catch(async (error: unknown) => {
			if (!isUniqueViolation(error)) throw error;
			const existing = await internalAdapter.findVerificationValue(
				data.identifier,
			);
			if (!existing) throw error;
			return existing;
		});
}

async function deriveVerificationId(
	ctx: GenericEndpointContext,
	identifier: string,
) {
	const { options } = ctx.context;
	const generateId = options.advanced?.database?.generateId;
	// Custom and database-generated ids live in columns whose type is unknown here.
	if (generateId !== undefined && generateId !== "uuid") return undefined;
	// Derived ids exist so a database unique primary key can stand in for
	// identifier uniqueness. Secondary-only verification is omitted from the
	// adapter schema and keyed by identifier, so there is no column to encode for.
	if (options.secondaryStorage && !options.verification?.storeInDatabase) {
		return undefined;
	}
	const storedIdentifier = await processIdentifier(
		identifier,
		getStorageOption(identifier, options.verification?.storeIdentifier),
	);
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(`verification:${storedIdentifier}`),
	);
	// 24 bytes encode to 32 characters, within the `varchar(36)` id column.
	return encodeDeterministicId(new Uint8Array(digest).slice(0, 24), options, {
		adapter: ctx.context.adapter,
		model: "verification",
	});
}
