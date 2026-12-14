import type { BetterAuthOptions } from "@better-auth/core";
import type {
	AdapterFactoryCustomizeAdapterCreator,
	AdapterFactoryOptions,
	DBAdapter,
	DBAdapterDebugLogOption,
	Where,
} from "@better-auth/core/db/adapter";
import { createAdapterFactory } from "@better-auth/core/db/adapter";
import {
	checksSchema,
	createSchemaCheck,
	registerSchemaCheck,
} from "@better-auth/core/db/internal";
import { logger } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import type { SQL } from "drizzle-orm";
import {
	and,
	asc,
	Column,
	count,
	desc,
	eq,
	inArray,
	is,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { fromDriverDate, toDriverDate } from "./date-columns";
import { getAffectedRowCount, getMySqlAffectedRows } from "./driver-result";
import type { RelationKeysByModel } from "./join-relation-key";
import {
	buildRelationKeysByModel,
	getOneToOneRelationKey,
} from "./join-relation-key";
import {
	applyWhereOperator,
	mysqlUnchangedRowWhere,
	mysqlUpdateReadWhere,
} from "./query-builders";
import { findDrizzleSchemaProblems } from "./schema-check";

export interface DB {
	[key: string]: any;
}

export interface DrizzleAdapterConfig {
	/**
	 * The schema object that defines the tables and fields
	 */
	schema?: Record<string, any> | undefined;
	/**
	 * The database provider
	 */
	provider: "pg" | "mysql" | "sqlite";
	/**
	 * If the table names in the schema are plural
	 * set this to true. For example, if the schema
	 * has an object with a key "users" instead of "user"
	 */
	usePlural?: boolean | undefined;
	/**
	 * Enable debug logs for the adapter
	 *
	 * @default false
	 */
	debugLogs?: DBAdapterDebugLogOption | undefined;
	/**
	 * By default snake case is used for table and field names
	 * when the CLI is used to generate the schema. If you want
	 * to use camel case, set this to true.
	 * @default false
	 */
	camelCase?: boolean | undefined;
	/**
	 * Whether to execute multiple operations in a transaction.
	 *
	 * If the database doesn't support transactions,
	 * set this to `false` and operations will be executed sequentially.
	 * @default false
	 */
	transaction?: boolean | undefined;
	/**
	 * Database schema namespace, used during the Better Auth CLI to generate the schema.
	 *
	 * Only applies to PostgreSQL. It will generate something like this:
	 *
	 * ```ts
	 * export const authSchema = pgSchema("auth");
	 *
	 * export const user = authSchema.table("user", {...});
	 * export const session = authSchema.table("session", {...});
	 * ```
	 *
	 * @example "auth"
	 * @default undefined
	 */
	schemaName?: string | undefined;
}

export const drizzleAdapter = (db: DB, config: DrizzleAdapterConfig) => {
	let lazyOptions: BetterAuthOptions | null = null;
	let mysqlNoIdWarned = false;
	let relationKeysByModel: RelationKeysByModel | undefined;
	const getRelationKeysByModel = () =>
		(relationKeysByModel ??= buildRelationKeysByModel(db._?.schema));
	const createCustomAdapter =
		(db: DB, inTransaction = false): AdapterFactoryCustomizeAdapterCreator =>
		({
			getFieldName,
			getDefaultFieldName,
			getDefaultModelName,
			options,
			schema: baSchema,
		}) => {
			if (
				config.provider === "mysql" &&
				options.advanced?.database?.generateId === false &&
				!mysqlNoIdWarned
			) {
				mysqlNoIdWarned = true;
				logger.warn(
					"[Drizzle Adapter] MySQL does not support INSERT...RETURNING. " +
						"With generateId set to false, the adapter uses best-effort fallback " +
						"strategies (unique columns, full-field match) to retrieve inserted rows. " +
						'For reliable behavior, use Better Auth\'s default ID generation, a custom generateId function, or generateId: "serial" for auto-increment.',
				);
			}

			function getSchema(model: string) {
				const schema = config.schema || db._.fullSchema;
				if (!schema) {
					throw new BetterAuthError(
						"Drizzle adapter failed to initialize. Schema not found. Please provide a schema object in the adapter options object.",
					);
				}
				const schemaModel = schema[model];
				if (!schemaModel) {
					throw new BetterAuthError(
						`[# Drizzle Adapter]: The model "${model}" was not found in the schema object. Please pass the schema directly to the adapter options.`,
					);
				}
				return schemaModel;
			}
			const withReturning = async (
				model: string,
				modelKey: string,
				builder: any,
				data: Record<string, any>,
				where?: Where[] | undefined,
			) => {
				if (config.provider !== "mysql") {
					const c = await builder.returning();
					return c[0];
				}
				// MySQL's `$returningId` ties generated ids to the insert statement.
				// Updates provide `where` and do not expose `$returningId`.
				const serialInsert =
					where === undefined &&
					options.advanced?.database?.generateId === "serial";
				const insertResult = serialInsert
					? await builder.$returningId().execute()
					: await builder.execute();
				const table = getSchema(model);
				const builderVal = builder.config?.values;
				if (where?.length) {
					// Drivers reporting changed rows (`-FOUND_ROWS`, PlanetScale) return 0
					// when the predicate matched but every assignment already held.
					// Lock so the read sees the current row rather than a REPEATABLE READ
					// snapshot; countless or matched writes re-read unlocked.
					if (getMySqlAffectedRows(insertResult) === 0) {
						const rows = await db
							.select()
							.from(table)
							.where(
								mysqlUnchangedRowWhere(
									table,
									convertWhereClause(where, model, modelKey),
									data,
								),
							)
							.for("update")
							.limit(1);
						return rows[0] ?? null;
					}
					const clause = convertWhereClause(
						mysqlUpdateReadWhere(where, data),
						model,
						modelKey,
					);
					const res = await db
						.select()
						.from(table)
						.where(...clause);
					return res[0];
				}

				const fetchInserted = async (tx: DB) => {
					// 1. Known id from the Drizzle builder internals
					const builderId = builderVal?.[0]?.id?.value;
					if (builderId) {
						const res = await tx
							.select()
							.from(table)
							.where(eq(table.id, builderId))
							.limit(1)
							.execute();
						return res[0] ?? null;
					}

					// 2. Known id from the data object
					if (data.id) {
						const res = await tx
							.select()
							.from(table)
							.where(eq(table.id, data.id))
							.limit(1)
							.execute();
						return res[0] ?? null;
					}

					// 3. Serial auto-increment: use the id returned by this insert.
					const insertId = serialInsert ? insertResult?.[0]?.id : undefined;
					if (insertId && table.id) {
						const res = await tx
							.select()
							.from(table)
							.where(eq(table.id, insertId))
							.limit(1)
							.execute();
						return res[0] ?? null;
					}

					// 4. Unique column lookup via Better Auth schema
					const modelSchema = baSchema[modelKey]?.fields;
					if (modelSchema) {
						for (const [fieldKey, fieldAttr] of Object.entries(modelSchema)) {
							if (!fieldAttr.unique) continue;
							const dbFieldName = getFieldName({
								model: modelKey,
								field: fieldKey,
							});
							const val = data[dbFieldName];
							if (val === undefined || val === null) continue;
							if (!table[dbFieldName]) continue;
							const res = await tx
								.select()
								.from(table)
								.where(eq(table[dbFieldName], val))
								.limit(1)
								.execute();
							if (res[0]) return res[0];
						}
					}

					// 5. Full-field match (last resort) — LIMIT 2 to detect ambiguity
					const conditions: SQL<unknown>[] = [];
					for (const [key, val] of Object.entries(data)) {
						if (val === undefined || !table[key]) continue;
						conditions.push(
							val === null ? isNull(table[key]) : eq(table[key], val),
						);
					}
					if (conditions.length > 0) {
						const combined = and(...conditions);
						if (combined) {
							const res = await tx
								.select()
								.from(table)
								.where(combined)
								.limit(2)
								.execute();
							if (res.length === 1) return res[0];
						}
					}

					logger.warn(
						`[Drizzle Adapter] Unable to safely identify the inserted "${model}" row on MySQL. ` +
							'Enable Better Auth ID generation or use generateId: "serial" for reliable behavior.',
					);
					return null;
				};

				return inTransaction
					? fetchInserted(db)
					: db.transaction(fetchInserted);
			};
			function convertWhereClause(
				where: Where[],
				model: string,
				modelKey: string,
				fieldsAlreadyMapped = false,
			) {
				const schemaModel = getSchema(model);
				const resolveColumn = (w: Where): Column => {
					const field = fieldsAlreadyMapped
						? w.field
						: getFieldName({
								model: modelKey,
								field: w.field,
							});
					const column: unknown = schemaModel[field];
					if (!is(column, Column)) {
						throw new BetterAuthError(
							`The field "${w.field}" does not exist in the schema for the model "${model}". Please update your schema.`,
						);
					}
					return column;
				};
				if (!where) return [];
				if (where.length === 1) {
					const w = where[0];
					if (!w) {
						return [];
					}
					return [applyWhereOperator(resolveColumn(w), w, config.provider)];
				}
				const andGroup = where.filter(
					(w) => w.connector === "AND" || !w.connector,
				);
				const orGroup = where.filter((w) => w.connector === "OR");

				const andClause = and(
					...andGroup.map((w) =>
						applyWhereOperator(resolveColumn(w), w, config.provider),
					),
				);
				const orClause = or(
					...orGroup.map((w) =>
						applyWhereOperator(resolveColumn(w), w, config.provider),
					),
				);

				if (andGroup.length && orGroup.length) {
					return [and(andClause!, orClause!)!];
				}
				if (andGroup.length) return [andClause!];
				if (orGroup.length) return [orClause!];
				return [];
			}
			function checkMissingFields(
				schema: Record<string, any>,
				model: string,
				values: Record<string, any>,
			) {
				if (!schema) {
					throw new BetterAuthError(
						"Drizzle adapter failed to initialize. Drizzle Schema not found. Please provide a schema object in the adapter options object.",
					);
				}
				for (const key in values) {
					let fieldName: string;
					try {
						fieldName = getFieldName({ model, field: key });
					} catch {
						fieldName = key;
					}
					if (!schema[fieldName]) {
						throw new BetterAuthError(
							`The field "${key}" does not exist in the "${model}" Drizzle schema. Please update your drizzle schema or re-generate using "npx auth@latest generate".`,
						);
					}
				}
			}

			/**
			 * Resolve the db.query key for a model.
			 *
			 * When `usePlural` is false (default), Better Auth uses singular model
			 * names like "user", but Drizzle's db.query is keyed by the schema
			 * export names (often plural like "users"). This function:
			 *
			 * 1. Tries the model name directly (works when schema keys match)
			 * 2. If usePlural is set, tries appending "s"
			 * 3. Falls back to scanning config.schema to find which db.query key
			 *    corresponds to the same table object
			 */
			function getQueryModel(model: string): string | null {
				if (!db.query) return null;
				if (db.query[model]) return model;

				if (config.usePlural) {
					const plural = `${model}s`;
					if (db.query[plural]) return plural;
				}

				if (config.schema) {
					const targetTable = config.schema[model];
					if (targetTable) {
						const fullSchema = db._.fullSchema;
						if (fullSchema) {
							for (const key of Object.keys(db.query)) {
								if (fullSchema[key] === targetTable) {
									return key;
								}
							}
						}
					}
				}

				return null;
			}

			function getJoinRelationKey(
				baseModel: string,
				joinModel: string,
				baseModelKey: string,
				joinModelKey: string,
				relationKeys: ReadonlySet<string> | undefined,
				isUnique: boolean,
			) {
				if (isUnique) {
					return getOneToOneRelationKey({
						baseModel,
						joinModel,
						baseModelKey,
						joinModelKey,
						relationKeys,
						schema: baSchema,
						getDefaultModelName,
					});
				}
				// Preserve the legacy Relations v1 generator rule: append "s" when usePlural is disabled.
				return config.usePlural ? joinModel : `${joinModel}s`;
			}

			return {
				async create({ model, modelKey = model, data: values }) {
					const table = getSchema(model);
					checkMissingFields(table, modelKey, values);
					const builder = db.insert(table).values(values);
					const returned = await withReturning(
						model,
						modelKey,
						builder,
						values,
					);
					return returned;
				},
				async findOne({ model, modelKey = model, where, select, join }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);

					if (join) {
						const queryModel = getQueryModel(model);
						if (!db.query || !queryModel) {
							logger.error(
								`[# Drizzle Adapter]: The model "${model}" was not found in the query object. Please update your Drizzle schema to include relations or re-generate using "npx auth@latest generate".`,
							);
							logger.info("Falling back to regular query");
						} else {
							let includes:
								| Record<string, { limit: number } | boolean>
								| undefined;

							const renamedJoinResults: { key: string; target: string }[] = [];
							const relationKeys = getRelationKeysByModel().get(queryModel);
							includes = {};
							const joinEntries = Object.entries(join);
							for (const [joinModel, joinAttr] of joinEntries) {
								const limit =
									joinAttr.limit ??
									options.advanced?.database?.defaultFindManyLimit ??
									100;
								const isUnique = joinAttr.relation === "one-to-one";
								const relationKey = getJoinRelationKey(
									model,
									joinModel,
									modelKey,
									joinAttr.modelKey ?? joinModel,
									relationKeys,
									isUnique,
								);
								includes[relationKey] = isUnique ? true : { limit };
								if (relationKey !== joinModel) {
									renamedJoinResults.push({
										key: relationKey,
										target: joinModel,
									});
								}
							}
							const query = db.query[queryModel].findFirst({
								where: clause[0],
								columns:
									select?.length && select.length > 0
										? select.reduce(
												(acc, field) => {
													acc[getFieldName({ model: modelKey, field })] = true;
													return acc;
												},
												{} as Record<string, boolean>,
											)
										: undefined,
								with: includes,
							});
							const res = await query;

							if (res) {
								for (const { key, target } of renamedJoinResults) {
									res[target] = res[key];
									delete res[key];
								}
							}
							return res;
						}
					}

					const query = db
						.select(
							select?.length && select.length > 0
								? select.reduce((acc, field) => {
										const fieldName = getFieldName({
											model: modelKey,
											field,
										});
										return {
											...acc,
											[fieldName]: table[fieldName],
										};
									}, {})
								: undefined,
						)
						.from(table)
						.where(...clause);

					const res = await query;

					if (!res.length) return null;
					return res[0];
				},
				async findMany({
					model,
					modelKey = model,
					where,
					sortBy,
					limit,
					select,
					offset,
					join,
				}) {
					const table = getSchema(model);
					const clause = where
						? convertWhereClause(where, model, modelKey)
						: [];
					const sortFn = sortBy?.direction === "desc" ? desc : asc;

					if (join) {
						const queryModel = getQueryModel(model);
						if (!db.query || !queryModel) {
							logger.error(
								`[# Drizzle Adapter]: The model "${model}" was not found in the query object. Please update your Drizzle schema to include relations or re-generate using "npx auth@latest generate".`,
							);
							logger.info("Falling back to regular query");
						} else {
							let includes:
								| Record<string, { limit: number } | boolean>
								| undefined;

							const renamedJoinResults: { key: string; target: string }[] = [];
							const relationKeys = getRelationKeysByModel().get(queryModel);
							includes = {};
							const joinEntries = Object.entries(join);
							for (const [joinModel, joinAttr] of joinEntries) {
								const isUnique = joinAttr.relation === "one-to-one";
								const limit =
									joinAttr.limit ??
									options.advanced?.database?.defaultFindManyLimit ??
									100;
								const relationKey = getJoinRelationKey(
									model,
									joinModel,
									modelKey,
									joinAttr.modelKey ?? joinModel,
									relationKeys,
									isUnique,
								);
								includes[relationKey] = isUnique ? true : { limit };
								if (relationKey !== joinModel) {
									renamedJoinResults.push({
										key: relationKey,
										target: joinModel,
									});
								}
							}
							let orderBy: SQL<unknown>[] | undefined = undefined;
							if (sortBy?.field) {
								orderBy = [
									sortFn(
										table[
											getFieldName({ model: modelKey, field: sortBy?.field })
										],
									),
								];
							}
							const query = db.query[queryModel].findMany({
								where: clause[0],
								with: includes,
								columns:
									select?.length && select.length > 0
										? select.reduce(
												(acc, field) => {
													acc[getFieldName({ model: modelKey, field })] = true;
													return acc;
												},
												{} as Record<string, boolean>,
											)
										: undefined,
								limit: limit ?? 100,
								offset: offset ?? 0,
								orderBy,
							});
							const res = await query;
							if (res) {
								for (const item of res) {
									for (const { key, target } of renamedJoinResults) {
										item[target] = item[key];
										delete item[key];
									}
								}
							}
							return res;
						}
					}

					let builder = db
						.select(
							select?.length && select.length > 0
								? select.reduce((acc, field) => {
										const fieldName = getFieldName({
											model: modelKey,
											field,
										});
										return {
											...acc,
											[fieldName]: table[fieldName],
										};
									}, {})
								: undefined,
						)
						.from(table);

					const effectiveLimit = limit;
					const effectiveOffset = offset;

					if (typeof effectiveLimit !== "undefined") {
						builder = builder.limit(effectiveLimit);
					}

					if (typeof effectiveOffset !== "undefined") {
						builder = builder.offset(effectiveOffset);
					}

					if (sortBy?.field) {
						builder = builder.orderBy(
							sortFn(
								table[getFieldName({ model: modelKey, field: sortBy?.field })],
							),
						);
					}

					const res = await builder.where(...clause);
					return res;
				},
				async count({ model, modelKey = model, where }) {
					const table = getSchema(model);
					const clause = where
						? convertWhereClause(where, model, modelKey)
						: [];
					const res = await db
						.select({ count: count() })
						.from(table)
						.where(...clause);
					return res[0].count;
				},
				async update({ model, modelKey = model, where, update: values }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);
					const builder = db
						.update(table)
						.set(values)
						.where(...clause);
					return await withReturning(
						model,
						modelKey,
						builder,
						values as any,
						where,
					);
				},
				async updateMany({ model, modelKey = model, where, update: values }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);
					const builder = db
						.update(table)
						.set(values)
						.where(...clause);
					const res = await builder;
					return getAffectedRowCount(res, "updateMany", { model, where });
				},
				async delete({ model, modelKey = model, where }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);
					const builder = db.delete(table).where(...clause);
					return await builder;
				},
				async deleteMany({ model, modelKey = model, where }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);
					const builder = db.delete(table).where(...clause);
					const res = await builder;
					return getAffectedRowCount(res, "deleteMany", { model, where });
				},
				async consumeOne({ model, modelKey = model, where }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey);
					const idField = getFieldName({ model: modelKey, field: "id" });
					const idColumn = table[idField];

					if (config.provider === "mysql") {
						// MySQL has no DELETE ... RETURNING. Hold the row under
						// SELECT ... FOR UPDATE inside a transaction so concurrent
						// claimants block until the row is gone.
						const claimFromTransaction = async (tx: DB) => {
							const rows = await tx
								.select()
								.from(table)
								.where(...clause)
								.for("update")
								.limit(1);
							const target = rows[0];
							if (!target) return null;
							const targetId = target[idField] ?? (target as any).id;
							if (targetId === undefined || targetId === null || !idColumn) {
								return null;
							}
							const delRes = await tx
								.delete(table)
								.where(and(...clause, eq(idColumn, targetId)))
								.execute();
							const count = getAffectedRowCount(delRes, "consumeOne", {
								model,
								where,
							});
							return count > 0 ? (target as any) : null;
						};
						return inTransaction
							? claimFromTransaction(db)
							: db.transaction(claimFromTransaction);
					}

					if (!idColumn) {
						return null;
					}
					const targetIds = db
						.select({ id: idColumn })
						.from(table)
						.where(...clause)
						.limit(1);
					// Repeat the guard on the DELETE itself. Under READ COMMITTED,
					// PostgreSQL re-checks a waiting DELETE's own WHERE against the new
					// row version, but not an uncorrelated subquery's, so a guard that
					// lives only in `targetIds` would consume a row a concurrent writer
					// had just moved out of the guard.
					const deleted = await db
						.delete(table)
						.where(and(...clause, inArray(idColumn, targetIds)))
						.returning();
					return (deleted[0] as any) ?? null;
				},
				async incrementOne({ model, modelKey = model, where, increment, set }) {
					const table = getSchema(model);
					const clause = convertWhereClause(where, model, modelKey, true);
					const idField = getFieldName({ model: modelKey, field: "id" });
					const idColumn = table[idField];

					// Build `field = COALESCE(field, 0) + delta` for each increment, so a
					// NULL counter starts from 0, plus the absolute `set` assignments. The
					// where clause selects and guards the row, but the mutation is pinned
					// to a single id so a non-unique guard cannot touch more than one row
					// (single-row contract, like consumeOne). The factory already mapped
					// the keys to column names; mapping them again could redirect a
					// column to another field whose name it shares.
					const assignments: Record<string, unknown> = {};
					for (const [field, delta] of Object.entries(increment)) {
						const column = table[field];
						if (!column) {
							throw new BetterAuthError(
								`The field "${field}" does not exist in the schema for the model "${model}". Please update your schema.`,
							);
						}
						assignments[field] =
							sql`COALESCE(${column}, 0) + ${sql.param(delta)}`;
					}
					if (set) {
						for (const [field, value] of Object.entries(set)) {
							if (!table[field]) {
								throw new BetterAuthError(
									`The field "${field}" does not exist in the schema for the model "${model}". Please update your schema.`,
								);
							}
							assignments[field] = value;
						}
					}

					if (config.provider === "mysql") {
						// MySQL has no UPDATE ... RETURNING. Hold the guarded row under
						// SELECT ... FOR UPDATE inside a transaction so concurrent updates
						// serialize, then read the mutated row back by id.
						const mutateInTransaction = async (tx: DB) => {
							const rows = await tx
								.select()
								.from(table)
								.where(...clause)
								.for("update")
								.limit(1);
							const target = rows[0];
							if (!target) return null;
							const targetId = target[idField] ?? (target as any).id;
							if (targetId === undefined || targetId === null || !idColumn) {
								return null;
							}
							await tx
								.update(table)
								.set(assignments)
								.where(and(...clause, eq(idColumn, targetId)))
								.execute();
							const updated = await tx
								.select()
								.from(table)
								.where(eq(idColumn, targetId))
								.limit(1)
								.execute();
							return (updated[0] as any) ?? null;
						};
						return inTransaction
							? mutateInTransaction(db)
							: db.transaction(mutateInTransaction);
					}

					if (!idColumn) {
						return null;
					}
					// Pin the update to one selected id so a non-unique guard mutates at
					// most one row, mirroring consumeOne's single-row selection.
					const targetIds = db
						.select({ id: idColumn })
						.from(table)
						.where(...clause)
						.limit(1);
					// The guard is repeated on the UPDATE itself, as the kysely adapter
					// does on this path. Under READ COMMITTED, PostgreSQL re-evaluates an
					// UPDATE's own WHERE against the new row version after waiting on a
					// concurrent writer, but not an uncorrelated subquery's: with the
					// guard only in `targetIds`, `id IN (...)` still matched and every
					// waiting compare-and-swap succeeded once the first one committed
					// (#10557). The MySQL branch above needs no such re-check: it holds
					// the row under SELECT ... FOR UPDATE in the same transaction.
					// ./relations-v2/index.ts carries its own copy of this method.
					const updated = await db
						.update(table)
						.set(assignments)
						.where(and(...clause, inArray(idColumn, targetIds)))
						.returning();
					return (updated[0] as any) ?? null;
				},
				options: config,
			};
		};
	let adapterOptions: AdapterFactoryOptions | null = null;
	adapterOptions = {
		config: {
			adapterId: "drizzle",
			adapterName: "Drizzle Adapter",
			usePlural: config.usePlural ?? false,
			debugLogs: config.debugLogs ?? false,
			supportsUUIDs: config.provider === "pg" ? true : false,
			supportsJSON:
				config.provider === "pg" // even though mysql also supports it, mysql requires to pass stringified json anyway.
					? true
					: false,
			supportsArrays: config.provider === "pg" ? true : false,
			customTransformInput: ({ data, fieldAttributes, model, field }) => {
				if (fieldAttributes.type !== "date") return data;
				const schema = config.schema || db._.fullSchema;
				return toDriverDate(data, schema?.[model]?.[field], config.provider);
			},
			customTransformOutput: ({ data, fieldAttributes }) => {
				// not all providers support dates
				// one such example case is https://github.com/better-auth/better-auth/issues/7819
				if (fieldAttributes.type === "date") {
					if (data === null || data === undefined) {
						return data;
					}
					return fromDriverDate(data);
				}
				return data;
			},
			transaction:
				(config.transaction ?? false)
					? (cb) =>
							db.transaction((tx: DB) => {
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
		adapter: createCustomAdapter(db),
	};
	const adapter = createAdapterFactory(adapterOptions);
	return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
		lazyOptions = options;
		const instance = adapter(options);
		const schemaCheck = createSchemaCheck(
			() =>
				findDrizzleSchemaProblems(
					config.schema ?? db._?.fullSchema ?? {},
					options,
					config.usePlural,
				),
			"drizzle",
		);
		registerSchemaCheck(instance, schemaCheck, {
			runtimeEnabled: checksSchema(options),
		});
		return instance;
	};
};
