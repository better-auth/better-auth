import * as z from "zod";
import type {
	SCIM_RESOURCE_SCHEMA_REGISTRY,
	SCIMResourceType,
} from "./resource-schema-registry";
import {
	resolveSCIMResponseAttributePath,
	stripSCIMCoreAttributePrefix,
} from "./resource-schema-registry";

export type { SCIMResourceType } from "./resource-schema-registry";

/** Maximum number of resources returned by one classic SCIM page. */
export const SCIM_MAX_PAGE_SIZE = 100;

/** Maximum one-based `startIndex` accepted for classic SCIM pagination. */
const SCIM_MAX_START_INDEX = 100_000;

/** Maximum raw string length accepted for numeric pagination parameters. */
const SCIM_MAX_INTEGER_PARAM_LENGTH = 64;

/** Maximum raw UTF-16 length of a SCIM `filter` query parameter. */
const SCIM_MAX_FILTER_LENGTH = 4_096;

/** Maximum number of `and`-joined equality expressions in one SCIM filter. */
const SCIM_MAX_FILTER_EXPRESSIONS = 10;

/** Maximum cumulative UTF-16 length of `attributes` or `excludedAttributes`. */
const SCIM_MAX_ATTRIBUTE_LIST_LENGTH = 8_192;

/** Maximum number of attribute path items in `attributes` or `excludedAttributes`. */
const SCIM_MAX_ATTRIBUTE_PATHS = 128;

/** Maximum trimmed UTF-16 length of a single response attribute path. */
const SCIM_MAX_ATTRIBUTE_PATH_LENGTH = 256;

export type SCIMUserFilterAttribute =
	(typeof SCIM_RESOURCE_SCHEMA_REGISTRY.User.filterAttributes)[number];

export type SCIMGroupFilterAttribute =
	(typeof SCIM_RESOURCE_SCHEMA_REGISTRY.Group.filterAttributes)[number];

export interface SCIMEqualityFilter<Attribute extends string> {
	attribute: Attribute;
	operator: "eq";
	value: string;
}

export type SCIMFilterCombinator = "and" | "or";

export interface SCIMClassicPagination {
	/** One-based index of the first requested resource. */
	startIndex: number;
	/** Zero-based database offset derived from `startIndex`. */
	offset: number;
	/** Requested page size after applying the server maximum. */
	count: number;
}

export type SCIMAttributeProjection =
	| { mode: "default" }
	| { mode: "include"; attributes: ReadonlySet<string> }
	| { mode: "exclude"; excludedAttributes: ReadonlySet<string> };

export type SCIMCollectionQueryInput = {
	filter?: string;
	startIndex?: number | string;
	count?: number | string;
	attributes?: string | readonly string[];
	excludedAttributes?: string | readonly string[];
};

function createAttributeListQueryParameterSchema(
	parameter: "attributes" | "excludedAttributes",
) {
	return z
		.union([
			z.string(),
			z
				.custom<string[]>(
					(value) =>
						Array.isArray(value) && value.length <= SCIM_MAX_ATTRIBUTE_PATHS,
					{
						message: `${parameter} cannot contain more than ${SCIM_MAX_ATTRIBUTE_PATHS} attribute paths`,
					},
				)
				.pipe(z.array(z.string())),
		])
		.optional();
}

/** RFC 7644 SearchRequest schema URI. */
export const SCIM_SEARCH_REQUEST_SCHEMA =
	"urn:ietf:params:scim:api:messages:2.0:SearchRequest";

/** HTTP query shape shared by resource-returning SCIM endpoints. */
export const scimAttributeProjectionQuerySchema = z.object({
	attributes: createAttributeListQueryParameterSchema("attributes"),
	excludedAttributes:
		createAttributeListQueryParameterSchema("excludedAttributes"),
});

/** HTTP query shape shared by the User and Group collection endpoints. */
export const scimCollectionQuerySchema =
	scimAttributeProjectionQuerySchema.extend({
		filter: z.string().optional(),
		startIndex: z.union([z.string(), z.number()]).optional(),
		count: z.union([z.string(), z.number()]).optional(),
	});

/** JSON body for RFC 7644 POST /.search on a resource collection. */
export const scimSearchRequestSchema = scimCollectionQuerySchema.extend({
	schemas: z
		.array(z.literal(SCIM_SEARCH_REQUEST_SCHEMA))
		.length(1, "schemas must contain only the SearchRequest schema"),
	startIndex: z.number().int().optional(),
	count: z.number().int().optional(),
});

export type SCIMSearchRequest = z.infer<typeof scimSearchRequestSchema>;

export type SCIMCollectionQueryError =
	| {
			code: "invalid-start-index";
			parameter: "startIndex";
			scimType: "invalidValue";
			detail: string;
	  }
	| {
			code: "invalid-count";
			parameter: "count";
			scimType: "invalidValue";
			detail: string;
	  }
	| {
			code: "invalid-filter-syntax";
			parameter: "filter";
			scimType: "invalidFilter";
			detail: string;
	  }
	| {
			code: "unsupported-filter-operator";
			parameter: "filter";
			scimType: "invalidFilter";
			detail: string;
	  }
	| {
			code: "unsupported-filter-attribute";
			parameter: "filter";
			scimType: "invalidFilter";
			detail: string;
	  }
	| {
			code: "invalid-filter-value";
			parameter: "filter";
			scimType: "invalidFilter";
			detail: string;
	  }
	| {
			code: "invalid-attribute-list";
			parameter: "attributes" | "excludedAttributes";
			scimType: "invalidValue";
			detail: string;
	  }
	| {
			code: "conflicting-attribute-projection";
			parameter: "attributes";
			scimType: "invalidValue";
			detail: string;
	  };

export type SCIMQueryParseResult<Value> =
	| { ok: true; value: Value }
	| { ok: false; error: SCIMCollectionQueryError };

export interface SCIMCollectionQuery<Attribute extends string> {
	filters: readonly SCIMEqualityFilter<Attribute>[];
	filterCombinator: SCIMFilterCombinator;
	pagination: SCIMClassicPagination;
	projection: SCIMAttributeProjection;
}

type SCIMFilterAttribute = SCIMUserFilterAttribute | SCIMGroupFilterAttribute;

function invalidIntegerError(
	parameter: "startIndex" | "count",
	detail = `${parameter} must be an integer`,
): SCIMQueryParseResult<never> {
	return {
		ok: false,
		error:
			parameter === "startIndex"
				? {
						code: "invalid-start-index",
						parameter,
						scimType: "invalidValue",
						detail,
					}
				: {
						code: "invalid-count",
						parameter,
						scimType: "invalidValue",
						detail,
					},
	};
}

function parseInteger(
	input: number | string | undefined,
	parameter: "startIndex" | "count",
): SCIMQueryParseResult<number | undefined> {
	if (input === undefined) return { ok: true, value: undefined };

	let parsed: number;
	if (typeof input === "number") {
		parsed = input;
	} else {
		if (input.length > SCIM_MAX_INTEGER_PARAM_LENGTH) {
			return invalidIntegerError(parameter);
		}
		const trimmed = input.trim();
		parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	}

	if (!Number.isSafeInteger(parsed)) {
		return invalidIntegerError(parameter);
	}

	return { ok: true, value: parsed === 0 ? 0 : parsed };
}

/** Parse and normalize RFC 7644 classic pagination parameters. */
function parseSCIMClassicPagination(input: {
	startIndex?: number | string;
	count?: number | string;
}): SCIMQueryParseResult<SCIMClassicPagination> {
	const parsedStartIndex = parseInteger(input.startIndex, "startIndex");
	if (!parsedStartIndex.ok) return parsedStartIndex;

	if (
		parsedStartIndex.value !== undefined &&
		parsedStartIndex.value > SCIM_MAX_START_INDEX
	) {
		return invalidIntegerError(
			"startIndex",
			`startIndex cannot exceed ${SCIM_MAX_START_INDEX}`,
		);
	}

	const parsedCount = parseInteger(input.count, "count");
	if (!parsedCount.ok) return parsedCount;

	const startIndex = Math.max(parsedStartIndex.value ?? 1, 1);
	const count = Math.min(
		Math.max(parsedCount.value ?? SCIM_MAX_PAGE_SIZE, 0),
		SCIM_MAX_PAGE_SIZE,
	);

	return {
		ok: true,
		value: {
			startIndex,
			offset: startIndex - 1,
			count,
		},
	};
}

function canonicalizeFilterAttribute(
	resourceType: SCIMResourceType,
	attribute: string,
): SCIMFilterAttribute | undefined {
	// cspell:ignore typeeq
	const normalizedAttribute = stripSCIMCoreAttributePrefix(
		resourceType,
		attribute,
	);
	if (
		/^emails\[\s*type\s+eq\s+"work"\s*\]\.value$/i.test(normalizedAttribute)
	) {
		return resourceType === "User" ? "emails.work.value" : undefined;
	}
	if (
		!/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)?$/.test(
			normalizedAttribute,
		)
	) {
		return undefined;
	}
	switch (normalizedAttribute.toLowerCase()) {
		case "id":
			return "id";
		case "externalid":
			return "externalId";
		case "username":
			return resourceType === "User" ? "userName" : undefined;
		case "emails.value":
			return resourceType === "User" ? "emails.value" : undefined;
		case "displayname":
			return resourceType === "Group" ? "displayName" : undefined;
		default:
			return undefined;
	}
}

interface SCIMFilterOperation {
	rawAttribute: string;
	rawOperator: string;
	rawValue: string;
}

function invalidFilterSyntax(detail: string): SCIMQueryParseResult<never> {
	return {
		ok: false,
		error: {
			code: "invalid-filter-syntax",
			parameter: "filter",
			scimType: "invalidFilter",
			detail,
		},
	};
}

function isASCIIAlpha(character: string | undefined): boolean {
	if (!character) return false;
	const code = character.charCodeAt(0);
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(character: string | undefined): boolean {
	return character !== undefined && /\s/.test(character);
}

function scanSCIMFilterTopLevel(
	filter: string,
	onWord: (
		start: number,
		end: number,
	) => SCIMQueryParseResult<void> | undefined,
): SCIMQueryParseResult<void> {
	let bracketDepth = 0;
	let quoted = false;
	let escaped = false;

	for (let index = 0; index < filter.length; index += 1) {
		const character = filter[index];
		if (quoted) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (character === "\\") {
				escaped = true;
				continue;
			}
			if (character === '"') quoted = false;
			continue;
		}

		if (character === '"') {
			quoted = true;
			continue;
		}
		if (character === "[") {
			bracketDepth += 1;
			continue;
		}
		if (character === "]") {
			if (bracketDepth === 0) {
				return invalidFilterSyntax(
					"filter contains malformed quotes or brackets",
				);
			}
			bracketDepth -= 1;
			continue;
		}
		if (character === "(" || character === ")") {
			return invalidFilterSyntax(
				"filter grouping with parentheses is not supported",
			);
		}
		if (bracketDepth !== 0 || !isASCIIAlpha(character)) {
			continue;
		}

		const start = index;
		while (isASCIIAlpha(filter[index + 1])) index += 1;
		const end = index + 1;
		const callbackResult = onWord(start, end);
		if (callbackResult && !callbackResult.ok) return callbackResult;
	}

	if (quoted || bracketDepth !== 0) {
		return invalidFilterSyntax("filter contains malformed quotes or brackets");
	}
	return { ok: true, value: undefined };
}

function findTopLevelFilterOperation(
	filter: string,
): SCIMQueryParseResult<SCIMFilterOperation | undefined> {
	let operation: SCIMFilterOperation | undefined;
	const scan = scanSCIMFilterTopLevel(filter, (start, end) => {
		if (operation) return undefined;
		if (!isWhitespace(filter[start - 1]) || !isWhitespace(filter[end])) {
			return undefined;
		}

		const rawAttribute = filter.slice(0, start).trim();
		const rawValue = filter.slice(end).trim();
		if (!rawAttribute || !rawValue) return undefined;
		operation = {
			rawAttribute,
			rawOperator: filter.slice(start, end),
			rawValue,
		};
		return undefined;
	});
	if (!scan.ok) return scan;

	return { ok: true, value: operation };
}

function parseSCIMEqualityFilter(
	resourceType: "User",
	filter?: string,
): SCIMQueryParseResult<
	SCIMEqualityFilter<SCIMUserFilterAttribute> | undefined
>;
function parseSCIMEqualityFilter(
	resourceType: "Group",
	filter?: string,
): SCIMQueryParseResult<
	SCIMEqualityFilter<SCIMGroupFilterAttribute> | undefined
>;
/** Parse one equality expression from the supported collection-filter grammar. */
function parseSCIMEqualityFilter(
	resourceType: SCIMResourceType,
	filter?: string,
): SCIMQueryParseResult<SCIMEqualityFilter<SCIMFilterAttribute> | undefined> {
	if (filter === undefined || filter.trim() === "") {
		return { ok: true, value: undefined };
	}

	const parsedOperation = findTopLevelFilterOperation(filter.trim());
	if (!parsedOperation.ok) return parsedOperation;
	const operation = parsedOperation.value;
	if (!operation) {
		return invalidFilterSyntax('filter must use the form attribute eq "value"');
	}

	const { rawAttribute, rawOperator, rawValue } = operation;
	if (rawOperator.toLowerCase() !== "eq") {
		return {
			ok: false,
			error: {
				code: "unsupported-filter-operator",
				parameter: "filter",
				scimType: "invalidFilter",
				detail: `filter operator ${rawOperator} is not supported`,
			},
		};
	}

	const attribute = canonicalizeFilterAttribute(resourceType, rawAttribute);
	if (!attribute) {
		return {
			ok: false,
			error: {
				code: "unsupported-filter-attribute",
				parameter: "filter",
				scimType: "invalidFilter",
				detail: `filter attribute ${rawAttribute} is not supported for ${resourceType}`,
			},
		};
	}

	let value: unknown;
	try {
		value = JSON.parse(rawValue);
	} catch {
		return {
			ok: false,
			error: {
				code: "invalid-filter-value",
				parameter: "filter",
				scimType: "invalidFilter",
				detail: "filter equality value must be a valid quoted JSON string",
			},
		};
	}

	if (typeof value !== "string") {
		return {
			ok: false,
			error: {
				code: "invalid-filter-value",
				parameter: "filter",
				scimType: "invalidFilter",
				detail: "filter equality value must be a quoted string",
			},
		};
	}

	return {
		ok: true,
		value: { attribute, operator: "eq", value },
	};
}

function splitFilterLogicalExpressions(filter: string): SCIMQueryParseResult<{
	combinator: SCIMFilterCombinator;
	expressions: readonly string[];
}> {
	const expressions: string[] = [];
	let expressionStart = 0;
	let tooManyExpressions = false;
	let combinator: SCIMFilterCombinator | undefined;
	let mixedCombinators = false;

	const scan = scanSCIMFilterTopLevel(filter, (start, end) => {
		const logical = filter.slice(start, end).toLowerCase();
		if (
			(logical !== "and" && logical !== "or") ||
			!isWhitespace(filter[start - 1]) ||
			!isWhitespace(filter[end])
		) {
			return undefined;
		}
		if (combinator && combinator !== logical) {
			mixedCombinators = true;
			return undefined;
		}
		combinator = logical;

		const expression = filter.slice(expressionStart, start).trim();
		if (!expression) {
			return invalidFilterSyntax("filter contains an invalid conjunction");
		}
		expressionStart = end;
		if (expressions.length >= SCIM_MAX_FILTER_EXPRESSIONS - 1) {
			tooManyExpressions = true;
			return undefined;
		}
		expressions.push(expression);
		return undefined;
	});
	if (!scan.ok) return scan;
	if (mixedCombinators) {
		return invalidFilterSyntax(
			"filter cannot mix and and or without parentheses",
		);
	}

	const finalExpression = filter.slice(expressionStart).trim();
	if (!finalExpression) {
		return invalidFilterSyntax("filter contains an invalid conjunction");
	}
	if (tooManyExpressions) {
		return invalidFilterSyntax(
			`filter supports at most ${SCIM_MAX_FILTER_EXPRESSIONS} equality expressions`,
		);
	}
	expressions.push(finalExpression);
	return {
		ok: true,
		value: { combinator: combinator ?? "and", expressions },
	};
}

function parseSCIMFilter(
	resourceType: "User",
	filter?: string,
): SCIMQueryParseResult<{
	combinator: SCIMFilterCombinator;
	filters: readonly SCIMEqualityFilter<SCIMUserFilterAttribute>[];
}>;
function parseSCIMFilter(
	resourceType: "Group",
	filter?: string,
): SCIMQueryParseResult<{
	combinator: SCIMFilterCombinator;
	filters: readonly SCIMEqualityFilter<SCIMGroupFilterAttribute>[];
}>;
/** Parse a uniform and/or of case-insensitive equality expressions. */
function parseSCIMFilter(
	resourceType: SCIMResourceType,
	filter?: string,
): SCIMQueryParseResult<{
	combinator: SCIMFilterCombinator;
	filters: readonly SCIMEqualityFilter<SCIMFilterAttribute>[];
}> {
	if (filter === undefined) {
		return { ok: true, value: { combinator: "and", filters: [] } };
	}
	if (filter.length > SCIM_MAX_FILTER_LENGTH) {
		return invalidFilterSyntax(
			`filter exceeds the maximum length of ${SCIM_MAX_FILTER_LENGTH} characters`,
		);
	}
	if (filter.trim() === "") {
		return { ok: true, value: { combinator: "and", filters: [] } };
	}
	const expressions = splitFilterLogicalExpressions(filter);
	if (!expressions.ok) return expressions;

	const filters: SCIMEqualityFilter<SCIMFilterAttribute>[] = [];
	for (const expression of expressions.value.expressions) {
		const parsed =
			resourceType === "User"
				? parseSCIMEqualityFilter("User", expression)
				: parseSCIMEqualityFilter("Group", expression);
		if (!parsed.ok) return parsed;
		if (parsed.value) filters.push(parsed.value);
	}
	return {
		ok: true,
		value: { combinator: expressions.value.combinator, filters },
	};
}

function invalidAttributeListError(
	parameter: "attributes" | "excludedAttributes",
	detail: string,
): SCIMQueryParseResult<never> {
	return {
		ok: false,
		error: {
			code: "invalid-attribute-list",
			parameter,
			scimType: "invalidValue",
			detail,
		},
	};
}

function normalizeAttributeList(
	resourceType: SCIMResourceType,
	input: string | readonly string[] | undefined,
	parameter: "attributes" | "excludedAttributes",
): SCIMQueryParseResult<ReadonlySet<string> | undefined> {
	if (input === undefined) return { ok: true, value: undefined };
	const values = typeof input === "string" ? [input] : input;
	if (values.length === 0) return { ok: true, value: undefined };
	if (values.length > SCIM_MAX_ATTRIBUTE_PATHS) {
		return invalidAttributeListError(
			parameter,
			`${parameter} cannot contain more than ${SCIM_MAX_ATTRIBUTE_PATHS} attribute paths`,
		);
	}

	const attributes = new Set<string>();
	let totalLength = 0;
	let rawItemCount = 0;
	for (const value of values) {
		totalLength += value.length;
		if (totalLength > SCIM_MAX_ATTRIBUTE_LIST_LENGTH) {
			return invalidAttributeListError(
				parameter,
				`${parameter} exceeds the maximum length of ${SCIM_MAX_ATTRIBUTE_LIST_LENGTH} characters`,
			);
		}
		if (value.trim() === "") continue;

		let cursor = 0;
		while (cursor <= value.length) {
			const commaIndex = value.indexOf(",", cursor);
			const end = commaIndex === -1 ? value.length : commaIndex;
			rawItemCount += 1;
			if (rawItemCount > SCIM_MAX_ATTRIBUTE_PATHS) {
				return invalidAttributeListError(
					parameter,
					`${parameter} cannot contain more than ${SCIM_MAX_ATTRIBUTE_PATHS} attribute paths`,
				);
			}
			const attribute = value.slice(cursor, end).trim();
			if (!attribute || !/^\S+$/.test(attribute)) {
				return invalidAttributeListError(
					parameter,
					`${parameter} must be a comma-separated list of attribute paths`,
				);
			}
			if (attribute.length > SCIM_MAX_ATTRIBUTE_PATH_LENGTH) {
				return invalidAttributeListError(
					parameter,
					`${parameter} path exceeds the maximum length of ${SCIM_MAX_ATTRIBUTE_PATH_LENGTH} characters`,
				);
			}
			const normalizedAttribute = resolveSCIMResponseAttributePath(
				resourceType,
				attribute,
			);
			attributes.add(normalizedAttribute.toLowerCase());
			if (commaIndex === -1) break;
			cursor = commaIndex + 1;
		}
	}

	return attributes.size > 0
		? { ok: true, value: attributes }
		: { ok: true, value: undefined };
}

/** Parse mutually exclusive response attribute projection parameters. */
export function parseSCIMAttributeProjection(
	resourceType: SCIMResourceType,
	input: {
		attributes?: string | readonly string[];
		excludedAttributes?: string | readonly string[];
	},
): SCIMQueryParseResult<SCIMAttributeProjection> {
	const attributes = normalizeAttributeList(
		resourceType,
		input.attributes,
		"attributes",
	);
	if (!attributes.ok) return attributes;

	const excludedAttributes = normalizeAttributeList(
		resourceType,
		input.excludedAttributes,
		"excludedAttributes",
	);
	if (!excludedAttributes.ok) return excludedAttributes;

	if (attributes.value && excludedAttributes.value) {
		return {
			ok: false,
			error: {
				code: "conflicting-attribute-projection",
				parameter: "attributes",
				scimType: "invalidValue",
				detail: "attributes and excludedAttributes cannot be used together",
			},
		};
	}

	if (attributes.value) {
		return {
			ok: true,
			value: { mode: "include", attributes: attributes.value },
		};
	}
	if (excludedAttributes.value) {
		return {
			ok: true,
			value: {
				mode: "exclude",
				excludedAttributes: excludedAttributes.value,
			},
		};
	}
	return { ok: true, value: { mode: "default" } };
}

export function parseSCIMCollectionQuery(
	resourceType: "User",
	input: SCIMCollectionQueryInput,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMUserFilterAttribute>>;
export function parseSCIMCollectionQuery(
	resourceType: "Group",
	input: SCIMCollectionQueryInput,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMGroupFilterAttribute>>;
/** Parse endpoint input into a typed, resource-specific collection query. */
export function parseSCIMCollectionQuery(
	resourceType: SCIMResourceType,
	input: SCIMCollectionQueryInput,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMFilterAttribute>> {
	const pagination = parseSCIMClassicPagination(input);
	if (!pagination.ok) return pagination;

	const filters =
		resourceType === "User"
			? parseSCIMFilter("User", input.filter)
			: parseSCIMFilter("Group", input.filter);
	if (!filters.ok) return filters;

	const projection = parseSCIMAttributeProjection(resourceType, input);
	if (!projection.ok) return projection;

	return {
		ok: true,
		value: {
			filters: filters.value.filters,
			filterCombinator: filters.value.combinator,
			pagination: pagination.value,
			projection: projection.value,
		},
	};
}

/** Copy SearchRequest query fields into the shared collection-query input. */
export function toSCIMCollectionQueryInput(
	request: SCIMCollectionQueryInput | SCIMSearchRequest,
): SCIMCollectionQueryInput {
	return {
		...(request.filter !== undefined ? { filter: request.filter } : {}),
		...(request.startIndex !== undefined
			? { startIndex: request.startIndex }
			: {}),
		...(request.count !== undefined ? { count: request.count } : {}),
		...(request.attributes !== undefined
			? { attributes: request.attributes }
			: {}),
		...(request.excludedAttributes !== undefined
			? { excludedAttributes: request.excludedAttributes }
			: {}),
	};
}

export function parseSCIMSearchCollectionQuery(
	resourceType: "User",
	request: SCIMSearchRequest,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMUserFilterAttribute>>;
export function parseSCIMSearchCollectionQuery(
	resourceType: "Group",
	request: SCIMSearchRequest,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMGroupFilterAttribute>>;
/**
 * Parse a SearchRequest body into the same collection query as GET list.
 *
 * `sortBy` and `sortOrder` are omitted from the body schema so they are
 * ignored like unknown GET query parameters. ServiceProviderConfig
 * advertises `sort.supported: false`.
 */
export function parseSCIMSearchCollectionQuery(
	resourceType: SCIMResourceType,
	request: SCIMSearchRequest,
): SCIMQueryParseResult<SCIMCollectionQuery<SCIMFilterAttribute>> {
	return resourceType === "User"
		? parseSCIMCollectionQuery("User", toSCIMCollectionQueryInput(request))
		: parseSCIMCollectionQuery("Group", toSCIMCollectionQueryInput(request));
}
