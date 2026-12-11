import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import {
	chunkArray,
	findAllPages,
	isUniqueViolation,
} from "@better-auth/core/db/internal";
import { createHash } from "@better-auth/utils/hash";
import type { DBTransactionAdapter } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import * as z from "zod";
import { domainSuffixes, parseProviderDomains } from "./utils";

export function domainKey(value: string) {
	return createHash("SHA-256", "hex").digest(value);
}

function normalizedClaims(domain: string) {
	const raw = domain.trim().toLowerCase();
	return new Set(raw ? [raw, ...(parseProviderDomains(domain) ?? [])] : []);
}

const pendingMigration = [{ field: "domainClaimVersion", value: null }];
const providerModel = "ssoProvider";
const claimModel = "ssoDomainClaim";

async function hasPendingDomainMigration(db: DBTransactionAdapter) {
	return !!(await db.findOne({
		model: providerModel,
		where: pendingMigration,
		select: ["id"],
	}));
}

export async function assertDomainClaimsMigrated(db: DBTransactionAdapter) {
	if (await hasPendingDomainMigration(db)) {
		throw new APIError("SERVICE_UNAVAILABLE", {
			code: "SSO_DOMAIN_CLAIM_MIGRATION_REQUIRED",
			message:
				"SSO domain claims must be migrated before domain lookup or registration",
		});
	}
}

function conflict() {
	return new APIError("CONFLICT", {
		message: "Another SSO provider already claims this domain",
	});
}

type Claim = {
	id: string;
	domainKey: string;
	providerId: string;
	sourceVersion: string | null;
};
type DomainRecord = {
	id: string;
	domain: string;
	domainClaimVersion?: string | null;
};

const domainKeys = (domain: string) =>
	Promise.all([...normalizedClaims(domain)].map(domainKey));
const byId = (id: string) => [{ field: "id", value: id }];
const atVersion = (id: string, version: string | null) => [
	...byId(id),
	{ field: "domainClaimVersion", value: version },
];

function changedProvider() {
	return new APIError("CONFLICT", {
		message: "SSO provider changed during the domain update",
	});
}

async function isCurrentClaim(db: DBTransactionAdapter, claim: Claim) {
	const owner = await db.findOne<DomainRecord>({
		model: providerModel,
		where: byId(claim.providerId),
		select: ["id", "domain", "domainClaimVersion"],
	});
	return (
		owner &&
		((owner.domainClaimVersion ?? null) === (claim.sourceVersion ?? null) ||
			(await domainKeys(owner.domain)).includes(claim.domainKey))
	);
}

async function assertParentClaimsAvailable(
	db: DBTransactionAdapter,
	providerId: string,
	domain: string,
	previousDomain: string,
) {
	const previous = new Set(parseProviderDomains(previousDomain) ?? []);
	const parents = new Set<string>();
	for (const alias of parseProviderDomains(domain) ?? []) {
		if (previous.has(alias)) continue;
		for (const parent of domainSuffixes(alias).slice(1)) parents.add(parent);
	}
	for (const values of chunkArray(
		await Promise.all([...parents].map(domainKey)),
	)) {
		const claims = await findAllPages<Claim>(db, {
			model: claimModel,
			where: [
				{ field: "domainKey", operator: "in", value: values },
				{ field: "providerId", operator: "ne", value: providerId },
			],
		});
		for (const claim of claims) {
			if (await isCurrentClaim(db, claim)) throw conflict();
		}
	}
}

async function reserveClaim(
	db: DBTransactionAdapter,
	providerId: string,
	key: string,
	sourceVersion: string | null,
	shared: boolean,
) {
	// The unique index arbitrates simultaneous exclusive claims. Verified-mode
	// and legacy providers have one reservation per (provider, domain) instead.
	const reservationKey = shared
		? `shared-${await domainKey(JSON.stringify([providerId, key]))}`
		: `exclusive-${key}`;
	const where = shared
		? [{ field: "reservationKey", value: reservationKey }]
		: [{ field: "domainKey", value: key }];
	let claim = await db.findOne<Claim>({ model: claimModel, where });
	while (claim) {
		if (await isCurrentClaim(db, claim)) {
			throw conflict();
		}
		// Its writer can no longer publish this row, and the current domain
		// does not use it. A nontransactional write may have stopped at cleanup.
		if (!(await db.deleteMany({ model: claimModel, where: byId(claim.id) }))) {
			throw changedProvider();
		}
		claim = await db.findOne<Claim>({ model: claimModel, where });
	}
	try {
		return await db.create<
			Omit<Claim, "id"> & { reservationKey: string },
			Claim
		>({
			model: claimModel,
			data: { providerId, domainKey: key, sourceVersion, reservationKey },
		});
	} catch (error) {
		if (isUniqueViolation(error)) throw conflict();
		throw error;
	}
}

export async function removeProviderClaims(
	db: DBTransactionAdapter,
	providerId: string,
) {
	await db.deleteMany({
		model: claimModel,
		where: [{ field: "providerId", value: providerId }],
	});
}

export async function initializeProviderDomains(
	db: DBTransactionAdapter,
	id: string,
	version: string,
	domain: string,
	config: Record<string, unknown>,
	shared: boolean,
) {
	if (!shared) await assertParentClaimsAvailable(db, id, domain, "");
	for (const key of (await domainKeys(domain)).sort()) {
		await reserveClaim(db, id, key, version, shared);
	}
	if (
		!(await db.updateMany({
			model: providerModel,
			where: atVersion(id, version),
			update: { ...config, domain },
		}))
	) {
		throw changedProvider();
	}
}

export async function writeProviderDomains(
	adapter: DBTransactionAdapter,
	provider: DomainRecord,
	domain: string,
	update: Record<string, unknown>,
	shared: boolean,
) {
	const db = await getCurrentAdapter(adapter);
	// A backfill keeps its null marker until all its memberships exist. Normal
	// writes fence earlier attempts before reserving any new domains.
	const priorVersion = provider.domainClaimVersion ?? null;
	const sourceVersion = priorVersion && generateRandomString(24);
	if (
		sourceVersion &&
		!(await db.updateMany({
			model: providerModel,
			where: atVersion(provider.id, priorVersion),
			update: { domainClaimVersion: sourceVersion },
		}))
	) {
		throw changedProvider();
	}
	if (!shared) {
		await assertParentClaimsAvailable(db, provider.id, domain, provider.domain);
	}
	const existing = await findAllPages<Claim>(db, {
		model: claimModel,
		where: [{ field: "providerId", value: provider.id }],
	});
	const previous = new Set(await domainKeys(provider.domain));
	const retained = new Set(
		existing
			.filter((claim) => previous.has(claim.domainKey))
			.map((claim) => claim.domainKey),
	);
	const keys = new Set((await domainKeys(domain)).sort());
	const added: Claim[] = [];
	try {
		for (const key of keys) {
			if (!retained.has(key)) {
				added.push(
					await reserveClaim(db, provider.id, key, sourceVersion, shared),
				);
			}
		}
		if (
			!(await db.updateMany({
				model: providerModel,
				where: atVersion(provider.id, sourceVersion),
				update: {
					...update,
					domain,
					domainClaimVersion: generateRandomString(24),
				},
			}))
		) {
			throw changedProvider();
		}
	} catch (error) {
		// Native transactions roll back. A failed backfill can resume its
		// partial memberships. For a live nontransactional edit, invalidate the
		// attempt before releasing only the reservations it acquired.
		if (
			db === adapter &&
			sourceVersion &&
			(await db.updateMany({
				model: providerModel,
				where: atVersion(provider.id, sourceVersion),
				update: { domainClaimVersion: generateRandomString(24) },
			}))
		) {
			for (const claim of added) {
				await db.deleteMany({ model: claimModel, where: byId(claim.id) });
			}
		}
		throw error;
	}
	for (const claim of existing) {
		if (!keys.has(claim.domainKey)) {
			await db.deleteMany({ model: claimModel, where: byId(claim.id) });
		}
	}
}

/** Backfills one batch of existing SSO providers. Repeat until done is true. */
export const migrateSSODomainClaims = createAuthEndpoint.serverOnly(
	{
		method: "POST",
		body: z.object({ limit: z.number().int().min(1).max(1000).default(100) }),
	},
	async (ctx) => {
		const db = ctx.context.adapter;
		const rows = await db.findMany<DomainRecord>({
			model: providerModel,
			where: pendingMigration,
			select: ["id", "domain"],
			limit: ctx.body.limit,
			sortBy: { field: "id", direction: "asc" },
		});
		let migrated = 0;
		for (const row of rows) {
			const changed = await runWithTransaction(db, async () => {
				const trx = await getCurrentAdapter(db);
				const current = await trx.findOne<DomainRecord>({
					model: providerModel,
					where: [{ field: "id", value: row.id }, ...pendingMigration],
					select: ["id", "domain"],
				});
				if (!current) return false;
				await writeProviderDomains(db, current, current.domain, {}, true);
				return true;
			});
			if (changed) migrated++;
		}
		return { migrated, done: !(await hasPendingDomainMigration(db)) };
	},
);
