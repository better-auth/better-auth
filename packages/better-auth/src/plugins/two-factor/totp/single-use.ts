import type { GenericEndpointContext } from "@better-auth/core";
import { encodeDeterministicId } from "@better-auth/core/db/internal";
import { BetterAuthError } from "@better-auth/core/error";
import { createHash } from "@better-auth/utils/hash";
import type { createOTP } from "@better-auth/utils/otp";
import { constantTimeEqual } from "../../../crypto/buffer";
import {
	getStorageOption,
	processIdentifier,
} from "../../../db/verification-token-storage";

const TOTP_WINDOW = 1;

const MAX_CLAIM_ATTEMPTS = 10;

interface VerificationRow {
	id: string | number;
	value: string;
	expiresAt: Date | string;
	createdAt: Date | string;
}

/**
 * Returns every time step in the acceptance window whose code equals
 * `code`, so an empty array means the code is wrong. Every candidate is
 * computed and compared so the response time does not reveal which step
 * matched.
 */
export async function findTOTPSteps(
	otp: ReturnType<typeof createOTP>,
	code: string,
	period: number,
): Promise<number[]> {
	const current = Math.floor(Date.now() / (period * 1000));
	const matched: number[] = [];
	for (let offset = -TOTP_WINDOW; offset <= TOTP_WINDOW; offset++) {
		const step = current + offset;
		if (constantTimeEqual(code, await otp.hotp(step))) {
			matched.push(step);
		}
	}
	return matched;
}

function stepExpiresAt(step: number, period: number) {
	// One period past the end of the acceptance window covers servers whose
	// clocks run slightly behind.
	return (step + TOTP_WINDOW + 2) * period * 1000;
}

function time(value: Date | string) {
	return new Date(value).getTime();
}

function parseSteps(value: string): number[] {
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter(Number.isFinite) : [];
	} catch {
		return [];
	}
}

function byCreation(a: VerificationRow, b: VerificationRow) {
	return (
		time(a.createdAt) - time(b.createdAt) ||
		String(a.id).localeCompare(String(b.id), "en", { numeric: true })
	);
}

/**
 * Picks the row that counts among rows sharing an identifier. Under
 * "serial" the database assigns ids in insert order, while `createdAt` is
 * taken before the insert and can be out of order when an insert is delayed,
 * so serial rows are ordered by id. Otherwise every row carries the same
 * derived id and rows are ordered by creation.
 */
function byClaimOrder(generateId: unknown) {
	if (generateId !== "serial") return byCreation;
	return (a: VerificationRow, b: VerificationRow) =>
		Number(a.id) - Number(b.id) || byCreation(a, b);
}

/**
 * Records the time steps a TOTP code matched and returns `false` when any of
 * them was already recorded, so each code verifies at most once
 * (RFC 6238, section 5.2).
 *
 * With secondary storage alone each step is a counter claimed with the
 * atomic `increment`. Otherwise the used steps of one two-factor record
 * live in a single verification row. The first writer creates it under an
 * id derived from its identifier, so a concurrent create loses on the
 * primary key. Later writers replace its value with a compare-and-swap on
 * the value they read, so concurrent requests cannot both add steps. With
 * `generateId: "serial"` the database assigns the id, so a create is
 * settled after the insert: among rows sharing the identifier, only the
 * first one counts, ordered by id under "serial" and by creation otherwise.
 */
export async function claimTOTPSteps(
	ctx: GenericEndpointContext,
	data: {
		twoFactorId: string | number;
		steps: number[];
		period: number;
	},
): Promise<boolean> {
	const { options, secondaryStorage } = ctx.context;
	const { steps, period } = data;
	const plainIdentifier = `totp-used:${data.twoFactorId}`;

	if (secondaryStorage && !options.verification?.storeInDatabase) {
		const claimedKeys: string[] = [];
		for (const step of steps) {
			const key = `${plainIdentifier}:${step}`;
			const ttl = Math.max(
				1,
				Math.ceil((stepExpiresAt(step, period) - Date.now()) / 1000),
			);
			if ((await secondaryStorage.increment(key, ttl)) !== 1) {
				// Give back the steps this call claimed so a failed claim does
				// not spend a step the code could still use.
				for (const claimed of claimedKeys) {
					await secondaryStorage.delete(claimed);
				}
				return false;
			}
			claimedKeys.push(key);
		}
		return steps.length > 0;
	}

	const storedIdentifier = await processIdentifier(
		plainIdentifier,
		getStorageOption(plainIdentifier, options.verification?.storeIdentifier),
	);
	// 24 bytes encode to 32 characters, within the `varchar(36)` id column.
	const id = encodeDeterministicId(
		new Uint8Array(
			await createHash("SHA-256").digest(
				new TextEncoder().encode("reserve:" + plainIdentifier),
			),
		).slice(0, 24),
		options,
		{ adapter: ctx.context.adapter, model: "verification" },
	);

	for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
		const result = await claimInDatabase(ctx, {
			plainIdentifier,
			storedIdentifier,
			id,
			steps,
			period,
		});
		if (result !== "retry") return result;
	}
	throw new BetterAuthError(
		"Could not record the used TOTP code because of contention.",
	);
}

async function claimInDatabase(
	ctx: GenericEndpointContext,
	data: {
		plainIdentifier: string;
		storedIdentifier: string;
		id: string;
		steps: number[];
		period: number;
	},
): Promise<boolean | "retry"> {
	const adapter = ctx.context.adapter;
	const { storedIdentifier, steps, period } = data;
	const byIdentifier = [
		{ field: "identifier", value: storedIdentifier },
	] as const;
	const now = Date.now();
	const rows = await adapter.findMany<VerificationRow>({
		model: "verification",
		where: [...byIdentifier],
	});
	const order = byClaimOrder(
		ctx.context.options.advanced?.database?.generateId,
	);
	const live = rows.filter((row) => time(row.expiresAt) > now).sort(order);
	const expiresAt = new Date(
		Math.max(...steps.map((step) => stepExpiresAt(step, period))),
	);
	const marker = live[0];

	if (!marker) {
		if (rows.length > 0) {
			// Expired rows left under the derived id would block the insert.
			// Only expired rows go, so a row a concurrent request just wrote stays.
			await adapter.deleteMany({
				model: "verification",
				where: [
					...byIdentifier,
					{ field: "expiresAt", operator: "lte", value: new Date(now) },
				],
			});
		}
		const value = JSON.stringify([...steps].sort((a, b) => a - b));
		let created: VerificationRow | null;
		try {
			created = (await ctx.context.internalAdapter.createVerificationValue({
				id: data.id,
				identifier: data.plainIdentifier,
				value,
				expiresAt,
			})) as VerificationRow | null;
		} catch (error) {
			const existing = await adapter.findOne<VerificationRow>({
				model: "verification",
				where: [{ field: "id", value: data.id }],
			});
			if (existing) return "retry";
			throw error;
		}
		if (!created) {
			throw new BetterAuthError(
				"A hook cancelled the record of a used TOTP code.",
			);
		}

		// Under "serial" ids a concurrent create gets its own id, so check
		// whether this row is the one that counts.
		const after = await adapter.findMany<VerificationRow>({
			model: "verification",
			where: [...byIdentifier],
		});
		const current = after
			.filter((row) => time(row.expiresAt) > Date.now())
			.sort(order);
		const earliest = current[0];
		if (earliest && String(earliest.id) !== String(created.id)) {
			await adapter.delete({
				model: "verification",
				where: [{ field: "id", value: created.id }],
			});
			return "retry";
		}
		// A create hook may have rewritten the value.
		const written = current.find(
			(row) => String(row.id) === String(created.id),
		);
		if (!written || steps.some((s) => !parseSteps(written.value).includes(s))) {
			return false;
		}
		return true;
	}

	const used = new Set<number>();
	for (const row of live) {
		for (const step of parseSteps(row.value)) used.add(step);
	}
	if (steps.some((step) => used.has(step))) return false;

	for (const step of steps) used.add(step);
	// Steps past their retention window can no longer be replayed.
	for (const step of used) {
		if (stepExpiresAt(step, period) <= now) used.delete(step);
	}
	const nextValue = JSON.stringify([...used].sort((a, b) => a - b));
	const nextExpiry = new Date(
		Math.max(time(marker.expiresAt), expiresAt.getTime()),
	);
	const updated = await adapter.incrementOne<VerificationRow>({
		model: "verification",
		where: [
			{ field: "id", value: marker.id },
			{ field: "value", value: marker.value },
		],
		increment: {},
		set: { value: nextValue, expiresAt: nextExpiry },
	});
	if (!updated) return "retry";
	// Drop expired leftovers for this record.
	if (rows.length > live.length) {
		await adapter.deleteMany({
			model: "verification",
			where: [
				...byIdentifier,
				{ field: "expiresAt", operator: "lte", value: new Date() },
			],
		});
	}
	return true;
}
