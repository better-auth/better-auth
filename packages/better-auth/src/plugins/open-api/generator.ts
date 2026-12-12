import type { AuthContext, BetterAuthOptions } from "@better-auth/core";
import type {
	DBFieldAttribute,
	DBFieldAttributeConfig,
	DBFieldType,
} from "@better-auth/core/db";
import type {
	OpenAPIParameter as BetterCallOpenAPIParameter,
	Endpoint,
	EndpointOptions,
	OpenAPISchemaType,
} from "better-call";
import * as z from "zod";
import { getEndpoints } from "../../api";
import { getAuthTables } from "../../db";

export interface Path {
	get?: OpenAPIOperation | undefined;
	post?: OpenAPIOperation | undefined;
	put?: OpenAPIOperation | undefined;
	patch?: OpenAPIOperation | undefined;
	delete?: OpenAPIOperation | undefined;
}

type OpenAPISchemaPrimitiveType = OpenAPISchemaType | "null";

export type OpenAPISchema = {
	type?: OpenAPISchemaPrimitiveType | OpenAPISchemaPrimitiveType[];
	properties?: Record<string, OpenAPISchema>;
	required?: string[];
	$ref?: string;
	description?: string;
	default?: unknown;
	readOnly?: boolean;
	format?: string;
	deprecated?: boolean;
	enum?: unknown[];
	items?: OpenAPISchema;
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	additionalProperties?: boolean | OpenAPISchema;
	propertyNames?: OpenAPISchema;
	allOf?: OpenAPISchema[];
	anyOf?: OpenAPISchema[];
	oneOf?: OpenAPISchema[];
	const?: unknown;
	example?: unknown;
};

export type OpenAPIParameter = Omit<BetterCallOpenAPIParameter, "schema"> & {
	schema?: OpenAPISchema;
};

type OpenAPIMediaTypeObject = {
	schema?: OpenAPISchema;
};

type OpenAPIResponseContent = {
	"application/json"?: OpenAPIMediaTypeObject;
	"text/plain"?: OpenAPIMediaTypeObject;
	"text/html"?: OpenAPIMediaTypeObject;
	[contentType: string]: OpenAPIMediaTypeObject | undefined;
};

type OpenAPIResponse = {
	description?: string;
	content?: OpenAPIResponseContent;
};

type OpenAPIRequestBody = {
	required?: boolean;
	content: {
		"application/json": {
			schema: OpenAPISchema;
		};
	};
};

export type OpenAPISecurityRequirement = Record<string, string[]>;

type OpenAPIOperation = {
	tags?: string[];
	operationId?: string;
	description?: string;
	security?: OpenAPISecurityRequirement[];
	parameters?: OpenAPIParameter[];
	requestBody?: OpenAPIRequestBody;
	responses?: Record<string, OpenAPIResponse>;
};

type AllowedType = "string" | "number" | "boolean" | "array" | "object";
const OPEN_API_SCHEMA_TYPES = new Set<AllowedType>([
	"string",
	"number",
	"boolean",
	"array",
	"object",
]);

function getOpenApiTypeFromZodType(zodType: z.ZodType<unknown>) {
	if (zodType instanceof z.ZodDefault || zodType instanceof z.ZodPrefault) {
		return getOpenApiTypeFromZodType(unwrapZodSchema(zodType));
	}
	const type = zodType.type;
	return OPEN_API_SCHEMA_TYPES.has(type as AllowedType)
		? (type as AllowedType)
		: "string";
}

export type FieldSchema = {
	type: DBFieldType | "array";
	/** Element schema for `type: "array"` (JSON Schema / OpenAPI array shape). */
	items?: { type: string };
	/** Allowed values of an enum field. */
	enum?: string[] | undefined;
	default?: DBFieldAttributeConfig["defaultValue"] | undefined;
	readOnly?: boolean | undefined;
	format?: string;
};

export type OpenAPIModelSchema = {
	type: "object";
	properties: Record<string, FieldSchema>;
	required?: string[] | undefined;
};

function getFieldSchema(field: DBFieldAttribute) {
	// Array DB field types ("string[]"/"number[]") map to a JSON Schema array,
	// and the enum form (a list of literals) to a string `enum`: neither type
	// value is a valid OpenAPI type keyword.
	const arrayMatch =
		typeof field.type === "string"
			? /^(string|number)\[\]$/.exec(field.type)
			: null;
	const schema: FieldSchema = Array.isArray(field.type)
		? { type: "string", enum: [...field.type] }
		: arrayMatch
			? { type: "array", items: { type: arrayMatch[1]! } }
			: {
					type: field.type === "date" ? "string" : field.type,
					...(field.type === "date" && { format: "date-time" }),
				};

	if (field.defaultValue !== undefined) {
		if (typeof field.defaultValue !== "function") {
			schema.default = field.defaultValue;
		}
	}

	if (field.input === false) {
		schema.readOnly = true;
	}

	return schema;
}

type ZodDef<T extends object> = {
	_def: T;
};

function asZodSchema(schema: unknown): z.ZodType<unknown> {
	return schema as z.ZodType<unknown>;
}

function unwrapZodSchema(
	zodType: z.ZodType<unknown> & { unwrap: () => unknown },
) {
	return asZodSchema(zodType.unwrap());
}

function getZodDef<T extends object>(zodType: z.ZodType<unknown>) {
	return (zodType as z.ZodType<unknown> & ZodDef<T>)._def;
}

function getZodDescription(zodType: z.ZodType<unknown>) {
	return (zodType as z.ZodType<unknown> & { description?: string }).description;
}

function withDescription(
	schema: OpenAPISchema,
	zodType: z.ZodType<unknown>,
): OpenAPISchema {
	const description = getZodDescription(zodType);
	return description ? { ...schema, description } : schema;
}

function addNullType(schema: OpenAPISchema): OpenAPISchema {
	if (schema.type) {
		const type: OpenAPISchemaPrimitiveType[] = Array.isArray(schema.type)
			? schema.type
			: [schema.type];
		const nullableType = Array.from(
			new Set<OpenAPISchemaPrimitiveType>([...type, "null"]),
		);
		return {
			...schema,
			type: nullableType,
		};
	}
	return {
		anyOf: [schema, { type: "null" satisfies OpenAPISchemaPrimitiveType }],
	};
}

function getZodStringSchemaConstraints(zodType: z.ZodType<unknown>) {
	const minLength = (
		zodType as z.ZodType<unknown> & { minLength?: number | null }
	).minLength;
	const maxLength = (
		zodType as z.ZodType<unknown> & { maxLength?: number | null }
	).maxLength;
	return {
		...(typeof minLength === "number" ? { minLength } : {}),
		...(typeof maxLength === "number" ? { maxLength } : {}),
	};
}

function getZodPipeSchema(zodType: z.ZodType<unknown>) {
	const def = getZodDef<{
		in: z.ZodType<unknown>;
		out: z.ZodType<unknown>;
	}>(zodType);
	return def.in instanceof z.ZodTransform && def.out instanceof z.ZodType
		? def.out
		: def.in;
}

function getParameters(options: EndpointOptions) {
	const parameters: OpenAPIParameter[] = [];
	if (options.metadata?.openapi?.parameters) {
		parameters.push(...options.metadata.openapi.parameters);
	}
	const query =
		options.query instanceof z.core.$ZodOptional
			? options.query._zod.def.innerType
			: options.query;
	if (
		!options.metadata?.openapi?.parameters &&
		query instanceof z.core.$ZodObject
	) {
		Object.entries(query._zod.def.shape).forEach(([key, value]) => {
			if (value instanceof z.ZodType) {
				const parameterSchema = toOpenApiSchema(value as z.ZodType<unknown>);
				parameters.push({
					name: key,
					in: "query",
					schema: parameterSchema,
				});
			}
		});
	}
	return parameters;
}

function getPathParameters(path: string, parameters: OpenAPIParameter[]) {
	const existingParameters = new Set(
		parameters.map((parameter) => `${parameter.in}:${parameter.name}`),
	);
	return path
		.split("/")
		.filter((part) => part.startsWith(":"))
		.map((part) => part.slice(1))
		.filter((name) => !existingParameters.has(`path:${name}`))
		.map(
			(name) =>
				({
					name,
					in: "path",
					required: true,
					schema: {
						type: "string",
					},
				}) satisfies OpenAPIParameter,
		);
}

function getRequestBodySchemaInfo(zodType: z.ZodType<unknown>) {
	return {
		required: !schemaAcceptsUndefined(zodType),
		schema: zodType,
	};
}

function schemaAcceptsUndefined(zodType: z.ZodType<unknown>): boolean {
	if (
		zodType instanceof z.ZodOptional ||
		zodType instanceof z.ZodDefault ||
		zodType instanceof z.ZodPrefault ||
		zodType instanceof z.ZodCatch ||
		zodType instanceof z.ZodAny ||
		zodType instanceof z.ZodUnknown ||
		zodType instanceof z.ZodUndefined ||
		zodType instanceof z.ZodVoid
	) {
		return true;
	}
	if (zodType instanceof z.ZodNonOptional) {
		return false;
	}
	if (zodType instanceof z.ZodNullable || zodType instanceof z.ZodReadonly) {
		return schemaAcceptsUndefined(unwrapZodSchema(zodType));
	}
	if (zodType instanceof z.ZodPipe) {
		return schemaAcceptsUndefined(getZodPipeSchema(zodType));
	}
	if (zodType instanceof z.ZodUnion) {
		const def = getZodDef<{ options: z.ZodType<unknown>[] }>(zodType);
		return def.options.some((option) => schemaAcceptsUndefined(option));
	}
	if (zodType instanceof z.ZodIntersection) {
		const def = getZodDef<{
			left: z.ZodType<unknown>;
			right: z.ZodType<unknown>;
		}>(zodType);
		return (
			schemaAcceptsUndefined(def.left) && schemaAcceptsUndefined(def.right)
		);
	}
	return false;
}

/**
 * Resolve input optionality exactly as Zod's JSON Schema emitter does.
 *
 * @see https://github.com/colinhacks/zod/blob/v4.5.4/packages/zod/src/v4/core/json-schema-processors.ts#L294-L308
 */
function getZodInputOptionality(
	zodType: z.ZodType<unknown>,
): "optional" | "defaulted" | undefined {
	const def = zodType._zod.def;
	if (def.type === "pipe") {
		const pipeDef = def as z.core.$ZodPipeDef;
		if (pipeDef.in._zod.traits.has("$ZodTransform")) {
			return getZodInputOptionality(pipeDef.out as z.ZodType<unknown>);
		}
	}
	if (def.type === "catch") {
		const catchDef = def as z.core.$ZodCatchDef;
		return getZodInputOptionality(catchDef.innerType as z.ZodType<unknown>);
	}
	// cspell:disable-next-line
	return zodType._zod.optin;
}

function isUndefinedOnlySchema(zodType: z.ZodType<unknown>) {
	return zodType instanceof z.ZodUndefined || zodType instanceof z.ZodVoid;
}

function isMergeableObjectSchema(schema: OpenAPISchema) {
	const type = schema?.type;
	return (
		!!schema &&
		(type === "object" || (Array.isArray(type) && type.includes("object"))) &&
		schema.$ref === undefined &&
		schema.allOf === undefined &&
		schema.anyOf === undefined
	);
}

function schemaAllowsNull(schema: OpenAPISchema) {
	const type = schema?.type;
	return Array.isArray(type) && type.includes("null");
}

function areSchemasEqual(left: OpenAPISchema, right: OpenAPISchema) {
	return JSON.stringify(left) === JSON.stringify(right);
}

function areSchemaMembersCompatible(
	left: boolean | OpenAPISchema | undefined,
	right: boolean | OpenAPISchema | undefined,
) {
	if (left === undefined || right === undefined) {
		return true;
	}
	if (typeof left === "boolean" || typeof right === "boolean") {
		return left === right;
	}
	return areSchemasEqual(left, right);
}

function mergeObjectSchemas(
	left: OpenAPISchema,
	right: OpenAPISchema,
	description?: string,
): OpenAPISchema | undefined {
	const properties: Record<string, OpenAPISchema> = {
		...(left.properties || {}),
	};
	for (const [key, value] of Object.entries(right.properties || {})) {
		if (
			properties[key] !== undefined &&
			!areSchemasEqual(properties[key], value)
		) {
			return undefined;
		}
		properties[key] = value;
	}

	const required = Array.from(
		new Set([...(left.required || []), ...(right.required || [])]),
	);
	const leftAdditionalProperties = left.additionalProperties;
	const rightAdditionalProperties = right.additionalProperties;
	if (
		!areSchemaMembersCompatible(
			leftAdditionalProperties,
			rightAdditionalProperties,
		)
	) {
		return undefined;
	}
	const leftPropertyNames = left.propertyNames;
	const rightPropertyNames = right.propertyNames;
	if (!areSchemaMembersCompatible(leftPropertyNames, rightPropertyNames)) {
		return undefined;
	}
	const additionalProperties =
		leftAdditionalProperties ?? rightAdditionalProperties;
	const propertyNames = leftPropertyNames ?? rightPropertyNames;

	const type: OpenAPISchema["type"] =
		schemaAllowsNull(left) && schemaAllowsNull(right)
			? ["object", "null"]
			: "object";

	return {
		type,
		...(Object.keys(properties).length > 0 ? { properties } : {}),
		...(required.length > 0 ? { required } : {}),
		...(additionalProperties !== undefined ? { additionalProperties } : {}),
		...(propertyNames !== undefined ? { propertyNames } : {}),
		...((description ?? left.description ?? right.description)
			? {
					description: description ?? left.description ?? right.description,
				}
			: {}),
	};
}

function getRequestBody(
	options: EndpointOptions,
): OpenAPIRequestBody | undefined {
	if (options.metadata?.openapi?.requestBody) {
		return options.metadata.openapi.requestBody;
	}
	if (!options.body) return undefined;
	const requestBodySchemaInfo = getRequestBodySchemaInfo(
		options.body as z.ZodType<unknown>,
	);
	const schema = toOpenApiSchema(requestBodySchemaInfo.schema);
	return {
		required: requestBodySchemaInfo.required,
		content: {
			"application/json": {
				schema,
			},
		},
	};
}

/**
 * Paths that accept `user.additionalFields` and plugin user schema fields via
 * `parseUserInput`. Their static OpenAPI request bodies need those fields merged in.
 */
const USER_INPUT_BODY_PATHS = new Set(["/sign-up/email", "/update-user"]);

function dbFieldToRequestBodyProperty(field: DBFieldAttribute): OpenAPISchema {
	if (field.type === "date") {
		return { type: "string", format: "date-time" };
	}
	if (field.type === "json") {
		return {};
	}
	if (field.type === "string[]") {
		return { type: "array", items: { type: "string" } };
	}
	if (field.type === "number[]") {
		return { type: "array", items: { type: "number" } };
	}
	if (Array.isArray(field.type)) {
		return {
			type: "string",
			enum: field.type,
		};
	}
	const schema: OpenAPISchema = {
		type: field.type,
	};
	if (
		field.defaultValue !== undefined &&
		typeof field.defaultValue !== "function"
	) {
		schema.default = field.defaultValue;
	}
	return schema;
}

/**
 * Collect client-writable user fields from `user.additionalFields` and plugin
 * schemas. Mirrors `getFields(..., "input")` used by `parseUserInput`.
 */
function getUserInputRequestBodyFields(options: BetterAuthOptions) {
	let fields: Record<string, DBFieldAttribute> = {
		...(options.user?.additionalFields ?? {}),
	};
	for (const plugin of options.plugins || []) {
		const pluginUserFields = plugin.schema?.user?.fields;
		if (pluginUserFields) {
			fields = {
				...fields,
				...pluginUserFields,
			};
		}
	}

	const properties: Record<string, OpenAPISchema> = {};
	const required: string[] = [];
	for (const [key, field] of Object.entries(fields)) {
		if (!field || field.input === false) continue;
		properties[key] = dbFieldToRequestBodyProperty(field);
		// Match parseUserInput create behavior: only enforce required when the
		// field explicitly opts in, and not when a static default fills the value.
		if (field.required === true && field.defaultValue === undefined) {
			required.push(key);
		}
	}
	return { properties, required };
}

function applyUserInputFieldsToRequestBody(
	path: string,
	requestBody: OpenAPIRequestBody | undefined,
	options: BetterAuthOptions,
): OpenAPIRequestBody | undefined {
	if (!USER_INPUT_BODY_PATHS.has(path)) {
		return requestBody;
	}

	const { properties: inputProperties, required: inputRequired } =
		getUserInputRequestBodyFields(options);
	if (Object.keys(inputProperties).length === 0) {
		return requestBody;
	}

	const existingSchema = requestBody?.content?.["application/json"]?.schema;
	const properties: Record<string, OpenAPISchema> = {
		...(existingSchema?.properties ?? {}),
	};
	for (const [key, value] of Object.entries(inputProperties)) {
		if (properties[key] === undefined) {
			properties[key] = value;
		}
	}

	const required = new Set(existingSchema?.required ?? []);
	if (path === "/sign-up/email") {
		for (const key of inputRequired) {
			if (properties[key] !== undefined) {
				required.add(key);
			}
		}
	}

	return {
		...requestBody,
		content: {
			"application/json": {
				schema: {
					...(existingSchema ?? {}),
					type: existingSchema?.type ?? "object",
					properties,
					...(required.size > 0 ? { required: Array.from(required) } : {}),
				},
			},
		},
	};
}

function toOpenApiSchema(zodType: z.ZodType<unknown>): OpenAPISchema {
	if (zodType instanceof z.ZodOptional) {
		return toOpenApiSchema(unwrapZodSchema(zodType));
	}
	if (zodType instanceof z.ZodNullable) {
		return addNullType(toOpenApiSchema(unwrapZodSchema(zodType)));
	}
	if (
		zodType instanceof z.ZodDefault ||
		zodType instanceof z.ZodPrefault ||
		zodType instanceof z.ZodNonOptional
	) {
		return toOpenApiSchema(unwrapZodSchema(zodType));
	}
	if (zodType instanceof z.ZodAny || zodType instanceof z.ZodUnknown) {
		return withDescription({}, zodType);
	}
	if (zodType instanceof z.ZodObject) {
		const shape = zodType.shape as Record<string, z.ZodType<unknown>>;
		if (shape) {
			const properties: Record<string, OpenAPISchema> = {};
			const required: string[] = [];
			Object.entries(shape).forEach(([key, value]) => {
				if (value instanceof z.ZodType) {
					properties[key] = toOpenApiSchema(value as z.ZodType<unknown>);
					if (
						getZodInputOptionality(value as z.ZodType<unknown>) === undefined
					) {
						required.push(key);
					}
				}
			});
			return withDescription(
				{
					type: "object",
					properties,
					...(required.length > 0 ? { required } : {}),
				},
				zodType,
			);
		}
	}
	if (zodType instanceof z.ZodRecord) {
		const def = getZodDef<{
			keyType: z.ZodType<unknown>;
			valueType: z.ZodType<unknown>;
		}>(zodType);
		return withDescription(
			{
				type: "object",
				propertyNames: toOpenApiSchema(def.keyType),
				additionalProperties: toOpenApiSchema(def.valueType),
			},
			zodType,
		);
	}
	if (zodType instanceof z.ZodIntersection) {
		const def = getZodDef<{
			left: z.ZodType<unknown>;
			right: z.ZodType<unknown>;
		}>(zodType);
		const leftSchema = toOpenApiSchema(def.left);
		const rightSchema = toOpenApiSchema(def.right);

		if (
			isMergeableObjectSchema(leftSchema) &&
			isMergeableObjectSchema(rightSchema)
		) {
			const mergedSchema = mergeObjectSchemas(
				leftSchema,
				rightSchema,
				getZodDescription(zodType),
			);
			if (mergedSchema) {
				return mergedSchema;
			}
		}

		return withDescription({ allOf: [leftSchema, rightSchema] }, zodType);
	}
	if (zodType instanceof z.ZodUnion) {
		const def = getZodDef<{
			options: z.ZodType<unknown>[];
			inclusive?: boolean;
		}>(zodType);
		const schemas = def.options
			.filter((option) => !isUndefinedOnlySchema(option))
			.map((option) => toOpenApiSchema(option));
		if (schemas.length === 0) {
			return withDescription({}, zodType);
		}
		if (schemas.length === 1) {
			const schema = schemas[0];
			if (!schema) {
				return withDescription({}, zodType);
			}
			return withDescription(schema, zodType);
		}
		const unionSchema =
			def.inclusive === false
				? ({ oneOf: schemas } satisfies OpenAPISchema)
				: ({ anyOf: schemas } satisfies OpenAPISchema);
		return withDescription(unionSchema, zodType);
	}
	if (zodType instanceof z.ZodArray) {
		const def = getZodDef<{ element: z.ZodType<unknown> }>(zodType);
		return withDescription(
			{
				type: "array",
				items: toOpenApiSchema(def.element),
			},
			zodType,
		);
	}
	if (zodType instanceof z.ZodLiteral) {
		const values = Array.from(
			(zodType as z.ZodType<unknown> & { values: Set<unknown> }).values,
		);
		return withDescription({ enum: values }, zodType);
	}
	if (zodType instanceof z.ZodEnum) {
		return withDescription(
			{
				type: "string",
				enum: zodType.options,
			},
			zodType,
		);
	}
	if (zodType instanceof z.ZodPipe) {
		return withDescription(toOpenApiSchema(getZodPipeSchema(zodType)), zodType);
	}
	if (zodType instanceof z.ZodCatch || zodType instanceof z.ZodReadonly) {
		const def = getZodDef<{ innerType: z.ZodType<unknown> }>(zodType);
		return withDescription(toOpenApiSchema(def.innerType), zodType);
	}
	if (zodType instanceof z.ZodNull) {
		return withDescription({ type: "null" }, zodType);
	}
	if (zodType instanceof z.ZodUndefined) {
		return withDescription({}, zodType);
	}
	if (zodType instanceof z.ZodVoid) {
		return withDescription({}, zodType);
	}

	const baseSchema = {
		type: getOpenApiTypeFromZodType(zodType),
		...(zodType instanceof z.ZodString
			? getZodStringSchemaConstraints(zodType)
			: {}),
	};

	return withDescription(baseSchema, zodType);
}

function getResponse(
	responses?: Record<string, OpenAPIResponse> | undefined,
): Record<string, OpenAPIResponse> {
	return {
		"400": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
						required: ["message"],
					},
				},
			},
			description:
				"Bad Request. Usually due to missing parameters, or invalid parameters.",
		},
		"401": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
						required: ["message"],
					},
				},
			},
			description: "Unauthorized. Due to missing or invalid authentication.",
		},
		"403": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
					},
				},
			},
			description:
				"Forbidden. You do not have permission to access this resource or to perform this action.",
		},
		"404": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
					},
				},
			},
			description: "Not Found. The requested resource was not found.",
		},
		"429": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
					},
				},
			},
			description:
				"Too Many Requests. You have exceeded the rate limit. Try again later.",
		},
		"500": {
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							message: {
								type: "string",
							},
						},
					},
				},
			},
			description:
				"Internal Server Error. This is a problem with the server that you cannot fix.",
		},
		...(responses ? structuredClone(responses) : {}),
	};
}

function toOpenApiPath(path: string) {
	// /reset-password/:token -> /reset-password/{token}
	// replace all : with {}
	return path
		.split("/")
		.map((part) => (part.startsWith(":") ? `{${part.slice(1)}}` : part))
		.join("/");
}

function getOperationId(
	operationId: string | undefined,
	method: string,
	usedOperationIds: Set<string>,
) {
	if (!operationId) {
		return undefined;
	}
	if (!usedOperationIds.has(operationId)) {
		usedOperationIds.add(operationId);
		return operationId;
	}
	const normalizedMethod = method.toUpperCase();
	const methodSuffix =
		normalizedMethod.charAt(0) + normalizedMethod.slice(1).toLowerCase();
	let candidate = `${operationId}${methodSuffix}`;
	let duplicateIndex = 2;
	while (usedOperationIds.has(candidate)) {
		candidate = `${operationId}${methodSuffix}${duplicateIndex}`;
		duplicateIndex += 1;
	}
	usedOperationIds.add(candidate);
	return candidate;
}

function cloneOpenAPIValue<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => cloneOpenAPIValue(item)) as T;
	}

	if (value instanceof Date) {
		return new Date(value) as T;
	}

	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				cloneOpenAPIValue(entry),
			]),
		) as T;
	}

	return value;
}

const OAUTH2_SCOPE_DESCRIPTIONS: Record<string, string> = {
	openid: "OpenID Connect scope",
	profile: "Access to user profile information",
	email: "Access to user email address",
	offline_access: "Access to refresh tokens",
};

const PUBLIC_PATHS = new Set([
	// Core unauthenticated endpoints
	"/sign-in/email",
	"/sign-in/social",
	"/sign-up/email",
	"/callback/:id",
	"/ok",
	"/error",
	"/request-password-reset",
	"/reset-password",
	"/reset-password/:token",
	"/verify-email",
	"/send-verification-email",
	// Built-in plugin unauthenticated endpoints
	"/sign-in/email-otp",
	"/email-otp/send-verification-otp",
	"/email-otp/check-verification-otp",
	"/email-otp/verify-email",
	"/email-otp/request-password-reset",
	"/forget-password/email-otp",
	"/email-otp/reset-password",
	"/sign-in/magic-link",
	"/magic-link/verify",
	"/sign-in/phone-number",
	"/phone-number/send-otp",
	"/phone-number/request-password-reset",
	"/phone-number/reset-password",
	"/sign-in/username",
	"/is-username-available",
	"/sign-in/anonymous",
	"/one-tap/callback",
	"/siwe/nonce",
	"/siwe/get-nonce",
	"/siwe/verify",
	"/device",
	"/device/code",
	"/device/token",
	"/one-time-token/verify",
	"/callback/:id/oauth-proxy",
	"/oauth-proxy-callback",
	"/jwks",
	"/passkey/verify-authentication",
]);

const OPTIONAL_AUTH_PATHS = new Set([
	"/get-session",
	"/sign-out",
	"/phone-number/verify",
	"/passkey/generate-authenticate-options",
]);

function getOperationSecurity(
	path: string,
	options: EndpointOptions,
	sessionSecurity: OpenAPISecurityRequirement[],
): OpenAPISecurityRequirement[] {
	const explicitSecurity = (
		options.metadata?.openapi as
			| { security?: OpenAPISecurityRequirement[] }
			| undefined
	)?.security;
	if (explicitSecurity !== undefined) {
		return cloneOpenAPIValue(explicitSecurity);
	}
	if (PUBLIC_PATHS.has(path)) {
		return [];
	}
	if (OPTIONAL_AUTH_PATHS.has(path)) {
		return [...cloneOpenAPIValue(sessionSecurity), {}];
	}
	return cloneOpenAPIValue(sessionSecurity);
}

export async function generator(ctx: AuthContext, options: BetterAuthOptions) {
	const baseEndpoints = getEndpoints(ctx, {
		...options,
		plugins: [],
	});

	const hasBearerPlugin =
		options.plugins !== undefined
			? options.plugins.some((plugin) => plugin.id === "bearer")
			: Boolean(ctx.hasPlugin?.("bearer"));

	const sessionSecurity: OpenAPISecurityRequirement[] = hasBearerPlugin
		? [{ apiKeyCookie: [] }, { bearerAuth: [] }]
		: [{ apiKeyCookie: [] }];

	const tables = getAuthTables({
		...options,
		session: {
			...options.session,
			storeSessionInDatabase: true, // Forcing this to true to return the session table schema
		},
	});
	const models = Object.entries(tables).reduce<
		Record<string, OpenAPIModelSchema>
	>((acc, [key, value]) => {
		const modelName = key.charAt(0).toUpperCase() + key.slice(1);
		const fields = value.fields;
		const required = new Set<string>(["id"]);
		const properties: Record<string, FieldSchema> = {
			id: { type: "string", readOnly: true },
		};
		Object.entries(fields).forEach(([fieldKey, fieldValue]) => {
			if (!fieldValue) return;
			properties[fieldKey] = getFieldSchema(fieldValue);
			if (fieldValue.required && fieldValue.returned !== false) {
				required.add(fieldKey);
			}
		});

		Object.entries(properties).forEach(([key, prop]) => {
			const field = value.fields[key];
			if (field && field.type === "date" && prop.type === "string") {
				prop.format = "date-time";
			}
		});
		acc[modelName] = {
			type: "object",
			properties,
			required: Array.from(required),
		};
		return acc;
	}, {});

	const components = {
		schemas: {
			...models,
		},
	};

	const paths: Record<string, Path> = {};
	const usedOperationIds = new Set<string>();

	Object.entries(baseEndpoints.api).forEach(([_, value]) => {
		if (!value.path || ctx.options.disabledPaths?.includes(value.path)) return;
		const options = value.options as EndpointOptions;
		if (options.metadata?.SERVER_ONLY) return;
		const path = toOpenApiPath(value.path);
		const operationParameters = getParameters(options);
		const parameters = [
			...operationParameters,
			...getPathParameters(value.path, operationParameters),
		];
		const methods = Array.isArray(options.method)
			? options.method
			: [options.method];
		for (const method of methods.filter((m) => m === "GET" || m === "DELETE")) {
			paths[path] = {
				...paths[path],
				[method.toLowerCase()]: {
					tags: ["Default", ...(options.metadata?.openapi?.tags || [])],
					description: options.metadata?.openapi?.description,
					operationId: getOperationId(
						options.metadata?.openapi?.operationId,
						method,
						usedOperationIds,
					),
					security: getOperationSecurity(value.path, options, sessionSecurity),
					parameters: cloneOpenAPIValue(parameters),
					responses: cloneOpenAPIValue(
						getResponse(options.metadata?.openapi?.responses),
					),
				},
			};
		}
		for (const method of methods.filter(
			(m) => m === "POST" || m === "PATCH" || m === "PUT",
		)) {
			const body = applyUserInputFieldsToRequestBody(
				value.path,
				getRequestBody(options),
				ctx.options,
			);
			paths[path] = {
				...paths[path],
				[method.toLowerCase()]: {
					tags: ["Default", ...(options.metadata?.openapi?.tags || [])],
					description: options.metadata?.openapi?.description,
					operationId: getOperationId(
						options.metadata?.openapi?.operationId,
						method,
						usedOperationIds,
					),
					security: getOperationSecurity(value.path, options, sessionSecurity),
					parameters: cloneOpenAPIValue(parameters),
					...(body
						? { requestBody: cloneOpenAPIValue(body) }
						: {
								requestBody: {
									//set body none
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {},
											},
										},
									},
								},
							}),
					responses: cloneOpenAPIValue(
						getResponse(options.metadata?.openapi?.responses),
					),
				},
			};
		}
	});

	for (const plugin of options.plugins || []) {
		if (plugin.id === "open-api") {
			continue;
		}
		const pluginEndpoints = getEndpoints(ctx, {
			...options,
			plugins: [plugin],
		});
		const api = Object.keys(pluginEndpoints.api)
			.map((key) => {
				if (
					baseEndpoints.api[key as keyof typeof baseEndpoints.api] === undefined
				) {
					return pluginEndpoints.api[key as keyof typeof pluginEndpoints.api];
				}
				return null;
			})
			.filter((x) => x !== null) as Endpoint[];
		Object.entries(api).forEach(([key, value]) => {
			if (!value.path || ctx.options.disabledPaths?.includes(value.path))
				return;
			const options = value.options as EndpointOptions;
			if (options.metadata?.SERVER_ONLY) return;
			const path = toOpenApiPath(value.path);
			const operationParameters = getParameters(options);
			const parameters = [
				...operationParameters,
				...getPathParameters(value.path, operationParameters),
			];
			const methods = Array.isArray(options.method)
				? options.method
				: [options.method];
			for (const method of methods.filter(
				(m) => m === "GET" || m === "DELETE",
			)) {
				paths[path] = {
					...paths[path],
					[method.toLowerCase()]: {
						tags: options.metadata?.openapi?.tags || [
							plugin.id.charAt(0).toUpperCase() + plugin.id.slice(1),
						],
						description: options.metadata?.openapi?.description,
						operationId: getOperationId(
							options.metadata?.openapi?.operationId,
							method,
							usedOperationIds,
						),
						security: getOperationSecurity(
							value.path,
							options,
							sessionSecurity,
						),
						parameters: cloneOpenAPIValue(parameters),
						responses: cloneOpenAPIValue(
							getResponse(options.metadata?.openapi?.responses),
						),
					},
				};
			}
			for (const method of methods.filter(
				(m) => m === "POST" || m === "PATCH" || m === "PUT",
			)) {
				paths[path] = {
					...paths[path],
					[method.toLowerCase()]: {
						tags: options.metadata?.openapi?.tags || [
							plugin.id.charAt(0).toUpperCase() + plugin.id.slice(1),
						],
						description: options.metadata?.openapi?.description,
						operationId: getOperationId(
							options.metadata?.openapi?.operationId,
							method,
							usedOperationIds,
						),
						security: getOperationSecurity(
							value.path,
							options,
							sessionSecurity,
						),
						parameters: cloneOpenAPIValue(parameters),
						requestBody: cloneOpenAPIValue(getRequestBody(options)),
						responses: cloneOpenAPIValue(
							getResponse(options.metadata?.openapi?.responses),
						),
					},
				};
			}
		});
	}

	const referencedSecuritySchemes = new Map<string, Set<string>>();
	for (const pathItem of Object.values(paths)) {
		for (const method of ["get", "post", "put", "patch", "delete"] as const) {
			for (const requirement of pathItem[method]?.security ?? []) {
				for (const [schemeName, scopes] of Object.entries(requirement)) {
					let scopeSet = referencedSecuritySchemes.get(schemeName);
					if (!scopeSet) {
						scopeSet = new Set<string>();
						referencedSecuritySchemes.set(schemeName, scopeSet);
					}
					for (const scope of scopes) {
						scopeSet.add(scope);
					}
				}
			}
		}
	}

	const includeBearerSecurityScheme =
		hasBearerPlugin || referencedSecuritySchemes.has("bearerAuth");
	const oauth2ScopeSet = referencedSecuritySchemes.get("OAuth2");
	const baseURL = ctx.baseURL.replace(/\/$/, "");

	const res = {
		openapi: "3.1.1",
		info: {
			title: "Better Auth",
			description: "API Reference for your Better Auth Instance",
			version: "1.1.0",
		},
		components: {
			...components,
			securitySchemes: {
				apiKeyCookie: {
					type: "apiKey" as const,
					in: "cookie" as const,
					name: ctx.authCookies.sessionToken.name,
					description: "API Key authentication via cookie",
				},
				...(includeBearerSecurityScheme
					? {
							bearerAuth: {
								type: "http" as const,
								scheme: "bearer" as const,
								description: "Bearer token authentication",
							},
						}
					: {}),
				...(oauth2ScopeSet
					? {
							OAuth2: {
								type: "oauth2" as const,
								description: "OAuth 2.0 authentication",
								flows: {
									authorizationCode: {
										authorizationUrl: `${baseURL}/oauth2/authorize`,
										tokenUrl: `${baseURL}/oauth2/token`,
										scopes: Object.fromEntries(
											Array.from(oauth2ScopeSet).map((scope) => [
												scope,
												(Object.hasOwn(OAUTH2_SCOPE_DESCRIPTIONS, scope)
													? OAUTH2_SCOPE_DESCRIPTIONS[scope]
													: undefined) ?? `Access to ${scope}`,
											]),
										),
									},
								},
							},
						}
					: {}),
			},
		},
		security: cloneOpenAPIValue(sessionSecurity),
		servers: [
			{
				url: ctx.baseURL,
			},
		],
		tags: [
			{
				name: "Default",
				description:
					"Default endpoints that are included with Better Auth by default. These endpoints are not part of any plugin.",
			},
		],
		paths,
	};
	return res;
}
