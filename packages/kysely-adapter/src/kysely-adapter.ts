import type { BetterAuthOptions } from "@better-auth/core";
import type {
	AdapterFactoryCustomizeAdapterCreator,
	AdapterFactoryOptions,
	DBAdapter,
	DBAdapterDebugLogOption,
	JoinConfig,
	Where,
} from "@better-auth/core/db/adapter";
import {
	createAdapterFactory,
	findSensitiveIdEq,
	sortIncrementManyRows,
} from "@better-auth/core/db/adapter";
import {
	checksSchema,
	createSchemaCheck,
	getExpectedSchema,
	registerSchemaCheck,
} from "@better-auth/core/db/internal";
import { logger } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import { capitalizeFirstLetter } from "@better-auth/core/utils/string";
import type {
	InsertQueryBuilder,
	Kysely,
	RawBuilder,
	UpdateQueryBuilder,
} from "kysely";
import { sql } from "kysely";
import {
	insensitiveEq,
	insensitiveIlike,
	insensitiveIn,
	insensitiveNe,
	insensitiveNotIn,
} from "./query-builders";
import { findSchemaProblems } from "./schema-check";
import type { KyselyDatabaseType } from "./types";

interface KyselyAdapterConfig {
	/**
	 * Database type.
	 *
	 * For `"mysql"`, this adapter depends on the driver returning
	 * "rows matched" counts from `UPDATE`/`DELETE` operations (in
	 * mysql2: `affectedRows`, exposed by Kysely as `numUpdatedRows`).
	 * By default, `mysql2` enables this via the `FOUND_ROWS` client
	 * flag.
	 *
	 * Do not disable this flag. If you remove it (e.g. with
	 * `flags: '-FOUND_ROWS'` in your pool config), MySQL will report
	 * "rows changed" semantics: an idempotent `UPDATE` (where the new
	 * value equals the old value) will show zero affected rows, causing
	 * adapter methods like `update`, `incrementOne`, or `updateMany` to
	 * return `null` or `0` even if a row matched the predicate.
	 */
	type?: KyselyDatabaseType | undefined;
	/**
	 * Enable debug logs for the adapter
	 *
	 * @default false
	 */
	debugLogs?: DBAdapterDebugLogOption | undefined;
	/**
	 * Use plural for table names.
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
	/**
	 * Maximum number of bound parameters one native `incrementMany`
	 * statement may use. Large batches are split so they stay at or
	 * below this limit.
	 *
	 * Defaults to `999`. Must be a positive integer. Cloudflare D1
	 * allows 100; passing a D1 binding as `database` sets this
	 * automatically. Set it yourself when using D1 through this
	 * adapter or another driver with a stricter cap.
	 */
	incrementManyMaxParameters?: number | undefined;
}

export const kyselyAdapter = (
	db: Kysely<any>,
	config?: KyselyAdapterConfig | undefined,
) => {
	let lazyOptions: BetterAuthOptions | null = null;
	let mysqlNoIdWarned = false;
	const createCustomAdapter = (
		db: Kysely<any>,
		inTransaction = false,
	): AdapterFactoryCustomizeAdapterCreator => {
		return ({
			getFieldName,
			schema,
			getDefaultFieldName,
			getDefaultModelName,
			getFieldAttributes,
			getModelName,
			options,
		}) => {
			if (
				config?.type === "mysql" &&
				options.advanced?.database?.generateId === false &&
				!mysqlNoIdWarned
			) {
				mysqlNoIdWarned = true;
				logger.warn(
					"[Kysely Adapter] MySQL does not support INSERT...RETURNING. " +
						"With generateId set to false, the adapter uses best-effort fallback " +
						"strategies (unique columns, full-field match) to retrieve inserted rows. " +
						'For reliable behavior, use Better Auth\'s default ID generation, a custom generateId function, or generateId: "serial" for auto-increment.',
				);
			}
			const selectAllJoins = (join: JoinConfig | undefined) => {
				// Use selectAll which will handle column naming appropriately
				const allSelects: RawBuilder<unknown>[] = [];
				const allSelectsStr: {
					joinModel: string;
					joinModelRef: string;
					fieldName: string;
				}[] = [];
				if (join) {
					for (const [joinModel, joinConfig] of Object.entries(join)) {
						const fields =
							schema[joinConfig.modelKey ?? getDefaultModelName(joinModel)]
								?.fields;
						const [_joinModelSchema, joinModelName] = joinModel.includes(".")
							? joinModel.split(".")
							: [undefined, joinModel];

						if (!fields) continue;
						fields.id = { type: "string" }; // make sure there is at least an id field
						for (const [field, fieldAttr] of Object.entries(fields)) {
							allSelects.push(
								sql`${sql.ref(`join_${joinModelName}`)}.${sql.ref(fieldAttr.fieldName || field)} as ${sql.ref(`_joined_${joinModelName}_${fieldAttr.fieldName || field}`)}`,
							);
							allSelectsStr.push({
								joinModel: joinModel,
								joinModelRef: joinModelName,
								fieldName: fieldAttr.fieldName || field,
							});
						}
					}
				}
				return { allSelectsStr, allSelects };
			};

			// node-postgres encodes JS arrays as Postgres array literals, which
			// `json`/`jsonb` columns reject, so top-level JSON arrays are written
			// as JSON text. Only written values are encoded: `in` and `not_in`
			// filters also pass arrays and must keep their list shape.
			const encodeJSONArrays = (
				modelKey: string,
				values: Record<string, unknown>,
			): Record<string, unknown> => {
				if (config?.type !== "postgres") return values;
				const fields = schema[getDefaultModelName(modelKey)]?.fields;
				if (!fields) return values;
				let encoded: Record<string, unknown> | undefined;
				for (const [field, attributes] of Object.entries(fields)) {
					if (attributes.type !== "json") continue;
					const column = getFieldName({ model: modelKey, field });
					if (!Array.isArray(values[column])) continue;
					encoded ??= { ...values };
					encoded[column] = JSON.stringify(values[column]);
				}
				return encoded ?? values;
			};
			const withReturning = async (
				values: Record<string, any>,
				builder:
					| InsertQueryBuilder<any, any, any>
					| UpdateQueryBuilder<any, string, string, any>,
				model: string,
				modelKey: string,
				where: Where[],
			) => {
				if (config?.type === "mysql") {
					// MySQL has no `UPDATE ... RETURNING`. Execute the update
					// first, then re-select only after the row count confirms
					// that the predicate matched. This keeps guarded updates
					// from reporting success after zero rows matched.
					//
					// The gate assumes "rows matched" semantics in
					// `numUpdatedRows` (mysql2 default via `CLIENT_FOUND_ROWS`).
					// See `KyselyAdapterConfig.type` JSDoc. Disabling that
					// flag swaps to "rows changed" and surfaces idempotent
					// updates as null.
					if (where.length > 0) {
						type Builder = UpdateQueryBuilder<any, string, string, any>;
						const updateResult = await (builder as Builder).executeTakeFirst();
						if (
							!updateResult ||
							Number(updateResult.numUpdatedRows ?? 0) === 0
						) {
							return null;
						}

						// The row count proves a match, not which row to return.
						// Prefer a safe id equality from the update or guard
						// before falling back to the first predicate.
						//
						// `incrementOne` remains the portable primitive for
						// race-safe guarded state transitions.
						const idEqualityWhere = where.find(
							(w) =>
								w.field === "id" &&
								(w.operator === undefined || w.operator === "eq") &&
								w.connector !== "OR" &&
								w.value !== undefined &&
								w.value !== null,
						);
						let reselectField: string;
						let reselectValue: Where["value"];
						if (values.id !== undefined && values.id !== null) {
							reselectField = "id";
							reselectValue = values.id;
						} else if (idEqualityWhere) {
							reselectField = "id";
							reselectValue = idEqualityWhere.value;
						} else if (where[0]?.field) {
							reselectField = where[0].field;
							reselectValue =
								values[reselectField] !== undefined
									? values[reselectField]
									: where[0].value;
						} else {
							return null;
						}

						return await db
							.selectFrom(model)
							.selectAll()
							.where(
								getFieldName({ model: modelKey, field: reselectField }),
								reselectValue === null ? "is" : "=",
								reselectValue,
							)
							.limit(1)
							.executeTakeFirst();
					}

					// Inserts: cascading strategy inside a transaction
					const fetchInserted = async (trx: any) => {
						// Insert on the same transaction so a failed read-back rolls it back.
						// LAST_INSERT_ID() cannot identify this insert on another connection.
						const insertResult = await trx.executeQuery(builder);
						const insertId: bigint | undefined = insertResult.insertId;

						// 1. Known id from the data
						if (values.id) {
							return await trx
								.selectFrom(model)
								.selectAll()
								.where(
									getFieldName({ model: modelKey, field: "id" }),
									"=",
									values.id,
								)
								.limit(1)
								.executeTakeFirst();
						}

						// Serial inserts cannot be identified safely by field matching.
						if (options.advanced?.database?.generateId === "serial") {
							if (insertId === undefined) {
								throw new BetterAuthError(
									`[Kysely Adapter] MySQL did not report an auto-increment id for the inserted "${model}" row. ` +
										'With generateId: "serial" the "id" column must be AUTO_INCREMENT.',
								);
							}
							return await trx
								.selectFrom(model)
								.selectAll()
								.where(
									getFieldName({ model: modelKey, field: "id" }),
									"=",
									insertId <= BigInt(Number.MAX_SAFE_INTEGER)
										? Number(insertId)
										: insertId.toString(),
								)
								.limit(1)
								.executeTakeFirst();
						}

						// 3. Unique column lookup via Better Auth schema
						const modelSchema = schema[modelKey]?.fields;
						if (modelSchema) {
							for (const [fieldKey, fieldAttr] of Object.entries(modelSchema)) {
								if (!fieldAttr.unique) continue;
								const dbFieldName = getFieldName({
									model: modelKey,
									field: fieldKey,
								});
								const val = values[dbFieldName];
								if (val === undefined || val === null) continue;
								const row = await trx
									.selectFrom(model)
									.selectAll()
									.where(dbFieldName, "=", val)
									.limit(1)
									.executeTakeFirst();
								if (row) return row;
							}
						}

						// 4. Full-field match (last resort) — LIMIT 2 to detect ambiguity
						let query = trx.selectFrom(model).selectAll();
						let hasConditions = false;
						for (const [key, val] of Object.entries(values)) {
							if (val === undefined) continue;
							query = query.where(key, val === null ? "is" : "=", val);
							hasConditions = true;
						}
						if (hasConditions) {
							const rows = await query.limit(2).execute();
							if (rows.length === 1) return rows[0];
						}

						logger.warn(
							`[Kysely Adapter] Unable to safely identify the inserted "${model}" row on MySQL. ` +
								'Enable Better Auth ID generation or use generateId: "serial" for reliable behavior.',
						);
						return null;
					};

					return inTransaction
						? fetchInserted(db)
						: db.transaction().execute(fetchInserted);
				}
				if (config?.type === "mssql") {
					return await builder.outputAll("inserted").executeTakeFirst();
				}
				return await builder.returningAll().executeTakeFirst();
			};
			function convertWhereClause(
				model: string,
				modelKey: string,
				w?: Where[] | undefined,
			) {
				if (!w)
					return {
						and: null,
						or: null,
					};

				const conditions = {
					and: [] as any[],
					or: [] as any[],
				};

				w.forEach((condition) => {
					const {
						field: _field,
						value: _value,
						operator = "eq",
						connector = "AND",
						mode = "sensitive",
					} = condition;
					const value: any = _value;
					const field: string | any = getFieldName({
						model: modelKey,
						field: _field,
					});

					const isInsensitive =
						mode === "insensitive" &&
						(typeof value === "string" ||
							(Array.isArray(value) &&
								value.every((v) => typeof v === "string")));

					const expr = (eb: any) => {
						const f = `${model}.${field}`;
						if (operator.toLowerCase() === "in") {
							if (isInsensitive) {
								const arr = Array.isArray(value) ? value : [value];
								const { lhs, values } = insensitiveIn(f, arr);
								return eb(lhs, "in", values);
							}
							return eb(f, "in", Array.isArray(value) ? value : [value]);
						}

						if (operator.toLowerCase() === "not_in") {
							if (isInsensitive) {
								const arr = Array.isArray(value) ? value : [value];
								const { lhs, values } = insensitiveNotIn(f, arr);
								return eb(lhs, "not in", values);
							}
							return eb(f, "not in", Array.isArray(value) ? value : [value]);
						}

						if (operator === "contains") {
							if (isInsensitive && typeof value === "string") {
								return insensitiveIlike(f, `%${value}%`, config?.type);
							}
							return eb(f, "like", `%${value}%`);
						}

						if (operator === "starts_with") {
							if (isInsensitive && typeof value === "string") {
								return insensitiveIlike(f, `${value}%`, config?.type);
							}
							return eb(f, "like", `${value}%`);
						}

						if (operator === "ends_with") {
							if (isInsensitive && typeof value === "string") {
								return insensitiveIlike(f, `%${value}`, config?.type);
							}
							return eb(f, "like", `%${value}`);
						}

						if (operator === "eq") {
							if (value === null) {
								return eb(f, "is", null);
							}
							if (isInsensitive && typeof value === "string") {
								const { lhs, value: v } = insensitiveEq(f, value);
								return eb(lhs, "=", v);
							}
							return eb(f, "=", value);
						}

						if (operator === "ne") {
							if (value === null) {
								return eb(f, "is not", null);
							}
							if (isInsensitive && typeof value === "string") {
								const { lhs, value: v } = insensitiveNe(f, value);
								return eb(lhs, "<>", v);
							}
							return eb(f, "<>", value);
						}

						if (operator === "gt") {
							return eb(f, ">", value);
						}

						if (operator === "gte") {
							return eb(f, ">=", value);
						}

						if (operator === "lt") {
							return eb(f, "<", value);
						}

						if (operator === "lte") {
							return eb(f, "<=", value);
						}

						return eb(f, operator, value);
					};

					if (connector === "OR") {
						conditions.or.push(expr);
					} else {
						conditions.and.push(expr);
					}
				});

				return {
					and: conditions.and.length ? conditions.and : null,
					or: conditions.or.length ? conditions.or : null,
				};
			}

			function processJoinedResults(
				rows: any[],
				joinConfig: JoinConfig | undefined,
				allSelectsStr: {
					joinModel: string;
					joinModelRef: string;
					fieldName: string;
				}[],
			) {
				if (!joinConfig || !rows.length) {
					return rows;
				}

				// Group rows by main model ID
				const groupedByMainId = new Map<string, any>();

				for (const currentRow of rows) {
					// Separate main model columns from joined columns
					const mainModelFields: Record<string, any> = {};
					const joinedModelFields: Record<string, Record<string, any>> = {};

					// Initialize joined model fields map
					for (const [joinModel] of Object.entries(joinConfig)) {
						joinedModelFields[joinModel] = {};
					}

					// Distribute all columns - collect complete objects per model
					for (const [key, value] of Object.entries(currentRow)) {
						const keyStr = String(key);
						let assigned = false;

						// Check if this is a joined column
						for (const {
							joinModel,
							fieldName,
							joinModelRef,
						} of allSelectsStr) {
							if (
								keyStr === `_joined_${joinModelRef}_${fieldName}` ||
								// Edge case to catch capitalized results that derive from snake_case table names
								// If anyone can identify the cause behind this, please note it here.
								keyStr ===
									`_Joined${capitalizeFirstLetter(joinModelRef)}${capitalizeFirstLetter(fieldName)}`
							) {
								joinedModelFields[joinModel]![
									getFieldName({
										model: joinConfig[joinModel]?.modelKey ?? joinModel,
										field: fieldName,
									})
								] = value;
								assigned = true;
								break;
							}
						}

						if (!assigned) {
							mainModelFields[key] = value;
						}
					}

					const mainId = mainModelFields.id;
					if (!mainId) continue;

					// Initialize or get existing entry for this main model
					if (!groupedByMainId.has(mainId)) {
						const entry: Record<string, any> = { ...mainModelFields };

						// Initialize joined models based on uniqueness
						for (const [joinModel, joinAttr] of Object.entries(joinConfig)) {
							entry[joinModel] = joinAttr.relation === "one-to-one" ? null : [];
						}

						groupedByMainId.set(mainId, entry);
					}

					const entry = groupedByMainId.get(mainId)!;

					// Add joined records to the entry
					for (const [joinModel, joinAttr] of Object.entries(joinConfig)) {
						const isUnique = joinAttr.relation === "one-to-one";
						const limit = joinAttr.limit ?? 100;

						const joinedObj = joinedModelFields[joinModel];

						const hasData =
							joinedObj &&
							Object.keys(joinedObj).length > 0 &&
							Object.values(joinedObj).some(
								(value) => value !== null && value !== undefined,
							);

						if (isUnique) {
							entry[joinModel] = hasData ? joinedObj : null;
						} else {
							// For arrays, append if not already there (deduplicate by id) and respect limit
							const joinModelName = joinModel;
							if (Array.isArray(entry[joinModelName]) && hasData) {
								// Check if we've reached the limit before processing
								if (entry[joinModelName].length >= limit) {
									continue;
								}

								// Get the id field name using getFieldName to ensure correct transformation
								const idFieldName = getFieldName({
									model: joinAttr.modelKey ?? joinModel,
									field: "id",
								});
								const joinedId = joinedObj[idFieldName];

								// Only deduplicate if we have an id field
								if (joinedId) {
									const exists = entry[joinModelName].some(
										(item: any) => item[idFieldName] === joinedId,
									);
									if (!exists && entry[joinModelName].length < limit) {
										entry[joinModelName].push(joinedObj);
									}
								} else {
									// If no id field, still add the object if it has data and limit not reached
									if (entry[joinModelName].length < limit) {
										entry[joinModelName].push(joinedObj);
									}
								}
							}
						}
					}
				}

				const result = Array.from(groupedByMainId.values());

				// Apply final limit to non-unique join arrays as a safety measure
				for (const entry of result) {
					for (const [joinModel, joinAttr] of Object.entries(joinConfig)) {
						if (joinAttr.relation !== "one-to-one") {
							const joinModelName = joinModel;
							if (Array.isArray(entry[joinModelName])) {
								const limit = joinAttr.limit ?? 100;
								if (entry[joinModelName].length > limit) {
									entry[joinModelName] = entry[joinModelName].slice(0, limit);
								}
							}
						}
					}
				}

				return result;
			}

			return {
				async create({ data, model, modelKey = model }) {
					const builder = db
						.insertInto(model)
						.values(encodeJSONArrays(modelKey, data));
					const returned = await withReturning(
						data,
						builder,
						model,
						modelKey,
						[],
					);
					return returned;
				},
				async findOne({ model, modelKey = model, where, select, join }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query: any = db
						.selectFrom((eb) => {
							let b = eb.selectFrom(model);
							if (and) {
								b = b.where((eb: any) =>
									eb.and(and.map((expr: any) => expr(eb))),
								);
							}
							if (or) {
								b = b.where((eb: any) =>
									eb.or(or.map((expr: any) => expr(eb))),
								);
							}
							if (select?.length && select.length > 0) {
								b = b.select(
									select.map((field) =>
										getFieldName({ model: modelKey, field }),
									),
								);
							} else {
								b = b.selectAll();
							}
							return b.as("primary");
						})
						.selectAll("primary");

					if (join) {
						for (const [joinModel, joinAttr] of Object.entries(join)) {
							const [_joinModelSchema, joinModelName] = joinModel.includes(".")
								? joinModel.split(".")
								: [undefined, joinModel];

							query = query.leftJoin(
								`${joinModel} as join_${joinModelName}`,
								(join: any) =>
									join.onRef(
										`join_${joinModelName}.${joinAttr.on.to}`,
										"=",
										`primary.${joinAttr.on.from}`,
									),
							);
						}
					}

					const { allSelectsStr, allSelects } = selectAllJoins(join);
					query = query.select(allSelects);

					const res = await query.execute();
					if (!res || !Array.isArray(res) || res.length === 0) return null;

					// Get the first row from the result array
					const row = res[0];

					if (join) {
						const processedRows = processJoinedResults(
							res,
							join,
							allSelectsStr,
						);

						return processedRows[0] as any;
					}

					return row as any;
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
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query: any = db
						.selectFrom((eb) => {
							let b = eb.selectFrom(model);

							if (config?.type === "mssql") {
								if (offset !== undefined) {
									if (!sortBy) {
										b = b.orderBy(
											getFieldName({ model: modelKey, field: "id" }),
										);
									}
									b = b.offset(offset).fetch(limit || 100);
								} else if (limit !== undefined) {
									b = b.top(limit);
								}
							} else {
								if (limit !== undefined) {
									b = b.limit(limit);
								}
								if (offset !== undefined) {
									b = b.offset(offset);
								}
							}

							if (sortBy?.field) {
								b = b.orderBy(
									`${getFieldName({ model: modelKey, field: sortBy.field })}`,
									sortBy.direction,
								);
							}

							if (and) {
								b = b.where((eb: any) =>
									eb.and(and.map((expr: any) => expr(eb))),
								);
							}

							if (or) {
								b = b.where((eb: any) =>
									eb.or(or.map((expr: any) => expr(eb))),
								);
							}

							if (select?.length && select.length > 0) {
								b = b.select(
									select.map((field) =>
										getFieldName({ model: modelKey, field }),
									),
								);
							} else {
								b = b.selectAll();
							}

							return b.as("primary");
						})
						.selectAll("primary");

					if (join) {
						for (const [joinModel, joinAttr] of Object.entries(join)) {
							// it's possible users provide a schema name in the model name (`<schema>.<model>`)
							const [_joinModelSchema, joinModelName] = joinModel.includes(".")
								? joinModel.split(".")
								: [undefined, joinModel];

							query = query.leftJoin(
								`${joinModel} as join_${joinModelName}`,
								(join: any) =>
									join.onRef(
										`join_${joinModelName}.${joinAttr.on.to}`,
										"=",
										`primary.${joinAttr.on.from}`,
									),
							);
						}
					}

					const { allSelectsStr, allSelects } = selectAllJoins(join);

					query = query.select(allSelects);

					if (sortBy?.field) {
						query = query.orderBy(
							`${getFieldName({ model: modelKey, field: sortBy.field })}`,
							sortBy.direction,
						);
					}

					const res = await query.execute();

					if (!res) return [];
					if (join) return processJoinedResults(res, join, allSelectsStr);
					return res;
				},
				async update({ model, modelKey = model, where, update: values }) {
					// `update` is the single-row variant; an empty `where`
					// would otherwise compile to `UPDATE table SET ...` with
					// no predicate and mutate every row in the table. Treat
					// it as an invalid call and return null on every dialect.
					// Use `updateMany` if a bulk update is actually intended.
					if (where.length === 0) {
						return null;
					}
					const { and, or } = convertWhereClause(model, modelKey, where);

					let query = db
						.updateTable(model)
						.set(encodeJSONArrays(modelKey, values as Record<string, unknown>));
					if (and) {
						query = query.where((eb) => eb.and(and.map((expr) => expr(eb))));
					}
					if (or) {
						query = query.where((eb) => eb.or(or.map((expr) => expr(eb))));
					}
					return await withReturning(
						values as Record<string, unknown>,
						query,
						model,
						modelKey,
						where,
					);
				},
				async updateMany({ model, modelKey = model, where, update: values }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query = db
						.updateTable(model)
						.set(encodeJSONArrays(modelKey, values));
					if (and) {
						query = query.where((eb) => eb.and(and.map((expr) => expr(eb))));
					}
					if (or) {
						query = query.where((eb) => eb.or(or.map((expr) => expr(eb))));
					}
					const res = (await query.executeTakeFirst()).numUpdatedRows;
					return res > Number.MAX_SAFE_INTEGER
						? Number.MAX_SAFE_INTEGER
						: Number(res);
				},
				async count({ model, modelKey = model, where }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query = db
						.selectFrom(model)
						// a temporal solution for counting other than "*" - see more - https://www.sqlite.org/quirks.html#double_quoted_string_literals_are_accepted
						.select(db.fn.count("id").as("count"));
					if (and) {
						query = query.where((eb) => eb.and(and.map((expr) => expr(eb))));
					}
					if (or) {
						query = query.where((eb) => eb.or(or.map((expr) => expr(eb))));
					}
					const res = await query.execute();
					if (typeof res[0]!.count === "number") {
						return res[0]!.count;
					}
					if (typeof res[0]!.count === "bigint") {
						return Number(res[0]!.count);
					}
					return parseInt(res[0]!.count);
				},
				async delete({ model, modelKey = model, where }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query = db.deleteFrom(model);
					if (and) {
						query = query.where((eb) => eb.and(and.map((expr) => expr(eb))));
					}

					if (or) {
						query = query.where((eb) => eb.or(or.map((expr) => expr(eb))));
					}
					await query.execute();
				},
				async deleteMany({ model, modelKey = model, where }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					let query = db.deleteFrom(model);
					if (and) {
						query = query.where((eb) => eb.and(and.map((expr) => expr(eb))));
					}
					if (or) {
						query = query.where((eb) => eb.or(or.map((expr) => expr(eb))));
					}
					const res = (await query.executeTakeFirst()).numDeletedRows;
					return res > Number.MAX_SAFE_INTEGER
						? Number.MAX_SAFE_INTEGER
						: Number(res);
				},
				async consumeOne({ model, modelKey = model, where }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					const applyWhere = (query: any) => {
						if (and) {
							query = query.where((eb: any) =>
								eb.and(and.map((expr) => expr(eb))),
							);
						}
						if (or) {
							query = query.where((eb: any) =>
								eb.or(or.map((expr) => expr(eb))),
							);
						}
						return query;
					};
					const idField = getFieldName({ model: modelKey, field: "id" });
					const deleteSelectedRow = async (db: any, row: any) => {
						const targetId = row[idField] ?? row.id;
						if (targetId === undefined || targetId === null) {
							return null;
						}
						const query: any = db
							.deleteFrom(model)
							.where(`${model}.${idField}`, "=", targetId);

						if (config?.type === "mysql") {
							const result = await query.executeTakeFirst();
							return Number(result.numDeletedRows) > 0 ? row : null;
						}

						if (config?.type === "mssql") {
							return (
								(await query.outputAll("deleted").executeTakeFirst()) ?? null
							);
						}

						return (await query.returningAll().executeTakeFirst()) ?? null;
					};
					const deleteWithReturning = async (query: any) => {
						if (config?.type === "mssql") {
							return (
								(await query.outputAll("deleted").executeTakeFirst()) ?? null
							);
						}
						return (await query.returningAll().executeTakeFirst()) ?? null;
					};

					if (config?.type === "mysql") {
						// MySQL does not support `DELETE ... RETURNING`. Hold the row
						// under `SELECT ... FOR UPDATE`, then delete inside the same
						// transaction. Concurrent claimants block until the lock
						// releases, at which point the row is gone and they observe
						// nothing.
						const claimFromTransaction = async (trx: any) => {
							const row = await applyWhere(
								trx.selectFrom(model).selectAll().forUpdate(),
							)
								.limit(1)
								.executeTakeFirst();
							if (!row) return null;
							return deleteSelectedRow(trx, row);
						};
						return inTransaction
							? claimFromTransaction(db)
							: db.transaction().execute(claimFromTransaction);
					}

					const selectIds = applyWhere(
						db.selectFrom(model).select(`${model}.${idField}`),
					);
					// SQL Server has no `LIMIT`; a `top(1)` subquery is the
					// server-correct single-row form. Every other dialect uses
					// `limit(1)`.
					const targetIds =
						config?.type === "mssql" ? selectIds.top(1) : selectIds.limit(1);
					// Recheck the guard on the target row after a concurrent write.
					const query = applyWhere(
						db.deleteFrom(model).where(`${model}.${idField}`, "in", targetIds),
					);
					return deleteWithReturning(query);
				},
				async incrementOne({ model, modelKey = model, where, increment, set }) {
					const { and, or } = convertWhereClause(model, modelKey, where);
					const applyWhere = (query: any) => {
						if (and) {
							query = query.where((eb: any) =>
								eb.and(and.map((expr) => expr(eb))),
							);
						}
						if (or) {
							query = query.where((eb: any) =>
								eb.or(or.map((expr) => expr(eb))),
							);
						}
						return query;
					};
					// Each increment field becomes a self-referential assignment
					// (`field = field + delta`) so the database, not the
					// application, performs the arithmetic atomically. Absolute
					// `set` assignments are applied in the same statement.
					const assignments: Record<string, any> = {
						...encodeJSONArrays(modelKey, set ?? {}),
					};
					for (const [field, delta] of Object.entries(increment)) {
						assignments[field] = sql`${sql.ref(field)} + ${delta}`;
					}
					const idField = getFieldName({ model: modelKey, field: "id" });

					if (config?.type === "mysql") {
						// MySQL does not support `UPDATE ... RETURNING`. Hold the
						// target row under `SELECT ... FOR UPDATE`, apply the guarded
						// update inside the same transaction, then read the row back.
						// Concurrent claimants block on the lock; a racer that
						// invalidated the guard observes zero updated rows.
						const incrementInTransaction = async (trx: any) => {
							const target = await applyWhere(
								trx.selectFrom(model).select(`${model}.${idField}`).forUpdate(),
							)
								.limit(1)
								.executeTakeFirst();
							if (!target) return null;
							const targetId = target[idField] ?? target.id;
							if (targetId === undefined || targetId === null) return null;
							const updated = await applyWhere(
								trx.updateTable(model).set(assignments),
							)
								.where(`${model}.${idField}`, "=", targetId)
								.executeTakeFirst();
							if (Number(updated.numUpdatedRows) === 0) return null;
							return (
								(await trx
									.selectFrom(model)
									.selectAll()
									.where(`${model}.${idField}`, "=", targetId)
									.limit(1)
									.executeTakeFirst()) ?? null
							);
						};
						return inTransaction
							? incrementInTransaction(db)
							: db.transaction().execute(incrementInTransaction);
					}

					// Scope the update to a single matching row by targeting
					// `id IN (SELECT id WHERE guard LIMIT 1)`, mirroring consumeOne. A
					// bare guarded UPDATE would mutate every matching row, violating the
					// single-row contract when the guard is non-unique.
					const selectIds = applyWhere(
						db.selectFrom(model).select(`${model}.${idField}`),
					);
					// SQL Server has no `LIMIT`; a `top(1)` subquery is the
					// server-correct single-row form. Every other dialect uses
					// `limit(1)`.
					const targetIds =
						config?.type === "mssql" ? selectIds.top(1) : selectIds.limit(1);
					const updateQuery = applyWhere(
						db.updateTable(model).set(assignments),
					).where(`${model}.${idField}`, "in", targetIds);
					if (config?.type === "mssql") {
						return (
							(await updateQuery.outputAll("inserted").executeTakeFirst()) ??
							null
						);
					}
					return (await updateQuery.returningAll().executeTakeFirst()) ?? null;
				},
				async incrementMany({ model, modelKey = model, increment, set, rows }) {
					if (rows.length === 0) return [];
					const idField = getFieldName({ model: modelKey, field: "id" });
					const sorted = sortIncrementManyRows(rows, idField);
					const assignments: Record<string, any> = {
						...encodeJSONArrays(modelKey, set ?? {}),
					};
					for (const [field, delta] of Object.entries(increment)) {
						assignments[field] = sql`${sql.ref(field)} + ${delta}`;
					}
					const applyRowWhere = (query: any, where: Where[]) => {
						const { and, or } = convertWhereClause(model, modelKey, where);
						if (and) {
							query = query.where((eb: any) =>
								eb.and(and.map((expr: any) => expr(eb))),
							);
						}
						if (or) {
							query = query.where((eb: any) =>
								eb.or(or.map((expr: any) => expr(eb))),
							);
						}
						return query;
					};
					if (config?.type === "mysql" || config?.type === "mssql") {
						const incrementInTransaction = async (trx: any) => {
							const updated: unknown[] = [];
							for (const row of sorted) {
								const expectedId = findSensitiveIdEq(row.where, idField).value;
								// Default MySQL and SQL Server collations can match
								// `id = 'ABC'` to stored `'abc'`. Lock one row, then
								// skip unless the stored id equals the guard exactly.
								// Do not COLLATE the id column: that fails on
								// uniqueidentifier and is lossy on non-Latin text.
								const lockQuery = applyRowWhere(
									config?.type === "mssql"
										? trx
												.selectFrom(
													// cspell:ignore UPDLOCK
													sql`${sql.table(model)} as ${sql.table(model)} WITH (UPDLOCK, ROWLOCK)` as never,
												)
												.select(`${model}.${idField}`)
										: trx
												.selectFrom(model)
												.select(`${model}.${idField}`)
												.forUpdate(),
									row.where,
								);
								const target = await (config?.type === "mssql"
									? lockQuery.top(1)
									: lockQuery.limit(1)
								).executeTakeFirst();
								if (!target) continue;
								const targetId = target[idField] ?? target.id;
								// Compare stored and guard ids exactly. Folding GUID
								// hex case would treat mixed-case duplicates as two
								// rows and would make varchar UUID ids case-insensitive.
								if (
									targetId === undefined ||
									targetId === null ||
									targetId !== expectedId
								)
									continue;
								const updateQuery = applyRowWhere(
									trx.updateTable(model).set(assignments),
									row.where,
								).where(`${model}.${idField}`, "=", targetId);
								if (config?.type === "mssql") {
									const next =
										(await updateQuery
											.outputAll("inserted")
											.executeTakeFirst()) ?? null;
									if (next) updated.push(next);
									continue;
								}
								const result = await updateQuery.executeTakeFirst();
								if (Number(result.numUpdatedRows) === 0) continue;
								const next =
									(await trx
										.selectFrom(model)
										.selectAll()
										.where(`${model}.${idField}`, "=", targetId)
										.limit(1)
										.executeTakeFirst()) ?? null;
								if (next) updated.push(next);
							}
							return updated;
						};
						return inTransaction
							? incrementInTransaction(db)
							: db.transaction().execute(incrementInTransaction);
					}
					const applyRowsWhere = (query: any) =>
						query.where((eb: any) =>
							eb.or(
								sorted.map((row) => {
									const { and, or } = convertWhereClause(
										model,
										modelKey,
										row.where,
									);
									const parts: unknown[] = [];
									if (and) {
										parts.push(eb.and(and.map((expr: any) => expr(eb))));
									}
									if (or) {
										parts.push(eb.or(or.map((expr: any) => expr(eb))));
									}
									if (parts.length === 0) return eb.lit(false);
									if (parts.length === 1) return parts[0];
									return eb.and(parts);
								}),
							),
						);
					const executeUpdate = async (trx: typeof db) => {
						const updateQuery = applyRowsWhere(
							trx.updateTable(model).set(assignments),
						);
						return await updateQuery.returningAll().execute();
					};
					if (config?.type === "postgres") {
						const incrementInTransaction = async (trx: typeof db) => {
							await applyRowsWhere(
								trx
									.selectFrom(model)
									.select(`${model}.${idField}`)
									.orderBy(`${model}.${idField}`, "asc")
									.forUpdate(),
							).execute();
							return executeUpdate(trx);
						};
						return inTransaction
							? incrementInTransaction(db)
							: db.transaction().execute(incrementInTransaction);
					}
					return executeUpdate(db);
				},
				options: config,
			};
		};
	};
	let adapterOptions: AdapterFactoryOptions | null = null;
	adapterOptions = {
		config: {
			adapterId: "kysely",
			adapterName: "Kysely Adapter",
			usePlural: config?.usePlural,
			debugLogs: config?.debugLogs,
			incrementManyMaxParameters: config?.incrementManyMaxParameters,
			supportsBooleans:
				config?.type === "sqlite" ||
				config?.type === "mssql" ||
				config?.type === "mysql" ||
				!config?.type
					? false
					: true,
			supportsDates:
				config?.type === "sqlite" || config?.type === "mssql" || !config?.type
					? false
					: true,
			supportsJSON:
				config?.type === "postgres"
					? true // even if there is JSON support, only pg supports passing direct json, all others must stringify
					: false,
			supportsArrays: false, // Even if field supports JSON, we must pass stringified arrays to the database.
			supportsUUIDs: config?.type === "postgres" ? true : false,
			transaction: config?.transaction
				? (cb) =>
						db.transaction().execute((trx) => {
							const adapter = createAdapterFactory({
								config: {
									...adapterOptions!.config,
									transaction: false,
								},
								adapter: createCustomAdapter(trx, true),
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
				findSchemaProblems(
					db,
					config?.type,
					getExpectedSchema(options, { usePlural: config?.usePlural }),
				),
			"database",
			options.database,
		);
		registerSchemaCheck(instance, schemaCheck, {
			runtimeEnabled: checksSchema(options),
		});
		return instance;
	};
};
