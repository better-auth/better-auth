import type { Session, User } from "@better-auth/core/db";
import type { WhereExpr } from "@better-auth/core/db/adapter";
import { expect } from "vitest";
import { createTestSuite } from "../create-test-suite";

type CompoundUser = User & { status: string; role: string };

const additionalFields = {
	status: { type: "string" as const, required: true },
	role: { type: "string" as const, required: true },
};

/**
 * Nested boolean `whereExpr` trees must compile as one predicate.
 */
export const compoundWhereTestSuite = createTestSuite(
	"compound-where",
	{
		alwaysMigrate: true,
		defaultBetterAuthOptions: {
			user: { additionalFields },
			advanced: {
				database: {
					joins: true,
				},
			},
		},
	},
	({ adapter, generate }) => {
		const skipUnlessSupported = (skip: {
			(note?: string): never;
			(condition: boolean, note?: string): void;
		}) => {
			if (adapter.options?.adapterConfig.supportsCompoundWhere !== true) {
				skip(
					`Skipping test: ${adapter.options?.adapterConfig.adapterName} does not set supportsCompoundWhere`,
				);
			}
		};

		const seed = async () => {
			const rows: Array<{
				status: string;
				role: string;
				name: string;
			}> = [
				{ status: "active", role: "admin", name: "active-admin" },
				{ status: "active", role: "editor", name: "active-editor" },
				{ status: "active", role: "viewer", name: "active-viewer" },
				{ status: "inactive", role: "admin", name: "inactive-admin" },
				{ status: "inactive", role: "editor", name: "inactive-editor" },
			];
			const created: CompoundUser[] = [];
			for (const row of rows) {
				const user = await generate("user");
				created.push(
					await adapter.create<CompoundUser>({
						model: "user",
						data: {
							...user,
							...row,
							email: `${row.name}@example.com`,
						},
						forceAllowId: true,
					}),
				);
			}
			return created;
		};

		const activeAdminOrEditor: WhereExpr = {
			kind: "AND",
			conditions: [
				{ field: "status", value: "active" },
				{
					kind: "OR",
					conditions: [
						{ field: "role", value: "admin" },
						{ field: "role", value: "editor" },
					],
				},
			],
		};

		return {
			"compound-where - AND with nested OR returns only matching rows": async ({
				skip,
			}) => {
				skipUnlessSupported(skip);
				const created = await seed();
				const result = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: activeAdminOrEditor,
				});
				const names = result.map((row) => row.name).sort();
				expect(names).toEqual(["active-admin", "active-editor"]);
				const found = await adapter.findOne<CompoundUser>({
					model: "user",
					whereExpr: { field: "email", value: created[0]!.email },
				});
				expect(found?.role).toBe("admin");
			},
			"compound-where - isolation excludes OR matches that fail AND": async ({
				skip,
			}) => {
				skipUnlessSupported(skip);
				await seed();
				const result = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: activeAdminOrEditor,
				});
				expect(result.some((row) => row.status === "inactive")).toBe(false);
				expect(result.some((row) => row.role === "viewer")).toBe(false);
				expect(result).toHaveLength(2);
			},
			"compound-where - count equals the union size including overlap": async ({
				skip,
			}) => {
				skipUnlessSupported(skip);
				await seed();
				const whereExpr: WhereExpr = {
					kind: "OR",
					conditions: [
						{ field: "status", value: "active" },
						{ field: "role", value: "admin" },
					],
				};
				const rows = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr,
				});
				const count = await adapter.count({
					model: "user",
					whereExpr,
				});
				const names = new Set(rows.map((row) => row.name));
				expect(names.has("active-admin")).toBe(true);
				expect(count).toBe(names.size);
				expect(count).toBe(4);
			},
			"compound-where - sortBy with offset and limit slices the union": async ({
				skip,
			}) => {
				skipUnlessSupported(skip);
				await seed();
				const page = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: activeAdminOrEditor,
					sortBy: { field: "name", direction: "asc" },
					offset: 1,
					limit: 1,
				});
				expect(page).toHaveLength(1);
				expect(page[0]?.name).toBe("active-editor");
			},
			"compound-where - contains inside OR keeps LIKE or regex escaping":
				async ({ skip }) => {
					skipUnlessSupported(skip);
					const adapterOptions = adapter.options as
						| {
								provider?: string;
								adapterConfig?: { adapterId?: string };
						  }
						| undefined;
					if (
						adapterOptions?.adapterConfig?.adapterId === "prisma" &&
						adapterOptions.provider !== "mongodb"
					) {
						skip(
							"Prisma SQL contains/starts_with/ends_with use LIKE wildcards; the client API has no ESCAPE clause",
						);
					}
					const patterns = [
						{ name: "a_b", email: "wild-underscore@example.com" },
						{ name: "axb", email: "wild-x@example.com" },
						{ name: "a%c", email: "wild-percent@example.com" },
						{ name: "acc", email: "wild-cc@example.com" },
					];
					for (const row of patterns) {
						const user = await generate("user");
						await adapter.create({
							model: "user",
							data: {
								...user,
								...row,
								status: "active",
								role: "viewer",
							},
							forceAllowId: true,
						});
					}
					const rows = await adapter.findMany<User>({
						model: "user",
						whereExpr: {
							kind: "OR",
							conditions: [
								{ field: "name", operator: "contains", value: "a_b" },
								{ field: "name", operator: "contains", value: "a%c" },
							],
						},
					});
					expect(rows.map((row) => row.email).sort()).toEqual([
						"wild-percent@example.com",
						"wild-underscore@example.com",
					]);
				},
			"compound-where - nested OR of AND groups": async ({ skip }) => {
				skipUnlessSupported(skip);
				await seed();
				const result = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: {
						kind: "OR",
						conditions: [
							{
								kind: "AND",
								conditions: [
									{ field: "status", value: "active" },
									{ field: "role", value: "admin" },
								],
							},
							{ field: "role", value: "editor" },
						],
					},
				});
				const names = result.map((row) => row.name).sort();
				expect(names).toEqual([
					"active-admin",
					"active-editor",
					"inactive-editor",
				]);
			},
			"compound-where - NOT of a group": async ({ skip }) => {
				skipUnlessSupported(skip);
				await seed();
				const result = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: {
						kind: "NOT",
						condition: {
							kind: "OR",
							conditions: [
								{ field: "role", value: "admin" },
								{ field: "role", value: "editor" },
							],
						},
					},
				});
				expect(result.map((row) => row.role)).toEqual(["viewer"]);
				expect(result[0]?.name).toBe("active-viewer");
			},
			"compound-where - NOT of eq matches ne on a nullable field": async ({
				skip,
			}) => {
				skipUnlessSupported(skip);
				const created = await seed();
				await adapter.update({
					model: "user",
					where: [{ field: "id", value: created[0]!.id }],
					update: { image: "x" },
				});
				await adapter.update({
					model: "user",
					where: [{ field: "id", value: created[1]!.id }],
					update: { image: "y" },
				});
				const notX = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: {
						kind: "NOT",
						condition: { field: "image", value: "x" },
					},
				});
				const neX = await adapter.findMany<CompoundUser>({
					model: "user",
					where: [{ field: "image", operator: "ne", value: "x" }],
				});
				expect(new Set(notX.map((row) => row.id))).toEqual(
					new Set(neX.map((row) => row.id)),
				);
				expect(notX.some((row) => row.id === created[0]!.id)).toBe(false);
				expect(notX.some((row) => row.id === created[1]!.id)).toBe(true);
			},
			"compound-where - in inside OR": async ({ skip }) => {
				skipUnlessSupported(skip);
				await seed();
				const result = await adapter.findMany<CompoundUser>({
					model: "user",
					whereExpr: {
						kind: "OR",
						conditions: [
							{
								field: "role",
								operator: "in",
								value: ["admin", "editor"],
							},
							{ field: "status", value: "never" },
						],
					},
				});
				expect(result.map((row) => row.name).sort()).toEqual([
					"active-admin",
					"active-editor",
					"inactive-admin",
					"inactive-editor",
				]);
			},
			"compound-where - join with contains in the tree": async ({ skip }) => {
				skipUnlessSupported(skip);
				const created = await seed();
				const admin = created[0]!;
				await adapter.create<Session>({
					model: "session",
					data: {
						...(await generate("session")),
						userId: admin.id,
					},
					forceAllowId: true,
				});
				const result = await adapter.findMany<
					CompoundUser & { session: Session[] }
				>({
					model: "user",
					whereExpr: {
						kind: "AND",
						conditions: [
							{
								field: "name",
								operator: "contains",
								value: "active-ad",
							},
							{ field: "status", value: "active" },
						],
					},
					join: { session: true },
				});
				expect(result).toHaveLength(1);
				expect(result[0]?.name).toBe("active-admin");
				expect(result[0]?.session).toHaveLength(1);
				expect(result[0]?.session[0]?.userId).toBe(admin.id);
			},
			"compound-where - both where and whereExpr throw": async ({ skip }) => {
				skipUnlessSupported(skip);
				await expect(
					adapter.findMany({
						model: "user",
						where: [{ field: "status", value: "active" }],
						whereExpr: { field: "role", value: "admin" },
					} as never),
				).rejects.toThrow("not both");
			},
		};
	},
);
