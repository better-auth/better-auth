import { BetterAuthError } from "@better-auth/core/error";

/**
 * Drizzle tags its classes with this global symbol, so it can be read here
 * without importing `drizzle-orm`.
 */
const DRIZZLE_ENTITY_KIND = Symbol.for("drizzle:entityKind");

/**
 * Whether `db` is one of Drizzle's Effect databases (`drizzle-orm/effect-postgres`,
 * `drizzle-orm/effect-sqlite-node` and the others). Their queries are Effects,
 * not Promises, so awaiting one gives back the query itself.
 */
export function isEffectDatabase(db: unknown): boolean {
	if (!db || typeof db !== "object") return false;
	for (
		let ctor: unknown = db.constructor;
		typeof ctor === "function";
		ctor = Object.getPrototypeOf(ctor)
	) {
		const kind = (ctor as { [DRIZZLE_ENTITY_KIND]?: unknown })[
			DRIZZLE_ENTITY_KIND
		];
		if (typeof kind === "string" && kind.includes("Effect")) return true;
	}
	return false;
}

/**
 * Throws for a Drizzle Effect database. The adapter awaits its queries, and an
 * awaited Effect query is not a result, so a lookup for a real user would
 * return `null` instead of failing.
 */
export function assertPromiseDatabase(db: unknown) {
	if (isEffectDatabase(db)) {
		throw new BetterAuthError(
			"[# Drizzle Adapter]: Drizzle's Effect databases (such as drizzle-orm/effect-postgres) aren't supported. Their queries are Effects, not Promises. Pass a Drizzle database whose queries return Promises.",
		);
	}
}
