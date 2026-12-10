import { BetterAuthError } from "../error";
import type { DBAdapter, JoinOption, Where } from "./adapter";

const DEFAULT_PAGINATION_PAGE_SIZE = 100;
// Cloudflare D1 binds at most 100 parameters per statement. A chunk leaves two
// for the `limit` and `offset` of a paged read, or for the values an
// `updateMany` sets alongside the `in` list.
const DEFAULT_IN_QUERY_CHUNK_SIZE = 98;
const DEFAULT_MAX_PAGES = 10_000;
const PAGINATION_PROGRESS_ERROR = Symbol.for(
	"better-auth.pagination-progress-error",
);

interface FindAllPagesQuery {
	model: string;
	where?: Where[] | undefined;
	select?: string[] | undefined;
	sortBy?:
		| {
				field: string;
				direction: "asc" | "desc";
		  }
		| undefined;
	join?: JoinOption | undefined;
}

interface FindAllPagesOptions {
	/**
	 * Operator-configured default limit (for example `advanced.database.defaultFindManyLimit`).
	 * Non-positive or non-integer values safely fall back to `100`.
	 */
	defaultPageSize?: number | undefined;
}

function createPaginationProgressError(message: string): BetterAuthError {
	return Object.assign(new BetterAuthError(message), {
		[PAGINATION_PROGRESS_ERROR]: true,
	});
}

/**
 * Returns `true` when `error` was thrown because `findAllPages` failed to make
 * forward progress (repeated full page or exceeded the internal page cap).
 */
export function isPaginationProgressError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		PAGINATION_PROGRESS_ERROR in error &&
		(error as Record<PropertyKey, unknown>)[PAGINATION_PROGRESS_ERROR] === true
	);
}

function extractRowKey(row: unknown, sortField: string): string | undefined {
	if (typeof row !== "object" || row === null) {
		return undefined;
	}
	const record = row as Record<string, unknown>;
	const raw = record.id ?? record[sortField];
	if (typeof raw === "string") {
		return `s:${raw}`;
	}
	if (typeof raw === "number") {
		return `n:${raw}`;
	}
	return undefined;
}

/**
 * Splits a list into bounded chunks so `in` predicates stay within database
 * bind-parameter limits across SQLite, D1, PostgreSQL, MySQL, and MSSQL.
 */
export function chunkArray<T>(items: readonly T[]): T[][] {
	if (items.length === 0) {
		return [];
	}
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += DEFAULT_IN_QUERY_CHUNK_SIZE) {
		chunks.push(items.slice(i, i + DEFAULT_IN_QUERY_CHUNK_SIZE));
	}
	return chunks;
}

/**
 * Reads every page matching `query` from `adapter.findMany` using deterministic
 * ordering and bounded offset pagination.
 *
 * Uses sorted offset pagination rather than generic `id > lastId` keyset
 * cursors because string sort collation and `>` comparison can disagree across
 * adapters (for example `localeCompare` vs UTF-16 `>` in the memory adapter).
 * Deduplicates rows shifted forward across page boundaries by concurrent
 * inserts, stops when a page size differs from `pageSize` (treating both short
 * final pages and adapters that ignore `limit` as complete), and throws a
 * pagination progress error if a full page makes zero progress or exceeds the
 * internal safety cap. Note that concurrent deletes ahead of the current offset
 * can shift rows backward across a page boundary between reads, and custom
 * adapters that silently cap results below `pageSize` terminate early on the
 * first short page.
 */
export async function findAllPages<T>(
	adapter: Pick<DBAdapter, "findMany">,
	query: FindAllPagesQuery,
	options?: FindAllPagesOptions,
): Promise<T[]> {
	const pageSize =
		typeof options?.defaultPageSize === "number" &&
		Number.isInteger(options.defaultPageSize) &&
		options.defaultPageSize > 0
			? options.defaultPageSize
			: DEFAULT_PAGINATION_PAGE_SIZE;

	const sortBy = query.sortBy ?? {
		field: "id",
		direction: "asc" as const,
	};
	const results: T[] = [];
	const seenKeys = new Set<string>();
	let offset = 0;
	let pageCount = 0;

	while (true) {
		if (pageCount >= DEFAULT_MAX_PAGES) {
			throw createPaginationProgressError(
				`Adapter findMany pagination for model "${query.model}" exceeded maxPages (${DEFAULT_MAX_PAGES}).`,
			);
		}
		pageCount++;

		const page = await adapter.findMany<T>({
			...query,
			sortBy,
			limit: pageSize,
			offset,
		});
		if (page.length === 0) {
			break;
		}

		let keyedInPage = 0;
		let addedInPage = 0;
		for (const row of page) {
			const key = extractRowKey(row, sortBy.field);
			if (key !== undefined) {
				keyedInPage++;
				if (seenKeys.has(key)) {
					continue;
				}
				seenKeys.add(key);
			}
			results.push(row);
			addedInPage++;
		}

		if (page.length !== pageSize) {
			break;
		}
		if (keyedInPage > 0 && addedInPage === 0) {
			throw createPaginationProgressError(
				`Adapter findMany pagination for model "${query.model}" made no progress at offset ${offset}.`,
			);
		}

		offset += page.length;
	}

	return results;
}
