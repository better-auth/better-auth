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

const COMPONENT_REF = /^(#\/components\/[^/]+\/[^/]+)(.*)$/;

function rewriteRefs(value: unknown, refs: Map<string, string>): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => rewriteRefs(item, refs));
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				rewriteRefs(entry, refs),
			]),
		);
	}
	if (typeof value === "string") {
		const [, ref, rest] = COMPONENT_REF.exec(value) ?? [];
		const renamed = ref && refs.get(ref);
		return renamed ? `${renamed}${rest}` : value;
	}
	return value;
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
 * is already used. Returns the renamed references.
 */
function mergeComponents(
	target: Record<string, JSONObject>,
	source: Record<string, JSONObject>,
) {
	const refs = new Map<string, string>();
	const names = new Map<string, string>();
	for (const [kind, entries] of Object.entries(source)) {
		const existing = target[kind] ?? {};
		for (const name of Object.keys(entries)) {
			const uniqueName = getUniqueName(
				name,
				(candidate) =>
					candidate in existing || (candidate !== name && candidate in entries),
			);
			const ref = `#/components/${kind}/${uniqueName}`;
			names.set(`#/components/${kind}/${name}`, uniqueName);
			if (uniqueName !== name) {
				refs.set(`#/components/${kind}/${name}`, ref);
			}
		}
	}
	for (const [kind, entries] of Object.entries(source)) {
		const merged = { ...target[kind] };
		for (const [name, entry] of Object.entries(entries)) {
			merged[names.get(`#/components/${kind}/${name}`)!] = rewriteRefs(
				entry,
				refs,
			);
		}
		target[kind] = merged;
	}
	return refs;
}

function renameSecuritySchemes(
	security: JSONObject[],
	refs: Map<string, string>,
) {
	return security.map((requirement) =>
		Object.fromEntries(
			Object.entries(requirement).map(([name, scopes]) => [
				refs.get(`#/components/securitySchemes/${name}`)?.split("/").pop() ??
					name,
				scopes,
			]),
		),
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
	const paths = target.paths as Record<string, JSONObject>;
	const components = target.components as Record<string, JSONObject>;

	for (const source of [sources].flat()) {
		const document = typeof source === "function" ? await source() : source;
		const refs = mergeComponents(
			components,
			(document.components ?? {}) as Record<string, JSONObject>,
		);
		// The top-level server and security of the generated document only apply to
		// Better Auth endpoints, so they need to be overridden on each path.
		const servers = document.servers?.length
			? document.servers
			: [{ url: getOrigin(ctx.baseURL) ?? "/" }];

		for (const [path, value] of Object.entries(document.paths ?? {})) {
			if (path in paths) {
				ctx.logger.warn(
					`The path "${path}" from the OpenAPI document "${document.info.title}" is already defined and will be skipped.`,
				);
				continue;
			}
			const pathItem = rewriteRefs(value, refs) as JSONObject;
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
					security: renameSecuritySchemes(
						(operation.security ?? document.security ?? []) as JSONObject[],
						refs,
					),
				};
			}
			paths[path] = { servers, ...pathItem };
		}

		for (const tag of document.tags ?? []) {
			if (!target.tags.some(({ name }) => name === tag.name)) {
				target.tags.push(tag);
			}
		}
	}
}
