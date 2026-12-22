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

type MergeTarget = {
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
	"links",
	"patternProperties",
	"properties",
	"responses",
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

/**
 * New names of the components that were renamed, by their original reference.
 */
type RenamedComponents = Map<string, string>;

function renameRef(ref: string, renamed: RenamedComponents) {
	return ref.replace(
		COMPONENT_REF,
		(_, prefix: string, name: string, rest: string) =>
			`${prefix}${renamed.get(`${prefix}${name}`) ?? name}${rest}`,
	);
}

function renameSecuritySchemes(
	security: JSONObject[],
	renamed: RenamedComponents,
) {
	return security.map((requirement) =>
		Object.fromEntries(
			Object.entries(requirement).map(([name, scopes]) => [
				renamed.get(`#/components/securitySchemes/${name}`) ?? name,
				scopes,
			]),
		),
	);
}

function renameDiscriminator(
	discriminator: JSONObject,
	renamed: RenamedComponents,
) {
	if (!discriminator.mapping) return discriminator;
	return {
		...discriminator,
		// Values can be a reference or the plain name of a schema.
		mapping: Object.fromEntries(
			Object.entries(discriminator.mapping as Record<string, string>).map(
				([key, value]) => [
					key,
					renamed.get(`#/components/schemas/${value}`) ??
						renameRef(value, renamed),
				],
			),
		),
	};
}

function renameComponents(
	value: unknown,
	renamed: RenamedComponents,
	isMap = false,
): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => renameComponents(item, renamed));
	}
	if (!value || typeof value !== "object") {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => {
			if (isMap) {
				return [key, renameComponents(entry, renamed)];
			}
			if (REF_FIELDS.has(key) && typeof entry === "string") {
				return [key, renameRef(entry, renamed)];
			}
			if (key === "discriminator") {
				return [key, renameDiscriminator(entry, renamed)];
			}
			if (key === "security" && Array.isArray(entry)) {
				return [key, renameSecuritySchemes(entry, renamed)];
			}
			// `examples` is a list of literals in schemas and a map everywhere else.
			if (
				LITERAL_FIELDS.has(key) ||
				(key === "examples" && Array.isArray(entry))
			) {
				return [key, entry];
			}
			return [key, renameComponents(entry, renamed, MAP_FIELDS.has(key))];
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
 * Add the components of a document to the target, renaming the ones whose name
 * is already used.
 */
function mergeComponents(
	target: Record<string, JSONObject>,
	source: Record<string, JSONObject>,
) {
	const renamed: RenamedComponents = new Map();
	for (const [kind, entries] of Object.entries(source)) {
		const existingNames = new Set(Object.keys(target[kind] ?? {}));
		const usedNames = new Set([...existingNames, ...Object.keys(entries)]);
		for (const name of Object.keys(entries)) {
			if (!existingNames.has(name)) continue;
			const uniqueName = getUniqueName(name, (candidate) =>
				usedNames.has(candidate),
			);
			usedNames.add(uniqueName);
			renamed.set(`#/components/${kind}/${name}`, uniqueName);
		}
	}
	for (const [kind, entries] of Object.entries(source)) {
		target[kind] = {
			...target[kind],
			...Object.fromEntries(
				Object.entries(entries).map(([name, entry]) => [
					renamed.get(`#/components/${kind}/${name}`) ?? name,
					renameComponents(entry, renamed),
				]),
			),
		};
	}
	return renamed;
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
	return component ? { ...component, ...rest } : pathItem;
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
	for (const source of [sources].flat()) {
		const document = typeof source === "function" ? await source() : source;
		const components = (document.components ?? {}) as Record<
			string,
			JSONObject
		>;
		const renamed = mergeComponents(
			target.components as Record<string, JSONObject>,
			components,
		);
		const security = renameSecuritySchemes(
			(document.security ?? []) as JSONObject[],
			renamed,
		);

		const mergePathItems = (
			existing: Record<string, JSONObject>,
			pathItems: object,
			defaults?: JSONObject,
		) => {
			for (const [path, value] of Object.entries(pathItems)) {
				if (Object.hasOwn(existing, path)) {
					ctx.logger.warn(
						`"${path}" from the OpenAPI document "${document.info.title}" is already defined and will be skipped.`,
					);
					continue;
				}
				const pathItem = renameComponents(
					resolvePathItem(value, components),
					renamed,
				) as JSONObject;
				for (const method of HTTP_METHODS) {
					const operation = pathItem[method] as JSONObject | undefined;
					if (!operation) continue;
					const tags = operation.tags as string[] | undefined;
					pathItem[method] = {
						...operation,
						tags: tags?.length ? tags : [document.info.title],
						operationId: getOperationId(
							operation.operationId as string | undefined,
							method,
						),
						security: operation.security ?? security,
					};
				}
				existing[path] = { ...defaults, ...pathItem };
			}
		};

		// The top-level server and security of the generated document only apply to
		// Better Auth endpoints, so they need to be overridden on each path.
		mergePathItems(
			target.paths as Record<string, JSONObject>,
			document.paths ?? {},
			{
				servers: document.servers?.length
					? document.servers
					: [{ url: getOrigin(ctx.baseURL) ?? "/" }],
			},
		);
		if (document.webhooks) {
			target.webhooks ??= {};
			mergePathItems(
				target.webhooks as Record<string, JSONObject>,
				document.webhooks,
			);
		}

		for (const tag of document.tags ?? []) {
			if (!target.tags.some(({ name }) => name === tag.name)) {
				target.tags.push(tag);
			}
		}
	}
}
