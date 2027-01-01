import { prismaAdapter } from "@better-auth/prisma-adapter";
import { createTestSuite } from "@better-auth/test-utils/adapter";
import { expect } from "vitest";
import type { Dialect } from "./constants";
import { getPrismaClient } from "./get-prisma-client";

/**
 * @see https://github.com/prisma/orm/discussions/24211
 */
export function jsonMembershipTestSuite(dialect: Dialect) {
	return createTestSuite("JSON membership", {}, ({ getBetterAuthOptions }) => ({
		"filters numeric JSON values stored in generated String fields": {
			migrateBetterAuth: {
				plugins: [
					{
						id: "json-membership",
						schema: {
							sample: {
								fields: {
									metadata: { type: "json", fieldName: "payload" },
								},
							},
						},
					},
				],
			},
			async test() {
				// The suite wrapper transforms where values a second time. Exercise the generated client directly.
				const adapter = prismaAdapter(await getPrismaClient(dialect), {
					provider: dialect,
				})(getBetterAuthOptions());
				const model = "sample";
				for (const number of [1, 2, 10]) {
					await adapter.create({
						model,
						data: { metadata: JSON.stringify(number) },
					});
				}
				for (const operator of ["in", "not_in"] as const) {
					const rows = await adapter.findMany<{ metadata: number }>({
						model,
						where: [{ field: "metadata", operator, value: [1, 2] }],
					});
					expect(rows.map((row) => row.metadata).sort()).toEqual(
						operator === "in" ? [1, 2] : [10],
					);
				}
			},
		},
	}))();
}
