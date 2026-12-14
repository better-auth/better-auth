export {
	hasActiveTransaction,
	runWithDeferredAfterTransactionHooks,
} from "../context/transaction";
export {
	encodeDeterministicId,
	encodeDeterministicIdCandidates,
} from "./adapter/get-id-field";
export {
	type BoundedDatabaseIndexDialect,
	type DBTableIndexSource,
	getDatabaseFieldIndexName,
	getDatabaseIndexName,
	getDatabaseIndexStringLength,
	getPortableDatabaseIdentifierKey,
	type ResolvedDBTableIndex,
	resolveDatabaseSchemaIndexes,
	resolveDatabaseTableIndexes,
} from "./database-index";
export { isUniqueViolation, isValueTooLong } from "./errors";
export { getAuthTablesWithResolvedIndexes } from "./get-tables";
export {
	chunkArray,
	findAllPages,
	isPaginationProgressError,
} from "./paginate";
export {
	checksSchema,
	createSchemaCheck,
	invalidateSchemaChecks,
	registerSchemaCheck,
	runtimeSchemaCheckFor,
	type SchemaCheck,
	schemaCheckFor,
} from "./schema-check";
export {
	diffSchema,
	type ExpectedSchema,
	formatSchemaFinding,
	getExpectedSchema,
	type IntrospectedColumn,
	type IntrospectedTable,
	type SchemaFinding,
	SchemaMismatchError,
	type SchemaSource,
} from "./schema-diff";
export { redactSecondaryStorageErrors } from "./secondary-storage-errors";
export {
	getSessionAuthentication,
	recordSessionAuthentication,
	type SessionAuthentication,
} from "./session-authentication";
