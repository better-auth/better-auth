import type { CompiledSCIMAttributeNameTable } from "./attribute-names";
import { compileSCIMAttributeNameTable } from "./attribute-names";
import { SCIMGroupResourceSchema } from "./group-schemas";
import {
	resolveSCIMCanonicalAttributePath,
	stripSCIMCoreAttributePrefix,
} from "./resource-schema-registry";
import {
	SCIMEnterpriseUserResourceSchema,
	SCIMUserResourceSchema,
} from "./user-schemas";

export interface SCIMPatchAttributeDescriptor {
	readonly name: string;
	readonly type: string;
	readonly multiValued: boolean;
	readonly mutability?: string;
	readonly subAttributes?: readonly SCIMPatchAttributeDescriptor[];
	readonly subAttributesByLowerName?: ReadonlyMap<
		string,
		SCIMPatchAttributeDescriptor
	>;
	readonly subAttributeNameTable?: CompiledSCIMAttributeNameTable;
}

interface SCIMSchemaAttributeInput {
	readonly name: string;
	readonly type?: string;
	readonly multiValued?: boolean;
	readonly mutability?: string;
	readonly subAttributes?: readonly SCIMSchemaAttributeInput[];
}

function buildPatchAttributeMap(
	attributes: readonly SCIMSchemaAttributeInput[],
): ReadonlyMap<string, SCIMPatchAttributeDescriptor> {
	const map = new Map<string, SCIMPatchAttributeDescriptor>();
	for (const attribute of attributes) {
		const subAttributesByLowerName = attribute.subAttributes
			? buildPatchAttributeMap(attribute.subAttributes)
			: undefined;
		const subAttributes = subAttributesByLowerName
			? [...subAttributesByLowerName.values()]
			: undefined;
		map.set(attribute.name.toLowerCase(), {
			name: attribute.name,
			type: attribute.type ?? "string",
			multiValued: attribute.multiValued ?? false,
			mutability: attribute.mutability,
			...(subAttributes ? { subAttributes } : {}),
			...(subAttributesByLowerName ? { subAttributesByLowerName } : {}),
			...(subAttributes
				? {
						subAttributeNameTable: compileSCIMAttributeNameTable(subAttributes),
					}
				: {}),
		});
	}
	return map;
}

const USER_PATCH_ATTRIBUTES_BY_LOWER = buildPatchAttributeMap([
	...SCIMUserResourceSchema.attributes,
	// RFC 7643 Section 3.1 common writable attribute not repeated in discovery schema attributes.
	{
		name: "externalId",
		type: "string",
		multiValued: false,
		mutability: "readWrite",
	},
]);

export const ENTERPRISE_USER_PATCH_ATTRIBUTES_BY_LOWER = buildPatchAttributeMap(
	SCIMEnterpriseUserResourceSchema.attributes,
);

export const ENTERPRISE_USER_NAME_TABLE = compileSCIMAttributeNameTable(
	SCIMEnterpriseUserResourceSchema.attributes,
);

export const GROUP_MEMBER_NAME_TABLE = compileSCIMAttributeNameTable(
	SCIMGroupResourceSchema.attributes.find(
		(attribute) => attribute.name === "members",
	)?.subAttributes ?? [],
);

const MULTI_VALUED_PRIMARY_ATTRIBUTES = new Set([
	"emails",
	"phonenumbers",
	"addresses",
	"roles",
	"entitlements",
]);

function isWhitespaceCode(code: number): boolean {
	return (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x0a ||
		code === 0x0d ||
		code === 0x0c ||
		code === 0x0b ||
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000 ||
		code === 0xfeff
	);
}

function isAttrStartCode(code: number): boolean {
	return (
		(code >= 0x41 && code <= 0x5a) || // A-Z
		(code >= 0x61 && code <= 0x7a) || // a-z
		code === 0x24 // $
	);
}

function isAttrContinueCode(code: number): boolean {
	return (
		isAttrStartCode(code) ||
		(code >= 0x30 && code <= 0x39) || // 0-9
		code === 0x5f || // _
		code === 0x2d // -
	);
}

function skipWhitespace(input: string, index: number, end: number): number {
	while (index < end && isWhitespaceCode(input.charCodeAt(index))) {
		index++;
	}
	return index;
}

function scanIdentifier(
	input: string,
	index: number,
	end: number,
): { value: string; nextIndex: number } | null {
	if (index >= end || !isAttrStartCode(input.charCodeAt(index))) return null;
	let cursor = index + 1;
	while (cursor < end && isAttrContinueCode(input.charCodeAt(cursor))) {
		cursor++;
	}
	return { value: input.slice(index, cursor), nextIndex: cursor };
}

function scanQuotedString(
	input: string,
	index: number,
	end: number,
): { raw: string; nextIndex: number } | null {
	if (index >= end || input.charCodeAt(index) !== 0x22) return null;
	let cursor = index + 1;
	while (cursor < end) {
		const code = input.charCodeAt(cursor);
		if (code === 0x5c) {
			// Skip escaped character in O(1) without backtracking.
			cursor += 2;
			if (cursor > end) return null;
			continue;
		}
		if (code === 0x22) {
			return { raw: input.slice(index, cursor + 1), nextIndex: cursor + 1 };
		}
		cursor++;
	}
	return null;
}

interface ScannedFilterExpression {
	readonly attributeLower: string;
	readonly literal:
		| { readonly kind: "quoted"; readonly raw: string }
		| { readonly kind: "boolean"; readonly value: boolean };
	readonly nextIndex: number;
}

function scanSimpleEqFilter(
	input: string,
	openBracketIndex: number,
	end: number,
): ScannedFilterExpression | null {
	let cursor = skipWhitespace(input, openBracketIndex + 1, end);
	const filterAttr = scanIdentifier(input, cursor, end);
	if (!filterAttr) return null;
	cursor = filterAttr.nextIndex;

	const afterAttr = skipWhitespace(input, cursor, end);
	// Require whitespace between attribute and `eq`.
	if (afterAttr === cursor) return null;
	cursor = afterAttr;

	if (cursor + 2 > end) return null;
	const op0 = input.charCodeAt(cursor);
	const op1 = input.charCodeAt(cursor + 1);
	if (!((op0 === 0x65 || op0 === 0x45) && (op1 === 0x71 || op1 === 0x51))) {
		return null;
	}
	cursor += 2;

	const afterOp = skipWhitespace(input, cursor, end);
	// Require whitespace between `eq` and literal.
	if (afterOp === cursor) return null;
	cursor = afterOp;

	let literal: ScannedFilterExpression["literal"];
	if (cursor < end && input.charCodeAt(cursor) === 0x22) {
		const quoted = scanQuotedString(input, cursor, end);
		if (!quoted) return null;
		literal = { kind: "quoted", raw: quoted.raw };
		cursor = quoted.nextIndex;
	} else {
		const word = scanIdentifier(input, cursor, end);
		if (!word) return null;
		const lower = word.value.toLowerCase();
		if (lower === "true") {
			literal = { kind: "boolean", value: true };
		} else if (lower === "false") {
			literal = { kind: "boolean", value: false };
		} else {
			return null;
		}
		cursor = word.nextIndex;
	}

	cursor = skipWhitespace(input, cursor, end);
	if (cursor >= end || input.charCodeAt(cursor) !== 0x5d) return null;

	return {
		attributeLower: filterAttr.value.toLowerCase(),
		literal,
		nextIndex: cursor + 1,
	};
}

function parseJsonQuotedString(raw: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function parseSelectorStringContent(raw: string): string | undefined {
	// Support JSON escapes when valid; otherwise preserve the inner literal if non-empty.
	const jsonParsed = parseJsonQuotedString(raw);
	if (jsonParsed !== undefined) return jsonParsed;
	return raw.length >= 2 ? raw.slice(1, -1) : undefined;
}

export type ParsedSCIMUserPatchPath =
	| { readonly kind: "readOnly"; readonly rawPath: string }
	| { readonly kind: "enterpriseRoot"; readonly separator: "." | ":" }
	| {
			readonly kind: "attribute";
			readonly attribute: SCIMPatchAttributeDescriptor;
			readonly attributeName: string;
			readonly enterprise: boolean;
			readonly selectorType?: string;
			readonly selectorPrimary?: boolean;
			readonly subAttribute?: SCIMPatchAttributeDescriptor;
			readonly subAttributeName?: string;
	  };

export type SCIMUserPatchPathResult =
	| { readonly ok: true; readonly target: ParsedSCIMUserPatchPath }
	| {
			readonly ok: false;
			readonly reason: "tooLong" | "invalidPath" | "notMultiValued";
			readonly detail: string;
	  };

/**
 * Parse a SCIM User PATCH path in a single linear pass with zero regex
 * backtracking and O(1) schema attribute lookups.
 */
export function parseSCIMUserPatchPath(
	rawPath: string,
	maxPathLength?: number,
): SCIMUserPatchPathResult {
	if (maxPathLength !== undefined && rawPath.length > maxPathLength) {
		return {
			ok: false,
			reason: "tooLong",
			detail: `SCIM PATCH path exceeds the maximum length of ${maxPathLength} characters`,
		};
	}

	const trimmed = rawPath.trim();
	if (!trimmed) {
		return {
			ok: false,
			reason: "invalidPath",
			detail: `User PATCH path ${rawPath} is not supported`,
		};
	}

	const canonicalPath = resolveSCIMCanonicalAttributePath("User", trimmed);
	const canonicalLower = canonicalPath.toLowerCase();

	if (
		canonicalLower === "id" ||
		canonicalLower === "schemas" ||
		canonicalLower === "meta" ||
		canonicalLower.startsWith("meta.")
	) {
		return {
			ok: true,
			target: { kind: "readOnly", rawPath },
		};
	}

	if (canonicalLower === "enterprise") {
		return {
			ok: true,
			target: {
				kind: "enterpriseRoot",
				separator: trimmed.toLowerCase() === "enterprise" ? "." : ":",
			},
		};
	}

	const enterprisePrefix = "enterprise.";
	const enterprise = canonicalLower.startsWith(enterprisePrefix);
	const relativePath = enterprise
		? canonicalPath.slice(enterprisePrefix.length)
		: canonicalPath;
	const attributesMap = enterprise
		? ENTERPRISE_USER_PATCH_ATTRIBUTES_BY_LOWER
		: USER_PATCH_ATTRIBUTES_BY_LOWER;

	const len = relativePath.length;
	const attrToken = scanIdentifier(relativePath, 0, len);
	if (!attrToken) {
		return {
			ok: false,
			reason: "invalidPath",
			detail: `User PATCH path ${rawPath} is not supported`,
		};
	}

	let cursor = attrToken.nextIndex;
	const wsAfterAttr = skipWhitespace(relativePath, cursor, len);
	let hasFilter = false;
	let selectorType: string | undefined;
	let selectorPrimary: boolean | undefined;
	let subAttributeRaw: string | undefined;

	if (wsAfterAttr < len && relativePath.charCodeAt(wsAfterAttr) === 0x5b) {
		// Filtered value path: attr [ filter ] ( . subAttr )?
		const filter = scanSimpleEqFilter(relativePath, wsAfterAttr, len);
		if (!filter) {
			return {
				ok: false,
				reason: "invalidPath",
				detail: `User PATCH path ${rawPath} is not supported`,
			};
		}
		hasFilter = true;
		if (filter.attributeLower === "type") {
			if (filter.literal.kind !== "quoted") {
				return {
					ok: false,
					reason: "invalidPath",
					detail: `User PATCH path ${rawPath} is not supported`,
				};
			}
			const parsedValue = parseSelectorStringContent(filter.literal.raw);
			if (!parsedValue || parsedValue.length === 0) {
				return {
					ok: false,
					reason: "invalidPath",
					detail: `User PATCH path ${rawPath} is not supported`,
				};
			}
			selectorType = parsedValue.trim().toLowerCase();
			if (!selectorType) {
				return {
					ok: false,
					reason: "invalidPath",
					detail: `User PATCH path ${rawPath} is not supported`,
				};
			}
		} else if (filter.attributeLower === "primary") {
			if (filter.literal.kind === "boolean") {
				selectorPrimary = filter.literal.value;
			} else {
				const parsedValue = parseSelectorStringContent(filter.literal.raw);
				const lower = parsedValue?.toLowerCase();
				if (lower === "true") {
					selectorPrimary = true;
				} else if (lower === "false") {
					selectorPrimary = false;
				} else {
					return {
						ok: false,
						reason: "invalidPath",
						detail: `User PATCH path ${rawPath} is not supported`,
					};
				}
			}
		} else {
			return {
				ok: false,
				reason: "invalidPath",
				detail: `User PATCH path ${rawPath} is not supported`,
			};
		}

		cursor = skipWhitespace(relativePath, filter.nextIndex, len);
		if (cursor < len) {
			if (relativePath.charCodeAt(cursor) !== 0x2e) {
				return {
					ok: false,
					reason: "invalidPath",
					detail: `User PATCH path ${rawPath} is not supported`,
				};
			}
			cursor = skipWhitespace(relativePath, cursor + 1, len);
			const subToken = scanIdentifier(relativePath, cursor, len);
			if (!subToken || subToken.nextIndex !== len) {
				return {
					ok: false,
					reason: "invalidPath",
					detail: `User PATCH path ${rawPath} is not supported`,
				};
			}
			subAttributeRaw = subToken.value;
		}
	} else if (cursor < len) {
		// Simple dotted path: attr.subAttr (no spaces allowed around dot).
		if (relativePath.charCodeAt(cursor) !== 0x2e) {
			return {
				ok: false,
				reason: "invalidPath",
				detail: `User PATCH path ${rawPath} is not supported`,
			};
		}
		const subToken = scanIdentifier(relativePath, cursor + 1, len);
		if (!subToken || subToken.nextIndex !== len) {
			return {
				ok: false,
				reason: "invalidPath",
				detail: `User PATCH path ${rawPath} is not supported`,
			};
		}
		subAttributeRaw = subToken.value;
	}

	const attribute = attributesMap.get(attrToken.value.toLowerCase());
	if (!attribute) {
		return {
			ok: false,
			reason: "invalidPath",
			detail: `User PATCH path ${rawPath} is not supported`,
		};
	}

	const subAttribute = subAttributeRaw
		? attribute.subAttributesByLowerName?.get(subAttributeRaw.toLowerCase())
		: undefined;
	if (subAttributeRaw && !subAttribute) {
		return {
			ok: false,
			reason: "invalidPath",
			detail: `User PATCH path ${rawPath} is not supported`,
		};
	}

	if (hasFilter && !attribute.multiValued) {
		return {
			ok: false,
			reason: "notMultiValued",
			detail: `User PATCH path ${rawPath} is not a multi-valued attribute`,
		};
	}

	return {
		ok: true,
		target: {
			kind: "attribute",
			attribute,
			attributeName: attribute.name,
			enterprise,
			...(selectorType !== undefined ? { selectorType } : {}),
			...(selectorPrimary !== undefined ? { selectorPrimary } : {}),
			...(subAttribute
				? {
						subAttribute,
						subAttributeName: subAttribute.name,
					}
				: {}),
		},
	};
}

export type ParsedSCIMGroupPatchPath =
	| { readonly kind: "readOnly"; readonly rawPath: string }
	| { readonly kind: "displayName" }
	| { readonly kind: "externalId" }
	| { readonly kind: "members" }
	| { readonly kind: "memberByValue"; readonly memberId: string };

export type SCIMGroupPatchPathResult =
	| { readonly ok: true; readonly target: ParsedSCIMGroupPatchPath }
	| {
			readonly ok: false;
			readonly reason: "tooLong" | "invalidPath";
			readonly detail: string;
	  };

/**
 * Parse a SCIM Group PATCH path in a single linear pass with zero regex
 * backtracking.
 */
export function parseSCIMGroupPatchPath(
	rawPath: string,
	maxPathLength?: number,
): SCIMGroupPatchPathResult {
	if (maxPathLength !== undefined && rawPath.length > maxPathLength) {
		return {
			ok: false,
			reason: "tooLong",
			detail: `SCIM PATCH path exceeds the maximum length of ${maxPathLength} characters`,
		};
	}

	const normalized = stripSCIMCoreAttributePrefix("Group", rawPath.trim());
	if (!normalized) {
		return {
			ok: false,
			reason: "invalidPath",
			detail: "Unsupported Group PATCH path",
		};
	}

	const lower = normalized.toLowerCase();
	if (
		lower === "id" ||
		lower === "schemas" ||
		lower === "meta" ||
		lower.startsWith("meta.")
	) {
		return {
			ok: true,
			target: { kind: "readOnly", rawPath },
		};
	}
	if (lower === "displayname") {
		return { ok: true, target: { kind: "displayName" } };
	}
	if (lower === "externalid") {
		return { ok: true, target: { kind: "externalId" } };
	}
	if (lower === "members") {
		return { ok: true, target: { kind: "members" } };
	}

	// Check linear `members[value eq "<id>"]` filter path.
	if (lower.startsWith("members")) {
		const len = normalized.length;
		const bracketIndex = skipWhitespace(normalized, "members".length, len);
		if (bracketIndex < len && normalized.charCodeAt(bracketIndex) === 0x5b) {
			const filter = scanSimpleEqFilter(normalized, bracketIndex, len);
			if (
				filter &&
				filter.nextIndex === len &&
				filter.attributeLower === "value" &&
				filter.literal.kind === "quoted"
			) {
				const memberId = parseJsonQuotedString(filter.literal.raw);
				if (memberId && memberId.length > 0) {
					return {
						ok: true,
						target: { kind: "memberByValue", memberId },
					};
				}
			}
		}
	}

	return {
		ok: false,
		reason: "invalidPath",
		detail: "Unsupported Group PATCH path",
	};
}

/**
 * Linear-pass replacement for matching a User multi-valued `primary` path
 * (with optional `[...]` filter and optional `.primary` suffix) without regex
 * backtracking.
 */
export function matchSCIMMultiValuedPrimaryPath(
	path: unknown,
): { targetsPrimary: boolean } | null {
	if (typeof path !== "string") return null;
	const stripped = stripSCIMCoreAttributePrefix("User", path.trim());
	const len = stripped.length;
	let cursor = 0;

	// Scan leading ASCII letters for the attribute name.
	while (cursor < len) {
		const code = stripped.charCodeAt(cursor);
		if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
			cursor++;
			continue;
		}
		break;
	}
	if (cursor === 0) return null;
	const attrLower = stripped.slice(0, cursor).toLowerCase();
	if (!MULTI_VALUED_PRIMARY_ATTRIBUTES.has(attrLower)) return null;

	cursor = skipWhitespace(stripped, cursor, len);
	if (cursor === len) return { targetsPrimary: false };

	if (stripped.charCodeAt(cursor) === 0x5b) {
		const filter = scanSimpleEqFilter(stripped, cursor, len);
		if (!filter) return null;
		cursor = skipWhitespace(stripped, filter.nextIndex, len);
		if (cursor === len) return { targetsPrimary: false };
	}

	if (stripped.charCodeAt(cursor) !== 0x2e) return null;
	cursor = skipWhitespace(stripped, cursor + 1, len);
	if (stripped.slice(cursor, len).toLowerCase() !== "primary") return null;
	return { targetsPrimary: true };
}
