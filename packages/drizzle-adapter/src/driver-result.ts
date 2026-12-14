import type { Where } from "@better-auth/core/db/adapter";
import { logger } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";

function readDriverRowCount(result: unknown): unknown {
	if (!result || typeof result !== "object") return undefined;
	if ("affectedRows" in result) return result.affectedRows;
	if ("rowsAffected" in result) return result.rowsAffected;
	if ("changes" in result) return result.changes;

	// Cloudflare D1 nests the affected-row count under `meta.changes`.
	// @see https://developers.cloudflare.com/d1/worker-api/return-object/
	if ("meta" in result) {
		const meta = result.meta;
		if (meta && typeof meta === "object" && "changes" in meta) {
			return meta.changes;
		}
	}

	return undefined;
}

function hasDriverRowCount(result: unknown): boolean {
	return readDriverRowCount(result) !== undefined;
}

/**
 * Derive the number of affected rows from a Drizzle write result.
 *
 * Drizzle returns the raw per-driver result for a non-returning write, so the
 * count lives under a different field per driver: node-postgres / neon expose
 * `rowCount`, postgres-js / bun-sql carry `count` on an Array subclass, mysql2
 * reports `affectedRows` (in a result-header array), planetscale and other
 * serverless drivers use `rowsAffected`, better-sqlite3 uses `changes`, and
 * Cloudflare D1 nests the count under `meta.changes`. This normalizes them so
 * write methods that depend on affected rows honor the adapter contract instead
 * of leaking the raw driver result.
 */
export function getAffectedRowCount(
	result: unknown,
	operation: "updateMany" | "deleteMany" | "consumeOne",
	context: { model: string; where: Where[] },
): number {
	let count: unknown = 0;
	if (result && typeof result === "object" && "rowCount" in result) {
		// node-postgres / neon expose `rowCount`.
		count = result.rowCount;
	} else if (
		result &&
		typeof result === "object" &&
		"count" in result &&
		typeof result.count === "number"
	) {
		// postgres-js / bun-sql return an Array subclass carrying `count`.
		// A non-returning write has length 0, so read this before the Array
		// branch falls back to `result.length`.
		count = result.count;
	} else if (Array.isArray(result)) {
		// mysql2 returns a `[ResultSetHeader]` tuple.
		count =
			result.length > 0 && hasDriverRowCount(result[0])
				? readDriverRowCount(result[0])
				: result.length;
	} else if (hasDriverRowCount(result)) {
		count = readDriverRowCount(result);
	}
	if (typeof count !== "number" || !Number.isFinite(count)) {
		logger.error(
			`[Drizzle Adapter] The result of the ${operation} operation is not a finite number. This is likely a bug in the adapter. Please report this issue to the Better Auth team.`,
			{ result, ...context },
		);
		throw new BetterAuthError(
			`Drizzle adapter ${operation} returned an invalid affected row count`,
		);
	}
	return count;
}

/**
 * Read a MySQL write result's numeric `affectedRows` or `rowsAffected` count.
 *
 * Returns `undefined` when a driver reports no row count so `update` can
 * preserve its unlocked read-back fallback instead of treating it as a 0-row
 * or invalid write.
 */
export function getMySqlAffectedRows(result: unknown): number | undefined {
	const header = Array.isArray(result) ? result[0] : result;
	if (!header || typeof header !== "object") return undefined;
	if ("affectedRows" in header && typeof header.affectedRows === "number") {
		return header.affectedRows;
	}
	if ("rowsAffected" in header && typeof header.rowsAffected === "number") {
		return header.rowsAffected;
	}
	return undefined;
}
