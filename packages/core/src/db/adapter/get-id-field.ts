import { base64Url } from "@better-auth/utils/base64";
import { hex } from "@better-auth/utils/hex";
import { logger } from "../../env";
import type { BetterAuthOptions } from "../../types";
import { generateId as defaultGenerateId } from "../../utils/id";
import type { BetterAuthDBSchema, DBFieldAttribute } from "../type";
import { initGetDefaultModelName } from "./get-default-model-name";

let warnedSerialDeterministicId = false;
let warnedIdentityOnlySerialId = false;

/**
 * Reports whether an adapter uses SQL Server `IDENTITY` columns for
 * `generateId: "serial"`, which reject explicit numeric primary keys unless
 * `IDENTITY_INSERT` is enabled per table.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export function isIdentityOnlySerialAdapter(
	adapterOptions: Record<string, unknown> | undefined,
): boolean {
	return (
		adapterOptions?.type === "mssql" || adapterOptions?.provider === "sqlserver"
	);
}

/**
 * Encodes a digest as a primary key that the configured
 * `advanced.database.generateId` strategy keeps when the record is created
 * with `forceAllowId`.
 *
 * Single-use records key their row by an id derived from the value they
 * guard, so a duplicate insert is the first-writer-wins gate. The id field
 * replaces a forced id that does not fit the strategy with a fresh one, which
 * would let every insert win. Under `"uuid"` the first 16 bytes are formatted
 * with version 5 and RFC 9562 variant bits, the shape the id field accepts.
 * Other string strategies get the base64url digest.
 *
 * Under `"serial"`, callers that guard an isolated table (such as
 * `oauthClientAssertion`) can pass `allowSerialNumericId: true` to map the
 * first 4 bytes to a negative signed 32-bit integer in `[-2147483647, -1]`,
 * staying disjoint from positive auto-increment sequences and stable across
 * secret rotation. Because this 31-bit key space is shared across live rows in
 * that table, callers should use unpredictable per-request identifiers; any
 * live-row collision fails closed as already used. On SQL Server `IDENTITY`
 * columns (`mssql` / `sqlserver`), explicit numeric ids are rejected by the
 * database, so this falls back to the base64url digest and logs a warning once
 * per process. Callers that do not opt in keep the base64url fallback and
 * warning so shared tables with predictable keys are not exposed to 31-bit
 * primary-key collisions.
 *
 * When the adapter reports an ObjectId id column for `model` (Prisma with
 * `@db.ObjectId`), the first 12 bytes become 24 hex characters, the only id
 * that column accepts. Every other column keeps the strategy's encoding.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 * @param digest - A hash of the guarded value, at least 16 bytes long.
 * @param target - The adapter the record is written through and its model.
 * Optional so plugins built against an older core keep working.
 */
export function encodeDeterministicId(
	digest: Uint8Array,
	options: Pick<BetterAuthOptions, "advanced">,
	target?: {
		adapter: { options?: Record<string, unknown> | undefined };
		model: string;
		allowSerialNumericId?: boolean | undefined;
	},
): string {
	if (digest.byteLength < 16) {
		throw new RangeError(
			"encodeDeterministicId requires at least 16 digest bytes",
		);
	}
	const usesObjectIdKey = target?.adapter.options?.usesObjectIdKey;
	if (typeof usesObjectIdKey === "function" && usesObjectIdKey(target?.model)) {
		return hex.encode(digest.slice(0, 12));
	}
	const generateId = options.advanced?.database?.generateId;
	if (generateId === "serial") {
		if (!target?.allowSerialNumericId) {
			if (!warnedSerialDeterministicId) {
				warnedSerialDeterministicId = true;
				logger.warn(
					'Single-use checks (such as SAML assertion IDs and DPoP proofs) need string ids and are not enforced with `advanced.database.generateId: "serial"`.',
				);
			}
			return base64Url.encode(digest, { padding: false });
		}
		if (isIdentityOnlySerialAdapter(target.adapter.options)) {
			if (!warnedIdentityOnlySerialId) {
				warnedIdentityOnlySerialId = true;
				logger.warn(
					'Single-use checks for `private_key_jwt` assertions are not enforced with `advanced.database.generateId: "serial"` on SQL Server IDENTITY columns.',
				);
			}
			return base64Url.encode(digest, { padding: false });
		}
		const view = new DataView(
			digest.buffer,
			digest.byteOffset,
			digest.byteLength,
		);
		const magnitude = 1 + (view.getUint32(0, false) % 0x7fffffff);
		return String(-magnitude);
	}
	if (generateId !== "uuid") {
		return base64Url.encode(digest, { padding: false });
	}
	const bytes = digest.slice(0, 16);
	bytes[6] = (bytes[6]! & 0x0f) | 0x50;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const value = hex.encode(bytes);
	return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

/**
 * Lists the ids a derived record may be stored under, in the order to try
 * them, starting with the `encodeDeterministicId` id that earlier releases
 * stored.
 *
 * A base64url id of a full digest is 43 characters, longer than the
 * `varchar(36)` id column the CLI generates for MySQL and SQL Server, so it is
 * followed by its first 36 characters. Those characters are the id those
 * databases keep when they truncate instead of rejecting, and the id a newer
 * release stores where the full id is rejected. Every other database keeps the
 * full id, so releases that predate the shorter id still collide with it.
 *
 * @internal Shared by Better Auth packages; not a supported public API.
 */
export function encodeDeterministicIdCandidates(
	...args: Parameters<typeof encodeDeterministicId>
): [string] | [string, string] {
	const id = encodeDeterministicId(...args);
	// A serial integer column never holds a 36-character base64url prefix, and
	// querying one fails on databases that type-check the integer.
	return id.length > 36 && args[1].advanced?.database?.generateId !== "serial"
		? [id, id.slice(0, 36)]
		: [id];
}

export const initGetIdField = ({
	usePlural,
	schema,
	disableIdGeneration,
	options,
	customIdGenerator,
	supportsUUIDs,
}: {
	usePlural?: boolean;
	schema: BetterAuthDBSchema;
	options: BetterAuthOptions;
	disableIdGeneration?: boolean;
	customIdGenerator?: ((props: { model: string }) => string) | undefined;
	supportsUUIDs?: boolean;
}) => {
	const getDefaultModelName = initGetDefaultModelName({
		usePlural: usePlural,
		schema,
	});

	const idField = ({
		customModelName,
		forceAllowId,
	}: {
		customModelName?: string;
		forceAllowId?: boolean;
	}) => {
		const useNumberId = options.advanced?.database?.generateId === "serial";
		const useUUIDs = options.advanced?.database?.generateId === "uuid";

		const shouldGenerateId: boolean = (() => {
			if (disableIdGeneration) {
				return false;
			} else if (useNumberId && !forceAllowId) {
				// if force allow is true, then we should be using their custom provided id.
				return false;
			} else if (useUUIDs) {
				// should only generate UUIDs via JS if the database doesn't support natively generating UUIDs.
				return !supportsUUIDs;
			} else {
				return true;
			}
		})();

		const model = getDefaultModelName(customModelName ?? "id");
		return {
			type: useNumberId ? "number" : "string",
			required: shouldGenerateId ? true : false,
			...(shouldGenerateId
				? {
						defaultValue() {
							if (disableIdGeneration) return undefined;
							const generateId = options.advanced?.database?.generateId;

							// let the database handle id generation
							if (generateId === false || generateId === "serial")
								return undefined;

							// user-provided function takes highest priority
							if (typeof generateId === "function") {
								return generateId({
									model,
								});
							}

							// user-provided "uuid" option
							if (generateId === "uuid") {
								return crypto.randomUUID();
							}

							// database adapter-level custom id generator
							if (customIdGenerator) {
								return customIdGenerator({ model });
							}

							// fallback to default id generation
							return defaultGenerateId();
						},
					}
				: {}),
			transform: {
				input: (value) => {
					// Uncomment if need to debug id transformation
					// console.log(`transforming id: `, {
					// 	id: value,
					// 	...(useNumberId ? { useNumberId } : {}),
					// 	...(useUUIDs ? { useUUIDs } : {}),
					// 	...(forceAllowId ? { forceAllowId } : {}),
					// });
					if (!value) return undefined;

					if (useNumberId) {
						const numberValue = Number(value);
						// if invalid number, fallback to DB generated number id.
						if (isNaN(numberValue)) {
							return undefined;
						}
						return numberValue;
					}

					if (useUUIDs) {
						// if it's generated by us, then we should return the value as is.
						if (shouldGenerateId && !forceAllowId) return value;
						if (disableIdGeneration) return undefined;
						// if forceAllowId is true, it means we should be using the ID provided during the adapter call.
						if (forceAllowId && typeof value === "string") {
							const uuidRegex =
								/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
							if (uuidRegex.test(value)) {
								return value;
							} else {
								const err = new Error();
								const stack = err.stack
									?.split("\n")
									.filter((_, i) => i !== 1)
									.join("\n")
									.replace("Error:", "");
								logger.warn(
									"[Adapter Factory] - Invalid UUID value for field `id` provided when `forceAllowId` is true. Generating a new UUID.",
									stack,
								);
							}
						}
						// if DB will handle UUID generation, then we should return undefined.
						if (supportsUUIDs) return undefined;
						// if the value is not a string, and the database doesn't support generating it's own UUIDs, then we should be generating the UUID.
						if (typeof value !== "string" && !supportsUUIDs) {
							return crypto.randomUUID();
						}
						return undefined;
					}

					return value;
				},
				output: (value) => {
					if (!value) return undefined;
					return String(value);
				},
			},
		} satisfies DBFieldAttribute;
	};

	return idField;
};
