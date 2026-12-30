import type { BetterAuthOptions } from "@better-auth/core";
import type {
	BaseModelNames,
	BetterAuthPluginDBSchema,
	DBFieldAttribute,
} from "@better-auth/core/db";
import { getAuthTables } from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import type { Account, Session, User } from "../types";

type Mode = "input" | "output";

// Cache for parsed schemas to avoid reparsing on every request
const cache = new WeakMap<
	BetterAuthOptions,
	Map<`${BaseModelNames}:${Mode}`, Record<string, DBFieldAttribute>>
>();

function getFields(
	options: BetterAuthOptions,
	modelName: BaseModelNames,
	mode: Mode,
) {
	const cacheKey = `${modelName}:${mode}` as const;
	if (!cache.has(options)) {
		cache.set(options, new Map());
	}
	const tableCache = cache.get(options)!;
	if (tableCache.has(cacheKey)) {
		return tableCache.get(cacheKey)!;
	}
	const coreSchema =
		mode === "output" ? (getAuthTables(options)[modelName]?.fields ?? {}) : {};
	const additionalFields =
		modelName === "user" || modelName === "session" || modelName === "account"
			? options[modelName]?.additionalFields
			: undefined;
	let schema: Record<string, DBFieldAttribute> = {
		...coreSchema,
		...(additionalFields ?? {}),
	};
	// FIXME: Plugin-contributed fields are input-by-default, so a plugin-owned
	// authority field is writable through generic input routes (e.g.
	// /update-session) unless it sets `input: false`. A future breaking change
	// should make plugin fields non-input by default and require an explicit
	// opt-in for client-writable ones.
	for (const plugin of options.plugins || []) {
		if (plugin.schema && plugin.schema[modelName]) {
			schema = {
				...schema,
				...plugin.schema[modelName].fields,
			};
		}
	}
	tableCache.set(cacheKey, schema);
	return schema;
}

export function parseUserOutput<T extends User>(
	options: BetterAuthOptions,
	user: T,
) {
	const schema = getFields(options, "user", "output");
	return filterOutputFields(user, schema);
}

function resolveDefaultValue(field: DBFieldAttribute) {
	return typeof field.defaultValue === "function"
		? field.defaultValue()
		: field.defaultValue;
}

/**
 * Builds a synthetic user object that matches the shape of a real user
 * returned from the database. This ensures enumeration protection works
 * correctly by making synthetic and real user responses indistinguishable.
 *
 * The function iterates over the user output schema and:
 * - Includes all fields that should be returned (returned !== false)
 * - Uses provided values when available
 * - Sets optional fields to null when no value is provided
 * - Applies default values where defined
 * - Always includes the 'id' field (not part of schema but always present)
 */
export function buildSyntheticUserOutput(
	options: BetterAuthOptions,
	data: Record<string, unknown>,
): Record<string, unknown> {
	const schema = getFields(options, "user", "output");
	const result: Record<string, unknown> = {};

	for (const key in schema) {
		const fieldAttr = schema[key];

		if (!fieldAttr || fieldAttr.returned === false) {
			continue;
		}

		if (key in data && data[key] !== undefined) {
			result[key] = data[key];
		} else if (fieldAttr.defaultValue !== undefined) {
			result[key] = resolveDefaultValue(fieldAttr);
		} else if (!fieldAttr.required) {
			result[key] = null;
		}
	}

	// The 'id' field is not part of the schema fields but is always present
	// in user output, so we need to include it explicitly
	if ("id" in data) {
		result.id = data.id;
	}

	return result;
}

export function parseSessionOutput<T extends Session>(
	options: BetterAuthOptions,
	session: T,
) {
	const schema = getFields(options, "session", "output");
	return filterOutputFields(session, schema);
}

export function parseAccountOutput<T extends Account>(
	options: BetterAuthOptions,
	account: T,
) {
	const schema = getFields(options, "account", "output");
	const parsed = filterOutputFields(account, schema);
	// destructuring for type inference
	// runtime filtering is already done by `filterOutputFields`
	const {
		accessToken: _accessToken,
		refreshToken: _refreshToken,
		idToken: _idToken,
		accessTokenExpiresAt: _accessTokenExpiresAt,
		refreshTokenExpiresAt: _refreshTokenExpiresAt,
		password: _password,
		...rest
	} = parsed;
	return rest;
}

function validateFieldType(
	key: string,
	value: unknown,
	field: DBFieldAttribute,
): void {
	if (value === null && !field.required) {
		return;
	}
	const type = field.type;
	let valid = true;
	let expected: string;

	if (Array.isArray(type)) {
		expected = `one of: ${type.join(", ")}`;
		valid = typeof value === "string" && type.includes(value);
	} else {
		expected = type;
		switch (type) {
			case "string":
				valid = typeof value === "string";
				break;
			case "number":
				valid = typeof value === "number" && Number.isFinite(value);
				break;
			case "boolean":
				valid = typeof value === "boolean";
				break;
			case "date":
				valid =
					(value instanceof Date && !Number.isNaN(value.getTime())) ||
					(typeof value === "string" && !Number.isNaN(Date.parse(value)));
				break;
			case "string[]":
				valid =
					Array.isArray(value) && value.every((item) => typeof item === "string");
				break;
			case "number[]":
				valid =
					Array.isArray(value) &&
					value.every((item) => typeof item === "number" && Number.isFinite(item));
				break;
			case "json":
				valid =
					value !== undefined &&
					typeof value !== "function" &&
					typeof value !== "symbol" &&
					typeof value !== "bigint";
				break;
		}
	}

	if (!valid) {
		throw APIError.from("BAD_REQUEST", {
			...BASE_ERROR_CODES.VALIDATION_ERROR,
			message: `Invalid type for ${key}: expected ${expected}`,
		});
	}
}

export function parseInputData<T extends Record<string, any>>(
	data: T,
	schema: {
		fields: Record<string, DBFieldAttribute>;
		action?: ("create" | "update") | undefined;
	},
) {
	const action = schema.action || "create";
	const fields = schema.fields;
	const parsedData = Object.create(null);
	for (const key in fields) {
		const field = fields[key];
		if (!field) {
			continue;
		}
		if (key in data) {
			if (field.input === false) {
				if (field.defaultValue !== undefined) {
					if (action !== "update") {
						parsedData[key] = resolveDefaultValue(field);
						continue;
					}
				}
				if (data[key]) {
					throw APIError.from("BAD_REQUEST", {
						...BASE_ERROR_CODES.FIELD_NOT_ALLOWED,
						message: `${key} is not allowed to be set`,
					});
				}
				continue;
			}
			if (field.validator?.input && data[key] !== undefined) {
				const result = field.validator.input["~standard"].validate(data[key]);
				if (result instanceof Promise) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.ASYNC_VALIDATION_NOT_SUPPORTED,
					);
				}
				if ("issues" in result && result.issues) {
					throw APIError.from("BAD_REQUEST", {
						...BASE_ERROR_CODES.VALIDATION_ERROR,
						message: result.issues[0]?.message || "Validation Error",
					});
				}
				parsedData[key] = result.value;
				continue;
			}
			if (field.transform?.input && data[key] !== undefined) {
				parsedData[key] = field.transform?.input(data[key]);
				continue;
			}
			if (data[key] !== undefined) {
				validateFieldType(key, data[key], field);
			}
			parsedData[key] = data[key];
			continue;
		}

		if (field.defaultValue !== undefined && action === "create") {
			parsedData[key] = resolveDefaultValue(field);
			continue;
		}

		if (field.required && action === "create") {
			throw APIError.from("BAD_REQUEST", {
				...BASE_ERROR_CODES.MISSING_FIELD,
				message: `${key} is required`,
			});
		}
	}
	return parsedData as Partial<T>;
}

export function parseUserInput(
	options: BetterAuthOptions,
	user: Record<string, any> = {},
	action: "create" | "update",
) {
	const schema = getFields(options, "user", "input");
	return parseInputData(user, { fields: schema, action });
}

export function parseAdditionalUserInputFromProviderProfile(
	options: BetterAuthOptions,
	profile: Record<string, unknown> = {},
	action: "create" | "update",
) {
	const schema = getFields(options, "user", "input");
	const allowedProfileFields: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(profile)) {
		if (schema[key]?.input === false) {
			continue;
		}
		allowedProfileFields[key] = profile[key];
	}
	return parseInputData(allowedProfileFields, { fields: schema, action });
}

export function parseAdditionalUserInput(
	options: BetterAuthOptions,
	user?: Record<string, any> | undefined,
) {
	const schema = getFields(options, "user", "input");
	return parseInputData(user || {}, { fields: schema });
}

export function parseAccountInput(
	options: BetterAuthOptions,
	account: Partial<Account>,
) {
	const schema = getFields(options, "account", "input");
	return parseInputData(account, { fields: schema });
}

export function parseSessionInput(
	options: BetterAuthOptions,
	session: Partial<Session>,
	action?: "create" | "update",
) {
	const schema = getFields(options, "session", "input");
	return parseInputData(session, { fields: schema, action });
}

export function getSessionDefaultFields(options: BetterAuthOptions) {
	const fields = getFields(options, "session", "input");
	const defaults: Record<string, any> = {};
	for (const key in fields) {
		const field = fields[key];
		if (field?.defaultValue !== undefined) {
			defaults[key] = resolveDefaultValue(field);
		}
	}
	return defaults;
}

export function mergeSchema<S extends BetterAuthPluginDBSchema>(
	schema: S,
	newSchema?:
		| {
				[K in keyof S]?:
					| {
							modelName?: string | undefined;
							fields?:
								| {
										[P: string]: string;
								  }
								| undefined;
					  }
					| undefined;
		  }
		| undefined,
) {
	if (!newSchema) {
		return schema;
	}
	// Plugins pass a shared module-level schema, so overrides go on copies
	// to keep them local to this plugin instance.
	const merged = { ...schema };
	for (const table in newSchema) {
		const base = schema[table];
		const override = newSchema[table];
		if (!base || !override) {
			continue;
		}
		const fields = Object.fromEntries(
			Object.entries(base.fields).map(([key, field]) => {
				const fieldName = override.fields?.[key];
				return [key, fieldName ? { ...field, fieldName } : field];
			}),
		);
		merged[table] = {
			...base,
			...(override.modelName ? { modelName: override.modelName } : {}),
			fields,
		};
	}
	return merged;
}
