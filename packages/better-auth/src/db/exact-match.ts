import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { InternalLogger } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import type { Account } from "../types";

const EXACT_MATCH_PAGE_SIZE = 100;
const EXACT_MATCH_MAX_PAGES = 10;

/**
 * Checks that every specified field on `row` matches the expected value using
 * exact JS equality (`===`), rejecting collation-only near-matches such as
 * case, accent, normalization, or trailing-space variants.
 */
export function rowMatchesExactly<T extends object, K extends keyof T>(
	row: T | null | undefined,
	expected: Pick<T, K>,
): row is T {
	if (!row) return false;
	for (const key of Object.keys(expected) as K[]) {
		if (
			!Object.prototype.hasOwnProperty.call(row, key) ||
			row[key] !== expected[key]
		) {
			return false;
		}
	}
	return true;
}

/**
 * Resolves a single account row matching both `providerId` and `accountId`
 * exactly after a potentially collation-insensitive adapter query.
 *
 * Pages candidates ordered by primary key `id`, ignores collation-only
 * near-matches, throws `BetterAuthError` if multiple exact matches exist, and
 * fails closed (`BetterAuthError` + warning) if pagination stalls or more
 * candidate rows remain after `maxPages` pages so callers never fall through
 * to account creation or email-based linking when an exact match may remain
 * unchecked.
 */
export async function findExactAccountByKey(
	adapter: Pick<DBAdapter, "findMany">,
	key: { providerId: string; accountId: string },
	options?: {
		logger?: InternalLogger | undefined;
		pageSize?: number | undefined;
		maxPages?: number | undefined;
	},
): Promise<Account | null> {
	const pageSize = options?.pageSize ?? EXACT_MATCH_PAGE_SIZE;
	const maxPages = options?.maxPages ?? EXACT_MATCH_MAX_PAGES;
	const { providerId, accountId } = key;
	const seenIds = new Set<string>();
	let exactMatch: Account | null = null;
	let offset = 0;

	const duplicateError = () =>
		new BetterAuthError(
			`Multiple accounts match the same accountId for provider ${JSON.stringify(providerId)}. Resolve duplicate account identities before continuing.`,
		);

	const queryPage = (limit: number) =>
		adapter.findMany<Account>({
			model: "account",
			where: [
				{
					field: "providerId",
					value: providerId,
				},
				{
					field: "accountId",
					value: accountId,
				},
			],
			limit,
			offset,
			// Note: offset pagination ordered by `id` is best-effort under concurrent
			// writes or collation ties on non-unique-case custom primary keys.
			sortBy: {
				field: "id",
				direction: "asc",
			},
		});

	for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
		const page = await queryPage(pageSize);

		let unseenInPage = 0;
		for (const account of page) {
			const rowId = account.id != null ? String(account.id) : undefined;
			if (rowId !== undefined) {
				if (seenIds.has(rowId)) continue;
				seenIds.add(rowId);
			}
			unseenInPage++;

			if (rowMatchesExactly(account, { providerId, accountId })) {
				if (exactMatch) {
					throw duplicateError();
				}
				exactMatch = account;
			}
		}

		if (page.length < pageSize) {
			return exactMatch;
		}
		if (unseenInPage === 0) {
			const message = `Account key pagination stalled without advancing for provider ${JSON.stringify(providerId)}.`;
			options?.logger?.warn(message);
			throw new BetterAuthError(message);
		}
		offset += page.length;
	}

	// Probe one row past the final full page so an exact `maxPages * pageSize`
	// result set does not falsely trip the scan cap.
	const probe = await queryPage(1);
	if (probe.length === 0) {
		return exactMatch;
	}

	const message = `Exceeded candidate account scan limit (${maxPages} pages) while resolving account key for provider ${JSON.stringify(providerId)}.`;
	options?.logger?.warn(message);
	throw new BetterAuthError(message);
}
