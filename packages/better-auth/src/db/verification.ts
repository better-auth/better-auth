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

export const verificationSuperseded = Symbol("verification superseded");

/**
 * Creates a verification value, or returns the one a concurrent request stored
 * first. When verification is stored in the database, the default or `"uuid"`
 * id strategy derives the id from the stored `identifier`, so the primary key
 * keeps one row per identifier even though the schema does not make
 * `identifier` unique. Secondary-only storage is keyed by identifier and does
 * not use a derived id. Resolves to `null` when a `verification.create.before`
 * hook vetoes the create, or `verificationSuperseded` when a conflicting
 * derived-id row disappears before it can be read.
 */
export async function createOrFindVerification(
	ctx: GenericEndpointContext,
	data: Parameters<InternalAdapter["createVerificationValue"]>[0],
): Promise<Verification | typeof verificationSuperseded | null> {
	const { internalAdapter } = ctx.context;
	const id = await deriveVerificationId(ctx, data.identifier);
	return internalAdapter
		.createVerificationValue(id ? { ...data, id } : data)
		.catch(async (error: unknown) => {
			if (!isUniqueViolation(error)) throw error;
			const existing = await internalAdapter.findVerificationValue(
				data.identifier,
			);
			if (existing) return existing;
			if (id) return verificationSuperseded;
			throw error;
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

/**
 * Writes a consumed verification value back, such as a code with one more
 * failed attempt, unless a value issued after the consume already holds the
 * identifier. Returns the stored value, which is the newer one when this
 * write yields, `verificationSuperseded` when that row is already gone, or
 * `null` when a `verification.create.before` hook vetoes the write.
 *
 * The consume removes every value under the stored identifier, so a live value
 * found there was issued after it. A row under the plain identifier, left from
 * before `storeIdentifier` hashing, is not. Neither storage offers a
 * conditional write for every id strategy, so a value issued between this read
 * and the write can still be replaced.
 */
export async function restoreVerification(
	ctx: GenericEndpointContext,
	data: Parameters<InternalAdapter["createVerificationValue"]>[0] & {
		createdAt: Date;
	},
) {
	const { internalAdapter, options } = ctx.context;
	const [issued, storedIdentifier] = await Promise.all([
		internalAdapter.findVerificationValue(data.identifier),
		processIdentifier(
			data.identifier,
			getStorageOption(data.identifier, options.verification?.storeIdentifier),
		),
	]);
	if (
		issued &&
		issued.identifier === storedIdentifier &&
		new Date(issued.expiresAt).getTime() > Date.now()
	) {
		return issued;
	}
	return createOrFindVerification(ctx, data);
}
