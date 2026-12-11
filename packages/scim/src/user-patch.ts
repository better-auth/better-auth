import * as z from "zod";
import {
	canonicalizeSCIMAttributeNamesWithTable,
	canonicalizeSCIMResourceAttributeNames,
} from "./attribute-names";
import type { SCIMCanonicalEmail, SCIMEmail, SCIMName } from "./configuration";
import type { SCIMPatchValueTarget } from "./null-attributes";
import { expandSCIMPatchNullValues } from "./null-attributes";
import type { ResolvedSCIMPatchOptions, SCIMPatchBudget } from "./patch-limits";
import {
	createSCIMPatchBudget,
	DEFAULT_SCIM_PATCH_OPTIONS,
	SCIM_MAX_VALUE_DEPTH,
} from "./patch-limits";
import type { ParsedSCIMUserPatchPath } from "./patch-path";
import {
	ENTERPRISE_USER_NAME_TABLE,
	ENTERPRISE_USER_PATCH_ATTRIBUTES_BY_LOWER,
	parseSCIMUserPatchPath,
} from "./patch-path";
import type { SCIMUser } from "./persistence";
import { createSCIMError } from "./scim-error";
import { readSCIMUserAttributes } from "./user-attributes";
import { createSCIMEmailTupleKey } from "./user-email";
import {
	createCanonicalSCIMUserProfile,
	normalizeSCIMEmails,
} from "./user-profile";
import type { SCIMCanonicalUserAttributes } from "./user-schemas";
import {
	APIUserSchema,
	hasUniqueSCIMDefinedTypes,
	SCIM_ENTERPRISE_USER_SCHEMA,
	SCIMEnterpriseUserInputSchema,
} from "./user-schemas";

const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const scimEmailValueSchema = z.email().max(254);

export const patchSCIMUserBodySchema = z.object({
	schemas: z
		.array(z.literal(SCIM_PATCH_SCHEMA))
		.length(1, "schemas must contain only the PatchOp schema"),
	// An empty array is a valid no-op PATCH (Microsoft Entra sends one).
	Operations: z.array(
		z.object({
			op: z
				.string()
				.toLowerCase()
				.default("replace")
				.pipe(z.enum(["replace", "add", "remove"])),
			path: z.string().optional(),
			value: z.unknown().optional(),
		}),
	),
});

const patchEmailSchema = z.object({
	value: scimEmailValueSchema,
	primary: z.boolean().optional(),
	type: z.string().trim().min(1).optional(),
});

/** Complete canonical User state produced by an ordered SCIM PATCH. */
export interface SCIMUserPatchState {
	userName: string;
	primaryEmail: string;
	emails: SCIMCanonicalEmail[];
	displayName: string;
	formattedName: string;
	givenName: string | undefined;
	familyName: string | undefined;
	middleName: string | undefined;
	honorificPrefix: string | undefined;
	honorificSuffix: string | undefined;
	externalId: string | undefined;
	active: boolean;
	attributes: SCIMCanonicalUserAttributes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidPatchValue(detail: string): never {
	throw createSCIMError("BAD_REQUEST", {
		detail,
		scimType: "invalidValue",
	});
}

function createComparableSCIMPatchValue(value: unknown, depth = 0): unknown {
	if (depth > SCIM_MAX_VALUE_DEPTH) {
		return invalidPatchValue(
			`SCIM PATCH value exceeds maximum nesting depth of ${SCIM_MAX_VALUE_DEPTH}`,
		);
	}
	if (Array.isArray(value)) {
		return value.map((item) => createComparableSCIMPatchValue(item, depth + 1));
	}
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => [
				key,
				createComparableSCIMPatchValue(item, depth + 1),
			]),
	);
}

/** Whether an applied PATCH changes the canonical persisted User resource. */
export function scimUserPatchChangesState(
	user: SCIMUser,
	state: SCIMUserPatchState,
	preReadAttributes?: SCIMCanonicalUserAttributes,
): boolean {
	const attributes = preReadAttributes ?? readSCIMUserAttributes(user);
	return (
		user.userName !== state.userName ||
		user.primaryEmail !== state.primaryEmail ||
		JSON.stringify(createComparableSCIMPatchValue(attributes.emails)) !==
			JSON.stringify(createComparableSCIMPatchValue(state.emails)) ||
		user.displayName !== state.displayName ||
		attributes.name.formatted !== state.formattedName ||
		attributes.name.givenName !== state.givenName ||
		attributes.name.familyName !== state.familyName ||
		attributes.name.middleName !== state.middleName ||
		attributes.name.honorificPrefix !== state.honorificPrefix ||
		attributes.name.honorificSuffix !== state.honorificSuffix ||
		(user.externalId ?? undefined) !== state.externalId ||
		user.active !== state.active ||
		JSON.stringify(createComparableSCIMPatchValue(attributes)) !==
			JSON.stringify(createComparableSCIMPatchValue(state.attributes))
	);
}

/**
 * Unwrap a PATCH operation value Microsoft Entra sent as a single-element
 * array for what is actually a single-valued attribute.
 */
function unwrapSinglePatchValue(value: unknown): unknown {
	return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function readNonEmptyString(value: unknown, attribute: string): string {
	const scalar = unwrapSinglePatchValue(value);
	if (typeof scalar !== "string" || !scalar.trim()) {
		return invalidPatchValue(`${attribute} must be a non-empty string`);
	}
	return scalar.trim();
}

function readEmail(value: unknown): string {
	const parsed = scimEmailValueSchema.safeParse(value);
	if (!parsed.success)
		return invalidPatchValue("emails.value must be an email");
	return parsed.data.toLowerCase();
}

function readEmailValues(value: unknown): SCIMEmail[] {
	const parsed = z.array(patchEmailSchema).min(1).max(20).safeParse(value);
	if (!parsed.success) {
		return invalidPatchValue(
			"emails must contain between 1 and 20 valid emails",
		);
	}
	return parsed.data;
}

function readEmailSet(value: unknown, userName: string): SCIMCanonicalEmail[] {
	const emails = readEmailValues(value);
	if (emails.filter((email) => email.primary).length > 1) {
		return invalidPatchValue("emails cannot contain multiple primary values");
	}
	if (new Set(emails.map(createSCIMEmailTupleKey)).size !== emails.length) {
		return invalidPatchValue(
			"emails cannot contain duplicate type and value pairs",
		);
	}
	if (!hasUniqueSCIMDefinedTypes(emails)) {
		return invalidPatchValue("emails cannot contain duplicate defined types");
	}
	return normalizeSCIMEmails(userName, emails);
}

function readName(value: unknown): Partial<SCIMName> {
	if (!isRecord(value)) return invalidPatchValue("name must be an object");
	const name: Partial<SCIMName> = {};
	for (const [attribute, attributeValue] of Object.entries(value)) {
		switch (attribute.toLowerCase()) {
			case "formatted":
				name.formatted = readNonEmptyString(attributeValue, "name.formatted");
				break;
			case "givenname":
				name.givenName = readNonEmptyString(attributeValue, "name.givenName");
				break;
			case "familyname":
				name.familyName = readNonEmptyString(attributeValue, "name.familyName");
				break;
			case "middlename":
				name.middleName = readNonEmptyString(attributeValue, "name.middleName");
				break;
			case "honorificprefix":
				name.honorificPrefix = readNonEmptyString(
					attributeValue,
					"name.honorificPrefix",
				);
				break;
			case "honorificsuffix":
				name.honorificSuffix = readNonEmptyString(
					attributeValue,
					"name.honorificSuffix",
				);
				break;
			default:
				throw createSCIMError("BAD_REQUEST", {
					detail: `User attribute name.${attribute} is not supported`,
					scimType: "invalidPath",
				});
		}
	}
	return name;
}

function rejectReadOnlyAttribute(attribute: string): never {
	throw createSCIMError("BAD_REQUEST", {
		detail: `${attribute} is read-only`,
		scimType: "mutability",
	});
}

function setFormattedName(
	state: SCIMUserPatchState,
	formattedName: string,
): void {
	const displayNameWasDerived = state.displayName === state.formattedName;
	state.formattedName = formattedName;
	if (displayNameWasDerived) state.displayName = formattedName;
}

function composeName(state: SCIMUserPatchState): string {
	return [state.givenName, state.familyName].filter(Boolean).join(" ");
}

function setNamePart(
	state: SCIMUserPatchState,
	attribute:
		| "familyName"
		| "givenName"
		| "honorificPrefix"
		| "honorificSuffix"
		| "middleName",
	value: string | undefined,
): void {
	state[attribute] = value;
}

function setEmails(
	state: SCIMUserPatchState,
	emails: readonly SCIMEmail[],
): void {
	state.emails = readEmailSet(emails, state.userName);
	state.primaryEmail =
		state.emails.find((email) => email.primary)?.value ??
		state.emails[0]?.value ??
		invalidPatchValue("emails must contain at least one value");
}

function coalesceEmailTuples(emails: readonly SCIMEmail[]): SCIMEmail[] {
	const byTuple = new Map<string, SCIMEmail>();
	for (const email of emails) {
		const key = createSCIMEmailTupleKey(email);
		const existing = byTuple.get(key);
		if (!existing) {
			byTuple.set(key, email);
			continue;
		}
		if (email.primary && !existing.primary) {
			byTuple.set(key, { ...existing, primary: true });
		}
	}
	return [...byTuple.values()];
}

function addEmails(state: SCIMUserPatchState, value: unknown): void {
	const additions = coalesceEmailTuples(
		readEmailValues(value).map((email) => ({
			value: email.value.trim().toLowerCase(),
			...(email.type?.trim() ? { type: email.type.trim().toLowerCase() } : {}),
			primary: email.primary === true,
		})),
	);
	if (additions.filter((email) => email.primary).length > 1) {
		invalidPatchValue("emails cannot contain multiple primary values");
	}
	const existingTupleKeys = new Set(state.emails.map(createSCIMEmailTupleKey));
	const newEmails = additions.filter(
		(email) => !existingTupleKeys.has(createSCIMEmailTupleKey(email)),
	);
	if (newEmails.length === 0) return;

	const existingEmails = newEmails.some((email) => email.primary)
		? state.emails.map((email) => ({ ...email, primary: false }))
		: state.emails;
	setEmails(state, [...existingEmails, ...newEmails]);
}

function replaceAllEmailValues(
	state: SCIMUserPatchState,
	value: unknown,
): void {
	const replacement = readEmail(value);
	setEmails(
		state,
		state.emails.map((email) => ({ ...email, value: replacement })),
	);
}

function replaceSelectedEmail(
	state: SCIMUserPatchState,
	selector: string,
	value: unknown,
): void {
	const replacement = readEmail(value);
	const matches = (email: SCIMEmail) => email.type === selector;
	const hasSelection = state.emails.some(matches);
	// A selector miss appends the email: Entra replaces addresses it has not created yet.
	if (!hasSelection) {
		setEmails(state, [
			...state.emails,
			{ value: replacement, type: selector, primary: false },
		]);
		return;
	}
	const emails = state.emails.map((email) =>
		matches(email) ? { ...email, value: replacement } : email,
	);
	setEmails(state, emails);
}

/** Replace the currently primary email's value, keeping `primary` on it. */
function replacePrimaryEmail(state: SCIMUserPatchState, value: unknown): void {
	const replacement = readEmail(value);
	if (!state.emails.some((email) => email.primary)) {
		throw createSCIMError("BAD_REQUEST", {
			detail: "No primary email matches the PATCH path",
			scimType: "noTarget",
		});
	}
	setEmails(
		state,
		state.emails.map((email) =>
			email.primary ? { ...email, value: replacement } : email,
		),
	);
}

function clonePatchValue(value: unknown, depth = 0): unknown {
	if (depth > SCIM_MAX_VALUE_DEPTH) {
		return invalidPatchValue(
			`SCIM PATCH value exceeds maximum nesting depth of ${SCIM_MAX_VALUE_DEPTH}`,
		);
	}
	if (Array.isArray(value)) {
		return value.map((item) => clonePatchValue(item, depth + 1));
	}
	if (!isRecord(value)) return value;
	return clonePatchRecord(value, depth);
}

function clonePatchRecord(
	value: Readonly<Record<string, unknown>>,
	depth = 0,
): Record<string, unknown> {
	if (depth > SCIM_MAX_VALUE_DEPTH) {
		return invalidPatchValue(
			`SCIM PATCH value exceeds maximum nesting depth of ${SCIM_MAX_VALUE_DEPTH}`,
		);
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			clonePatchValue(item, depth + 1),
		]),
	);
}

function resolveUserPatchPathOrThrow(
	path: string,
	maxPathLength?: number,
): ParsedSCIMUserPatchPath {
	const parsed = parseSCIMUserPatchPath(path, maxPathLength);
	if (!parsed.ok) {
		throw createSCIMError("BAD_REQUEST", {
			detail: parsed.detail,
			scimType: "invalidPath",
		});
	}
	return parsed.target;
}

function resolveSCIMUserPatchValueTarget(
	path: string,
	maxPathLength?: number,
): SCIMPatchValueTarget {
	const parsed = parseSCIMUserPatchPath(path, maxPathLength);
	if (!parsed.ok) {
		// Unsupported paths keep their original operation, which reports the error.
		return { kind: "value" };
	}
	const resolved = parsed.target;
	if (resolved.kind === "readOnly") return { kind: "readOnly" };
	if (resolved.kind === "enterpriseRoot") {
		return {
			kind: "merge",
			subPath: (attribute) => `${path}${resolved.separator}${attribute}`,
		};
	}
	if (
		!resolved.enterprise &&
		resolved.attributeName === "active" &&
		!resolved.subAttribute
	) {
		return { kind: "notNullable" };
	}
	if (
		resolved.attribute.mutability === "readOnly" ||
		resolved.subAttribute?.mutability === "readOnly"
	) {
		return { kind: "readOnly" };
	}
	const selectsEntries =
		resolved.selectorType !== undefined ||
		resolved.selectorPrimary !== undefined;
	// Selected entries handle their own null keys, because a merged value can change what the selector matches.
	if (
		resolved.subAttribute ||
		resolved.attribute.type !== "complex" ||
		selectsEntries
	) {
		return { kind: "value" };
	}
	if (resolved.attribute.multiValued) return { kind: "entries" };
	return { kind: "merge", subPath: (attribute) => `${path}.${attribute}` };
}

function canonicalizeParsedUserPatchValue(
	parsed: ParsedSCIMUserPatchPath,
	value: unknown,
): unknown {
	if (parsed.kind === "readOnly") return value;
	if (parsed.kind === "enterpriseRoot") {
		return canonicalizeSCIMAttributeNamesWithTable(
			value,
			ENTERPRISE_USER_NAME_TABLE,
		);
	}
	const subTable = parsed.subAttribute
		? parsed.subAttribute.subAttributeNameTable
		: parsed.attribute.subAttributeNameTable;
	return subTable
		? canonicalizeSCIMAttributeNamesWithTable(value, subTable)
		: value;
}

function canonicalizePathlessUserPatchValue(value: unknown): unknown {
	const resource = canonicalizeSCIMResourceAttributeNames("User", value);
	if (!isRecord(resource)) return resource;
	let changed = false;
	const entries: [string, unknown][] = [];
	for (const [key, entry] of Object.entries(resource)) {
		const parsed = parseSCIMUserPatchPath(key);
		const canonical = parsed.ok
			? canonicalizeParsedUserPatchValue(parsed.target, entry)
			: entry;
		if (canonical !== entry) changed = true;
		entries.push([key, canonical]);
	}
	return changed ? Object.fromEntries(entries) : resource;
}

function countOperationTargetCharge(
	parsedPath: ParsedSCIMUserPatchPath | undefined,
	value: unknown,
): number {
	if (Array.isArray(value)) {
		return Math.max(1, value.length);
	}
	if (
		isRecord(value) &&
		parsedPath &&
		(parsedPath.kind === "enterpriseRoot" ||
			(parsedPath.kind === "attribute" &&
				!parsedPath.subAttribute &&
				!parsedPath.attribute.multiValued &&
				parsedPath.attribute.type === "complex"))
	) {
		return Math.max(1, Object.keys(value).length);
	}
	return 1;
}

/**
 * Enforce User PATCH aggregate bounds (operation count, path length, target
 * count, value depth) and optionally canonicalize attribute names in a single
 * linear pass before Zod schema validation.
 */
export function prepareSCIMUserPatchBody(
	body: unknown,
	limits: ResolvedSCIMPatchOptions,
	options: { canonicalize: boolean },
): unknown {
	if (!isRecord(body) || !Array.isArray(body.Operations)) return body;
	const budget = createSCIMPatchBudget(limits);
	budget.checkOperationsCount(body.Operations.length);

	let changed = false;
	const normalizedOperations: unknown[] = [];

	for (const operation of body.Operations) {
		if (!isRecord(operation)) {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}
		if (operation.path !== undefined && typeof operation.path !== "string") {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}

		const rawPath = operation.path;
		if (rawPath !== undefined) {
			budget.checkPathLength(rawPath);
		}
		const trimmedPath = rawPath?.trim();

		if (trimmedPath) {
			const parsed = parseSCIMUserPatchPath(trimmedPath, limits.maxPathLength);
			budget.chargeTargets(
				countOperationTargetCharge(
					parsed.ok ? parsed.target : undefined,
					operation.value,
				),
			);
			if (operation.value !== undefined) {
				budget.inspectValue(operation.value);
			}
			const nextValue =
				options.canonicalize && parsed.ok
					? canonicalizeParsedUserPatchValue(parsed.target, operation.value)
					: operation.value;
			if (nextValue !== operation.value) {
				changed = true;
				normalizedOperations.push({ ...operation, value: nextValue });
			} else {
				normalizedOperations.push(operation);
			}
			continue;
		}

		if (operation.value !== undefined) {
			budget.inspectValue(operation.value);
		}
		if (!isRecord(operation.value)) {
			budget.chargeTargets(1);
			normalizedOperations.push(operation);
			continue;
		}

		const rawEntries = Object.entries(operation.value);
		if (rawEntries.length === 0) {
			budget.chargeTargets(1);
		} else {
			for (const [key, entryValue] of rawEntries) {
				budget.checkPathLength(key);
				const parsed = parseSCIMUserPatchPath(key, limits.maxPathLength);
				budget.chargeTargets(
					countOperationTargetCharge(
						parsed.ok ? parsed.target : undefined,
						entryValue,
					),
				);
			}
		}

		const nextValue = options.canonicalize
			? canonicalizePathlessUserPatchValue(operation.value)
			: operation.value;
		if (nextValue !== operation.value) {
			changed = true;
			normalizedOperations.push({ ...operation, value: nextValue });
		} else {
			normalizedOperations.push(operation);
		}
	}

	return changed ? { ...body, Operations: normalizedOperations } : body;
}

function getSCIMPatchContainer(
	document: Record<string, unknown>,
	enterprise: boolean,
	create: boolean,
): Record<string, unknown> | undefined {
	if (!enterprise) return document;
	const current = document[SCIM_ENTERPRISE_USER_SCHEMA];
	if (isRecord(current)) return current;
	if (!create) return undefined;
	const extension: Record<string, unknown> = {};
	document[SCIM_ENTERPRISE_USER_SCHEMA] = extension;
	return extension;
}

function setEnterpriseSchemaDeclaration(
	document: Record<string, unknown>,
	declared: boolean,
): void {
	const schemas = Array.isArray(document.schemas)
		? document.schemas.filter(
				(schema): schema is string => typeof schema === "string",
			)
		: [];
	const withoutEnterprise = schemas.filter(
		(schema) => schema !== SCIM_ENTERPRISE_USER_SCHEMA,
	);
	document.schemas = declared
		? [...withoutEnterprise, SCIM_ENTERPRISE_USER_SCHEMA]
		: withoutEnterprise;
}

function removeEmptyEnterpriseExtension(
	document: Record<string, unknown>,
): void {
	const extension = document[SCIM_ENTERPRISE_USER_SCHEMA];
	if (!isRecord(extension) || Object.keys(extension).length > 0) return;
	delete document[SCIM_ENTERPRISE_USER_SCHEMA];
	setEnterpriseSchemaDeclaration(document, false);
}

function mergePatchObject(
	current: unknown,
	value: unknown,
	attribute: string,
): Record<string, unknown> {
	if (!isRecord(value)) {
		return invalidPatchValue(`${attribute} must be an object`);
	}
	return {
		...(isRecord(current) ? current : {}),
		...clonePatchRecord(value),
	};
}

function parseEnterprisePatchObject(
	value: unknown,
	attribute: string,
): Record<string, unknown> {
	if (!isRecord(value)) {
		return invalidPatchValue(`${attribute} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!ENTERPRISE_USER_PATCH_ATTRIBUTES_BY_LOWER.has(key.toLowerCase())) {
			throw createSCIMError("BAD_REQUEST", {
				detail: `User PATCH path ${SCIM_ENTERPRISE_USER_SCHEMA}:${key} is not supported`,
				scimType: "invalidPath",
			});
		}
	}
	const parsed = SCIMEnterpriseUserInputSchema.safeParse(value);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return invalidPatchValue(
			issue
				? `${attribute}.${issue.path.join(".")}: ${issue.message}`
				: `${attribute} is invalid`,
		);
	}
	return clonePatchRecord(parsed.data);
}

function mergeEnterprisePatchObject(
	current: unknown,
	value: unknown,
	attribute: string,
): Record<string, unknown> {
	const currentEnterprise = isRecord(current) ? current : {};
	const patch = parseEnterprisePatchObject(value, attribute);
	const currentManager = currentEnterprise.manager;
	const patchManager = patch.manager;
	return {
		...currentEnterprise,
		...patch,
		...(isRecord(patchManager)
			? {
					manager: {
						...(isRecord(currentManager) ? currentManager : {}),
						...patchManager,
					},
				}
			: {}),
	};
}

function normalizeManagerPatchValue(value: unknown): Record<string, unknown> {
	const manager = parseEnterprisePatchObject(
		{ manager: value },
		`${SCIM_ENTERPRISE_USER_SCHEMA}:manager`,
	).manager;
	return isRecord(manager)
		? manager
		: invalidPatchValue("manager must contain value or $ref");
}

/** A null key in a value merged into a selected entry removes that sub-attribute. */
function withoutNullAttributes(
	value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(value).filter(([, item]) => item !== null),
	);
}

function normalizeMultiValueAdditions(value: unknown): unknown[] {
	return (Array.isArray(value) ? value : [value]).map((item) =>
		clonePatchValue(item),
	);
}

function valueSetsPrimary(value: unknown): boolean {
	return Array.isArray(value)
		? value.some(valueSetsPrimary)
		: isRecord(value) && value.primary === true;
}

/**
 * Indexed in-place accumulator for a User multi-valued attribute so repeated
 * PATCH operations run in linear time without cloning the full array per op.
 */
interface SCIMMultiValueAccumulator {
	entries: Array<unknown | undefined>;
	readonly liveIndices: Set<number>;
	readonly byType: Map<string, Set<number>>;
	readonly primaryTrue: Set<number>;
	readonly primaryFalse: Set<number>;
	cleared: boolean;
	modified: boolean;
}

function getEntryNormalizedType(entry: unknown): string | undefined {
	if (!isRecord(entry) || typeof entry.type !== "string") return undefined;
	return entry.type.trim().toLowerCase();
}

function indexEntryInAccumulator(
	acc: SCIMMultiValueAccumulator,
	index: number,
	entry: unknown,
): void {
	acc.entries[index] = entry;
	acc.liveIndices.add(index);
	const normalizedType = getEntryNormalizedType(entry);
	if (normalizedType !== undefined) {
		let bucket = acc.byType.get(normalizedType);
		if (!bucket) {
			bucket = new Set();
			acc.byType.set(normalizedType, bucket);
		}
		bucket.add(index);
	}
	if (isRecord(entry)) {
		if (entry.primary === true) acc.primaryTrue.add(index);
		else if (entry.primary === false) acc.primaryFalse.add(index);
	}
}

function unindexEntryInAccumulator(
	acc: SCIMMultiValueAccumulator,
	index: number,
): void {
	const existing = acc.entries[index];
	acc.entries[index] = undefined;
	acc.liveIndices.delete(index);
	const normalizedType = getEntryNormalizedType(existing);
	if (normalizedType !== undefined) {
		const bucket = acc.byType.get(normalizedType);
		if (bucket) {
			bucket.delete(index);
			if (bucket.size === 0) acc.byType.delete(normalizedType);
		}
	}
	acc.primaryTrue.delete(index);
	acc.primaryFalse.delete(index);
}

function replaceEntryInAccumulator(
	acc: SCIMMultiValueAccumulator,
	index: number,
	nextEntry: unknown,
): void {
	const previous = acc.entries[index];
	const previousType = getEntryNormalizedType(previous);
	if (previousType !== undefined) {
		const bucket = acc.byType.get(previousType);
		if (bucket) {
			bucket.delete(index);
			if (bucket.size === 0) acc.byType.delete(previousType);
		}
	}
	acc.primaryTrue.delete(index);
	acc.primaryFalse.delete(index);

	acc.entries[index] = nextEntry;
	const nextType = getEntryNormalizedType(nextEntry);
	if (nextType !== undefined) {
		let bucket = acc.byType.get(nextType);
		if (!bucket) {
			bucket = new Set();
			acc.byType.set(nextType, bucket);
		}
		bucket.add(index);
	}
	if (isRecord(nextEntry)) {
		if (nextEntry.primary === true) acc.primaryTrue.add(index);
		else if (nextEntry.primary === false) acc.primaryFalse.add(index);
	}
}

function createMultiValueAccumulator(
	initial: unknown,
): SCIMMultiValueAccumulator {
	const acc: SCIMMultiValueAccumulator = {
		entries: [],
		liveIndices: new Set(),
		byType: new Map(),
		primaryTrue: new Set(),
		primaryFalse: new Set(),
		cleared: false,
		modified: false,
	};
	if (Array.isArray(initial)) {
		for (const item of initial) {
			const index = acc.entries.length;
			indexEntryInAccumulator(acc, index, item);
		}
	}
	return acc;
}

function clearMultiValueAccumulator(acc: SCIMMultiValueAccumulator): void {
	acc.entries = [];
	acc.liveIndices.clear();
	acc.byType.clear();
	acc.primaryTrue.clear();
	acc.primaryFalse.clear();
}

function demoteOtherPrimaries(
	acc: SCIMMultiValueAccumulator,
	preferredIndex: number | undefined,
): void {
	if (preferredIndex === undefined) return;
	for (const index of [...acc.primaryTrue]) {
		if (index === preferredIndex) continue;
		const existing = acc.entries[index];
		if (!isRecord(existing) || existing.primary !== true) continue;
		const updated = { ...existing, primary: false };
		acc.entries[index] = updated;
		acc.primaryTrue.delete(index);
		acc.primaryFalse.add(index);
	}
}

function compactMultiValueAccumulator(
	acc: SCIMMultiValueAccumulator,
): unknown[] {
	const result: unknown[] = [];
	for (const index of acc.liveIndices) {
		result.push(acc.entries[index]);
	}
	return result;
}

function getOrCreateMultiValueAccumulator(
	accumulators: Map<string, SCIMMultiValueAccumulator>,
	container: Record<string, unknown>,
	enterprise: boolean,
	attributeName: string,
): SCIMMultiValueAccumulator {
	const key = enterprise
		? `${SCIM_ENTERPRISE_USER_SCHEMA}:${attributeName}`
		: attributeName;
	let acc = accumulators.get(key);
	if (!acc) {
		acc = createMultiValueAccumulator(container[attributeName]);
		accumulators.set(key, acc);
	}
	return acc;
}

function flushEnterpriseMultiValueAccumulators(
	document: Record<string, unknown>,
	accumulators: Map<string, SCIMMultiValueAccumulator>,
): void {
	const enterprisePrefix = `${SCIM_ENTERPRISE_USER_SCHEMA}:`;
	for (const [key, acc] of accumulators) {
		if (!key.startsWith(enterprisePrefix)) continue;
		accumulators.delete(key);
		if (!acc.modified) continue;
		const attributeName = key.slice(enterprisePrefix.length);
		const container = getSCIMPatchContainer(document, true, false);
		if (!container) continue;
		if (acc.cleared && acc.liveIndices.size === 0) {
			delete container[attributeName];
		} else {
			container[attributeName] = compactMultiValueAccumulator(acc);
		}
	}
}

function flushMultiValueAccumulators(
	document: Record<string, unknown>,
	accumulators: Map<string, SCIMMultiValueAccumulator>,
): void {
	for (const [key, acc] of accumulators) {
		if (!acc.modified) continue;
		const enterprisePrefix = `${SCIM_ENTERPRISE_USER_SCHEMA}:`;
		const enterprise = key.startsWith(enterprisePrefix);
		const attributeName = enterprise ? key.slice(enterprisePrefix.length) : key;
		const container = getSCIMPatchContainer(document, enterprise, false);
		if (!container) continue;
		if (acc.cleared && acc.liveIndices.size === 0) {
			delete container[attributeName];
		} else {
			container[attributeName] = compactMultiValueAccumulator(acc);
		}
	}
	removeEmptyEnterpriseExtension(document);
}

function applySCIMMultiValuePatch(
	accumulators: Map<string, SCIMMultiValueAccumulator>,
	container: Record<string, unknown>,
	resolved: Extract<ParsedSCIMUserPatchPath, { kind: "attribute" }>,
	op: "add" | "remove" | "replace",
	value: unknown,
	path: string,
	budget: SCIMPatchBudget,
): void {
	const acc = getOrCreateMultiValueAccumulator(
		accumulators,
		container,
		resolved.enterprise,
		resolved.attributeName,
	);

	if (
		!resolved.selectorType &&
		resolved.selectorPrimary === undefined &&
		!resolved.subAttributeName
	) {
		if (op === "remove") {
			clearMultiValueAccumulator(acc);
			acc.cleared = true;
			acc.modified = true;
			return;
		}
		acc.cleared = false;
		acc.modified = true;
		const additions = normalizeMultiValueAdditions(value);
		budget.chargeTargets(Math.max(1, additions.length));
		if (op === "replace") {
			clearMultiValueAccumulator(acc);
		}
		let preferredPrimary: number | undefined;
		for (const item of additions) {
			const index = acc.entries.length;
			indexEntryInAccumulator(acc, index, item);
			if (
				preferredPrimary === undefined &&
				isRecord(item) &&
				item.primary === true
			) {
				preferredPrimary = index;
			}
		}
		demoteOtherPrimaries(acc, preferredPrimary);
		return;
	}

	const matchedIndices: number[] =
		resolved.selectorPrimary !== undefined
			? [...(resolved.selectorPrimary ? acc.primaryTrue : acc.primaryFalse)]
			: resolved.selectorType !== undefined
				? [...(acc.byType.get(resolved.selectorType) ?? [])]
				: [...acc.liveIndices];
	matchedIndices.sort((left, right) => left - right);

	// A selector miss creates the value instead of returning RFC 7644 noTarget: Entra replaces values that do not exist yet, and rejecting would void the whole PATCH.
	if (matchedIndices.length === 0) {
		if (op === "remove") return;
		if (!resolved.subAttributeName) {
			const rawAdditions = normalizeMultiValueAdditions(value);
			budget.chargeTargets(Math.max(1, rawAdditions.length));
			let preferredPrimary: number | undefined;
			let addedAny = false;
			for (const item of rawAdditions) {
				if (!isRecord(item)) {
					const index = acc.entries.length;
					indexEntryInAccumulator(acc, index, item);
					addedAny = true;
					continue;
				}
				const assigned = withoutNullAttributes(item);
				// Clearing fields of an entry that does not exist is a no-op, like a remove.
				const clearsOnly =
					Object.keys(assigned).length === 0 && Object.keys(item).length > 0;
				if (clearsOnly) continue;
				const created = {
					...assigned,
					...(resolved.selectorType ? { type: resolved.selectorType } : {}),
					...(resolved.selectorPrimary === undefined
						? {}
						: { primary: resolved.selectorPrimary }),
				};
				const index = acc.entries.length;
				indexEntryInAccumulator(acc, index, created);
				addedAny = true;
				if (preferredPrimary === undefined && created.primary === true) {
					preferredPrimary = index;
				}
			}
			if (addedAny) {
				acc.cleared = false;
				acc.modified = true;
			}
			demoteOtherPrimaries(acc, preferredPrimary);
			return;
		}
		acc.cleared = false;
		acc.modified = true;
		budget.chargeTargets(1);
		const created: Record<string, unknown> = {
			...(resolved.selectorType ? { type: resolved.selectorType } : {}),
			...(resolved.selectorPrimary === undefined
				? {}
				: { primary: resolved.selectorPrimary }),
			[resolved.subAttributeName]: clonePatchValue(value),
		};
		const index = acc.entries.length;
		indexEntryInAccumulator(acc, index, created);
		if (
			resolved.subAttributeName.toLowerCase() === "primary" &&
			value === true
		) {
			demoteOtherPrimaries(acc, index);
		}
		return;
	}

	budget.chargeTargets(matchedIndices.length);
	acc.modified = true;

	if (!resolved.subAttributeName) {
		if (op === "remove") {
			for (const index of matchedIndices) {
				unindexEntryInAccumulator(acc, index);
			}
			if (acc.liveIndices.size === 0) acc.cleared = true;
			return;
		}
		const replacements = normalizeMultiValueAdditions(value);
		if (replacements.length !== 1 || !isRecord(replacements[0])) {
			return invalidPatchValue(
				`User PATCH path ${path} requires one complex value`,
			);
		}
		const replacement = replacements[0];
		const firstReplacedIndex = matchedIndices[0];
		for (const index of matchedIndices) {
			const item = acc.entries[index];
			if (!isRecord(item)) {
				return invalidPatchValue(
					`${resolved.attributeName} must contain objects`,
				);
			}
			const updated = withoutNullAttributes({ ...item, ...replacement });
			replaceEntryInAccumulator(acc, index, updated);
		}
		if (replacement.primary === true && firstReplacedIndex !== undefined) {
			demoteOtherPrimaries(acc, firstReplacedIndex);
		}
		return;
	}

	const subAttributeName = resolved.subAttributeName;
	const selectedIndex = matchedIndices[0];
	for (const index of matchedIndices) {
		const item = acc.entries[index];
		if (!isRecord(item)) {
			return invalidPatchValue(
				`${resolved.attributeName} must contain objects`,
			);
		}
		let updated: Record<string, unknown>;
		if (op === "remove") {
			const { [subAttributeName]: _removed, ...remaining } = item;
			updated = remaining;
		} else {
			updated = {
				...item,
				[subAttributeName]: clonePatchValue(value),
			};
		}
		replaceEntryInAccumulator(acc, index, updated);
	}
	if (
		selectedIndex !== undefined &&
		((subAttributeName.toLowerCase() === "primary" && value === true) ||
			valueSetsPrimary(value))
	) {
		demoteOtherPrimaries(acc, selectedIndex);
	}
}

function applyGenericSCIMUserAttributePatch(
	document: Record<string, unknown>,
	accumulators: Map<string, SCIMMultiValueAccumulator>,
	resolved: ParsedSCIMUserPatchPath,
	op: "add" | "remove" | "replace",
	path: string,
	value: unknown,
	budget: SCIMPatchBudget,
): void {
	if (resolved.kind === "readOnly") {
		rejectReadOnlyAttribute(path);
	}
	if (resolved.kind === "enterpriseRoot") {
		flushEnterpriseMultiValueAccumulators(document, accumulators);
		if (op === "remove") {
			delete document[SCIM_ENTERPRISE_USER_SCHEMA];
			setEnterpriseSchemaDeclaration(document, false);
			return;
		}
		document[SCIM_ENTERPRISE_USER_SCHEMA] = mergeEnterprisePatchObject(
			document[SCIM_ENTERPRISE_USER_SCHEMA],
			value,
			SCIM_ENTERPRISE_USER_SCHEMA,
		);
		setEnterpriseSchemaDeclaration(document, true);
		return;
	}
	if (
		resolved.attribute.mutability === "readOnly" ||
		resolved.subAttribute?.mutability === "readOnly"
	) {
		rejectReadOnlyAttribute(path);
	}
	if (
		!resolved.enterprise &&
		(resolved.attributeName === "emails" || resolved.attributeName === "name")
	) {
		throw createSCIMError("BAD_REQUEST", {
			detail: `User PATCH path ${path} is not supported`,
			scimType: "invalidPath",
		});
	}

	const container = getSCIMPatchContainer(
		document,
		resolved.enterprise,
		op !== "remove",
	);
	if (!container) return;
	if (resolved.enterprise && op !== "remove") {
		setEnterpriseSchemaDeclaration(document, true);
	}

	if (resolved.attribute.multiValued) {
		applySCIMMultiValuePatch(
			accumulators,
			container,
			resolved,
			op,
			value,
			path,
			budget,
		);
		return;
	}

	if (resolved.subAttributeName) {
		const current = container[resolved.attributeName];
		if (!isRecord(current)) {
			if (op === "remove") return;
			container[resolved.attributeName] = {
				[resolved.subAttributeName]: clonePatchValue(value),
			};
			return;
		}
		if (op === "remove") {
			delete current[resolved.subAttributeName];
			if (Object.keys(current).length === 0) {
				delete container[resolved.attributeName];
			}
		} else {
			current[resolved.subAttributeName] = clonePatchValue(value);
		}
		removeEmptyEnterpriseExtension(document);
		return;
	}

	if (op === "remove") {
		delete container[resolved.attributeName];
		removeEmptyEnterpriseExtension(document);
		return;
	}
	if (
		resolved.enterprise &&
		resolved.attributeName === "manager" &&
		resolved.attribute.type === "complex"
	) {
		// Microsoft Entra clears manager with a replace to "" instead of a remove op.
		if (value === "") {
			delete container[resolved.attributeName];
			removeEmptyEnterpriseExtension(document);
			return;
		}
		const currentManager = container[resolved.attributeName];
		container[resolved.attributeName] = {
			...(isRecord(currentManager) ? currentManager : {}),
			...normalizeManagerPatchValue(value),
		};
		return;
	}
	container[resolved.attributeName] =
		resolved.attribute.type === "complex" && isRecord(value)
			? mergePatchObject(
					container[resolved.attributeName],
					value,
					resolved.attributeName,
				)
			: clonePatchValue(value);
}

function createSCIMUserPatchDocument(
	user: SCIMUser,
	attributes: SCIMCanonicalUserAttributes,
): Record<string, unknown> {
	const { enterprise, ...coreAttributes } = attributes;
	return {
		...clonePatchRecord(coreAttributes),
		userName: user.userName,
		...(user.externalId === null ? {} : { externalId: user.externalId }),
		displayName: user.displayName,
		active: user.active,
		...(enterprise
			? {
					[SCIM_ENTERPRISE_USER_SCHEMA]: clonePatchValue(enterprise),
				}
			: {}),
	};
}

function finalizeSCIMUserPatch(
	state: SCIMUserPatchState,
	document: Record<string, unknown>,
	accumulators: Map<string, SCIMMultiValueAccumulator>,
): SCIMUserPatchState {
	flushMultiValueAccumulators(document, accumulators);
	document.userName = state.userName;
	document.externalId = state.externalId;
	document.displayName = state.displayName;
	document.active = state.active;
	document.name = {
		formatted: state.formattedName,
		...(state.givenName ? { givenName: state.givenName } : {}),
		...(state.familyName ? { familyName: state.familyName } : {}),
		...(state.middleName ? { middleName: state.middleName } : {}),
		...(state.honorificPrefix
			? { honorificPrefix: state.honorificPrefix }
			: {}),
		...(state.honorificSuffix
			? { honorificSuffix: state.honorificSuffix }
			: {}),
	};
	document.emails = clonePatchValue(state.emails);

	const parsed = APIUserSchema.safeParse(document);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return invalidPatchValue(
			issue
				? `${issue.path.join(".") || "User"}: ${issue.message}`
				: "The patched User resource is invalid",
		);
	}
	const profile = createCanonicalSCIMUserProfile(parsed.data);
	return {
		userName: profile.userName,
		primaryEmail: profile.primaryEmail,
		emails: profile.emails,
		displayName: profile.displayName,
		formattedName: profile.formattedName,
		givenName: profile.name.givenName,
		familyName: profile.name.familyName,
		middleName: profile.name.middleName,
		honorificPrefix: profile.name.honorificPrefix,
		honorificSuffix: profile.name.honorificSuffix,
		externalId: parsed.data.externalId,
		active: parsed.data.active !== false,
		attributes: profile.attributes,
	};
}

/** Apply ordered User PatchOp operations without mutating persisted state. */
export function applySCIMUserPatch(
	user: SCIMUser,
	operations: z.infer<typeof patchSCIMUserBodySchema>["Operations"],
	limits: ResolvedSCIMPatchOptions = DEFAULT_SCIM_PATCH_OPTIONS,
	preReadAttributes?: SCIMCanonicalUserAttributes,
): SCIMUserPatchState {
	const budget = createSCIMPatchBudget(limits);
	budget.checkOperationsCount(operations.length);

	const attributes = preReadAttributes ?? readSCIMUserAttributes(user);
	const document = createSCIMUserPatchDocument(user, attributes);
	const accumulators = new Map<string, SCIMMultiValueAccumulator>();
	const state: SCIMUserPatchState = {
		userName: user.userName,
		primaryEmail: user.primaryEmail,
		emails: attributes.emails,
		displayName: user.displayName,
		formattedName: attributes.name.formatted,
		givenName: attributes.name.givenName,
		familyName: attributes.name.familyName,
		middleName: attributes.name.middleName,
		honorificPrefix: attributes.name.honorificPrefix,
		honorificSuffix: attributes.name.honorificSuffix,
		externalId: user.externalId ?? undefined,
		active: user.active,
		attributes,
	};

	function applyAttribute(
		op: "add" | "remove" | "replace",
		path: string,
		value: unknown,
	): void {
		budget.checkPathLength(path);
		const resolved = resolveUserPatchPathOrThrow(path, limits.maxPathLength);
		if (resolved.kind === "readOnly") {
			rejectReadOnlyAttribute(path);
		}

		if (resolved.kind === "attribute" && !resolved.enterprise) {
			const hasSelector =
				resolved.selectorType !== undefined ||
				resolved.selectorPrimary !== undefined;
			if (!hasSelector && !resolved.subAttributeName) {
				switch (resolved.attributeName) {
					case "userName":
						budget.chargeTargets(1);
						if (op === "remove") rejectReadOnlyAttribute("userName");
						state.userName = readNonEmptyString(value, "userName");
						return;
					case "externalId":
						budget.chargeTargets(1);
						state.externalId =
							op === "remove"
								? undefined
								: readNonEmptyString(value, "externalId");
						return;
					case "active": {
						budget.chargeTargets(1);
						if (op === "remove") {
							state.active = true;
							return;
						}
						const scalar = unwrapSinglePatchValue(value);
						if (typeof scalar !== "boolean") {
							invalidPatchValue("active must be a boolean");
						}
						state.active = scalar;
						return;
					}
					case "displayName":
						budget.chargeTargets(1);
						state.displayName =
							op === "remove"
								? state.formattedName
								: readNonEmptyString(value, "displayName");
						return;
					case "name": {
						budget.chargeTargets(
							isRecord(value) ? Math.max(1, Object.keys(value).length) : 1,
						);
						if (op === "remove") {
							state.givenName = undefined;
							state.familyName = undefined;
							state.middleName = undefined;
							state.honorificPrefix = undefined;
							state.honorificSuffix = undefined;
							setFormattedName(state, state.displayName || state.primaryEmail);
							return;
						}
						const name = readName(value);
						if (name.givenName !== undefined) {
							setNamePart(state, "givenName", name.givenName);
						}
						if (name.familyName !== undefined) {
							setNamePart(state, "familyName", name.familyName);
						}
						if (name.middleName !== undefined) {
							setNamePart(state, "middleName", name.middleName);
						}
						if (name.honorificPrefix !== undefined) {
							setNamePart(state, "honorificPrefix", name.honorificPrefix);
						}
						if (name.honorificSuffix !== undefined) {
							setNamePart(state, "honorificSuffix", name.honorificSuffix);
						}
						if (name.formatted !== undefined) {
							setFormattedName(state, name.formatted);
						}
						return;
					}
					case "emails":
						budget.chargeTargets(
							Array.isArray(value) ? Math.max(1, value.length) : 1,
						);
						if (op === "remove") {
							invalidPatchValue("emails cannot be removed");
						}
						if (op === "add") {
							addEmails(state, value);
							return;
						}
						setEmails(state, readEmailSet(value, state.userName));
						return;
				}
			}

			if (
				!hasSelector &&
				resolved.attributeName === "name" &&
				resolved.subAttributeName
			) {
				budget.chargeTargets(1);
				switch (resolved.subAttributeName) {
					case "formatted":
						setFormattedName(
							state,
							op === "remove"
								? composeName(state) || state.displayName || state.primaryEmail
								: readNonEmptyString(value, "name.formatted"),
						);
						return;
					case "givenName":
						setNamePart(
							state,
							"givenName",
							op === "remove"
								? undefined
								: readNonEmptyString(value, "name.givenName"),
						);
						return;
					case "familyName":
						setNamePart(
							state,
							"familyName",
							op === "remove"
								? undefined
								: readNonEmptyString(value, "name.familyName"),
						);
						return;
					case "middleName":
						setNamePart(
							state,
							"middleName",
							op === "remove"
								? undefined
								: readNonEmptyString(value, "name.middleName"),
						);
						return;
					case "honorificPrefix":
						setNamePart(
							state,
							"honorificPrefix",
							op === "remove"
								? undefined
								: readNonEmptyString(value, "name.honorificPrefix"),
						);
						return;
					case "honorificSuffix":
						setNamePart(
							state,
							"honorificSuffix",
							op === "remove"
								? undefined
								: readNonEmptyString(value, "name.honorificSuffix"),
						);
						return;
				}
			}

			if (
				resolved.attributeName === "emails" &&
				resolved.subAttributeName === "value"
			) {
				if (!hasSelector) {
					budget.chargeTargets(Math.max(1, state.emails.length));
					if (op === "remove") {
						invalidPatchValue("emails.value cannot be removed");
					}
					replaceAllEmailValues(state, value);
					return;
				}
				if (resolved.selectorType !== undefined) {
					budget.chargeTargets(1);
					if (op === "remove") {
						const remaining = state.emails.filter(
							(email) => email.type !== resolved.selectorType,
						);
						if (remaining.length === state.emails.length) return;
						setEmails(state, remaining);
						return;
					}
					replaceSelectedEmail(state, resolved.selectorType, value);
					return;
				}
				if (resolved.selectorPrimary === true) {
					budget.chargeTargets(1);
					if (op === "remove") {
						invalidPatchValue("emails.value cannot be removed");
					}
					replacePrimaryEmail(state, value);
					return;
				}
			}
		}

		if (
			!(
				resolved.kind === "attribute" &&
				resolved.attribute.multiValued &&
				(resolved.enterprise || resolved.attributeName !== "emails")
			)
		) {
			budget.chargeTargets(countOperationTargetCharge(resolved, value));
		}
		applyGenericSCIMUserAttributePatch(
			document,
			accumulators,
			resolved,
			op,
			path,
			value,
			budget,
		);
	}

	const expanded = expandSCIMPatchNullValues(operations, (targetPath) =>
		resolveSCIMUserPatchValueTarget(targetPath, limits.maxPathLength),
	);
	for (const operation of expanded) {
		const path = operation.path?.trim();
		if (path) {
			applyAttribute(operation.op, path, operation.value);
			continue;
		}
		if (operation.op === "remove") {
			throw createSCIMError("BAD_REQUEST", {
				detail: "A remove User PATCH operation requires a path",
				scimType: "noTarget",
			});
		}
		if (!isRecord(operation.value)) {
			invalidPatchValue("A pathless User PATCH value must be an object");
		}
		for (const [attribute, value] of Object.entries(operation.value)) {
			applyAttribute(operation.op, attribute, value);
		}
	}

	return finalizeSCIMUserPatch(state, document, accumulators);
}
