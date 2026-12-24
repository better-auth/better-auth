import type { BetterAuthOptions } from "@better-auth/core";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateDrizzleSchema } from "./generate-drizzle-schema";

const TYPE_CHECK_TIMEOUT_MS = 60_000;

/**
 * Run compiler-backed tests with their dedicated synchronous-work timeout.
 * Whichever one runs first parses every lib and `drizzle-orm` declaration
 * file, which can take more than 20 seconds on a loaded CI runner.
 */
function test(name: string, callback: () => Promise<void>): void {
	it(name, callback, TYPE_CHECK_TIMEOUT_MS);
}

const generate = (options: BetterAuthOptions) =>
	generateDrizzleSchema({
		options,
		provider: "pg",
		adapterConfig: { provider: "pg" },
	});

const generateFor = (
	provider: "sqlite" | "mysql" | "pg",
	options: BetterAuthOptions,
) =>
	generateDrizzleSchema({
		options,
		provider,
		adapterConfig: { provider },
	});

const compilerOptions: ts.CompilerOptions = {
	noEmit: true,
	noImplicitAny: false,
	skipLibCheck: true,
};
const compilerHost = ts.createCompilerHost(compilerOptions);
/**
 * Parsed and bound lib and `drizzle-orm` declaration files, reused by every
 * program. Sharing them is safe because all programs use `compilerOptions`.
 */
const sharedSourceFiles = new Map<string, ts.SourceFile>();

/**
 * Type-checks the generated schema and returns its diagnostics, ignoring
 * module-resolution errors for `drizzle-orm` (not resolvable in this sandbox).
 * Without that module, TypeScript cannot infer the callback parameter types
 * supplied by Drizzle, so implicit-any diagnostics are disabled explicitly.
 *
 * @see https://github.com/dotansimha/graphql-code-generator/blob/2784ada257836190ded7ca8be290970e3c30fd69/packages/utils/graphql-codegen-testing/src/typescript.ts
 */
function typeErrors(code: string): string[] {
	const fileName = "schema.ts";
	const program = ts.createProgram([fileName], compilerOptions, {
		...compilerHost,
		getSourceFile: (name, languageVersion, onError, shouldCreate) => {
			if (name === fileName) {
				return ts.createSourceFile(name, code, ts.ScriptTarget.ESNext);
			}
			let sourceFile = sharedSourceFiles.get(name);
			if (!sourceFile) {
				sourceFile = compilerHost.getSourceFile(
					name,
					languageVersion,
					onError,
					shouldCreate,
				);
				if (sourceFile) sharedSourceFiles.set(name, sourceFile);
			}
			return sourceFile;
		},
	});
	return ts
		.getPreEmitDiagnostics(program)
		.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
		.filter(
			(message) =>
				!message.includes("Cannot find module") &&
				// `drizzle-orm` may resolve to v0 or v1 depending on what the
				// sandbox has installed. The generator targets Relations v2
				// exports (e.g. `defineRelationsPart`) that don't exist on v0,
				// so suppress those version-dependent member errors. Real
				// structural issues in the generated code (duplicate
				// identifiers, syntax errors, etc.) are still reported.
				!/^Module '"drizzle-orm(\/[\w-]+)?"' has no exported member/.test(
					message,
				),
		);
}

describe("relations-v2 schema generator", () => {
	/**
	 * @see https://orm.drizzle.team/docs/v0-v1-changes#new-casing-api
	 */
	describe("casing helpers", () => {
		for (const provider of ["pg", "mysql", "sqlite"] as const) {
			it.each([undefined, false, true])(
				`uses unnamed columns with ${provider} casing (camelCase: %s)`,
				async (camelCase) => {
					const { code = "" } = await generateDrizzleSchema({
						options: {
							user: {
								modelName: "authUser",
								additionalFields: {
									loginCount: { type: "number" },
									largeCount: { type: "number", bigint: true },
									tagNames: { type: "string[]" },
									scoreValues: { type: "number[]" },
									largeValues: { type: "number[]", bigint: true },
									profileData: { type: "json" },
									userRole: { type: ["admin", "member"] },
									customName: { type: "string", fieldName: "ExactName" },
								},
							},
						},
						provider,
						adapterConfig: { provider, camelCase },
						camelCase,
					});
					const casing = camelCase ? "camelCase" : "snakeCase";
					expect(code).toMatch(
						new RegExp(
							`import\\s*\\{[^}]*\\b${casing}\\b[^}]*\\}\\s*from\\s*["']drizzle-orm/${provider}-core["']`,
						),
					);
					expect(code).toContain(
						`export const authUser = ${casing}.table("${camelCase ? "authUser" : "auth_user"}"`,
					);
					expect(code).not.toContain(`${provider}Table`);
					expect(code).toMatch(/image:\s*text\(\)/);
					expect(code).toMatch(
						/userId:\s*(?:text\(\)|varchar\(\{ length: 36 \}\))/,
					);
					expect(code).toMatch(/ExactName:\s*text\(["']ExactName["']\)/);
					// Every column except an explicit fieldName override is unnamed,
					// including builders taking options, enums, IDs, and arrays.
					expect(code).not.toMatch(
						/\b(?:text|varchar|integer|int|bigint|boolean|timestamp|jsonb?|uuid|mysqlEnum)\(["'](?!ExactName["'])/,
					);
					expect(code).toContain("r.session.userId");
				},
			);
		}

		it.each([false, true])(
			"inherits casing from a PostgreSQL namespace (camelCase: %s)",
			async (camelCase) => {
				const { code = "" } = await generateDrizzleSchema({
					options: {},
					provider: "pg",
					adapterConfig: { provider: "pg", schemaName: "auth" },
					camelCase,
				});
				expect(code).toContain(
					`export const authSchema = ${camelCase ? "camelCase" : "snakeCase"}.schema("auth")`,
				);
				expect(code).toContain("authSchema.table(");
				expect(code).toMatch(/createdAt:\s*timestamp\(\)/);
				expect(code).not.toContain("pgSchema");
			},
		);

		it.each([
			[
				"pg",
				"serial",
				/id:\s*integer\(\)\.generatedByDefaultAsIdentity\(\)/,
				/userId:\s*integer\(\)/,
			],
			["pg", "uuid", /id:\s*uuid\(\)\.default\(/, /userId:\s*uuid\(\)/],
			[
				"mysql",
				"serial",
				/id:\s*int\(\)\.autoincrement\(\)/,
				/userId:\s*int\(\)/,
			],
			[
				"sqlite",
				"serial",
				/id:\s*integer\(\{ mode: "number" \}\)\.primaryKey\(/,
				/userId:\s*integer\(\)/,
			],
		] as const)(
			"omits column names for %s %s IDs and references",
			async (provider, generateId, id, reference) => {
				const { code = "" } = await generateFor(provider, {
					advanced: { database: { generateId } },
				});
				expect(code).toMatch(id);
				expect(code).toMatch(reference);
			},
		);
	});

	test("generates valid TypeScript for the default schema", async () => {
		const { code = "" } = await generate({});
		expect(typeErrors(code)).toEqual([]);
	});

	test("generates compound indexes with physical field names", async () => {
		const { code = "" } = await generateFor("mysql", {
			plugins: [
				{
					id: "compound-index-test",
					schema: {
						directoryUser: {
							modelName: "directory_user",
							fields: {
								connectionId: {
									type: "string",
									fieldName: "connection_id",
								},
								externalId: {
									type: "string",
									fieldName: "external_id",
								},
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									unique: true,
								},
							],
						},
					},
				},
			],
		});

		expect(code).toMatch(
			/uniqueIndex\("directory_user_connection_id_external_id_uidx"\)\.on\(\s*table\.connection_id,\s*table\.external_id,?\s*\)/,
		);
		expect(code).toMatch(
			/connection_id:\s*varchar\(["']connection_id["'], \{ length: 191 \}\)/,
		);
		expect(code).toMatch(
			/external_id:\s*varchar\(["']external_id["'], \{ length: 191 \}\)/,
		);
		expect(typeErrors(code)).toEqual([]);
	});

	test("does not generate externally managed tables or their indexes", async () => {
		const { code = "" } = await generate({
			plugins: [
				{
					id: "external-directory",
					schema: {
						directoryUser: {
							disableMigration: true,
							fields: {
								connectionId: { type: "string" },
								externalId: { type: "string" },
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									unique: true,
								},
							],
						},
					},
				},
			],
		});

		expect(code).not.toContain("directoryUser");
		expect(code).not.toContain("directoryUser_connectionId_externalId_uidx");
		expect(typeErrors(code)).toEqual([]);
	});

	test("does not emit duplicate unique indexes for unique indexed fields", async () => {
		const { code = "" } = await generate({
			plugins: [
				{
					id: "unique-index-test",
					schema: {
						testTable: {
							fields: {
								slug: {
									type: "string",
									required: true,
									index: true,
									unique: true,
								},
							},
						},
					},
				},
			],
		});

		expect(code).toMatch(/slug: text\(["']slug["']\)\.notNull\(\)\.unique\(\)/);
		expect(code).not.toContain("uniqueIndex");
		expect(code).not.toContain("slug_uidx");
		expect(code).not.toContain("slug_idx");
		expect(typeErrors(code)).toEqual([]);
	});

	/**
	 * A hardcoded `export const relations = defineRelationsPart(...)` collides
	 * with a user model whose table name is `relations` (e.g.
	 * `verification: { modelName: "relations" }`), producing
	 * `Duplicate identifier 'relations'` and breaking schema compilation.
	 */
	describe("relations part export name", () => {
		it("exports the relations part as `authRelations`, not `relations`", async () => {
			const { code = "" } = await generate({});

			expect(code).toMatch(
				/^export const authRelations\s*=\s*defineRelationsPart\(/m,
			);
			expect(code).not.toMatch(/^export const relations\s*=/m);
		});

		test("compiles without duplicate identifier errors when a model's table name is `relations`", async () => {
			const { code = "" } = await generate({
				verification: { modelName: "relations" },
			});

			expect(typeErrors(code)).toEqual([]);
		});
	});

	/**
	 * Drizzle ORM `>=1.0.0-rc.1` removed the `mode: "json"` option from the
	 * MySQL `text` and `json` column builders. Generating MySQL schemas with
	 * those signatures produces code that fails to compile and crashes
	 * `drizzle-kit push` for any user with `string[]` / `number[]` / `json`
	 * additional fields.
	 */
	it("emits valid Drizzle RC3 MySQL columns for json and array additional fields", async () => {
		const { code = "" } = await generateFor("mysql", {
			user: {
				additionalFields: {
					tags: { type: "string[]" },
					scores: { type: "number[]" },
					metadata: { type: "json" },
				},
			},
		});

		expect(code).not.toMatch(/text\([^)]*mode:\s*["']json["']/);
		expect(code).not.toMatch(/json\([^)]*mode:\s*["']json["']/);
		expect(code).toMatch(/tags:\s*json\(\)/);
		expect(code).toMatch(/scores:\s*json\(\)/);
		expect(code).toMatch(/metadata:\s*json\(\)/);
		expect(code).toMatch(
			/import\s*\{[^}]*\bjson\b[^}]*\}\s*from\s*["']drizzle-orm\/mysql-core["']/,
		);
	});

	/**
	 * A non-primitive or quote-bearing `defaultValue` must be serialized to a
	 * valid JS literal. Interpolating it directly emits `.default(customer)`
	 * (an undefined identifier), `.default([object Object])` (a syntax error),
	 * or `.default("hello "admin"")` (a broken string literal).
	 *
	 * @see https://github.com/better-auth/better-auth/pull/10048
	 */
	test("serializes array, object, and quoted-string additionalField defaultValue to a literal", async () => {
		const { code = "" } = await generate({
			user: {
				additionalFields: {
					roles: { type: "string[]", defaultValue: ["customer"] },
					scores: { type: "number[]", defaultValue: [1, 2, 3] },
					settings: { type: "json", defaultValue: { theme: "dark" } },
					label: { type: "string", defaultValue: 'hello "admin"' },
				},
			},
		});

		expect(code).toContain('.default(["customer"])');
		expect(code).toContain(".default([1, 2, 3])");
		expect(code).toContain('.default({"theme":"dark"})');
		expect(code).toContain('.default("hello \\"admin\\"")');
		expect(code).not.toMatch(/\.default\(customer\)/);
		expect(code).not.toContain("[object Object]");
		expect(typeErrors(code)).toEqual([]);
	});

	describe("schemaName (PostgreSQL namespace)", () => {
		/**
		 * @see https://github.com/better-auth/better-auth/issues/10587
		 */
		test("declares a casing-aware schema and uses schema.table() when schemaName is set", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg", schemaName: "auth" },
			});

			expect(code).toContain(
				'export const authSchema = snakeCase.schema("auth")',
			);
			expect(code).toMatch(
				/import\s*\{[^}]*\bsnakeCase\b[^}]*\}\s*from\s*["']drizzle-orm\/pg-core["']/,
			);
			// Tables are namespaced; no bare pgTable() table definitions remain.
			expect(code).toMatch(/export const \w+ = authSchema\.table\(/);
			expect(code).not.toMatch(/export const \w+ = pgTable\(/);
			// Relations still reference the exported table consts unchanged.
			expect(code).toContain("defineRelationsPart(");
			expect(typeErrors(code)).toEqual([]);
		});

		it("does not emit a namespace when schemaName is undefined", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg" },
			});

			expect(code).not.toContain("snakeCase.schema(");
			expect(code).toMatch(/export const \w+ = snakeCase\.table\(/);
		});

		it("ignores schemaName for non-pg providers", async () => {
			for (const provider of ["sqlite", "mysql"] as const) {
				const { code = "" } = await generateDrizzleSchema({
					options: {},
					provider,
					adapterConfig: { provider, schemaName: "auth" },
				});
				expect(code).not.toContain("snakeCase.schema");
				expect(code).toMatch(/export const \w+ = snakeCase\.table\(/);
			}
		});

		test("converts a hyphenated schemaName into a valid identifier", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg", schemaName: "my-auth" },
			});

			expect(code).toContain(
				'export const myAuthSchema = snakeCase.schema("my-auth")',
			);
			expect(code).toContain("myAuthSchema.table");
			expect(typeErrors(code)).toEqual([]);
		});

		it("does not import pgTable when schemaName is set", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg", schemaName: "auth" },
			});

			expect(code).not.toContain("pgTable");
		});

		test("avoids variable collision when schemaName is 'pg'", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg", schemaName: "pg" },
			});

			expect(code).toContain('snakeCase.schema("pg")');
			expect(code).not.toMatch(/const pgSchema\s*=/);
			expect(code).toContain("pgCustomSchema");
			expect(typeErrors(code)).toEqual([]);
		});

		test("escapes quotes and backslashes in schemaName", async () => {
			const { code = "" } = await generateDrizzleSchema({
				options: {},
				provider: "pg",
				adapterConfig: { provider: "pg", schemaName: 'auth"schema' },
			});

			expect(code).toContain('snakeCase.schema("auth\\"schema")');
			expect(typeErrors(code)).toEqual([]);
		});
	});
});
