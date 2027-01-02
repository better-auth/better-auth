import type { BetterAuthPlugin } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { createAuthEndpoint } from "../../api";
import { getTestInstance } from "../../test-utils/test-instance";
import { admin } from "../admin";
import { anonymous } from "../anonymous";
import { emailOTP } from "../email-otp";
import { phoneNumber } from "../phone-number";
import { username } from "../username";
import type { OpenAPIDocument, OpenAPIOptions } from ".";
import { openAPI } from ".";
import type { OpenAPISchema, Path } from "./generator";

type PostRequestBody = NonNullable<NonNullable<Path["post"]>["requestBody"]>;

function getPostRequestBody(
	paths: Record<string, Path>,
	path: string,
): PostRequestBody {
	const requestBody = paths[path]?.post?.requestBody;
	if (!requestBody) {
		throw new Error(`Expected ${path} to define a POST request body`);
	}
	return requestBody;
}

function getSchemaProperty(schema: OpenAPISchema, propertyName: string) {
	const property = schema.properties?.[propertyName];
	if (!property) {
		throw new Error(`Expected schema to define ${propertyName}`);
	}
	return property;
}

function getComposedSchemaItem(
	schemas: OpenAPISchema[] | undefined,
	index: number,
) {
	const schema = schemas?.[index];
	if (!schema) {
		throw new Error(`Expected composed schema item at index ${index}`);
	}
	return schema;
}

function getPathParameter(path: Path | undefined, parameterName: string) {
	const parameter = path?.get?.parameters?.find(
		(parameter) => parameter.name === parameterName,
	);
	if (!parameter) {
		throw new Error(`Expected path to define ${parameterName} parameter`);
	}
	return parameter;
}

const nullableIntersectionPlugin = {
	id: "nullable-intersection-test",
	endpoints: {
		nullableIntersection: createAuthEndpoint(
			"/test/nullable-intersection",
			{
				method: "POST",
				body: z
					.object({
						email: z.string(),
					})
					.nullable()
					.and(
						z
							.object({
								otp: z.string(),
							})
							.nullable(),
					),
				metadata: {
					openapi: {
						operationId: "nullableIntersectionTest",
						description: "Test nullable object intersection request bodies",
						responses: {
							200: {
								description: "Success",
								content: {
									"application/json": {
										schema: {
											type: "object",
											properties: {
												success: {
													type: "boolean",
												},
											},
											required: ["success"],
										},
									},
								},
							},
						},
					},
				},
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

const defaultBodyPlugin = {
	id: "default-body-test",
	endpoints: {
		defaultBody: createAuthEndpoint(
			"/test/default-body",
			{
				method: "POST",
				body: z
					.object({
						rememberMe: z.boolean(),
					})
					.default({
						rememberMe: true,
					}),
				metadata: {
					openapi: {
						operationId: "defaultBodyTest",
						description: "Test default-wrapped request bodies",
						responses: {
							200: {
								description: "Success",
								content: {
									"application/json": {
										schema: {
											type: "object",
											properties: {
												success: {
													type: "boolean",
												},
											},
											required: ["success"],
										},
									},
								},
							},
						},
					},
				},
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

const unionIntersectionPlugin = {
	id: "union-intersection-test",
	endpoints: {
		chooseRole: createAuthEndpoint(
			"/test/choose-role",
			{
				method: "POST",
				body: z
					.object({
						organizationId: z.string().optional(),
					})
					.and(
						z.union([
							z.object({
								roleName: z.string(),
							}),
							z.object({
								roleId: z.string(),
							}),
						]),
					),
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

const recordIntersectionPlugin = {
	id: "record-intersection-test",
	endpoints: {
		updateFields: createAuthEndpoint(
			"/test/update-fields",
			{
				method: "POST",
				body: z
					.object({
						knownField: z.string(),
					})
					.and(
						z.record(
							z
								.string()
								.min(2)
								.describe("Custom field names must be at least two characters"),
							z.boolean(),
						),
					),
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

const queryConstraintsPlugin = {
	id: "query-constraints-test",
	endpoints: {
		constrainedQuery: createAuthEndpoint(
			"/test/query-constraints",
			{
				method: "GET",
				query: z.object({
					direct: z.string().min(3),
					optional: z.string().min(4).optional(),
					defaulted: z.string().min(5).default("abcde"),
					bounded: z.string().min(6).max(12),
				}),
			},
			async () => ({ success: true }),
		),
		optionalQuery: createAuthEndpoint(
			"/test/optional-query",
			{
				method: "GET",
				query: z.optional(
					z.object({
						referenceId: z.string().optional(),
					}),
				),
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

let defaultFactoryCallCount = 0;

const defaultFactoryBodyPlugin = {
	id: "default-factory-body-test",
	endpoints: {
		defaultFactoryBody: createAuthEndpoint(
			"/test/default-factory-body",
			{
				method: "POST",
				body: z
					.object({
						nonce: z.string(),
					})
					.default(() => {
						defaultFactoryCallCount++;
						return {
							nonce: `generated-${defaultFactoryCallCount}`,
						};
					}),
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

let wrapperDefaultFactoryCallCount = 0;

const wrapperSemanticsPlugin = {
	id: "wrapper-semantics-test",
	endpoints: {
		wrapperSemantics: createAuthEndpoint(
			"/test/wrapper-semantics",
			{
				method: "POST",
				body: z.object({
					optionalNullable: z.string().optional().nullable(),
					nullableDefault: z
						.string()
						.default(() => {
							wrapperDefaultFactoryCallCount++;
							return "generated-default";
						})
						.nullable(),
					prefaulted: z.string().prefault("prefaulted-value"),
					nonOptional: z.string().optional().nonoptional(),
					unionOptional: z.union([z.string(), z.undefined()]),
					unknownPayload: z.unknown(),
					anyPayload: z.any(),
					undefinedPayload: z.undefined(),
					voidPayload: z.void(),
					caughtPayload: z.string().catch("caught-value"),
					caughtOptional: z.string().optional().catch("caught-value"),
					preprocessedOptional: z.preprocess(
						(value) => value,
						z.string().optional(),
					),
					intersectionOptional: z.intersection(
						z.string().optional(),
						z.string().optional(),
					),
				}),
			},
			async () => ({ success: true }),
		),
	},
} satisfies BetterAuthPlugin;

describe("open-api", async () => {
	const { auth } = await getTestInstance({
		plugins: [openAPI()],
		user: {
			additionalFields: {
				role: {
					type: "string",
					required: true,
					defaultValue: "user",
				},
				preferences: {
					type: "string",
					required: false,
				},
			},
		},
	});
	const { auth: authWithEmailOTP } = await getTestInstance({
		plugins: [
			openAPI(),
			emailOTP({
				sendVerificationOTP: async () => {},
			}),
		],
	});
	const { auth: authWithPhoneNumber } = await getTestInstance({
		plugins: [
			phoneNumber({
				sendOTP: async () => {},
				signUpOnVerification: {
					getTempEmail: (phone) => `${phone}@phone.example.com`,
				},
			}),
			openAPI(),
		],
	});
	const { auth: authWithAdmin } = await getTestInstance({
		plugins: [openAPI(), admin()],
	});
	const { auth: authWithNullableIntersection } = await getTestInstance({
		plugins: [openAPI(), nullableIntersectionPlugin],
	});
	const { auth: authWithDefaultBody } = await getTestInstance({
		plugins: [openAPI(), defaultBodyPlugin],
	});
	const { auth: authWithUnionIntersection } = await getTestInstance({
		plugins: [openAPI(), unionIntersectionPlugin],
	});
	const { auth: authWithRecordIntersection } = await getTestInstance({
		plugins: [openAPI(), recordIntersectionPlugin],
	});
	const { auth: authWithQueryConstraints } = await getTestInstance({
		plugins: [openAPI(), queryConstraintsPlugin],
	});
	const { auth: authWithDefaultFactoryBody } = await getTestInstance({
		plugins: [openAPI(), defaultFactoryBodyPlugin],
	});
	const { auth: authWithWrapperSemantics } = await getTestInstance({
		plugins: [openAPI(), wrapperSemanticsPlugin],
	});
	const { auth: authWithAnonymous } = await getTestInstance({
		plugins: [openAPI(), anonymous()],
	});

	it("should generate OpenAPI schema", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		expect(schema).toBeDefined();
		expect(schema).toMatchSnapshot("openAPISchema");
	});

	it("should describe admin ban expiry inputs as date-time strings", async () => {
		const schema = await authWithAdmin.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;
		const requestBody = getPostRequestBody(paths, "/admin/ban-user");
		const requestSchema = requestBody.content["application/json"].schema;
		const banExpires = getSchemaProperty(requestSchema, "banExpires");

		expect(banExpires.anyOf).toHaveLength(2);
		for (const option of banExpires.anyOf ?? []) {
			expect(option).toMatchObject({
				type: "string",
				format: "date-time",
			});
		}
	});

	it("should mark model id fields as required and read-only", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const schemas = schema.components.schemas as Record<
			string,
			Record<string, any>
		>;
		expect(schemas["User"]!.properties.id).toEqual({
			readOnly: true,
			type: "string",
		});
		expect(schemas["User"]!.required).toContain("id");
		expect(schemas["User"]!.properties.emailVerified).toEqual({
			default: false,
			readOnly: true,
			type: "boolean",
		});
		expect(schemas["User"]!.required).toContain("emailVerified");
		expect(schemas["Session"]!.properties.id).toEqual({
			readOnly: true,
			type: "string",
		});
		expect(schemas["Session"]!.required).toContain("id");
	});

	it("should include additionalFields in the User schema", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const schemas = schema.components.schemas as Record<
			string,
			Record<string, any>
		>;

		expect(schemas["User"]!.properties.role).toEqual({
			type: "string",
			default: "user",
		});

		expect(schemas["User"]!.properties.preferences).toEqual({
			type: "string",
		});
		expect(schemas["User"]!.required).toContain("role");
		expect(schemas["User"]!.required).not.toContain("preferences");
	});

	it("should map array additionalFields to OpenAPI array schemas", async () => {
		const { auth } = await getTestInstance(
			{
				plugins: [openAPI()],
				user: {
					additionalFields: {
						tags: {
							type: "string[]",
							required: false,
						},
						scores: {
							type: "number[]",
							required: true,
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const schema = await auth.api.generateOpenAPISchema();
		const schemas = schema.components.schemas as Record<
			string,
			Record<string, any>
		>;

		expect(schemas["User"]!.properties.tags).toEqual({
			type: "array",
			items: { type: "string" },
		});
		expect(schemas["User"]!.properties.scores).toEqual({
			type: "array",
			items: { type: "number" },
		});
		expect(schemas["User"]!.required).not.toContain("tags");
		expect(schemas["User"]!.required).toContain("scores");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10430
	 */
	it("should allow every JSON value in additional field request bodies", async () => {
		const { auth } = await getTestInstance(
			{
				plugins: [openAPI()],
				user: {
					additionalFields: {
						metadata: {
							type: "json",
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const signUpSchema = getPostRequestBody(paths, "/sign-up/email").content[
			"application/json"
		].schema;
		expect(getSchemaProperty(signUpSchema, "metadata")).toEqual({});

		const updateUserSchema = getPostRequestBody(paths, "/update-user").content[
			"application/json"
		].schema;
		expect(getSchemaProperty(updateUserSchema, "metadata")).toEqual({});
	});

	it("should include additionalFields on sign-up and update-user request bodies", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const signUpBody = getPostRequestBody(paths, "/sign-up/email");
		const signUpSchema = signUpBody.content["application/json"].schema;
		expect(getSchemaProperty(signUpSchema, "role")).toEqual({
			type: "string",
			default: "user",
		});
		expect(getSchemaProperty(signUpSchema, "preferences")).toEqual({
			type: "string",
		});
		// role has a defaultValue, so clients are not required to send it
		expect(signUpSchema.required).not.toContain("role");
		expect(signUpSchema.required).not.toContain("preferences");

		const updateUserBody = getPostRequestBody(paths, "/update-user");
		const updateUserSchema = updateUserBody.content["application/json"].schema;
		expect(getSchemaProperty(updateUserSchema, "role")).toEqual({
			type: "string",
			default: "user",
		});
		expect(getSchemaProperty(updateUserSchema, "preferences")).toEqual({
			type: "string",
		});
		expect(updateUserSchema.required ?? []).not.toContain("role");
		expect(updateUserSchema.required ?? []).not.toContain("preferences");
	});

	it("should mark explicitly required additionalFields as required on sign-up", async () => {
		const { auth: authWithRequiredField } = await getTestInstance(
			{
				plugins: [openAPI()],
				user: {
					additionalFields: {
						nickname: {
							type: "string",
							required: true,
						},
						optionalNote: {
							type: "string",
						},
					},
				},
			},
			{
				disableTestUser: true,
			},
		);
		const schema = await authWithRequiredField.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;
		const signUpSchema = getPostRequestBody(paths, "/sign-up/email").content[
			"application/json"
		].schema;

		expect(getSchemaProperty(signUpSchema, "nickname")).toEqual({
			type: "string",
		});
		expect(getSchemaProperty(signUpSchema, "optionalNote")).toEqual({
			type: "string",
		});
		expect(signUpSchema.required).toContain("nickname");
		// omitted required matches parseUserInput (only truthy required is enforced)
		expect(signUpSchema.required).not.toContain("optionalNote");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10430
	 */
	it("should include username plugin fields on sign-up and update-user request bodies", async () => {
		const { auth: authWithUsername } = await getTestInstance({
			plugins: [openAPI(), username()],
		});
		const schema = await authWithUsername.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const signUpBody = getPostRequestBody(paths, "/sign-up/email");
		const signUpSchema = signUpBody.content["application/json"].schema;
		expect(getSchemaProperty(signUpSchema, "username")).toEqual({
			type: "string",
		});
		expect(getSchemaProperty(signUpSchema, "displayUsername")).toEqual({
			type: "string",
		});
		expect(signUpSchema.required).toEqual(
			expect.arrayContaining(["name", "email", "password"]),
		);
		expect(signUpSchema.required).not.toContain("username");
		expect(signUpSchema.required).not.toContain("displayUsername");

		const updateUserBody = getPostRequestBody(paths, "/update-user");
		const updateUserSchema = updateUserBody.content["application/json"].schema;
		expect(getSchemaProperty(updateUserSchema, "username")).toEqual({
			type: "string",
		});
		expect(getSchemaProperty(updateUserSchema, "displayUsername")).toEqual({
			type: "string",
		});
	});

	it("should omit runtime-generated defaults from model schemas", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const schemas = schema.components.schemas as Record<
			string,
			Record<string, any>
		>;

		expect(schemas["User"]!.properties.createdAt.default).toBeUndefined();
		expect(schemas["User"]!.properties.updatedAt.default).toBeUndefined();
		expect(schemas["Session"]!.properties.createdAt.default).toBeUndefined();
	});

	it("should properly handle nested objects in request body schema", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const signInSocialPath = paths["/sign-in/social"];
		expect(signInSocialPath).toBeDefined();

		const requestBody = signInSocialPath.post.requestBody;
		expect(requestBody).toBeDefined();

		const schema_properties =
			requestBody.content["application/json"].schema.properties;
		expect(schema_properties.idToken).toBeDefined();

		const idTokenType = schema_properties.idToken.type;
		expect(idTokenType).toBe("object");

		expect(schema_properties.idToken.properties).toBeDefined();
		expect(schema_properties.idToken.properties.token).toBeDefined();
		expect(schema_properties.idToken.properties.token.type).toBe("string");
		expect(schema_properties.idToken.properties.accessToken).toBeDefined();

		const accessTokenType =
			schema_properties.idToken.properties.accessToken.type;
		expect(accessTokenType).toBe("string");

		expect(schema_properties.idToken.properties.refreshToken).toBeDefined();
		const refreshTokenType =
			schema_properties.idToken.properties.refreshToken.type;
		expect(refreshTokenType).toBe("string");

		expect(schema_properties.idToken.required).toContain("token");
		expect(schema_properties.idToken.required).not.toContain("accessToken");
		expect(schema_properties.idToken.required).not.toContain("refreshToken");
	});

	it("should keep optional primitive types non-nullable", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const signInSocialPath = paths["/sign-in/social"];
		const schema_properties =
			signInSocialPath.post.requestBody.content["application/json"].schema
				.properties;

		const accessTokenType =
			schema_properties.idToken.properties.accessToken.type;
		const refreshTokenType =
			schema_properties.idToken.properties.refreshToken.type;

		expect(accessTokenType).toBe("string");

		expect(refreshTokenType).toBe("string");

		expect(schema_properties.idToken.properties.accessToken.nullable).toBe(
			undefined,
		);
		expect(schema_properties.idToken.properties.refreshToken.nullable).toBe(
			undefined,
		);
	});

	it("should use OpenAPI 3.1 nullable format for get-session response", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const getSessionSchema =
			paths["/get-session"].post.responses["200"].content["application/json"]
				.schema;

		expect(Array.isArray(getSessionSchema.type)).toBe(true);
		expect(getSessionSchema.type).toContain("object");
		expect(getSessionSchema.type).toContain("null");
		expect(getSessionSchema.nullable).toBe(undefined);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9669
	 */
	it("should emit unique operationIds across multi-method endpoints", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;
		const seen = new Set<string>();

		for (const pathItem of Object.values(paths)) {
			for (const method of ["get", "post", "put", "patch", "delete"]) {
				const id = pathItem[method]?.operationId;
				if (!id) continue;
				expect(seen.has(id)).toBe(false);
				seen.add(id);
			}
		}

		expect(paths["/get-session"].get.operationId).toBe("getSession");
		expect(paths["/get-session"].post.operationId).toBe("getSessionPost");
	});

	it("should infer path parameters for routes with dynamic segments", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		expect(paths["/callback/{id}"].get.parameters).toContainEqual({
			name: "id",
			in: "path",
			required: true,
			schema: {
				type: "string",
			},
		});
		expect(paths["/callback/{id}"].post.parameters).toContainEqual({
			name: "id",
			in: "path",
			required: true,
			schema: {
				type: "string",
			},
		});
	});

	it("should not share operation parameter or response objects across methods", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		expect(paths["/get-session"].get.parameters).not.toBe(
			paths["/get-session"].post.parameters,
		);
		expect(paths["/get-session"].get.responses["200"]).not.toBe(
			paths["/get-session"].post.responses["200"],
		);
		expect(paths["/callback/{id}"].get.parameters).not.toBe(
			paths["/callback/{id}"].post.parameters,
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9669
	 */
	it("should serialize the generated schema without circular response refs", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		expect(paths["/get-session"].get.responses["200"]).not.toBe(
			paths["/get-session"].post.responses["200"],
		);

		const response = await auth.handler(
			new Request("http://localhost:3000/api/auth/open-api/generate-schema"),
		);
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain("[Circular ref");
	});

	it("should keep optional object types non-nullable", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const signInSocialPath = paths["/sign-in/social"];
		const schema_properties =
			signInSocialPath.post.requestBody.content["application/json"].schema
				.properties;

		const parentRequired =
			signInSocialPath.post.requestBody.content["application/json"].schema
				.required;
		const isIdTokenOptional = !parentRequired?.includes("idToken");
		expect(isIdTokenOptional).toBe(true);

		const idTokenSchema = schema_properties.idToken;

		expect(idTokenSchema.type).toBe("object");
		expect(idTokenSchema.anyOf).toBeUndefined();

		expect(idTokenSchema.nullable).toBe(undefined);
	});

	it("should generate OpenAPI 3.1 compliant schemas from Zod types", async () => {
		const schema = await auth.api.generateOpenAPISchema();

		expect(schema.openapi).toMatch(/^3\.1\./);

		const paths = schema.paths as Record<string, any>;
		const signInSocialPath = paths["/sign-in/social"];

		const requestBodySchema =
			signInSocialPath.post.requestBody.content["application/json"].schema;

		const checkNoNullable = (obj: any, path = ""): void => {
			if (obj === null || obj === undefined) return;

			if (typeof obj === "object") {
				for (const key in obj) {
					if (key === "nullable") {
						throw new Error(
							`Found deprecated 'nullable' property at ${path}.${key}`,
						);
					}
					if (typeof obj[key] === "object") {
						checkNoNullable(obj[key], `${path}.${key}`);
					}
				}
			}
		};

		expect(() =>
			checkNoNullable(requestBodySchema, "signInSocialRequestBody"),
		).not.toThrow();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9260
	 */
	it("should not require token/user in /sign-in/social response and allow redirect to be true or false", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const responseSchema =
			paths["/sign-in/social"].post.responses["200"].content["application/json"]
				.schema;

		expect(responseSchema.required).toEqual(["redirect"]);
		expect(responseSchema.required).not.toContain("token");
		expect(responseSchema.required).not.toContain("user");

		expect(responseSchema.properties.redirect.enum).toBeUndefined();
		expect(responseSchema.properties.redirect.type).toBe("boolean");

		expect(responseSchema.properties.token).toBeDefined();
		expect(responseSchema.properties.user).toBeDefined();
		expect(responseSchema.properties.url).toBeDefined();
	});

	it("should correctly unwrap ZodDefault and infer inner type", async () => {
		const schema = await auth.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		// Helper to extract base type from type array
		const getBaseType = (type: any) => {
			if (Array.isArray(type)) {
				return type.filter((t) => t !== "null");
			}
			return [type];
		};

		// Helper to check if field has correct type without evaluating defaults.
		const validateDefaultField = (
			properties: any,
			fieldName: string,
			expectedType: string,
		) => {
			expect(properties[fieldName]).toBeDefined();
			const fieldSchema = properties[fieldName];

			// Check type is correctly inferred - not fallback to "string"
			const baseTypes = getBaseType(fieldSchema.type);
			expect(baseTypes).toContain(expectedType);
			expect(baseTypes).not.toContain("string");
			expect(fieldSchema.default).toBeUndefined();
		};

		// Test sign-in endpoint: z.boolean().default(true).optional()
		const signInPath = paths["/sign-in/email"];
		expect(signInPath).toBeDefined();
		expect(signInPath.post).toBeDefined();
		expect(signInPath.post.requestBody).toBeDefined();

		const signInProps =
			signInPath.post.requestBody.content["application/json"].schema.properties;
		validateDefaultField(signInProps, "rememberMe", "boolean");

		// Test sign-up endpoint: z.boolean().optional() - no default
		const signUpPath = paths["/sign-up/email"];
		expect(signUpPath).toBeDefined();
		expect(signUpPath.post).toBeDefined();
		expect(signUpPath.post.requestBody).toBeDefined();

		const signUpProps =
			signUpPath.post.requestBody.content["application/json"].schema.properties;
		// Should still be boolean, just without default
		expect(signUpProps.rememberMe).toBeDefined();
		const baseTypes = getBaseType(signUpProps.rememberMe.type);
		expect(baseTypes).toContain("boolean");
	});

	it("should include request bodies for all email OTP POST endpoints", async () => {
		const schema = await authWithEmailOTP.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;
		const emailOTPPostPaths = [
			"/email-otp/send-verification-otp",
			"/email-otp/check-verification-otp",
			"/email-otp/verify-email",
			"/sign-in/email-otp",
			"/email-otp/request-password-reset",
			"/forget-password/email-otp",
			"/email-otp/reset-password",
			"/email-otp/request-email-change",
			"/email-otp/change-email",
		];

		for (const path of emailOTPPostPaths) {
			expect(paths[path]?.post?.requestBody).toBeDefined();
		}
	});

	it("should merge object and record intersections for email OTP sign-in request bodies", async () => {
		const schema = await authWithEmailOTP.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const signInEmailOTPRequestBody =
			paths["/sign-in/email-otp"].post.requestBody;
		expect(signInEmailOTPRequestBody.required).toBe(true);

		const signInEmailOTPSchema =
			signInEmailOTPRequestBody.content["application/json"].schema;
		expect(signInEmailOTPSchema.type).toBe("object");
		expect(signInEmailOTPSchema.required).toEqual(["email", "otp"]);
		expect(signInEmailOTPSchema.properties.email.type).toBe("string");
		expect(signInEmailOTPSchema.properties.otp.type).toBe("string");
		expect(signInEmailOTPSchema.properties.name.type).toBe("string");
		expect(signInEmailOTPSchema.properties.image.type).toBe("string");
		expect(signInEmailOTPSchema.additionalProperties).toEqual({});
	});

	it.for([
		"/sign-in/phone-number",
		"/phone-number/send-otp",
		"/phone-number/request-password-reset",
		"/phone-number/reset-password",
	])("emits a request body for %s", async (path) => {
		const schema = await authWithPhoneNumber.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		expect(paths[path]?.post?.requestBody).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8122
	 */
	it("emits the phone-number verification request body", async () => {
		const schema = await authWithPhoneNumber.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;
		const requestBody = getPostRequestBody(paths, "/phone-number/verify");
		const requestBodySchema = requestBody.content["application/json"].schema;

		expect(requestBody).toMatchObject({
			required: true,
			content: {
				"application/json": {
					schema: {
						type: "object",
						properties: {
							phoneNumber: { type: "string" },
							code: { type: "string" },
							disableSession: { type: "boolean" },
							updatePhoneNumber: { type: "boolean" },
						},
						required: ["phoneNumber", "code"],
					},
				},
			},
		});
		expect(requestBodySchema.additionalProperties).toEqual({});
	});

	it("should keep plain email OTP request bodies as object schemas", async () => {
		const schema = await authWithEmailOTP.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const resetPasswordRequestBody =
			paths["/email-otp/reset-password"].post.requestBody;
		expect(resetPasswordRequestBody.required).toBe(true);

		const resetPasswordSchema =
			resetPasswordRequestBody.content["application/json"].schema;
		expect(resetPasswordSchema.type).toBe("object");
		expect(resetPasswordSchema.required).toEqual(["email", "otp", "password"]);
		expect(resetPasswordSchema.additionalProperties).toBeUndefined();
	});

	it("should preserve nullable object intersections when merging schemas", async () => {
		const schema =
			await authWithNullableIntersection.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const requestBody = paths["/test/nullable-intersection"].post.requestBody;
		expect(requestBody.required).toBe(true);

		const requestBodySchema = requestBody.content["application/json"].schema;
		expect(requestBodySchema.type).toEqual(["object", "null"]);
		expect(requestBodySchema.properties.email.type).toBe("string");
		expect(requestBodySchema.properties.otp.type).toBe("string");
		expect(requestBodySchema.required).toEqual(["email", "otp"]);
	});

	it("should mark default-wrapped request bodies as optional", async () => {
		const schema = await authWithDefaultBody.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, any>;

		const requestBody = paths["/test/default-body"].post.requestBody;
		expect(requestBody.required).toBe(false);

		const requestBodySchema = requestBody.content["application/json"].schema;
		expect(requestBodySchema.type).toBe("object");
		expect(requestBodySchema.properties.rememberMe.type).toBe("boolean");
		expect(requestBodySchema.default).toBeUndefined();
	});

	it("should represent object intersections with union branches", async () => {
		const schema = await authWithUnionIntersection.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const requestBody = getPostRequestBody(paths, "/test/choose-role");
		expect(requestBody.required).toBe(true);

		const requestBodySchema = requestBody.content["application/json"].schema;
		expect(requestBodySchema.allOf).toHaveLength(2);
		expect(getComposedSchemaItem(requestBodySchema.allOf, 0)).toEqual({
			type: "object",
			properties: {
				organizationId: {
					type: "string",
				},
			},
		});
		expect(getComposedSchemaItem(requestBodySchema.allOf, 1)).toEqual({
			anyOf: [
				{
					type: "object",
					properties: {
						roleName: {
							type: "string",
						},
					},
					required: ["roleName"],
				},
				{
					type: "object",
					properties: {
						roleId: {
							type: "string",
						},
					},
					required: ["roleId"],
				},
			],
		});
	});

	it("should preserve record key schemas when merging object intersections", async () => {
		const schema = await authWithRecordIntersection.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const requestBody = getPostRequestBody(paths, "/test/update-fields");
		const requestBodySchema = requestBody.content["application/json"].schema;

		expect(requestBodySchema.type).toBe("object");
		expect(requestBodySchema.required).toEqual(["knownField"]);
		expect(getSchemaProperty(requestBodySchema, "knownField").type).toBe(
			"string",
		);
		expect(requestBodySchema.additionalProperties).toEqual({
			type: "boolean",
		});
		expect(requestBodySchema.propertyNames).toEqual({
			description: "Custom field names must be at least two characters",
			minLength: 2,
			type: "string",
		});
	});

	it("should preserve string length constraints for wrapped query parameters", async () => {
		const schema = await authWithQueryConstraints.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;
		const path = paths["/test/query-constraints"];
		expect(path).toBeDefined();

		expect(getPathParameter(path, "direct").schema).toMatchObject({
			minLength: 3,
			type: "string",
		});
		expect(getPathParameter(path, "optional").schema).toMatchObject({
			minLength: 4,
			type: "string",
		});
		expect(getPathParameter(path, "defaulted").schema).toMatchObject({
			minLength: 5,
			type: "string",
		});
		expect(getPathParameter(path, "bounded").schema).toMatchObject({
			maxLength: 12,
			minLength: 6,
			type: "string",
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10750
	 */
	it("should document parameters of an optional query object", async () => {
		const schema = await authWithQueryConstraints.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		expect(paths["/test/optional-query"]?.get?.parameters).toContainEqual(
			expect.objectContaining({
				name: "referenceId",
				in: "query",
			}),
		);
	});

	it("should not evaluate request body default factories", async () => {
		defaultFactoryCallCount = 0;
		const schema = await authWithDefaultFactoryBody.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const requestBody = getPostRequestBody(paths, "/test/default-factory-body");
		expect(requestBody.required).toBe(false);
		expect(defaultFactoryCallCount).toBe(0);

		const requestBodySchema = requestBody.content["application/json"].schema;
		expect(requestBodySchema.default).toBeUndefined();
		expect(getSchemaProperty(requestBodySchema, "nonce").type).toBe("string");
	});

	it("should compute required fields through Zod wrapper schemas", async () => {
		wrapperDefaultFactoryCallCount = 0;
		const schema = await authWithWrapperSemantics.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;

		const requestBody = getPostRequestBody(paths, "/test/wrapper-semantics");
		expect(requestBody.required).toBe(true);

		const requestBodySchema = requestBody.content["application/json"].schema;
		expect(new Set(requestBodySchema.required)).toEqual(
			new Set([
				"nonOptional",
				"unionOptional",
				"unknownPayload",
				"anyPayload",
				"undefinedPayload",
				"voidPayload",
				"caughtPayload",
				"intersectionOptional",
			]),
		);
		expect(wrapperDefaultFactoryCallCount).toBe(0);

		expect(
			getSchemaProperty(requestBodySchema, "optionalNullable").type,
		).toEqual(["string", "null"]);
		expect(
			getSchemaProperty(requestBodySchema, "nullableDefault").type,
		).toEqual(["string", "null"]);
		expect(
			getSchemaProperty(requestBodySchema, "nullableDefault").default,
		).toBeUndefined();
		expect(getSchemaProperty(requestBodySchema, "prefaulted").type).toBe(
			"string",
		);
		expect(
			getSchemaProperty(requestBodySchema, "prefaulted").default,
		).toBeUndefined();
		expect(getSchemaProperty(requestBodySchema, "nonOptional").type).toBe(
			"string",
		);
		expect(getSchemaProperty(requestBodySchema, "unionOptional").type).toBe(
			"string",
		);
		expect(getSchemaProperty(requestBodySchema, "unknownPayload")).toEqual({});
		expect(getSchemaProperty(requestBodySchema, "anyPayload")).toEqual({});
		expect(getSchemaProperty(requestBodySchema, "undefinedPayload")).toEqual(
			{},
		);
		expect(getSchemaProperty(requestBodySchema, "voidPayload")).toEqual({});
		expect(getSchemaProperty(requestBodySchema, "caughtPayload").type).toBe(
			"string",
		);
		expect(getSchemaProperty(requestBodySchema, "caughtOptional").type).toBe(
			"string",
		);
		expect(
			getSchemaProperty(requestBodySchema, "preprocessedOptional").type,
		).toBe("string");
		expect(
			getSchemaProperty(requestBodySchema, "intersectionOptional").allOf,
		).toBeDefined();
		expect(requestBodySchema.required).not.toContain("caughtOptional");
		expect(requestBodySchema.required).not.toContain("preprocessedOptional");
	});

	it("should only use media type object fields in request and response content", async () => {
		const schema = await authWithAnonymous.api.generateOpenAPISchema();
		const paths = schema.paths as Record<string, Path>;
		const methods = ["get", "post", "put", "patch", "delete"] as const;
		const mediaTypeFields = new Set([
			"schema",
			"example",
			"examples",
			"encoding",
		]);
		const unexpected: string[] = [];
		for (const [path, item] of Object.entries(paths)) {
			for (const method of methods) {
				const operation = item[method];
				if (!operation) continue;
				const contents: [string, Record<string, object | undefined>?][] = [
					["requestBody", operation.requestBody?.content],
					...Object.entries(operation.responses ?? {}).map(
						([status, response]): [
							string,
							Record<string, object | undefined>?,
						] => [status, response.content],
					),
				];
				for (const [where, content] of contents) {
					for (const [mediaType, media] of Object.entries(content ?? {})) {
						for (const field of Object.keys(media ?? {})) {
							if (!mediaTypeFields.has(field) && !field.startsWith("x-")) {
								unexpected.push(
									`${method} ${path} ${where} ${mediaType} ${field}`,
								);
							}
						}
					}
				}
			}
		}
		expect(unexpected).toEqual([]);
		expect(
			paths["/delete-anonymous-user"]?.post?.responses?.["400"]?.content?.[
				"application/json"
			]?.schema?.required,
		).toEqual(["message"]);
	});
});

describe("open-api options", async () => {
	const baseURL = "http://localhost:3000";
	const document = {
		openapi: "3.1.0",
		info: { title: "Store API", version: "2.0.0" },
		security: [{ bearerAuth: [] }],
		tags: [{ name: "Orders", description: "Manage orders" }],
		paths: {
			"/api/orders/{id}": {
				get: {
					operationId: "getOrder",
					tags: ["Orders"],
					parameters: [
						{
							name: "id",
							in: "path",
							required: true,
							schema: { type: "string" },
						},
					],
					responses: {
						"200": {
							description: "The order",
							content: {
								"application/json": {
									schema: { $ref: "#/components/schemas/Order" },
								},
							},
						},
					},
				},
			},
			"/api/health": {
				get: {
					security: [],
					responses: { "200": { description: "OK" } },
				},
			},
		},
		components: {
			schemas: {
				User: { type: "object", properties: { nickname: { type: "string" } } },
				Order: {
					type: "object",
					properties: { customer: { $ref: "#/components/schemas/User" } },
				},
			},
			securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
		},
	};

	async function getSchema(options: OpenAPIOptions) {
		const { auth } = await getTestInstance({ plugins: [openAPI(options)] });
		const schema = await auth.api.generateOpenAPISchema();
		return {
			...schema,
			paths: schema.paths as Record<string, Record<string, unknown>>,
			schemas: schema.components.schemas as Record<string, unknown>,
		};
	}

	async function getReference(options: OpenAPIOptions) {
		const { auth } = await getTestInstance({ plugins: [openAPI(options)] });
		const response = await auth.handler(
			new Request(`${baseURL}/api/auth/reference`),
		);
		return response.text();
	}

	it.each([
		{ options: {}, schema: 200, reference: 200 },
		{ options: { enabled: true }, schema: 200, reference: 200 },
		{ options: { enabled: false }, schema: 404, reference: 404 },
		{ options: { disableDefaultReference: true }, schema: 200, reference: 404 },
	])(
		"should serve the endpoints according to $options",
		async ({ options, schema, reference }) => {
			const { auth } = await getTestInstance({ plugins: [openAPI(options)] });
			const get = (path: string) =>
				auth.handler(new Request(`${baseURL}/api/auth${path}`));
			expect((await get("/open-api/generate-schema")).status).toBe(schema);
			expect((await get("/reference")).status).toBe(reference);
		},
	);

	it("should generate the schema for server calls when disabled", async () => {
		const { auth } = await getTestInstance({
			plugins: [openAPI({ enabled: false })],
		});
		const schema = await auth.api.generateOpenAPISchema();
		expect(schema.paths).toHaveProperty(["/sign-in/email"]);

		const reference = await auth.api.openAPIReference();
		expect(await reference.text()).toContain("/sign-in/email");
	});

	it("should not generate the schema for calls with request data when disabled", async () => {
		const { auth } = await getTestInstance({
			plugins: [openAPI({ enabled: false })],
		});
		const headers = new Headers();
		const request = new Request(`${baseURL}/docs`);
		for (const input of [{ headers }, { request }]) {
			const options = { ...input, asResponse: true } as const;
			const schema = await auth.api.generateOpenAPISchema(options);
			expect(schema.status).toBe(404);
			const reference = await auth.api.openAPIReference(options);
			expect(reference.status).toBe(404);
		}
	});

	it("should not serve a disabled reference page to server calls", async () => {
		const { auth } = await getTestInstance({
			plugins: [openAPI({ disableDefaultReference: true })],
		});
		await expect(auth.api.openAPIReference()).rejects.toMatchObject({
			status: "NOT_FOUND",
		});
	});

	it("should use the default branding without metadata", async () => {
		const html = await getReference({});
		expect(html).toContain('"title":"Better Auth API"');
		expect(html).toContain('"favicon":"data:image/svg+xml;utf8,');
	});

	it("should replace the default branding with metadata", async () => {
		const options = {
			metadata: {
				title: "Acme",
				description: "Acme API reference",
				version: "3.0.0",
				favicon: "/acme.svg",
				defaultTag: { name: "Authentication", description: "Sign in to Acme" },
			},
		};
		const schema = await getSchema(options);
		expect(schema.info).toEqual({
			title: "Acme",
			description: "Acme API reference",
			version: "3.0.0",
		});
		expect(schema.tags).toEqual([
			{ name: "Authentication", description: "Sign in to Acme" },
		]);
		expect(schema.paths["/sign-in/email"]?.post).toMatchObject({
			tags: ["Authentication"],
		});

		const html = await getReference(options);
		expect(html).toContain("<title>Acme</title>");
		expect(html).toContain('"favicon":"/acme.svg"');
		expect(html).toContain(
			'"metaData":{"title":"Acme","description":"Acme API reference"}',
		);
		expect(html).not.toContain("Better Auth");
	});

	it("should escape metadata in the reference page", async () => {
		const html = await getReference({
			metadata: { title: "</script><script>alert(1)</script>" },
		});
		expect(html).toContain("\\u003c/script>");
		expect(html).not.toContain("<script>alert(1)");
	});

	it("should include the endpoints of a document", async () => {
		const { paths, tags } = await getSchema({ documents: document });
		expect(paths["/api/auth/sign-in/email"]).toBeDefined();
		expect(paths["/api/orders/{id}"]).toMatchObject({
			servers: [{ url: baseURL }],
			get: {
				operationId: "getOrder",
				tags: ["Orders"],
				parameters: document.paths["/api/orders/{id}"].get.parameters,
			},
		});
		expect(paths["/api/health"]?.get).toMatchObject({
			tags: ["Store API"],
			security: [],
		});
		expect(tags).toContainEqual(document.tags[0]);
	});

	it("should rename components that conflict with the generated ones", async () => {
		const { paths, schemas, components } = await getSchema({
			documents: document,
		});
		expect(schemas.User).toHaveProperty("properties.email");
		expect(schemas.User2).toEqual(document.components.schemas.User);
		expect(schemas.Order).toHaveProperty(
			"properties.customer.$ref",
			"#/components/schemas/User2",
		);
		expect(components.securitySchemes).toHaveProperty("bearerAuth2");
		expect(paths["/api/orders/{id}"]?.get).toMatchObject({
			security: [{ bearerAuth2: [] }],
		});
	});

	it("should accept multiple documents and functions", async () => {
		const { paths } = await getSchema({
			documents: [
				document,
				async () => ({
					openapi: "3.1.0",
					info: { title: "Billing API", version: "1.0.0" },
					servers: [{ url: "https://billing.example.com" }],
					paths: { "/invoices": { get: { operationId: "getOrder" } } },
				}),
			],
		});
		expect(paths["/api/health"]).toBeDefined();
		expect(paths["/invoices"]).toMatchObject({
			servers: [{ url: "https://billing.example.com" }],
			get: { operationId: "getOrderGet" },
		});
	});

	it("should keep the Better Auth endpoint when a document defines the same URL", async () => {
		const { paths } = await getSchema({
			documents: {
				...document,
				paths: {
					"/api/auth/sign-in/email": { post: { operationId: "custom" } },
				},
			},
		});
		expect(paths["/api/auth/sign-in/email"]?.post).toMatchObject({
			operationId: "signInEmail",
		});
	});

	it("should include a document path that only matches a Better Auth path without its base path", async () => {
		const { paths, servers } = await getSchema({
			documents: {
				...document,
				paths: { "/ok": { get: { operationId: "health" } } },
			},
		});
		expect(servers).toEqual([{ url: baseURL }]);
		expect(paths["/ok"]).toMatchObject({
			servers: [{ url: baseURL }],
			get: { operationId: "health", tags: ["Store API"] },
		});
		expect(paths["/api/auth/ok"]?.get).toMatchObject({ tags: ["Default"] });
		expect(paths["/api/auth/ok"]).not.toHaveProperty("servers");
	});

	it("should use the configured base path for Better Auth paths", async () => {
		const { auth } = await getTestInstance({
			basePath: "/custom/auth",
			plugins: [openAPI({ documents: document })],
		});
		const schema = await auth.api.generateOpenAPISchema();
		expect(schema.servers).toEqual([{ url: baseURL }]);
		expect(schema.paths).toHaveProperty(["/custom/auth/sign-in/email"]);
		expect(schema.paths).not.toHaveProperty(["/sign-in/email"]);
	});

	it("should keep Better Auth paths relative to the base URL without documents", async () => {
		const { paths, servers } = await getSchema({});
		expect(servers).toEqual([{ url: `${baseURL}/api/auth` }]);
		expect(paths["/sign-in/email"]).toBeDefined();
		expect(paths["/api/auth/sign-in/email"]).toBeUndefined();
	});

	it("should give every renamed component its own name", async () => {
		const createDocument = (names: string[]) => ({
			openapi: "3.1.0",
			info: { title: "Store API" },
			components: {
				schemas: Object.fromEntries(
					names.map((name) => [name, { type: "object", title: name }]),
				),
			},
		});
		const existing = Array.from({ length: 20 }, (_, i) => `User${i + 2}`);
		const { schemas } = await getSchema({
			documents: [createDocument(existing), createDocument(["User", "User2"])],
		});
		expect(schemas.User22).toHaveProperty("title", "User");
		expect(schemas.User23).toHaveProperty("title", "User2");
	});

	it("should only rewrite references when renaming components", async () => {
		const ref = "#/components/schemas/User";
		const { schemas, paths, components } = await getSchema({
			documents: {
				...document,
				paths: {
					"/api/users": {
						get: {
							description: ref,
							responses: {
								default: {
									description: "OK",
									content: {
										"application/json": {
											schema: { $ref: ref },
											examples: { user: { value: { $ref: ref } } },
										},
									},
								},
							},
						},
					},
				},
				components: {
					schemas: {
						User: { type: "object" },
						Link: {
							type: "object",
							properties: {
								default: { $ref: ref },
								target: { type: "string", enum: [ref], default: ref },
								dynamic: { $dynamicRef: ref },
							},
							example: { $ref: ref },
						},
					},
					links: {
						User: { operationRef: `${ref}/get` },
					},
				},
			},
		});
		expect(schemas.Link).toEqual({
			type: "object",
			properties: {
				default: { $ref: `${ref}2` },
				target: { type: "string", enum: [ref], default: ref },
				dynamic: { $dynamicRef: `${ref}2` },
			},
			example: { $ref: ref },
		});
		expect(components).toHaveProperty("links.User.operationRef", `${ref}2/get`);
		expect(paths["/api/users"]?.get).toMatchObject({
			description: ref,
			responses: {
				default: {
					content: {
						"application/json": {
							schema: { $ref: `${ref}2` },
							examples: { user: { value: { $ref: ref } } },
						},
					},
				},
			},
		});
	});

	it("should rename schemas in discriminator mappings", async () => {
		const { schemas } = await getSchema({
			documents: {
				...document,
				components: {
					schemas: {
						User: { type: "object" },
						Customer: {
							oneOf: [{ $ref: "#/components/schemas/User" }],
							discriminator: {
								propertyName: "type",
								mapping: {
									name: "User",
									ref: "#/components/schemas/User",
									other: "Guest",
								},
							},
						},
					},
				},
			},
		});
		expect(schemas.Customer).toHaveProperty("discriminator.mapping", {
			name: "User2",
			ref: "#/components/schemas/User2",
			other: "Guest",
		});
	});

	it("should apply document defaults to referenced path items", async () => {
		const { paths } = await getSchema({
			documents: {
				...document,
				paths: {
					"/api/shared": { $ref: "#/components/pathItems/Shared" },
				},
				components: {
					...document.components,
					pathItems: {
						Shared: {
							get: { responses: {} },
							post: { security: [{ bearerAuth: ["write"] }], responses: {} },
						},
					},
				},
			},
		});
		expect(paths["/api/shared"]).toMatchObject({
			servers: [{ url: baseURL }],
			get: { tags: ["Store API"], security: [{ bearerAuth2: [] }] },
			post: { security: [{ bearerAuth2: ["write"] }] },
		});
		expect(paths["/api/shared"]).not.toHaveProperty("$ref");
	});

	it("should include the webhooks of a document", async () => {
		const schema = await getSchema({
			documents: {
				...document,
				webhooks: {
					constructor: { post: {} },
					orderCreated: {
						post: {
							requestBody: {
								content: {
									"application/json": {
										schema: { $ref: "#/components/schemas/User" },
									},
								},
							},
						},
					},
				},
			},
		});
		expect(schema).toHaveProperty("webhooks.orderCreated.post", {
			tags: ["Store API"],
			operationId: undefined,
			security: [{ bearerAuth2: [] }],
			requestBody: {
				content: {
					"application/json": {
						schema: { $ref: "#/components/schemas/User2" },
					},
				},
			},
		});
		expect(Object.keys(schema.webhooks ?? {})).toEqual([
			"constructor",
			"orderCreated",
		]);
		expect(await getSchema({})).not.toHaveProperty("webhooks");
	});

	it("should update links to renamed operations", async () => {
		const literals = {
			parameters: { operationId: "getOrder" },
			requestBody: { operationId: "getOrder", $ref: "getOrder" },
		};
		const link = { operationId: "getOrder", ...literals };
		const { paths, components } = await getSchema({
			documents: [
				document,
				{
					openapi: "3.1.0",
					info: { title: "Legacy API" },
					paths: {
						"/legacy/orders": {
							get: {
								operationId: "getOrder",
								responses: {
									"200": { description: "OK", links: { self: link } },
								},
							},
						},
					},
					components: { links: { Order: link } },
				},
			],
		});
		expect(paths["/legacy/orders"]?.get).toMatchObject({
			operationId: "getOrderGet",
			responses: {
				"200": {
					links: { self: { operationId: "getOrderGet", ...literals } },
				},
			},
		});
		expect(components).toHaveProperty("links.Order", {
			operationId: "getOrderGet",
			...literals,
		});
	});

	it("should keep operationIds unique when a path item is reused", async () => {
		const { paths, components } = await getSchema({
			documents: {
				openapi: "3.1.0",
				info: { title: "Store API" },
				paths: {
					"/a": { $ref: "#/components/pathItems/Shared" },
					"/b": { $ref: "#/components/pathItems/Shared" },
				},
				components: {
					pathItems: {
						Shared: { get: { operationId: "getShared", responses: {} } },
					},
				},
			},
		});
		expect(paths["/a"]).toHaveProperty("get.operationId", "getShared");
		expect(paths["/b"]).toHaveProperty("get.operationId", "getSharedGet");
		expect(components.pathItems?.Shared).toHaveProperty(
			"get.operationId",
			"getSharedGet2",
		);
	});

	it("should apply document security to callback operations", async () => {
		const callback = {
			"{$request.body#/url}": {
				post: { operationId: "getOrder", responses: {} },
				put: { security: [], responses: {} },
			},
		};
		const { paths, components } = await getSchema({
			documents: [
				document,
				{
					openapi: "3.1.0",
					info: { title: "Events API" },
					security: [{ bearerAuth: [] }],
					paths: {
						"/events": { post: { callbacks: { onEvent: callback } } },
					},
					components: {
						callbacks: { Event: callback },
						securitySchemes: document.components.securitySchemes,
					},
				},
			],
		});
		const expected = {
			"{$request.body#/url}": {
				post: {
					operationId: "getOrderPost",
					security: [{ bearerAuth3: [] }],
				},
				put: { security: [] },
			},
		};
		expect(paths["/events"]?.post).toMatchObject({
			callbacks: { onEvent: expected },
		});
		expect(components).toMatchObject({
			callbacks: {
				Event: {
					"{$request.body#/url}": {
						post: {
							operationId: "getOrderPost2",
							security: [{ bearerAuth3: [] }],
						},
						put: { security: [] },
					},
				},
			},
		});
	});

	describe("malformed documents", () => {
		const info = { title: "Broken API" };
		const healthy = { get: { operationId: "getHealthy", responses: {} } };

		it.each([
			["document", null],
			["info", { paths: { "/healthy": healthy, "/other": {} } }],
			["paths", { info, paths: null }],
			["webhooks", { info, webhooks: null }],
			["components", { info, components: null }],
			["component group", { info, components: { schemas: null } }],
			["servers", { info, paths: { "/healthy": healthy }, servers: {} }],
			["security", { info, security: {} }],
			["security requirement", { info, security: [null] }],
			["tags", { info, tags: {} }],
			["tag", { info, tags: [null] }],
		])("should tolerate a malformed %s", async (_, malformed) => {
			const { paths } = await getSchema({
				documents: [malformed as unknown as OpenAPIDocument, document],
			});
			// The documents after the malformed one are still merged.
			expect(paths["/api/health"]).toBeDefined();
		});

		it.each([
			["path item", null],
			["operation", { get: null, post: "invalid" }],
			["callbacks", { get: { callbacks: null } }],
			["callback", { get: { callbacks: { onEvent: null } } }],
			["callback path item", { get: { callbacks: { onEvent: { a: null } } } }],
			["operation security", { get: { security: [null] } }],
			["links", { get: { responses: { "200": { links: null } } } }],
			["link", { get: { responses: { "200": { links: { self: null } } } } }],
		])("should tolerate a malformed %s", async (_, pathItem) => {
			const { paths } = await getSchema({
				documents: {
					openapi: "3.1.0",
					info,
					paths: { "/broken": pathItem, "/healthy": healthy },
				},
			});
			expect(paths["/healthy"]).toHaveProperty("get.operationId", "getHealthy");
		});

		it.each([
			null,
			"type",
			{ propertyName: "type", mapping: null },
			{ propertyName: "type", mapping: "User" },
			{ propertyName: "type", mapping: { user: null, count: 1 } },
		])("should keep a malformed discriminator: %j", async (discriminator) => {
			const { schemas } = await getSchema({
				documents: {
					openapi: "3.1.0",
					info,
					components: { schemas: { Broken: { discriminator } } },
				},
			});
			expect(schemas.Broken).toEqual({ discriminator });
		});

		it("should tolerate malformed reusable components", async () => {
			const { paths, schemas } = await getSchema({
				documents: {
					openapi: "3.1.0",
					info,
					paths: { "/broken": { $ref: "#/components/pathItems/Broken" } },
					components: {
						schemas: { Broken: null, Healthy: { type: "object" } },
						pathItems: { Broken: null },
						callbacks: { Broken: null },
						links: { Broken: null },
					},
				},
			});
			expect(paths["/broken"]).toBeDefined();
			expect(schemas.Healthy).toEqual({ type: "object" });
		});
	});

	it("should not modify the provided document", async () => {
		const original = structuredClone(document);
		await getSchema({ documents: document });
		expect(document).toEqual(original);
	});
});
