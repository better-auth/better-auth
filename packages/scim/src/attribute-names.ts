import { SCIM_MAX_VALUE_DEPTH } from "./patch-limits";
import type { SCIMResourceType } from "./resource-schema-registry";
import { SCIM_RESOURCE_SCHEMA_REGISTRY } from "./resource-schema-registry";
import { createSCIMError } from "./scim-error";

/**
 * RFC 7643 Section 2.1 makes attribute names case-insensitive. These helpers
 * rewrite request keys to the names the resource schema declares, so the rest
 * of the plugin can match attributes exactly. Unknown keys are left unchanged.
 */

/** An attribute name and its sub-attribute names. */
export interface SCIMAttributeName {
	name: string;
	subAttributes?: readonly SCIMAttributeName[];
}

export interface CompiledSCIMAttributeNameTable {
	readonly attributesByLowerName: ReadonlyMap<
		string,
		{
			readonly name: string;
			readonly subAttributes?: CompiledSCIMAttributeNameTable;
		}
	>;
	readonly extensionsByLowerId: ReadonlyMap<
		string,
		{
			readonly id: string;
			readonly attributes: CompiledSCIMAttributeNameTable;
		}
	>;
}

/** Attributes RFC 7643 Section 3.1 defines on every resource. */
const SCIM_COMMON_ATTRIBUTES: readonly SCIMAttributeName[] = [
	{ name: "schemas" },
	{ name: "id" },
	{ name: "externalId" },
	{ name: "meta" },
];

const EMPTY_EXTENSIONS: CompiledSCIMAttributeNameTable["extensionsByLowerId"] =
	new Map();

/** Attributes RFC 7644 Section 3.4.3 defines on SearchRequest. */
const SCIM_SEARCH_REQUEST_ATTRIBUTES: readonly SCIMAttributeName[] = [
	{ name: "schemas" },
	{ name: "attributes" },
	{ name: "excludedAttributes" },
	{ name: "filter" },
	{ name: "sortBy" },
	{ name: "sortOrder" },
	{ name: "startIndex" },
	{ name: "count" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compile an attribute list into an O(1) lowercase lookup tree. */
export function compileSCIMAttributeNameTable(
	attributes: readonly SCIMAttributeName[],
	extensions: readonly {
		id: string;
		attributes: readonly SCIMAttributeName[];
	}[] = [],
): CompiledSCIMAttributeNameTable {
	const attributesByLowerName = new Map<
		string,
		{
			readonly name: string;
			readonly subAttributes?: CompiledSCIMAttributeNameTable;
		}
	>();
	for (const attribute of attributes) {
		attributesByLowerName.set(attribute.name.toLowerCase(), {
			name: attribute.name,
			...(attribute.subAttributes
				? {
						subAttributes: compileSCIMAttributeNameTable(
							attribute.subAttributes,
						),
					}
				: {}),
		});
	}
	const extensionsByLowerId =
		extensions.length === 0
			? EMPTY_EXTENSIONS
			: new Map(
					extensions.map((extension) => [
						extension.id.toLowerCase(),
						{
							id: extension.id,
							attributes: compileSCIMAttributeNameTable(extension.attributes),
						},
					]),
				);
	return { attributesByLowerName, extensionsByLowerId };
}

function buildResourceAttributeTable(
	resourceType: SCIMResourceType,
): CompiledSCIMAttributeNameTable {
	const registry = SCIM_RESOURCE_SCHEMA_REGISTRY[resourceType];
	return compileSCIMAttributeNameTable(
		[...SCIM_COMMON_ATTRIBUTES, ...registry.discoverySchema.attributes],
		registry.schemas
			.filter((schema) => schema.id !== registry.schemaId)
			.map((schema) => ({
				id: schema.id,
				attributes: schema.discoverySchema.attributes,
			})),
	);
}

const RESOURCE_ATTRIBUTE_TABLES: Record<
	SCIMResourceType,
	CompiledSCIMAttributeNameTable
> = {
	User: buildResourceAttributeTable("User"),
	Group: buildResourceAttributeTable("Group"),
};

function canonicalizeRecordWithTable(
	record: Record<string, unknown>,
	table: CompiledSCIMAttributeNameTable,
	depth: number,
): Record<string, unknown> {
	if (depth > SCIM_MAX_VALUE_DEPTH) return record;
	let changed = false;
	const seenNames = new Set<string>();
	const entries: [string, unknown][] = [];
	for (const [key, entry] of Object.entries(record)) {
		const lowerKey = key.toLowerCase();
		const extension =
			table.extensionsByLowerId.size > 0
				? table.extensionsByLowerId.get(lowerKey)
				: undefined;
		const attribute = extension
			? undefined
			: table.attributesByLowerName.get(lowerKey);
		const name = extension?.id ?? attribute?.name ?? key;
		if (seenNames.has(name)) {
			throw createSCIMError("BAD_REQUEST", {
				detail: `${name} appears more than once with different letter case`,
				scimType: "invalidSyntax",
			});
		}
		const subTable = extension?.attributes ?? attribute?.subAttributes;
		const value = subTable
			? canonicalizeSCIMAttributeNamesWithTable(entry, subTable, depth + 1)
			: entry;
		if (name !== key || value !== entry) changed = true;
		seenNames.add(name);
		entries.push([name, value]);
	}
	// fromEntries keeps a `__proto__` key as data instead of setting the prototype.
	return changed ? Object.fromEntries(entries) : record;
}

/**
 * Rewrite the keys of a complex value, or of each complex entry in an array,
 * using a precompiled O(1) lookup table. Nested arrays are left unchanged.
 */
export function canonicalizeSCIMAttributeNamesWithTable(
	value: unknown,
	table: CompiledSCIMAttributeNameTable,
	depth = 0,
): unknown {
	if (depth > SCIM_MAX_VALUE_DEPTH) return value;
	if (isRecord(value)) return canonicalizeRecordWithTable(value, table, depth);
	if (!Array.isArray(value)) return value;
	let changed = false;
	const entries = value.map((entry) => {
		if (!isRecord(entry)) return entry;
		const canonical = canonicalizeRecordWithTable(entry, table, depth + 1);
		if (canonical !== entry) changed = true;
		return canonical;
	});
	return changed ? entries : value;
}

/**
 * Rewrite the attribute keys of a User or Group resource, including extension
 * schema keys, without mutating it. Throws `invalidSyntax` when two keys name
 * the same attribute with different letter case.
 */
export function canonicalizeSCIMResourceAttributeNames(
	resourceType: SCIMResourceType,
	resource: unknown,
): unknown {
	if (!isRecord(resource)) return resource;
	return canonicalizeRecordWithTable(
		resource,
		RESOURCE_ATTRIBUTE_TABLES[resourceType],
		0,
	);
}

/**
 * Rewrite SearchRequest member names to the RFC 7644 declared names without
 * mutating the body. Duplicate names that differ only by letter case throw
 * `invalidSyntax`.
 */
const SEARCH_REQUEST_ATTRIBUTE_TABLE = compileSCIMAttributeNameTable(
	SCIM_SEARCH_REQUEST_ATTRIBUTES,
);

export function canonicalizeSCIMSearchRequestAttributeNames(
	body: unknown,
): unknown {
	if (!isRecord(body)) return body;
	return canonicalizeRecordWithTable(body, SEARCH_REQUEST_ATTRIBUTE_TABLE, 0);
}
