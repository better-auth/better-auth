import type { DBAdapter } from "@better-auth/core/db/adapter";

type FindManyQuery = Parameters<DBAdapter["findMany"]>[0];

/**
 * Query for {@link findAllRows}: a `findMany` query without paging.
 */
export type FindAllRowsQuery = Omit<FindManyQuery, "limit" | "offset">;

const INITIAL_LIMIT = 100;

/**
 * Reads every row that matches `query`, regardless of
 * `advanced.database.defaultFindManyLimit`.
 *
 * A read that returns fewer rows than its limit is complete. A full read is
 * repeated with a limit above the current count, and at least double the
 * previous limit, until a read comes back short. Rows inserted between the
 * count and the read are not lost, and a count that disagrees with the read
 * cannot force more than a logarithmic number of rereads.
 */
export async function findAllRows<T>(
	adapter: Pick<DBAdapter, "findMany" | "count">,
	query: FindAllRowsQuery,
): Promise<T[]> {
	let limit = INITIAL_LIMIT;
	while (true) {
		const rows = await adapter.findMany<T>({ ...query, limit });
		if (rows.length < limit) {
			return rows;
		}
		const total = await adapter.count({
			model: query.model,
			where: query.where,
		});
		limit = Math.max(total + 1, limit * 2);
	}
}
