import type { DBFieldAttribute } from "@better-auth/core/db";
import type { ZodType } from "zod";
import * as z from "zod";

/**
 * Static lookup keeps `zod` tree-shakeable. `z[field.type]()` forces bundlers
 * to retain every `zod` export, including all locales.
 */
const scalarSchemas = {
	string: z.string,
	number: z.number,
	boolean: z.boolean,
	date: z.date,
};

export function toZodSchema<
	Fields extends Record<string, DBFieldAttribute | never>,
	IsClientSide extends boolean,
>({
	fields,
	isClientSide,
}: {
	fields: Fields;
	/**
	 * If true, then any fields that have `input: false` will be removed from the schema to prevent user input.
	 */
	isClientSide: IsClientSide;
}) {
	const zodFields = Object.keys(fields).reduce((acc, key) => {
		const field = fields[key];
		if (!field) {
			return acc;
		}
		if (isClientSide && field.input === false) {
			return acc;
		}

		let schema: ZodType;
		if (field.type === "json") {
			schema = z.json();
		} else if (field.type === "string[]" || field.type === "number[]") {
			schema = z.array(field.type === "string[]" ? z.string() : z.number());
		} else if (Array.isArray(field.type)) {
			schema = z.any();
		} else {
			schema = scalarSchemas[field.type]();
		}

		if (field?.required === false) {
			schema = schema.nullish();
		} else if (isClientSide && field?.defaultValue !== undefined) {
			schema = schema.optional();
		}
		if (!isClientSide && field?.returned === false) {
			return acc;
		}
		return {
			...acc,
			[key]: schema,
		};
	}, {});
	const schema = z.object(zodFields);
	return schema as ZodSchemaForSide<Fields, IsClientSide>;
}

type ZodSchemaForSide<
	Fields extends Record<string, DBFieldAttribute | never>,
	IsClientSide extends boolean,
> = IsClientSide extends true
	? z.ZodObject<SchemaShape<Fields, true>, z.core.$strip>
	: z.ZodObject<SchemaShape<Fields, false>, z.core.$strip>;

type SchemaShape<
	Fields extends Record<string, DBFieldAttribute | never>,
	IsClientSide extends boolean,
> = RemoveNeverProps<{
	[key in keyof Fields]: FieldAttributeToSchema<Fields[key], IsClientSide>;
}>;

export type FieldAttributeToSchema<
	Field extends DBFieldAttribute | Record<string, never>,
	// if it's client side, then field attributes of `input` that are false should be removed
	isClientSide extends boolean = false,
> = Field extends DBFieldAttribute
	? GetSchemaForSide<
			isClientSide,
			Field,
			GetRequired<Field, GetType<Field>, isClientSide>
		>
	: Record<string, never>;

type GetType<F extends DBFieldAttribute> = F extends {
	type: "string";
}
	? z.ZodString
	: F extends { type: "number" }
		? z.ZodNumber
		: F extends { type: "boolean" }
			? z.ZodBoolean
			: F extends { type: "date" }
				? z.ZodDate
				: z.ZodAny;

type GetRequired<
	F extends DBFieldAttribute,
	Schema extends z.core.SomeType,
	IsClientSide extends boolean = false,
> = F extends { required: false }
	? z.ZodOptional<z.ZodNullable<Schema>>
	: IsClientSide extends true
		? F extends { defaultValue: infer D }
			? undefined extends D
				? Schema
				: z.ZodOptional<Schema>
			: Schema
		: Schema;

type GetSchemaForSide<
	isClientSide extends boolean,
	Field extends DBFieldAttribute,
	Schema extends z.core.SomeType,
> = isClientSide extends true
	? Field extends { input: false }
		? never
		: Schema
	: Field extends { returned: false }
		? never
		: Schema;

type RemoveNeverProps<T> = {
	[K in keyof T as [T[K]] extends [never] ? never : K]: T[K];
};
