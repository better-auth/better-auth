import type { GenericEndpointContext } from "@better-auth/core";
import { createPool } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { getTestInstance } from "../test-utils/test-instance";
import { createOrFindVerification } from "./verification";

let isMysqlAvailable = false;
try {
	const probe = createPool({
		uri: "mysql://root:root_password@127.0.0.1:3306",
		connectTimeout: 2000,
	});
	await probe.query("SELECT 1");
	await probe.end();
	isMysqlAvailable = true;
} catch {
	isMysqlAvailable = false;
}

describe("createOrFindVerification", () => {
	it("derives a uuid id for the uuid strategy", async () => {
		const { auth } = await getTestInstance({
			advanced: { database: { generateId: "uuid" } },
		});
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		const data = {
			identifier: "sign-in-otp-uuid@example.com",
			value: "first",
			expiresAt: new Date(Date.now() + 60_000),
		};

		const created = await createOrFindVerification(ctx, data);
		const found = await createOrFindVerification(ctx, {
			...data,
			value: "second",
		});

		expect(created?.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(found?.value).toBe("first");
	});

	it("keeps the id from a custom id strategy", async () => {
		const { auth } = await getTestInstance({
			advanced: {
				database: { generateId: () => `custom-${crypto.randomUUID()}` },
			},
		});
		const ctx = { context: await auth.$context } as GenericEndpointContext;

		const created = await createOrFindVerification(ctx, {
			identifier: "sign-in-otp-custom@example.com",
			value: "code",
			expiresAt: new Date(Date.now() + 60_000),
		});

		expect(created?.id).toMatch(/^custom-/);
	});
});

describe.runIf(isMysqlAvailable || Boolean(process.env.CI))(
	"derived verification ids with MySQL",
	() => {
		it("fits the derived id in the varchar(36) id column", async () => {
			const { auth } = await getTestInstance(undefined, { testWith: "mysql" });
			const ctx = { context: await auth.$context } as GenericEndpointContext;
			const data = {
				identifier: "sign-in-otp-mysql@example.com",
				value: "first",
				expiresAt: new Date(Date.now() + 60_000),
			};

			const created = await createOrFindVerification(ctx, data);
			const found = await createOrFindVerification(ctx, {
				...data,
				value: "second",
			});

			expect(created?.value).toBe("first");
			expect(found?.value).toBe("first");
		});

		it("reserves a marker once in the varchar(36) id column", async () => {
			const { auth } = await getTestInstance(undefined, { testWith: "mysql" });
			const { internalAdapter } = await auth.$context;
			const data = {
				identifier: "reserve:mysql",
				value: "used",
				expiresAt: new Date(Date.now() + 60_000),
			};

			expect(await internalAdapter.reserveVerificationValue(data)).toBe(true);
			expect(await internalAdapter.reserveVerificationValue(data)).toBe(false);
		});

		it("reserves identifiers that differ only in case", async () => {
			const { auth } = await getTestInstance(undefined, { testWith: "mysql" });
			const { internalAdapter } = await auth.$context;
			const data = {
				identifier: "reserve:mysql:Case",
				value: "used",
				expiresAt: new Date(Date.now() + 60_000),
			};

			expect(await internalAdapter.reserveVerificationValue(data)).toBe(true);
			expect(
				await internalAdapter.reserveVerificationValue({
					...data,
					identifier: "reserve:mysql:case",
				}),
			).toBe(true);
		});

		it("finds an exact marker next to a case variant", async () => {
			const { auth } = await getTestInstance(undefined, { testWith: "mysql" });
			const { adapter, internalAdapter } = await auth.$context;
			const expiresAt = new Date(Date.now() + 60_000);
			for (const [id, identifier] of [
				["0-case-variant", "reserve:mysql:Exact"],
				["1-legacy-id", "reserve:mysql:exact"],
			]) {
				await adapter.create({
					model: "verification",
					data: {
						id,
						identifier,
						value: "used",
						expiresAt,
					},
					forceAllowId: true,
				});
			}

			expect(
				await internalAdapter.reserveVerificationValue({
					identifier: "reserve:mysql:exact",
					value: "replayed",
					expiresAt,
				}),
			).toBe(false);
		});
	},
);
