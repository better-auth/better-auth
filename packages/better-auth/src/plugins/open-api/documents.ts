import type { AuthContext, AwaitableFunction } from "@better-auth/core";
import { getOrigin } from "../../utils/url";

/**
 * An OpenAPI 3.x document. Nested objects are loosely typed so that imported
 * JSON files and the output of any generator can be passed without casting.
 */
export type OpenAPIDocument = {
	openapi: string;
	info: {
		title: string;
		version?: string | undefined;
		summary?: string | undefined;
		description?: string | undefined;
		termsOfService?: string | undefined;
		contact?: object | undefined;
		license?: object | undefined;
	};
	jsonSchemaDialect?: string | undefined;
	servers?: object[] | undefined;
	paths?: object | undefined;
	webhooks?: object | undefined;
	components?: object | undefined;
	security?: object[] | undefined;
	tags?: { name: string }[] | undefined;
	externalDocs?: object | undefined;
};

export type OpenAPIDocumentSource = AwaitableFunction<OpenAPIDocument>;

type JSONObject = Record<string, unknown>;

/**
 * Fields of the generated schema that are only filled by merged documents.
 */
export type MergedDocumentFields = {
	webhooks?: Record<string, object> | undefined;
	components: {
		responses?: JSONObject | undefined;
		parameters?: JSONObject | undefined;
		examples?: JSONObject | undefined;
		requestBodies?: JSONObject | undefined;
		headers?: JSONObject | undefined;
		securitySchemes: JSONObject;
		links?: JSONObject | undefined;
		callbacks?: JSONObject | undefined;
		pathItems?: JSONObject | undefined;
	};
};

type MergeTarget = {
	servers: { url: string }[];
	paths: object;
	webhooks?: object;
	components: object;
	tags: { name: string }[];
};

const HTTP_METHODS = [
	"get",
	"put",
	"post",
	"delete",
	"options",
	"head",
	"patch",
	"trace",
];

const COMPONENT_REF = /^(#\/components\/[^/]+\/)([^/]+)(.*)$/;

/**
 * Fields whose value is a map, so its keys are names chosen by the author and
 * not OpenAPI keywords.
 */
const MAP_FIELDS = new Set([
	"$defs",
	"callbacks",
	"content",
	"definitions",
	"dependentSchemas",
	"encoding",
	"examples",
	"headers",
	"parameters",
	"pathItems",
	"patternProperties",
	"properties",
	"requestBodies",
	"responses",
	"schemas",
	"securitySchemes",
	"variables",
]);

const REF_FIELDS = new Set(["$ref", "$dynamicRef", "operationRef"]);

const LITERAL_FIELDS = new Set([
	"const",
	"default",
	"enum",
	"example",
	"value",
]);

type Renames = {
	/**
	 * New names of components by their original reference.
	 */
	components: Map<string, string>;
	/**
	 * New operation ids for the links that point to them.
	 */
	operationIds: Map<string, string>;
};

/**
 * Documents can come from any tool or a hand-written file, so nested values are
 * checked before they are read. Malformed ones are kept or ignored.
 */
function isObject(value: unknown): value is JSONObject {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function toObject(value: unknown): JSONObject {
	return isObject(value) ? value : {};
}

function toArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function isTag(value: unknown): value is { name: string } {
	return isObject(value) && typeof value.name === "string";
}

function renameRef(ref: string, { components }: Renames) {
	return ref.replace(
		COMPONENT_REF,
		(_, prefix: string, name: string, rest: string) =>
			`${prefix}${components.get(`${prefix}${name}`) ?? name}${rest}`,
	);
}

function renameSecuritySchemes(security: unknown[], { components }: Renames) {
	return security.map((requirement) => {
		if (!isObject(requirement)) return requirement;
		return Object.fromEntries(
			Object.entries(requirement).map(([name, scopes]) => [
				components.get(`#/components/securitySchemes/${name}`) ?? name,
				scopes,
			]),
		);
	});
}

function renameDiscriminator(discriminator: unknown, renames: Renames) {
	if (!isObject(discriminator) || !isObject(discriminator.mapping)) {
		return discriminator;
	}
	return {
		...discriminator,
		// Values can be a reference or the plain name of a schema.
		mapping: Object.fromEntries(
			Object.entries(discriminator.mapping).map(([key, value]) => {
				if (typeof value !== "string") return [key, value];
				return [
					key,
					renames.components.get(`#/components/schemas/${value}`) ??
						renameRef(value, renames),
				];
			}),
		),
	};
}

/**
 * The parameters and request body of a link are literals, so only the fields
 * that identify its target are renamed.
 */
function renameLinks(links: unknown, renames: Renames) {
	if (!isObject(links)) return links;
	return Object.fromEntries(
		Object.entries(links).map(([name, link]) => {
			if (!isObject(link)) return [name, link];
			const renamedLink = Object.fromEntries(
				Object.entries(link).map(([key, value]) => {
					if (typeof value !== "string") return [key, value];
					if (key === "operationId") {
						return [key, renames.operationIds.get(value) ?? value];
					}
					return [key, REF_FIELDS.has(key) ? renameRef(value, renames) : value];
				}),
			);
			return [name, renamedLink];
		}),
	);
}

function applyRenames(
	value: unknown,
	renames: Renames,
	isMap = false,
): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => applyRenames(item, renames));
	}
	if (!value || typeof value !== "object") {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => {
			if (isMap) {
				return [key, applyRenames(entry, renames)];
			}
			if (REF_FIELDS.has(key) && typeof entry === "string") {
				return [key, renameRef(entry, renames)];
			}
			if (key === "links") {
				return [key, renameLinks(entry, renames)];
			}
			if (key === "discriminator") {
				return [key, renameDiscriminator(entry, renames)];
			}
			if (key === "security" && Array.isArray(entry)) {
				return [key, renameSecuritySchemes(entry, renames)];
			}
			// `examples` is a list of literals in schemas and a map everywhere else.
			if (
				LITERAL_FIELDS.has(key) ||
				(key === "examples" && Array.isArray(entry))
			) {
				return [key, entry];
			}
			return [key, applyRenames(entry, renames, MAP_FIELDS.has(key))];
		}),
	);
}

function getUniqueName(name: string, isTaken: (name: string) => boolean) {
	let candidate = name;
	let duplicateIndex = 2;
	while (isTaken(candidate)) {
		candidate = `${name}${duplicateIndex}`;
		duplicateIndex += 1;
	}
	return candidate;
}

/**
 * Find new names for the components whose name is already used.
 */
function getComponentRenames(
	target: Record<string, JSONObject>,
	source: Record<string, JSONObject>,
) {
	const renames = new Map<string, string>();
	for (const [kind, entries] of Object.entries(source)) {
		const existingNames = new Set(Object.keys(target[kind] ?? {}));
		const usedNames = new Set([...existingNames, ...Object.keys(entries)]);
		for (const name of Object.keys(entries)) {
			if (!existingNames.has(name)) continue;
			const uniqueName = getUniqueName(name, (candidate) =>
				usedNames.has(candidate),
			);
			usedNames.add(uniqueName);
			renames.set(`#/components/${kind}/${name}`, uniqueName);
		}
	}
	return renames;
}

/**
 * Inline a path item defined in `components.pathItems`, since its operations
 * need the defaults of the document as well.
 */
function resolvePathItem(
	pathItem: JSONObject,
	components: Record<string, JSONObject>,
): JSONObject {
	const { $ref, ...rest } = pathItem;
	const name =
		typeof $ref === "string" && $ref.startsWith("#/components/pathItems/")
			? $ref.slice("#/components/pathItems/".length)
			: undefined;
	const component = name && components.pathItems?.[name];
	return isObject(component) ? { ...component, ...rest } : pathItem;
}

function getCallbackPathItems(callback: unknown) {
	return Object.values(toObject(callback)).filter(isObject);
}

function visitOperations(
	pathItem: JSONObject,
	visit: (operation: JSONObject, method: string) => void,
) {
	for (const method of HTTP_METHODS) {
		const operation = pathItem[method];
		if (!isObject(operation)) continue;
		visit(operation, method);
		for (const callback of Object.values(toObject(operation.callbacks))) {
			for (const item of getCallbackPathItems(callback)) {
				visitOperations(item, visit);
			}
		}
	}
}

function getComponentPathItems(components: Record<string, JSONObject>) {
	return [
		...Object.values(components.pathItems ?? {}).filter(isObject),
		...Object.values(components.callbacks ?? {}).flatMap(getCallbackPathItems),
	];
}

/**
 * Better Auth paths are relative to the base URL, while document paths are
 * usually relative to the origin. Moving the base path from the server to the
 * paths keeps different URLs, such as `/api/auth/ok` and `/ok`, apart.
 */
function useFullPaths(ctx: AuthContext, target: MergeTarget) {
	const origin = getOrigin(ctx.baseURL);
	const basePath = origin
		? new URL(ctx.baseURL).pathname
		: (ctx.options.basePath ?? "/api/auth");
	const trimmedPath = basePath.replace(/^\/+|\/+$/g, "");
	const prefix = trimmedPath ? `/${trimmedPath}` : "";
	target.servers = [{ url: origin ?? "/" }];
	target.paths = Object.fromEntries(
		Object.entries(target.paths).map(([path, pathItem]) => [
			`${prefix}${path}`,
			pathItem,
		]),
	);
}

/**
 * Merge documents describing endpoints outside of Better Auth into the
 * generated one.
 */
export async function mergeDocuments(
	ctx: AuthContext,
	target: MergeTarget,
	sources: OpenAPIDocumentSource | OpenAPIDocumentSource[],
	getOperationId: (
		operationId: string | undefined,
		method: string,
	) => string | undefined,
) {
	const targetComponents = target.components as Record<string, JSONObject>;
	useFullPaths(ctx, target);

	for (const source of [sources].flat()) {
		const document = toObject(
			typeof source === "function" ? await source() : source,
		);
		const { title } = toObject(document.info);
		const documentTitle = typeof title === "string" ? title : "Untitled";
		const components = Object.fromEntries(
			Object.entries(toObject(document.components)).filter(
				(entry): entry is [string, JSONObject] => isObject(entry[1]),
			),
		);

		const getNewPathItems = (existing: object, pathItems: unknown) =>
			Object.entries(toObject(pathItems)).flatMap(([path, pathItem]) => {
				if (!isObject(pathItem)) return [];
				if (Object.hasOwn(existing, path)) {
					ctx.logger.warn(
						`"${path}" from the OpenAPI document "${documentTitle}" is already defined and will be skipped.`,
					);
					return [];
				}
				return [[path, resolvePathItem(pathItem, components)] as const];
			});
		const paths = getNewPathItems(target.paths, document.paths);
		const webhooks = getNewPathItems(target.webhooks ?? {}, document.webhooks);

		const renames: Renames = {
			components: getComponentRenames(targetComponents, components),
			operationIds: new Map(),
		};
		for (const pathItem of [
			...[...paths, ...webhooks].map(([, pathItem]) => pathItem),
			...getComponentPathItems(components),
		]) {
			visitOperations(pathItem, ({ operationId }, method) => {
				if (
					typeof operationId !== "string" ||
					renames.operationIds.has(operationId)
				) {
					return;
				}
				renames.operationIds.set(
					operationId,
					getOperationId(operationId, method) ?? operationId,
				);
			});
		}

		// The top-level server and security describe Better Auth endpoints, so they
		// need to be set for the endpoints of each document.
		const servers = toArray(document.servers).length
			? document.servers
			: target.servers;
		const security = renameSecuritySchemes(toArray(document.security), renames);
		const assignedIds = new Set<string>();
		const setOperationDefaults = (pathItem: JSONObject) =>
			visitOperations(pathItem, (operation, method) => {
				operation.security ??= security;
				const { operationId } = operation;
				if (typeof operationId !== "string") return;
				operation.operationId = assignedIds.has(operationId)
					? getOperationId(operationId, method)
					: renames.operationIds.get(operationId);
				assignedIds.add(operationId);
			});

		const getMergedPathItem = (value: JSONObject) => {
			const pathItem = applyRenames(value, renames) as JSONObject;
			setOperationDefaults(pathItem);
			for (const method of HTTP_METHODS) {
				const operation = pathItem[method];
				if (isObject(operation) && !toArray(operation.tags).length) {
					operation.tags = [documentTitle];
				}
			}
			return pathItem;
		};
		for (const [path, pathItem] of paths) {
			Object.assign(target.paths, {
				[path]: { servers, ...getMergedPathItem(pathItem) },
			});
		}
		if (webhooks.length > 0) {
			target.webhooks = {
				...target.webhooks,
				...Object.fromEntries(
					webhooks.map(([name, pathItem]) => [
						name,
						getMergedPathItem(pathItem),
					]),
				),
			};
		}

		const renamedComponents = applyRenames(components, renames) as Record<
			string,
			JSONObject
		>;
		getComponentPathItems(renamedComponents).forEach(setOperationDefaults);
		for (const [kind, entries] of Object.entries(renamedComponents)) {
			targetComponents[kind] = {
				...targetComponents[kind],
				...Object.fromEntries(
					Object.entries(entries).map(([name, entry]) => [
						renames.components.get(`#/components/${kind}/${name}`) ?? name,
						entry,
					]),
				),
			};
		}

		for (const tag of toArray(document.tags).filter(isTag)) {
			if (!target.tags.some(({ name }) => name === tag.name)) {
				target.tags.push(tag);
			}
		}
	}
}
