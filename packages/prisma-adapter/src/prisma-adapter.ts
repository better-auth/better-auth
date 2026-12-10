import type { Awaitable, BetterAuthOptions } from "@better-auth/core";
import type {
	AdapterFactoryCustomizeAdapterCreator,
	AdapterFactoryOptions,
	DBAdapter,
	DBAdapterDebugLogOption,
	JoinConfig,
	Where,
} from "@better-auth/core/db/adapter";
import { createAdapterFactory } from "@better-auth/core/db/adapter";
import {
	checksSchema,
	createSchemaCheck,
	registerSchemaCheck,
} from "@better-auth/core/db/internal";
import { BetterAuthError } from "@better-auth/core/error";
import {
	findObjectIdModels,
	findPrismaSchemaProblems,
	readPrismaDataModel,
} from "./schema-check";

export interface PrismaConfig {
	/**
	 * Database provider.
	 */
	provider:
		| "sqlite"
		| "cockroachdb"
		| "mysql"
		| "postgresql"
		| "sqlserver"
		| "mongodb";

	/**
	 * Enable debug logs for the adapter
	 *
	 * @default false
	 */
	debugLogs?: DBAdapterDebugLogOption | undefined;

	/**
	 * Use plural table names
	 *
	 * @default false
	 */
	usePlural?: boolean | undefined;

	/**
	 * Whether to execute multiple operations in a transaction.
	 *
	 * If the database doesn't support transactions,
	 * set this to `false` and operations will be executed sequentially.
	 * @default false
	 */
	transaction?: boolean | undefined;
}

interface PrismaClient {}

// Prisma raises `P2025` for every "record not found" surface area we care
// about (`update`, `delete`, and `incrementOne`) with the actual cause
// distinguishable via `meta.cause` (e.g. "Record to update not found." vs
// "Record to delete does not exist."). Match on the code alone: any other
// failure (constraint, connection, permission) must propagate so the caller
// sees a real error rather than a silent `null`/no-op.
function isPrismaNotFoundError(e: any): boolean {
	return e?.code === "P2025";
}

// Bounds the retries of a NULL-safe increment that keeps losing races.
const MAX_INCREMENT_ATTEMPTS = 5;
// Bounds exhaustive NULL-state enumeration inside a MySQL transaction where
// REPEATABLE READ prevents fresh snapshot reads.
const MAX_STALE_READ_ENUM_COUNTERS = 4;

type PrismaClientInternal = {
	$transaction: (
		callback: (db: PrismaClient) => Awaitable<any>,
		options?: { isolationLevel?: string },
	) => Promise<any>;
} & {
	[model: string]: {
		create: (data: any) => Promise<any>;
		findFirst: (data: any) => Promise<any>;
		findMany: (data: any) => Promise<any>;
		update: (data: any) => Promise<any>;
		updateMany: (data: any) => Promise<any>;
		delete: (data: any) => Promise<any>;
		[key: string]: any;
	};
};

export const prismaAdapter = (prisma: PrismaClient, config: PrismaConfig) => {
	const objectIdModels = findObjectIdModels(readPrismaDataModel(prisma));
	let lazyOptions: BetterAuthOptions | null = null;
	const createCustomAdapter =
		(
			prisma: PrismaClient,
			inTransaction = false,
		): AdapterFactoryCustomizeAdapterCreator =>
		({
			getFieldName,
			getModelName,
			getFieldAttributes,
			getDefaultModelName,
			schema,
		}) => {
			const db = prisma as PrismaClientInternal;

			const convertSelect = (
				select: string[] | undefined,
				model: string,
				join?: JoinConfig | undefined,
			) => {
				if (!select && !join) return undefined;

				const result: Record<string, Record<string, any> | boolean> = {};

				if (select) {
					for (const field of select) {
						result[getFieldName({ model, field })] = true;
					}
				}

				if (join) {
					// when joining that has a limit, we need to use Prisma's `select` syntax to append the limit to the field
					// because of such, it also means we need to select all base-model fields as well
					// should check if `select` is not provided, because then we should select all base-model fields
					if (!select) {
						const fields = schema[getDefaultModelName(model)]?.fields || {};
						fields.id = { type: "string" }; // make sure there is at least an id field
						for (const field of Object.keys(fields)) {
							result[getFieldName({ model, field })] = true;
						}
					}

					for (const [joinModel, joinAttr] of Object.entries(join)) {
						const key = getJoinKeyName(
							model,
							joinAttr.modelKey ?? joinModel,
							schema,
						);
						if (joinAttr.relation === "one-to-one") {
							result[key] = true;
						} else {
							result[key] = { take: joinAttr.limit };
						}
					}
				}

				return result;
			};

			/**
			 * Build the join key name based on whether the foreign field is unique or not.
			 * If unique, use singular. Otherwise, pluralize (add 's').
			 */
			const getJoinKeyName = (
				baseModel: string,
				joinedModel: string,
				schema: any,
			): string => {
				try {
					const defaultBaseModelName = getDefaultModelName(baseModel);
					const defaultJoinedModelName = getDefaultModelName(joinedModel);
					const key = getModelName(joinedModel).toLowerCase();

					// First, check if the joined model has FKs to the base model (forward join)
					let foreignKeys = Object.entries(
						schema[defaultJoinedModelName]?.fields || {},
					).filter(
						([_field, fieldAttributes]: any) =>
							fieldAttributes.references?.model === defaultBaseModelName,
					);

					if (foreignKeys.length > 0) {
						// Forward join: joined model has FK to base model
						// This is typically a one-to-many relationship (plural)
						// Unless the FK is unique, then it's one-to-one (singular)
						const [_foreignKey, foreignKeyAttributes] = foreignKeys[0] as any;
						// Only check if field is explicitly marked as unique
						const isUnique = foreignKeyAttributes?.unique === true;
						return isUnique || config.usePlural === true ? key : `${key}s`;
					}

					// Check backwards: does the base model have FKs to the joined model?
					foreignKeys = Object.entries(
						schema[defaultBaseModelName]?.fields || {},
					).filter(
						([_field, fieldAttributes]: any) =>
							fieldAttributes.references?.model === defaultJoinedModelName,
					);

					if (foreignKeys.length > 0) {
						return key;
					}
				} catch {
					// Fallback to pluralizing if we can't determine uniqueness
				}
				return `${getModelName(joinedModel).toLowerCase()}s`;
			};
			function operatorToPrismaOperator(operator: string) {
				switch (operator) {
					case "starts_with":
						return "startsWith";
					case "ends_with":
						return "endsWith";
					case "ne":
						return "not";
					case "not_in":
						return "notIn";
					default:
						return operator;
				}
			}
			// Only postgresql and mongodb honor Prisma's `mode`, and only on strings.
			const isInsensitiveForPrisma = (w: Where) =>
				w.mode === "insensitive" &&
				(config.provider === "postgresql" || config.provider === "mongodb") &&
				(typeof w.value === "string" ||
					(Array.isArray(w.value) &&
						w.value.every((v) => typeof v === "string")));
			// Only a case-sensitive AND equality on a non-null id can become the
			// flat `WhereUniqueInput` key that `update()` and `delete()` require.
			const isIdEquality = (w: Where) =>
				w.field === "id" &&
				(w.operator === "eq" || !w.operator) &&
				w.connector !== "OR" &&
				w.value !== null &&
				w.value !== undefined &&
				!isInsensitiveForPrisma(w);
			const hasRootUniqueWhereCondition = (
				model: string,
				where?: Where[] | undefined,
			) => {
				if (!where?.length) {
					return false;
				}

				return where.some((condition) => {
					if (condition.connector === "OR") {
						return false;
					}

					if (condition.operator && condition.operator !== "eq") {
						return false;
					}

					if (isInsensitiveForPrisma(condition)) {
						return false;
					}

					// A unique column can hold many nulls, so `null` selects no single row.
					if (condition.value === null) {
						return false;
					}

					if (condition.field === "id") {
						return true;
					}

					return (
						getFieldAttributes({
							model,
							field: condition.field,
						})?.unique === true
					);
				});
			};
			const convertWhereClause = ({
				action,
				model,
				where,
			}: {
				model: string;
				where?: Where[] | undefined;
				action:
					| "create"
					| "update"
					| "delete"
					| "findOne"
					| "findMany"
					| "count"
					| "updateMany"
					| "deleteMany";
			}) => {
				if (!where || !where.length) return {};
				const isNullableField = (field: string) =>
					getFieldAttributes({ model, field })?.required !== true;
				// Prisma on MongoDB matches `null` only against stored nulls, but
				// optional fields left out on create are unset, so `eq null` must
				// also match `isSet: false`.
				const isMongoNullMatch = (w: Where) =>
					config.provider === "mongodb" &&
					w.value === null &&
					(w.operator === "eq" || !w.operator) &&
					isNullableField(w.field);
				const buildSingleCondition = (w: Where) => {
					const fieldName = getFieldName({ model, field: w.field });
					const isInsensitive = isInsensitiveForPrisma(w);
					const modeFilter = isInsensitive ? { mode: "insensitive" } : {};
					// Prisma's MongoDB connector builds `$regexMatch` patterns from these values unescaped.
					// Range operators compare string order instead.
					const usesRegex =
						config.provider === "mongodb" &&
						(w.operator === "contains" ||
							w.operator === "starts_with" ||
							w.operator === "ends_with" ||
							(isInsensitive &&
								(!w.operator ||
									w.operator === "eq" ||
									w.operator === "ne" ||
									w.operator === "in" ||
									w.operator === "not_in")));
					const toPrismaValue = (v: unknown) =>
						usesRegex && typeof v === "string"
							? v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
							: v;

					// Special handling for Prisma null semantics, for non-nullable fields this is a tautology. Skip condition.
					if (w.operator === "ne" && w.value === null) {
						return isNullableField(w.field)
							? { [fieldName]: { not: null } }
							: {};
					}
					if (isMongoNullMatch(w)) {
						return {
							OR: [{ [fieldName]: null }, { [fieldName]: { isSet: false } }],
						};
					}
					if (
						(w.operator === "in" || w.operator === "not_in") &&
						Array.isArray(w.value)
					) {
						const filtered = w.value.filter((v) => v != null);
						if (filtered.length === 0) {
							if (w.operator === "in") {
								return {
									AND: [
										{ [fieldName]: { equals: "__never__" } },
										{ [fieldName]: { not: "__never__" } },
									],
								};
							} else {
								return {};
							}
						}
						const prismaOp = operatorToPrismaOperator(w.operator);
						return {
							[fieldName]: {
								[prismaOp]: filtered.map(toPrismaValue),
								...modeFilter,
							},
						};
					}
					if (w.operator === "eq" || !w.operator) {
						return {
							[fieldName]: { equals: toPrismaValue(w.value), ...modeFilter },
						};
					}

					if (w.operator === "ne") {
						return {
							[fieldName]: {
								not: { equals: toPrismaValue(w.value) },
								...modeFilter,
							},
						};
					}

					const prismaOp = operatorToPrismaOperator(w.operator);
					return {
						[fieldName]: { [prismaOp]: toPrismaValue(w.value), ...modeFilter },
					};
				};

				// Special handling for update actions: extract AND conditions with eq operator to root level
				// Prisma's update() uses WhereUniqueInput which requires flat values (e.g. { id: "..." })
				// not filter objects (e.g. { id: { equals: "..." } })
				if (action === "update") {
					const and = where.filter(
						(w) => w.connector === "AND" || !w.connector,
					);
					const or = where.filter((w) => w.connector === "OR");

					// Separate AND conditions into simple eq (can extract) and complex (must stay in AND).
					// A flat value is a case-sensitive match, so insensitive eq stays in AND.
					// `WhereUniqueInput` rejects `null` for a unique field.
					const isSimple = (w: Where) =>
						(w.operator === "eq" || !w.operator) &&
						w.value !== null &&
						!isInsensitiveForPrisma(w);
					const andSimple = and.filter(isSimple);
					const andComplex = and.filter((w) => !isSimple(w));

					const andComplexClause = andComplex.map((w) =>
						buildSingleCondition(w),
					);
					const orClause = or.map((w) => buildSingleCondition(w));

					// Extract simple equality AND conditions to root level as flat values.
					// A second equality on the same field stays in AND instead of
					// replacing the first one.
					const result: Record<string, any> = {};
					for (const w of andSimple) {
						const fieldName = getFieldName({ model, field: w.field });
						if (fieldName in result) {
							andComplexClause.push(buildSingleCondition(w));
						} else {
							result[fieldName] = w.value;
						}
					}
					// Keep complex AND conditions in AND array
					if (andComplexClause.length > 0) {
						result.AND = andComplexClause;
					}
					if (orClause.length > 0) {
						result.OR = orClause;
					}
					return result;
				}

				// Special handling for delete actions: extract id to root level as flat value
				// Prisma's delete() uses WhereUniqueInput which requires flat values (e.g. { id: "..." })
				if (action === "delete") {
					const idCondition = where.find(isIdEquality);
					if (idCondition) {
						const idFieldName = getFieldName({ model, field: "id" });
						const remainingWhere = where.filter((w) => w !== idCondition);

						if (remainingWhere.length === 0) {
							return { [idFieldName]: idCondition.value };
						}

						const and = remainingWhere.filter(
							(w) => w.connector === "AND" || !w.connector,
						);
						const or = remainingWhere.filter((w) => w.connector === "OR");
						const andClause = and.map((w) => buildSingleCondition(w));
						const orClause = or.map((w) => buildSingleCondition(w));

						const result: Record<string, any> = {
							[idFieldName]: idCondition.value,
						};
						if (andClause.length > 0) {
							result.AND = andClause;
						}
						if (orClause.length > 0) {
							result.OR = orClause;
						}
						return result;
					}
				}

				if (where.length === 1) {
					const w = where[0]!;
					if (!w) {
						return;
					}
					return buildSingleCondition(w);
				}
				const and = where.filter((w) => w.connector === "AND" || !w.connector);
				const or = where.filter((w) => w.connector === "OR");
				const andClause = and.map((w) => buildSingleCondition(w));
				const orClause = or.map((w) => buildSingleCondition(w));

				return {
					...(andClause.length ? { AND: andClause } : {}),
					...(orClause.length ? { OR: orClause } : {}),
				};
			};
			// Deletes the first row `where` selects and returns it, or returns null.
			// The delete repeats `where` with the selected id, so it removes at most
			// that row and only while it still matches.
			const deleteSelectedRow = async (
				client: PrismaClientInternal,
				model: string,
				modelKey: string,
				where: Where[],
			): Promise<Record<string, unknown> | null> => {
				const target = await client[model]!.findFirst({
					where: convertWhereClause({
						model: modelKey,
						where,
						action: "findOne",
					}),
				});
				if (!target) return null;
				const idField = getFieldName({ model: modelKey, field: "id" });
				const result = await client[model]!.deleteMany({
					where: convertWhereClause({
						model: modelKey,
						where: [
							...where,
							{
								field: "id",
								value: target[idField] ?? target.id,
								operator: "eq",
								connector: "AND",
								mode: "sensitive",
							},
						],
						action: "deleteMany",
					}),
				});
				return result?.count > 0 ? target : null;
			};

			return {
				async create({ model, modelKey = model, data: values, select }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					const result = await db[model].create({
						data: values,
						select: convertSelect(select, modelKey),
					});
					return result;
				},
				async findOne({ model, modelKey = model, where, select, join }) {
					// this is just "JoinOption" type because we disabled join transformation in adapter config
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "findOne",
					});
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}

					// transform join keys to use Prisma expected field names
					const map = new Map<string, string>();
					for (const [joinModel, joinAttr] of Object.entries(join ?? {})) {
						const key = getJoinKeyName(
							modelKey,
							joinAttr.modelKey ?? joinModel,
							schema,
						);
						map.set(key, joinModel);
					}

					const selects = convertSelect(select, modelKey, join);

					const result = await db[model].findFirst({
						where: whereClause,
						select: selects,
					});

					// transform the resulting `include` items to use better-auth expected field names
					if (join && result) {
						for (const [includeKey, originalKey] of map.entries()) {
							if (includeKey === originalKey) continue;
							if (includeKey in result) {
								result[originalKey] = result[includeKey];
								delete result[includeKey];
							}
						}
					}
					return result;
				},
				async findMany({
					model,
					modelKey = model,
					where,
					limit,
					select,
					offset,
					sortBy,
					join,
				}) {
					// this is just "JoinOption" type because we disabled join transformation in adapter config
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "findMany",
					});
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					// transform join keys to use Prisma expected field names
					const map = new Map<string, string>();
					if (join) {
						for (const [joinModel, joinAttr] of Object.entries(join)) {
							const key = getJoinKeyName(
								modelKey,
								joinAttr.modelKey ?? joinModel,
								schema,
							);
							map.set(key, joinModel);
						}
					}

					const selects = convertSelect(select, modelKey, join);

					const result = await db[model].findMany({
						where: whereClause,
						take: limit || 100,
						skip: offset || 0,
						...(sortBy?.field
							? {
									orderBy: {
										[getFieldName({ model: modelKey, field: sortBy.field })]:
											sortBy.direction === "desc" ? "desc" : "asc",
									},
								}
							: {}),
						select: selects,
					});

					// transform the resulting join items to use better-auth expected field names
					if (join && Array.isArray(result)) {
						for (const item of result) {
							for (const [includeKey, originalKey] of map.entries()) {
								if (includeKey === originalKey) continue;
								if (includeKey in item) {
									item[originalKey] = item[includeKey];
									delete item[includeKey];
								}
							}
						}
					}

					return result;
				},
				async count({ model, modelKey = model, where }) {
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "count",
					});
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					return await db[model].count({
						where: whereClause,
					});
				},
				async update({ model, modelKey = model, where, update }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					const hasRootUniqueCondition = hasRootUniqueWhereCondition(
						modelKey,
						where,
					);
					if (!hasRootUniqueCondition) {
						const whereClause = convertWhereClause({
							model: modelKey,
							where,
							action: "updateMany",
						});
						// `update` targets one row. Write only the row found here, still
						// guarded by the filter, and read it back by ID, because the
						// update can change a filtered field.
						const matched = await db[model].findFirst({
							where: whereClause,
						});
						if (!matched) {
							return null;
						}
						const idField = getFieldName({ model: modelKey, field: "id" });
						const result = await db[model].updateMany({
							where: { AND: [whereClause, { [idField]: matched[idField] }] },
							data: update,
						});
						if (!result?.count) {
							return null;
						}
						return await db[model].findFirst({
							where: {
								[idField]:
									(update as Record<string, unknown>)[idField] ??
									matched[idField],
							},
						});
					}
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "update",
					});

					// `prisma.model.update` requires a WhereUniqueInput but still
					// applies any non-unique predicates as guards before mutating
					// the row. When those guards exclude the row (e.g. a CAS like
					// `WHERE id = ? AND revoked IS NULL` losing the race, or the
					// row simply not existing) Prisma raises P2025 rather than
					// silently returning the row. Surface that as `null` so every
					// adapter — Kysely's RETURNING/OUTPUT paths, this one, the
					// in-memory adapter — agree on the "guarded update matched no
					// row" signal. `incrementOne` and `delete` already convert
					// P2025 the same way.
					try {
						return await db[model].update({
							where: whereClause,
							data: update,
						});
					} catch (e: any) {
						if (isPrismaNotFoundError(e)) return null;
						throw e;
					}
				},
				async updateMany({ model, modelKey = model, where, update }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "updateMany",
					});
					const result = await db[model].updateMany({
						where: whereClause,
						data: update,
					});
					return result ? (result.count as number) : 0;
				},
				async delete({ model, modelKey = model, where }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}
					// Prisma's delete() requires a WhereUniqueInput (unique/primary key field).
					// When deleting by non-unique fields (e.g. identifier), fall back to deleteMany.
					if (!where?.some((w) => w.field === "id")) {
						const whereClause = convertWhereClause({
							model: modelKey,
							where,
							action: "deleteMany",
						});
						await db[model].deleteMany({
							where: whereClause,
						});
						return;
					}
					// Any other `id` condition, such as `id` not equal to a value, still
					// deletes a single record: the first one the predicate selects.
					if (!where.some(isIdEquality)) {
						const deleteSelected = (tx: PrismaClient) =>
							deleteSelectedRow(
								tx as PrismaClientInternal,
								model,
								modelKey,
								where,
							);
						await (inTransaction || typeof db.$transaction !== "function"
							? deleteSelected(db)
							: db.$transaction(deleteSelected));
						return;
					}
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "delete",
					});
					try {
						await db[model].delete({
							where: whereClause,
						});
					} catch (e: any) {
						// Deletes are idempotent: a missing row is a no-op. Any other
						// failure must propagate instead of reporting success.
						if (isPrismaNotFoundError(e)) return;
						throw e;
					}
				},
				async deleteMany({ model, modelKey = model, where }) {
					const whereClause = convertWhereClause({
						model: modelKey,
						where,
						action: "deleteMany",
					});
					const result = await db[model]!.deleteMany({
						where: whereClause,
					});
					return result ? (result.count as number) : 0;
				},
				async consumeOne({ model, modelKey = model, where }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}

					// `prisma.model.delete` requires a WhereUniqueInput. When the
					// caller keys on the primary key we get a single round trip;
					// otherwise we fall back to find-then-deleteMany inside a
					// transaction. deleteMany rechecks the original predicate with the
					// selected id so we do not delete a row that stopped matching.
					// FIXME(consume-one-prisma-locking): Prisma has no portable
					// row-locking API for findFirst. Add provider-specific locking
					// when a breaking adapter contract can expose it cleanly.
					if (where?.some(isIdEquality)) {
						const whereClause = convertWhereClause({
							model: modelKey,
							where,
							action: "delete",
						});
						try {
							const row = await db[model].delete({ where: whereClause });
							return (row as any) ?? null;
						} catch (e: any) {
							if (isPrismaNotFoundError(e)) return null;
							throw e;
						}
					}

					const claimFromTransaction = (tx: PrismaClient) =>
						deleteSelectedRow(
							tx as PrismaClientInternal,
							model,
							modelKey,
							where ?? [],
						);
					return inTransaction || typeof db.$transaction !== "function"
						? claimFromTransaction(db)
						: db.$transaction(claimFromTransaction);
				},
				async incrementOne({ model, modelKey = model, where, increment, set }) {
					if (!db[model]) {
						throw new BetterAuthError(
							`Model ${model} does not exist in the database. If you haven't generated the Prisma client, you need to run 'npx prisma generate'`,
						);
					}

					// Prisma applies `{ [field]: { increment: delta } }` server-side, so
					// the read of the current value and the write of `value + delta`
					// happen in a single statement. The contract mutates at most one
					// row, so we resolve a single target id and key the write on it the
					// same way `consumeOne` does, never `updateMany`.
					const data: Record<string, unknown> = { ...(set ?? {}) };
					for (const [field, delta] of Object.entries(increment)) {
						data[field] = { increment: delta };
					}

					// `prisma.model.update` requires a WhereUniqueInput and returns the
					// mutated row. When the caller keys on the primary key we update in a
					// single round trip; otherwise we resolve the target id inside a
					// transaction and update by id. Either way the original guard stays in
					// the where, so a racer that invalidated it (e.g. remaining dropped to
					// 0) yields P2025 and we report no mutation.
					const hasIdEquality = where?.some(isIdEquality);
					const idField = getFieldName({ model: modelKey, field: "id" });
					// `{ increment }` leaves a NULL counter NULL, so counters the
					// schema allows to be NULL need a separate first write. The keys
					// are already column names, and one field's column name can be
					// another field's logical name, so match fields by column.
					const fields = schema[getDefaultModelName(modelKey)]?.fields ?? {};
					const nullableCounters = Object.keys(increment).filter((column) =>
						Object.entries(fields).some(
							([field, attributes]) =>
								(attributes.fieldName || field) === column &&
								attributes.required === false,
						),
					);
					const isNull = (field: string) =>
						config.provider === "mongodb"
							? { OR: [{ [field]: null }, { [field]: { isSet: false } }] }
							: { [field]: null };
					const isNotNull = (field: string) => ({ [field]: { not: null } });
					const staleReads = inTransaction && config.provider === "mysql";
					const withConditions = (
						uniqueWhere: Record<string, unknown>,
						conditions: Record<string, unknown>[],
					) =>
						conditions.length === 0
							? uniqueWhere
							: {
									...uniqueWhere,
									AND: [
										...(Array.isArray(uniqueWhere.AND) ? uniqueWhere.AND : []),
										...conditions,
									],
								};

					const updateRow = async (
						client: PrismaClientInternal,
						uniqueWhere: Record<string, unknown>,
						rowData: Record<string, unknown>,
						rowId: unknown,
					): Promise<Record<string, unknown> | null> => {
						if (
							config.provider === "mysql" &&
							typeof client[model]!.updateMany === "function"
						) {
							// On MySQL (which lacks RETURNING), Prisma executes `update()` as
							// SELECT -> UPDATE -> SELECT. Under an ambient REPEATABLE READ
							// transaction, the pre-check SELECT can hit a stale snapshot and
							// ignore 0 affected rows from the guarded UPDATE. Checking
							// `updateMany().count` uses the actual UPDATE row count; when
							// positive, MySQL's own-writes-visible rule guarantees `findFirst`
							// by primary key returns the newly mutated row.
							const result = await client[model]!.updateMany({
								where: uniqueWhere,
								data: rowData,
							});
							if (!result || result.count === 0) return null;
							return (
								(await client[model]!.findFirst({
									where: { [idField]: rowId },
								})) ?? null
							);
						}
						try {
							return (
								(await client[model]!.update({
									where: uniqueWhere,
									data: rowData,
								})) ?? null
							);
						} catch (e: unknown) {
							if (isPrismaNotFoundError(e)) return null;
							throw e;
						}
					};
					const updateWithNullMask = (
						client: PrismaClientInternal,
						uniqueWhere: Record<string, unknown>,
						nullCounters: readonly string[],
						rowId: unknown,
					) => {
						// Start each NULL counter at its delta and increment the rest.
						const rowData = { ...data };
						for (const field of nullCounters) {
							rowData[field] = increment[field];
						}
						const nullSet = new Set(nullCounters);
						return updateRow(
							client,
							withConditions(
								uniqueWhere,
								nullableCounters.map((field) =>
									nullSet.has(field) ? isNull(field) : isNotNull(field),
								),
							),
							rowData,
							rowId,
						);
					};
					// The guarded single-row where and primary key, or null when no row matches.
					const resolveTargetWhere = async (
						client: PrismaClientInternal,
					): Promise<{
						uniqueWhere: Record<string, unknown>;
						rowId: unknown;
					} | null> => {
						if (hasIdEquality) {
							const uniqueWhere = convertWhereClause({
								model: modelKey,
								where,
								action: "update",
							});
							if (!uniqueWhere) return null;
							const idCondition = where?.find(isIdEquality);
							return {
								uniqueWhere,
								rowId: idCondition?.value,
							};
						}
						const target = await client[model]!.findFirst({
							where: convertWhereClause({
								model: modelKey,
								where,
								action: "findOne",
							}),
						});
						if (!target) return null;
						const rowId = target[idField] ?? target.id;
						const uniqueWhere = convertWhereClause({
							model: modelKey,
							where: [
								...where,
								{
									field: "id",
									value: rowId,
									operator: "eq",
									connector: "AND",
									mode: "sensitive",
								},
							],
							action: "update",
						});
						return uniqueWhere ? { uniqueWhere, rowId } : null;
					};

					const mutate = async (tx: PrismaClient) => {
						const client = tx as PrismaClientInternal;
						if (nullableCounters.length === 0) {
							const target = await resolveTargetWhere(client);
							return target
								? updateRow(client, target.uniqueWhere, data, target.rowId)
								: null;
						}
						if (staleReads) {
							const target = await resolveTargetWhere(client);
							if (!target) return null;
							const { uniqueWhere, rowId } = target;
							// A MySQL transaction opened by the caller reads from its
							// first snapshot, which can still show a row whose guard a
							// concurrent write broke. For a small number of nullable
							// counters, try each NULL state directly without relying on
							// stale reads; the first guarded write locks the row, so no
							// state matching means the guard no longer matches.
							if (nullableCounters.length <= MAX_STALE_READ_ENUM_COUNTERS) {
								const stateCount = 1 << nullableCounters.length;
								for (let mask = 0; mask < stateCount; mask++) {
									const nullCounters: string[] = [];
									for (let i = 0; i < nullableCounters.length; i++) {
										if ((mask & (1 << i)) !== 0) {
											nullCounters.push(nullableCounters[i]!);
										}
									}
									const updated = await updateWithNullMask(
										client,
										uniqueWhere,
										nullCounters,
										rowId,
									);
									if (updated) return updated;
								}
								return null;
							}
							// With many nullable counters, avoid 2^N updates: try
							// all-non-null, then all-null, then fall back to a single
							// snapshot-guided mask. Under MySQL REPEATABLE READ,
							// findFirst returns the same snapshot on every read, so a
							// miss means either the guard broke or the snapshot is stale.
							const allNonNull = await updateWithNullMask(
								client,
								uniqueWhere,
								[],
								rowId,
							);
							if (allNonNull) return allNonNull;
							const allNull = await updateWithNullMask(
								client,
								uniqueWhere,
								nullableCounters,
								rowId,
							);
							if (allNull) return allNull;
							const current = await client[model]!.findFirst({
								where: uniqueWhere,
							});
							if (!current) return null;
							const nullCounters = nullableCounters.filter(
								(field) => current[field] == null,
							);
							if (
								nullCounters.length === 0 ||
								nullCounters.length === nullableCounters.length
							) {
								return null;
							}
							return updateWithNullMask(
								client,
								uniqueWhere,
								nullCounters,
								rowId,
							);
						}
						// Each write is one guarded statement evaluated by the database
						// against the current row, so no attempt writes back a value
						// read earlier. Use a read only after the all-non-null fast
						// path misses so the number of writes stays O(1) regardless of
						// how many nullable counters are incremented.
						for (let attempt = 0; attempt < MAX_INCREMENT_ATTEMPTS; attempt++) {
							const target = await resolveTargetWhere(client);
							if (!target) return null;
							const { uniqueWhere, rowId } = target;
							// Usual case: every nullable counter already holds a number.
							const incremented = await updateWithNullMask(
								client,
								uniqueWhere,
								[],
								rowId,
							);
							if (incremented) return incremented;
							const current = await client[model]!.findFirst({
								where: uniqueWhere,
							});
							if (!current) return null;
							const nullCounters = nullableCounters.filter(
								(field) => current[field] == null,
							);
							// A counter became non-null after the first write: retry it.
							if (nullCounters.length === 0) continue;
							const initialized = await updateWithNullMask(
								client,
								uniqueWhere,
								nullCounters,
								rowId,
							);
							if (initialized) return initialized;
						}
						// Exhausted attempts can also mean the guard stopped matching,
						// which is a normal miss rather than contention.
						const target = await resolveTargetWhere(client);
						if (
							!target ||
							!(await client[model]!.findFirst({ where: target.uniqueWhere }))
						) {
							return null;
						}
						throw new BetterAuthError(
							"The Prisma adapter could not complete an atomic increment due to contention. Retry the operation.",
						);
					};

					if (
						hasIdEquality ||
						inTransaction ||
						typeof db.$transaction !== "function"
					) {
						return mutate(db);
					}
					// Under MySQL's default REPEATABLE READ, every read in the
					// transaction sees its first snapshot, so the retry could not see
					// a concurrent write that broke the guard and would report
					// contention instead of a miss. READ COMMITTED reads fresh rows.
					return config.provider === "mysql" && nullableCounters.length > 0
						? db.$transaction(mutate, { isolationLevel: "ReadCommitted" })
						: db.$transaction(mutate);
				},
				options: {
					...config,
					usesObjectIdKey: (model: string) =>
						objectIdModels.has(getModelName(model)),
				},
			};
		};

	let adapterOptions: AdapterFactoryOptions | null = null;
	adapterOptions = {
		config: {
			adapterId: "prisma",
			adapterName: "Prisma Adapter",
			usePlural: config.usePlural ?? false,
			debugLogs: config.debugLogs ?? false,
			supportsUUIDs: config.provider === "postgresql" ? true : false,
			supportsJSON: config.provider === "postgresql" ? true : false,
			supportsArrays:
				config.provider === "postgresql" || config.provider === "mongodb"
					? true
					: false,
			customTransformInput: ({ data, fieldAttributes }) => {
				// If it's a json field but with pure string value,
				// it's likely this was due to the past not having support for json.
				// we would instead store a stringified json value.
				// This code is here as a backwards compatibility measure to
				// parse it back to a json object.
				if (
					config.provider === "postgresql" &&
					fieldAttributes.type === "json" &&
					typeof data === "string"
				) {
					try {
						return JSON.parse(data);
					} catch {
						return data;
					}
				}
				return data;
			},
			customTransformOutput: ({ data, fieldAttributes }) => {
				// same as the customTransformInput, but for output.
				if (
					config.provider === "postgresql" &&
					fieldAttributes.type === "json" &&
					typeof data === "string"
				) {
					try {
						return JSON.parse(data);
					} catch {
						return data;
					}
				}
				return data;
			},
			transaction:
				(config.transaction ?? false)
					? (cb) =>
							(prisma as PrismaClientInternal).$transaction((tx) => {
								const adapter = createAdapterFactory({
									config: {
										...adapterOptions!.config,
										transaction: false,
									},
									adapter: createCustomAdapter(tx, true),
								})(lazyOptions!);
								return cb(adapter);
							})
					: false,
		},
		adapter: createCustomAdapter(prisma),
	};

	const adapter = createAdapterFactory(adapterOptions);
	return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
		lazyOptions = options;
		const instance = adapter(options);
		const dataModel = readPrismaDataModel(prisma);
		if (dataModel) {
			const schemaCheck = createSchemaCheck(
				() => findPrismaSchemaProblems(dataModel, options, config.usePlural),
				"prisma",
			);
			registerSchemaCheck(instance, schemaCheck, {
				runtimeEnabled: checksSchema(options),
			});
		}
		return instance;
	};
};
