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
	getDatabaseFieldIndexName,
	resolveDatabaseTableIndexes,
} from "@better-auth/core/db/internal";
import { logger } from "@better-auth/core/env";
import { BetterAuthError } from "@better-auth/core/error";
import type { ClientSession, Db, Document, MongoClient } from "mongodb";
import {
	MongoError,
	MongoErrorLabel,
	MongoNetworkError,
	MongoServerError,
	MongoServerSelectionError,
	ObjectId,
	UUID,
} from "mongodb";
import {
	escapeForMongoRegex,
	insensitiveContains,
	insensitiveEndsWith,
	insensitiveEq,
	insensitiveIn,
	insensitiveNe,
	insensitiveNotIn,
	insensitiveStartsWith,
} from "./query-builders";

class MongoAdapterError extends Error {
	constructor(
		public code: "INVALID_ID" | "INVALID_WHERE_VALUE" | "UNSUPPORTED_OPERATOR",
		message: string,
	) {
		super(message);
		this.name = "MongoAdapterError";
	}
}

const SUPPORTED_WHERE_OPERATORS = new Set([
	"eq",
	"in",
	"not_in",
	"gt",
	"gte",
	"lt",
	"lte",
	"ne",
	"contains",
	"starts_with",
	"ends_with",
]);

function isPublicScalarWhereValue(value: unknown) {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean" ||
		value instanceof Date
	);
}

function isValidWhereValue(
	operator: string,
	value: unknown,
	isArrayField: boolean,
	isIdOrIdReference: boolean,
	isIdValue: (value: unknown) => boolean,
) {
	if (
		operator === "contains" ||
		operator === "starts_with" ||
		operator === "ends_with"
	) {
		return typeof value === "string";
	}
	if (!Array.isArray(value)) {
		return (
			isPublicScalarWhereValue(value) || (isIdOrIdReference && isIdValue(value))
		);
	}
	const isPublicArray =
		value.every((item) => typeof item === "string") ||
		value.every((item) => typeof item === "number");
	const isTransformedIdArray =
		isIdOrIdReference &&
		value.every((item) => typeof item === "string" || isIdValue(item));
	if (
		isArrayField &&
		(operator === "eq" ||
			operator === "ne" ||
			operator === "gt" ||
			operator === "gte" ||
			operator === "lt" ||
			operator === "lte")
	) {
		return isPublicArray || isTransformedIdArray;
	}
	if (operator !== "in" && operator !== "not_in") return false;
	return isPublicArray || isTransformedIdArray;
}

/**
 * NoSuchTransaction (251) and TransactionCommitted (256) both mean the server
 * has nothing left open, so the abort has already achieved what it was for.
 */
const ABORT_SETTLED_CODES = new Set([251, 256]);

/**
 * Abort a transaction whose commit did not complete, as a command on its own
 * session.
 *
 * `session.abortTransaction()` is retried by the driver on a transient error;
 * a raw command is not, and giving up after one attempt would leave the
 * transaction open until `transactionLifetimeLimitSeconds` — the leak this is
 * here to close. So a retryable write is tried once more.
 *
 * The abort is best-effort either way: the caller's original error is the one
 * that must surface, so a failure here is only logged.
 */
async function abortTransactionCommand(
	client: MongoClient,
	session: ClientSession,
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await client.db("admin").command({ abortTransaction: 1 }, { session });
			return;
		} catch (abortError) {
			const code = (abortError as { code?: number })?.code;
			if (code !== undefined && ABORT_SETTLED_CODES.has(code)) {
				return;
			}
			const retryable =
				abortError instanceof MongoError &&
				abortError.hasErrorLabel(MongoErrorLabel.RetryableWriteError);
			if (retryable && attempt === 0) {
				continue;
			}
			logger.error(
				"Failed to abort a MongoDB transaction whose commit did not complete",
				abortError,
			);
			return;
		}
	}
}

export interface MongoDBAdapterConfig {
	/**
	 * MongoDB client instance
	 * If not provided, Database transactions won't be enabled.
	 */
	client?: MongoClient | undefined;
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
	 * ⚠️ Important:
	 * - Defaults to `true` when a MongoDB client is provided.
	 * - If your MongoDB instance does not support transactions
	 *   (e.g. standalone server without a replica set),
	 *   you must explicitly set `transaction: false`.
	 */
	transaction?: boolean | undefined;
	/**
	 * Whether the adapter creates the indexes the schema declares: field
	 * indexes when the adapter is created, and table indexes before the first
	 * operation on each model.
	 *
	 * Set it to `false` when indexes are managed outside the adapter, for
	 * example by migrations, or when adapters are created often, such as per
	 * request or per tenant, so index builds don't run against live traffic.
	 * The indexes must then exist before they are relied on.
	 *
	 * @default true
	 */
	createIndexes?: boolean | undefined;
}

/** MongoDB server code for an equivalent index that exists under another name. */
const INDEX_OPTIONS_CONFLICT = 85;
/** MongoDB server code for an index whose name is taken by another definition. */
const INDEX_KEY_SPECS_CONFLICT = 86;
const DUPLICATE_KEY = 11000;
const UNAUTHORIZED = 13;
/**
 * Network errors, shutdowns, and replica set state changes, after which index
 * creation is retried. These are the codes the driver retries reads on.
 */
const TRANSIENT_SERVER_CODES = new Set([
	6, 7, 89, 91, 189, 262, 9001, 10107, 11600, 11602, 13435, 13436,
]);

/**
 * Partial filters that match every stored value of an optional unique field
 * and skip missing and `null` values, which SQL unique constraints also allow
 * more than once. Equality lookups can use an index with a range filter, but
 * not one with a `$type` filter.
 */
const UNIQUE_VALUE_FILTERS: Record<string, Document> = {
	string: { $gte: "" },
	number: { $gte: Number.NEGATIVE_INFINITY },
	date: { $gte: new Date(-8.64e15) },
	boolean: { $type: "bool" },
};

interface MongoFieldIndex {
	/** Deduplicates builds across the adapters one `mongodbAdapter` call creates. */
	key: string;
	model: string;
	name: string;
	column: string;
	unique: boolean;
	partialFilterExpression?: Document | undefined;
}

export const mongodbAdapter = (
	db: Db,
	config?: MongoDBAdapterConfig | undefined,
) => {
	let lazyOptions: BetterAuthOptions | null;
	const createIndexes = config?.createIndexes ?? true;
	const indexSetupByDefinition = new Map<string, Promise<string>>();
	const startedFieldIndexes = new Set<string>();
	const warnedFieldIndexes = new Set<string>();
	/** Keys of field index builds that failed temporarily. */
	const pendingFieldIndexRetries = new Set<string>();

	const getCustomIdGenerator = (options: BetterAuthOptions) => {
		const generator = options.advanced?.database?.generateId;
		if (typeof generator === "function") {
			return generator;
		}
		return undefined;
	};

	const createCustomAdapter =
		(
			db: Db,
			session?: ClientSession | undefined,
		): AdapterFactoryCustomizeAdapterCreator =>
		({ getFieldAttributes, getFieldName, getModelName, schema, options }) => {
			const customIdGen = getCustomIdGenerator(options);
			const useUUIDs = options.advanced?.database?.generateId === "uuid";
			const resolvedIndexesByModel = new Map<
				string,
				ReturnType<typeof resolveDatabaseTableIndexes>
			>();

			const getResolvedModelIndexes = (model: string, modelKey: string) => {
				const cachedIndexes = resolvedIndexesByModel.get(model);
				if (cachedIndexes) return cachedIndexes;

				const table = schema[modelKey];
				const indexes =
					!table || table.disableMigrations
						? []
						: resolveDatabaseTableIndexes({
								fields: table.fields,
								indexes: table.indexes,
								tableName: model,
							});
				resolvedIndexesByModel.set(model, indexes);
				return indexes;
			};

			/**
			 * Field-level `unique` and `index` attributes, which SQL databases get
			 * from migrations. Fields already covered by a single-field table index
			 * that enforces at least the same uniqueness are skipped.
			 */
			const getFieldIndexes = (modelKey: string): MongoFieldIndex[] => {
				const model = getModelName(modelKey);
				const table = schema[modelKey];
				if (!table || table.disableMigrations) return [];
				const singleFieldTableIndexes = getResolvedModelIndexes(
					model,
					modelKey,
				).filter((index) => index.columns.length === 1);
				const fieldIndexes: MongoFieldIndex[] = [];
				for (const [fieldName, field] of Object.entries(table.fields)) {
					if (!field.unique && !field.index) continue;
					// Same types `resolveDatabaseTableIndexes` refuses to index.
					if (
						field.type === "json" ||
						field.type === "string[]" ||
						field.type === "number[]"
					) {
						continue;
					}
					const column = field.fieldName || fieldName;
					if (column === "id") continue;
					const unique = field.unique === true;
					const coveredByTableIndex = singleFieldTableIndexes.some(
						(index) =>
							index.columns[0] === column && (!unique || index.unique === true),
					);
					if (coveredByTableIndex) continue;
					let partialFilterExpression: Document | undefined;
					if (unique && field.required === false) {
						// References to `id` store an ObjectId, a UUID, or a string.
						const valueFilter =
							field.references?.field === "id"
								? { $type: ["string", "objectId", "binData"] }
								: UNIQUE_VALUE_FILTERS[
										Array.isArray(field.type) ? "string" : field.type
									];
						if (valueFilter === undefined) continue;
						partialFilterExpression = { [column]: valueFilter };
					}
					const name = getDatabaseFieldIndexName(model, column, unique);
					fieldIndexes.push({
						key: JSON.stringify([
							model,
							name,
							column,
							unique,
							partialFilterExpression ?? null,
						]),
						model,
						name,
						column,
						unique,
						partialFilterExpression,
					});
				}
				return fieldIndexes;
			};

			const isEquivalentIndex = (existing: Document, index: MongoFieldIndex) =>
				(existing.unique === true) === index.unique &&
				JSON.stringify(existing.partialFilterExpression ?? null) ===
					JSON.stringify(index.partialFilterExpression ?? null);

			const describeFailure = (
				code: unknown,
				sameKeyIndexes: Document[],
			): string => {
				switch (code) {
					case UNAUTHORIZED:
						return "the database user is not allowed to create indexes. Grant it the createIndex action or create the index yourself, then restart the application.";
					case INDEX_OPTIONS_CONFLICT:
						return `the index ${sameKeyIndexes.map((existing) => `"${existing.name}"`).join(", ")} has the same key and different options. Drop it and restart the application.`;
					case INDEX_KEY_SPECS_CONFLICT:
						return "an index with that name and a different definition already exists. Drop or rename it and restart the application.";
					default:
						return "of a server error. It is not retried until the application restarts.";
				}
			};

			/**
			 * Creates a field-level index. Failures are logged instead of failing
			 * an operation, so deployments with existing duplicates, their own
			 * indexes, or a database user without `createIndex` keep working.
			 */
			const ensureFieldIndex = (index: MongoFieldIndex) => {
				if (startedFieldIndexes.has(index.key)) return;
				startedFieldIndexes.add(index.key);

				const collection = db.collection(index.model);
				const target = `"${index.name}" on ${index.model}.${index.column}`;
				const handleError = async (error: unknown) => {
					if (
						error instanceof MongoNetworkError ||
						error instanceof MongoServerSelectionError ||
						(error instanceof MongoServerError &&
							TRANSIENT_SERVER_CODES.has(Number(error.code)))
					) {
						// Temporary (network, failover), so the next operation tries again.
						startedFieldIndexes.delete(index.key);
						pendingFieldIndexRetries.add(index.key);
						if (!warnedFieldIndexes.has(index.key)) {
							warnedFieldIndexes.add(index.key);
							logger.warn(
								`Could not create the MongoDB index ${target} yet. The next operation tries again.`,
								error,
							);
						}
						return;
					}
					if (!(error instanceof MongoServerError)) {
						logger.error(
							`Could not create the MongoDB index ${target} (${error instanceof Error ? error.name : "unknown error"}). It is not retried until the application restarts.`,
						);
						return;
					}
					// The server message can contain the duplicate value (an email or a
					// token), so only the code is logged.
					const reason = `${error.codeName ?? "MongoServerError"} ${error.code}`;
					if (error.code === DUPLICATE_KEY) {
						logger.error(
							`Could not create the unique MongoDB index ${target} because the collection already contains duplicate values (${reason}). Uniqueness is not enforced until the duplicates are removed and the application restarts.`,
						);
						return;
					}
					const indexKey = JSON.stringify({ [index.column]: 1 });
					const sameKeyIndexes = await collection
						.listIndexes()
						.toArray()
						.then(
							(indexes) =>
								indexes.filter(
									(candidate) => JSON.stringify(candidate.key) === indexKey,
								),
							() => [],
						);
					if (
						sameKeyIndexes.some((existing) =>
							isEquivalentIndex(existing, index),
						)
					)
						return;
					logger.error(
						`Could not create the MongoDB index ${target} (${reason}) because ${describeFailure(error.code, sameKeyIndexes)}`,
					);
				};
				void Promise.resolve()
					.then(() =>
						collection.createIndex(
							{ [index.column]: 1 },
							{
								name: index.name,
								unique: index.unique,
								...(index.partialFilterExpression
									? { partialFilterExpression: index.partialFilterExpression }
									: {}),
								// Nothing waits for the build, so a client-wide timeout must
								// not abort it.
								timeoutMS: 0,
							},
						),
					)
					.catch(handleError)
					// Nothing awaits this promise, so it must never reject.
					.catch(() => undefined);
			};

			// Builds start when the adapter is created, and nothing waits for them.
			// A build waits for open transactions that touched its collection, so
			// none starts inside one.
			const fieldIndexes =
				session || !createIndexes
					? []
					: Object.keys(schema).flatMap(getFieldIndexes);
			for (const index of fieldIndexes) ensureFieldIndex(index);
			/** Restarts builds that failed temporarily, on the next operation. */
			const retryFieldIndexSetup = () => {
				if (session || pendingFieldIndexRetries.size === 0) return;
				for (const index of fieldIndexes) {
					if (pendingFieldIndexRetries.delete(index.key))
						ensureFieldIndex(index);
				}
			};

			const ensureModelIndexes = async (model: string, modelKey: string) => {
				if (!createIndexes) return;
				const indexes = getResolvedModelIndexes(model, modelKey);

				await Promise.all(
					indexes.map((index) => {
						const physicalFieldNames = index.columns.map((fieldName) =>
							fieldName === "id" ? "_id" : fieldName,
						);
						const indexDefinition = JSON.stringify([
							model,
							index.name,
							physicalFieldNames,
							index.unique ?? false,
						]);
						const existingIndexSetup =
							indexSetupByDefinition.get(indexDefinition);
						if (existingIndexSetup !== undefined) return existingIndexSetup;

						const indexFields = Object.fromEntries(
							physicalFieldNames.map((field) => [field, 1] as const),
						);
						const indexSetup = Promise.resolve().then(() =>
							db.collection(model).createIndex(indexFields, {
								name: index.name,
								unique: index.unique ?? false,
							}),
						);
						indexSetupByDefinition.set(indexDefinition, indexSetup);
						void indexSetup.catch(() => {
							if (indexSetupByDefinition.get(indexDefinition) === indexSetup) {
								indexSetupByDefinition.delete(indexDefinition);
							}
						});
						return indexSetup;
					}),
				);
			};

			function coerceToIdType(value: string): ObjectId | UUID {
				if (useUUIDs) return new UUID(value);
				return new ObjectId(value);
			}

			function isIdInstance(value: unknown): value is ObjectId | UUID {
				if (useUUIDs) return value instanceof UUID;
				return value instanceof ObjectId;
			}

			function serializeID({
				isIdOrIdReference,
				value,
			}: {
				isIdOrIdReference: boolean;
				value: any;
			}) {
				if (customIdGen || !isIdOrIdReference) {
					return value;
				}
				if (value === null || value === undefined) {
					return value;
				}
				if (typeof value !== "string") {
					if (isIdInstance(value)) {
						return value;
					}
					if (Array.isArray(value)) {
						return value.map((v) => {
							if (v === null || v === undefined) {
								return v;
							}
							if (typeof v === "string") {
								try {
									return coerceToIdType(v);
								} catch {
									return v;
								}
							}
							if (isIdInstance(v)) {
								return v;
							}
							throw new MongoAdapterError("INVALID_ID", "Invalid id value");
						});
					}
					throw new MongoAdapterError("INVALID_ID", "Invalid id value");
				}
				try {
					return coerceToIdType(value);
				} catch {
					return value;
				}
			}

			function convertWhereClause({
				where,
				modelKey,
			}: {
				where: Where[];
				modelKey: string;
			}) {
				if (!where.length) return {};
				const conditions = where.map((w) => {
					const {
						field: field_,
						value,
						operator = "eq",
						connector = "AND",
						mode = "sensitive",
					} = w;
					let condition: any;
					let field = getFieldName({ model: modelKey, field: field_ });
					if (field === "id") field = "_id";
					const fieldAttributes = getFieldAttributes({
						model: modelKey,
						field: field_,
					});
					const isIdOrIdReference =
						field === "_id" || fieldAttributes?.references?.field === "id";
					const isInsensitive =
						!isIdOrIdReference &&
						mode === "insensitive" &&
						(typeof value === "string" ||
							(Array.isArray(value) &&
								value.every((v) => typeof v === "string")));

					const normalizedOperator = operator.toLowerCase();
					if (!SUPPORTED_WHERE_OPERATORS.has(normalizedOperator)) {
						throw new MongoAdapterError(
							"UNSUPPORTED_OPERATOR",
							`Unsupported operator: ${operator}`,
						);
					}
					const fieldType = fieldAttributes?.type;
					const isArrayField =
						typeof fieldType === "string" && fieldType.endsWith("[]");
					if (
						!isValidWhereValue(
							normalizedOperator,
							value,
							isArrayField,
							isIdOrIdReference,
							isIdInstance,
						)
					) {
						throw new MongoAdapterError(
							"INVALID_WHERE_VALUE",
							`Invalid where value for field "${field_}" with operator "${operator}"`,
						);
					}

					switch (normalizedOperator) {
						case "eq":
							if (isInsensitive && typeof value === "string") {
								condition = insensitiveEq(field, value);
							} else {
								condition = {
									[field]: {
										$eq: serializeID({
											isIdOrIdReference,
											value,
										}),
									},
								};
							}
							break;
						case "in":
							if (isInsensitive && Array.isArray(value)) {
								condition = insensitiveIn(field, value as string[]);
							} else {
								condition = {
									[field]: {
										$in: Array.isArray(value)
											? value.map((v) =>
													serializeID({ isIdOrIdReference, value: v }),
												)
											: [serializeID({ isIdOrIdReference, value })],
									},
								};
							}
							break;
						case "not_in":
							if (isInsensitive && Array.isArray(value)) {
								condition = insensitiveNotIn(field, value as string[]);
							} else {
								condition = {
									[field]: {
										$nin: Array.isArray(value)
											? value.map((v) =>
													serializeID({ isIdOrIdReference, value: v }),
												)
											: [serializeID({ isIdOrIdReference, value })],
									},
								};
							}
							break;
						case "gt":
							condition = {
								[field]: {
									$gt: serializeID({
										isIdOrIdReference,
										value,
									}),
								},
							};
							break;
						case "gte":
							condition = {
								[field]: {
									$gte: serializeID({
										isIdOrIdReference,
										value,
									}),
								},
							};
							break;
						case "lt":
							condition = {
								[field]: {
									$lt: serializeID({
										isIdOrIdReference,
										value,
									}),
								},
							};
							break;
						case "lte":
							condition = {
								[field]: {
									$lte: serializeID({
										isIdOrIdReference,
										value,
									}),
								},
							};
							break;
						case "ne":
							if (isInsensitive && typeof value === "string") {
								condition = insensitiveNe(field, value);
							} else {
								condition = {
									[field]: {
										$ne: serializeID({
											isIdOrIdReference,
											value,
										}),
									},
								};
							}
							break;
						case "contains":
							condition = isInsensitive
								? insensitiveContains(field, value as string)
								: {
										[field]: {
											$regex: `.*${escapeForMongoRegex(value as string)}.*`,
										},
									};
							break;
						case "starts_with":
							condition = isInsensitive
								? insensitiveStartsWith(field, value as string)
								: {
										[field]: {
											$regex: `^${escapeForMongoRegex(value as string)}`,
										},
									};
							break;
						case "ends_with":
							condition = isInsensitive
								? insensitiveEndsWith(field, value as string)
								: {
										[field]: {
											$regex: `${escapeForMongoRegex(value as string)}$`,
										},
									};
							break;
						default:
							throw new MongoAdapterError(
								"UNSUPPORTED_OPERATOR",
								`Unsupported operator: ${operator}`,
							);
					}
					return { condition, connector };
				});
				if (conditions.length === 1) {
					return conditions[0]!.condition;
				}
				const andConditions = conditions
					.filter((c) => c.connector === "AND")
					.map((c) => c.condition);
				const orConditions = conditions
					.filter((c) => c.connector === "OR")
					.map((c) => c.condition);

				let clause = {};
				if (andConditions.length) {
					clause = { ...clause, $and: andConditions };
				}
				if (orConditions.length) {
					clause = { ...clause, $or: orConditions };
				}
				return clause;
			}

			return {
				async create({ model, modelKey = model, data: values }) {
					retryFieldIndexSetup();
					await ensureModelIndexes(model, modelKey);
					const res = await db.collection(model).insertOne(values, { session });
					const insertedData = { _id: res.insertedId.toString(), ...values };
					return insertedData as any;
				},
				async findOne({ model, modelKey = model, where, select, join }) {
					retryFieldIndexSetup();
					const matchStage = where
						? { $match: convertWhereClause({ where, modelKey }) }
						: { $match: {} };
					const pipeline: any[] = [matchStage];

					if (join) {
						for (const [joinedModel, joinConfig] of Object.entries(join)) {
							const localField = getFieldName({
								field: joinConfig.on.from,
								model: modelKey,
							});
							const foreignField = getFieldName({
								field: joinConfig.on.to,
								model: joinConfig.modelKey ?? joinedModel,
							});

							const localFieldName = localField === "id" ? "_id" : localField;
							const foreignFieldName =
								foreignField === "id" ? "_id" : foreignField;

							// Only unwind if the foreign field has a unique constraint (one-to-one relationship)
							const joinedModelSchema =
								schema[joinConfig.modelKey ?? joinedModel];
							const foreignFieldAttribute =
								joinedModelSchema?.fields[joinConfig.on.to];
							const isUnique = foreignFieldAttribute?.unique === true;

							// For unique relationships, limit is ignored (as per JoinConfig type)
							// For non-unique relationships, apply limit if specified
							const shouldLimit = !isUnique && joinConfig.limit !== undefined;
							const limit =
								joinConfig.limit ??
								options.advanced?.database?.defaultFindManyLimit ??
								100;
							if (shouldLimit && limit > 0) {
								// Use pipeline syntax to support limit
								// Construct the field reference string for the foreign field
								const foreignFieldRef = `$${foreignFieldName}`;
								pipeline.push({
									$lookup: {
										from: joinedModel,
										let: { localFieldValue: `$${localFieldName}` },
										pipeline: [
											{
												$match: {
													$expr: {
														$eq: [foreignFieldRef, "$$localFieldValue"],
													},
												},
											},
											{ $limit: limit },
										],
										as: joinedModel,
									},
								});
							} else {
								// Use simple syntax when no limit is needed
								pipeline.push({
									$lookup: {
										from: joinedModel,
										localField: localFieldName,
										foreignField: foreignFieldName,
										as: joinedModel,
									},
								});
							}

							if (isUnique) {
								// For one-to-one relationships, unwind to flatten to a single object
								pipeline.push({
									$unwind: {
										path: `$${joinedModel}`,
										preserveNullAndEmptyArrays: true,
									},
								});
							}
							// For one-to-many, keep as array - no unwind
						}
					}

					if (select) {
						const projection: any = {};
						select.forEach((field) => {
							projection[getFieldName({ field, model: modelKey })] = 1;
						});

						// Include joined collections in projection
						if (join) {
							for (const joinedModel of Object.keys(join)) {
								projection[joinedModel] = 1;
							}
						}

						pipeline.push({ $project: projection });
					}

					pipeline.push({ $limit: 1 });

					const res = await db
						.collection(model)
						.aggregate(pipeline, { session })
						.toArray();

					if (!res || res.length === 0) return null;
					return res[0] as any;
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
					retryFieldIndexSetup();
					const matchStage = where
						? { $match: convertWhereClause({ where, modelKey }) }
						: { $match: {} };
					const pipeline: any[] = [matchStage];

					if (join) {
						for (const [joinedModel, joinConfig] of Object.entries(join)) {
							const localField = getFieldName({
								field: joinConfig.on.from,
								model: modelKey,
							});
							const foreignField = getFieldName({
								field: joinConfig.on.to,
								model: joinConfig.modelKey ?? joinedModel,
							});

							const localFieldName = localField === "id" ? "_id" : localField;
							const foreignFieldName =
								foreignField === "id" ? "_id" : foreignField;

							// Only unwind if the foreign field has a unique constraint (one-to-one relationship)
							const foreignFieldAttribute = getFieldAttributes({
								model: joinConfig.modelKey ?? joinedModel,
								field: joinConfig.on.to,
							});
							const isUnique = foreignFieldAttribute?.unique === true;

							// For unique relationships, limit is ignored (as per JoinConfig type)
							// For non-unique relationships, apply limit if specified
							const shouldLimit =
								joinConfig.relation !== "one-to-one" &&
								joinConfig.limit !== undefined;

							const limit =
								joinConfig.limit ??
								options.advanced?.database?.defaultFindManyLimit ??
								100;
							if (shouldLimit && limit > 0) {
								// Use pipeline syntax to support limit
								// Construct the field reference string for the foreign field
								const foreignFieldRef = `$${foreignFieldName}`;
								pipeline.push({
									$lookup: {
										from: joinedModel,
										let: { localFieldValue: `$${localFieldName}` },
										pipeline: [
											{
												$match: {
													$expr: {
														$eq: [foreignFieldRef, "$$localFieldValue"],
													},
												},
											},
											{ $limit: limit },
										],
										as: joinedModel,
									},
								});
							} else {
								// Use simple syntax when no limit is needed
								pipeline.push({
									$lookup: {
										from: joinedModel,
										localField: localFieldName,
										foreignField: foreignFieldName,
										as: joinedModel,
									},
								});
							}

							if (isUnique) {
								// For one-to-one relationships, unwind to flatten to a single object
								pipeline.push({
									$unwind: {
										path: `$${joinedModel}`,
										preserveNullAndEmptyArrays: true,
									},
								});
							}
							// For one-to-many, keep as array - no unwind
						}
					}

					if (select?.length && select.length > 0) {
						const projection: any = {};
						select.forEach((field) => {
							projection[getFieldName({ field, model: modelKey })] = 1;
						});

						// Include joined collections in projection
						if (join) {
							for (const joinedModel of Object.keys(join)) {
								projection[joinedModel] = 1;
							}
						}

						pipeline.push({ $project: projection });
					}

					if (sortBy) {
						const sortField = getFieldName({
							field: sortBy.field,
							model: modelKey,
						});
						pipeline.push({
							$sort: {
								[sortField === "id" ? "_id" : sortField]:
									sortBy.direction === "desc" ? -1 : 1,
							},
						});
					}

					if (offset) {
						pipeline.push({ $skip: offset });
					}

					if (limit) {
						pipeline.push({ $limit: limit });
					}

					const res = await db
						.collection(model)
						.aggregate(pipeline, { session })
						.toArray();

					return res as any;
				},
				async count({ model, modelKey = model, where }) {
					retryFieldIndexSetup();
					const matchStage = where
						? { $match: convertWhereClause({ where, modelKey }) }
						: { $match: {} };
					const pipeline: any[] = [matchStage, { $count: "total" }];

					const res = await db
						.collection(model)
						.aggregate(pipeline, { session })
						.toArray();

					if (!res || res.length === 0) return 0;
					return res[0]?.total ?? 0;
				},
				async update({ model, modelKey = model, where, update: values }) {
					retryFieldIndexSetup();
					await ensureModelIndexes(model, modelKey);
					const clause = convertWhereClause({ where, modelKey });

					const res = await db.collection(model).findOneAndUpdate(
						clause,
						{ $set: values as any },
						{
							session,
							returnDocument: "after",
							includeResultMetadata: true,
						},
					);
					const doc = (res as any)?.value ?? null;
					if (!doc) return null;
					return doc as any;
				},
				async updateMany({ model, modelKey = model, where, update: values }) {
					retryFieldIndexSetup();
					await ensureModelIndexes(model, modelKey);
					const clause = convertWhereClause({ where, modelKey });

					const res = await db.collection(model).updateMany(
						clause,
						{
							$set: values as any,
						},
						{ session },
					);
					// Report matched documents, like the SQL adapters. `modifiedCount` is
					// 0 when a matched document already held the assigned values.
					return res.matchedCount;
				},
				async delete({ model, modelKey = model, where }) {
					retryFieldIndexSetup();
					const clause = convertWhereClause({ where, modelKey });
					await db.collection(model).deleteOne(clause, { session });
				},
				async deleteMany({ model, modelKey = model, where }) {
					retryFieldIndexSetup();
					const clause = convertWhereClause({ where, modelKey });
					const res = await db
						.collection(model)
						.deleteMany(clause, { session });
					return res.deletedCount;
				},
				async consumeOne({ model, modelKey = model, where }) {
					retryFieldIndexSetup();
					const clause = convertWhereClause({ where, modelKey });
					const doc = await db.collection(model).findOneAndDelete(clause, {
						session,
						includeResultMetadata: true,
					});
					return ((doc as any)?.value as any) ?? null;
				},
				async incrementOne({ model, modelKey = model, where, increment, set }) {
					retryFieldIndexSetup();
					await ensureModelIndexes(model, modelKey);
					const clause = convertWhereClause({ where, modelKey });
					const assignments = set ?? {};
					const increments = Object.entries(increment);
					if (
						increments.length === 0 &&
						Object.keys(assignments).length === 0
					) {
						return db.collection(model).findOne(clause, { session });
					}
					// A set-only guarded transition keeps a plain `$set`, which every
					// server supports, including those without pipeline updates. `$inc`
					// fails on an explicit null, so increments use a one-stage pipeline
					// that treats a null or missing counter as 0. Pipeline updates need
					// MongoDB 4.2 or later, as the adapter docs state. Pipeline values
					// are expressions, so every absolute value is wrapped in `$literal`.
					let update: Document | Document[];
					if (increments.length === 0) {
						update = { $set: assignments };
					} else {
						const setExpressions: Document = {};
						for (const [field, value] of Object.entries(assignments)) {
							setExpressions[field] = { $literal: value };
						}
						for (const [field, delta] of increments) {
							if (field.startsWith("$")) {
								throw new BetterAuthError(
									`incrementOne cannot increment the field "${field}" on MongoDB.`,
								);
							}
							setExpressions[field] = {
								$add: [{ $ifNull: [`$${field}`, 0] }, delta],
							};
						}
						update = [{ $set: setExpressions }];
					}
					const res = await db
						.collection(model)
						.findOneAndUpdate(clause, update, {
							session,
							returnDocument: "after",
							includeResultMetadata: true,
						});
					return ((res as any)?.value as any) ?? null;
				},
			};
		};

	let lazyAdapter:
		| ((options: BetterAuthOptions) => DBAdapter<BetterAuthOptions>)
		| null = null;
	let adapterOptions: AdapterFactoryOptions | null = null;
	adapterOptions = {
		config: {
			adapterId: "mongodb-adapter",
			adapterName: "MongoDB Adapter",
			usePlural: config?.usePlural ?? false,
			debugLogs: config?.debugLogs ?? false,
			mapKeysTransformInput: {
				id: "_id",
			},
			mapKeysTransformOutput: {
				_id: "id",
			},
			supportsArrays: true,
			supportsNumericIds: false,
			transaction:
				config?.client && (config?.transaction ?? true)
					? async (cb) => {
							if (!config.client) {
								return cb(lazyAdapter!(lazyOptions!));
							}

							const session = config.client.startSession();
							let commitAttempted = false;

							try {
								const adapter = createAdapterFactory({
									config: {
										...adapterOptions!.config,
										transaction: false,
									},
									adapter: createCustomAdapter(db, session),
								})(lazyOptions!);

								// `withTransaction` retries a `TransientTransactionError` (such as a
								// WriteConflict between concurrent transactions) and an unknown
								// commit result, so `cb` can run more than once.
								return await session.withTransaction(async () => {
									commitAttempted = false;
									const result = await cb(adapter);
									// `withTransaction` commits as soon as the callback resolves.
									commitAttempted = true;
									return result;
								});
							} catch (err) {
								// `withTransaction` aborts when the callback fails, but not when the
								// commit fails in flight: the driver then no longer reports the
								// session as being in a transaction, while the server keeps it open
								// until `transactionLifetimeLimitSeconds`. Abort it with a command.
								if (commitAttempted) {
									await abortTransactionCommand(config.client, session);
								}
								throw err;
							} finally {
								await session.endSession();
							}
						}
					: false,
			customTransformInput({
				action,
				data,
				field,
				fieldAttributes,
				schema,
				model,
				options,
			}) {
				const customIdGen = getCustomIdGenerator(options);
				if (field === "_id" || fieldAttributes.references?.field === "id") {
					if (customIdGen) {
						return data;
					}
					if (action !== "create" && action !== "update") {
						return data;
					}
					const IdClass =
						options.advanced?.database?.generateId === "uuid" ? UUID : ObjectId;
					if (data instanceof IdClass) {
						return data;
					}
					if (Array.isArray(data)) {
						return data.map((v) => {
							if (typeof v === "string") {
								try {
									return new IdClass(v);
								} catch {
									return v;
								}
							}
							return v;
						});
					}
					if (typeof data === "string") {
						try {
							return new IdClass(data);
						} catch {
							return data;
						}
					}
					if (
						fieldAttributes?.references?.field === "id" &&
						!fieldAttributes?.required &&
						data === null
					) {
						return null;
					}
					if (action === "update") {
						return data;
					}
					return new IdClass();
				}
				return data;
			},
			customTransformOutput({ data, field, fieldAttributes }) {
				if (field === "id" || fieldAttributes.references?.field === "id") {
					if (data instanceof UUID) {
						return data.toString();
					}
					if (data instanceof ObjectId) {
						return data.toHexString();
					}
					if (Array.isArray(data)) {
						return data.map((v) => {
							if (v instanceof UUID) {
								return v.toString();
							}
							if (v instanceof ObjectId) {
								return v.toHexString();
							}
							return v;
						});
					}
					return data;
				}
				return data;
			},
			customIdGenerator() {
				return new ObjectId().toString();
			},
		},
		adapter: createCustomAdapter(db),
	};
	lazyAdapter = createAdapterFactory(adapterOptions);

	return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
		lazyOptions = options;
		return lazyAdapter(options);
	};
};
