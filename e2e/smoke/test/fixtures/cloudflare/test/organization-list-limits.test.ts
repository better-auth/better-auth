import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const server = createTestHarness({
	workers: [
		{
			config: {
				name: "organization-list-limits",
				main: "src/organization-list-limits.ts",
				compatibility_date: "2026-08-17",
				compatibility_flags: ["nodejs_compat"],
				alias: { kysely: "kysely-029" },
				d1_databases: [
					{ binding: "DB", database_id: "REPLACE_ME", database_name: "db" },
				],
			},
		},
	],
});

beforeAll(async () => {
	await server.listen();
	const response = await server.fetch("/migrate");
	expect(response.status).toBe(204);
});

afterEach(({ task }) => {
	if (task.result?.state === "fail") server.debug();
});

afterAll(async () => {
	await server.close();
});

function post(path: string, body: unknown, cookie = "") {
	return server.fetch(`/api/auth${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: "http://localhost:8787",
			cookie,
		},
		body: JSON.stringify(body),
	});
}

async function createOrganizationWithLateOwner(slug: string) {
	const signedUp = await post("/sign-up/email", {
		email: `${slug}@example.com`,
		password: "list-limits-password",
		name: slug,
	});
	expect(signedUp.status).toBe(200);
	const cookie = signedUp.headers.get("set-cookie")?.split(";")[0] ?? "";
	const created = await post(
		"/organization/create",
		{ name: slug, slug },
		cookie,
	);
	expect(created.status).toBe(200);
	const organization = (await created.json()) as {
		id: string;
		members: { id: string }[];
	};
	const seeded = await server.fetch(
		`/seed/late-owner?organizationId=${organization.id}`,
	);
	expect(seeded.status).toBe(200);
	const { lateOwnerId } = (await seeded.json()) as { lateOwnerId: string };
	return {
		cookie,
		organizationId: organization.id,
		ownMemberId: organization.members[0]?.id,
		lateOwnerId,
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12053
 */
describe("organization owner check past 100 members on D1", () => {
	it("lets an owner remove another owner listed after the first 100 members", async () => {
		const { cookie, organizationId, lateOwnerId } =
			await createOrganizationWithLateOwner("remove-owner");

		const response = await post(
			"/organization/remove-member",
			{ organizationId, memberIdOrEmail: lateOwnerId },
			cookie,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			member: { id: lateOwnerId, role: "owner" },
		});
	});

	it("lets an owner leave when another owner is listed after the first 100 members", async () => {
		const { cookie, organizationId } =
			await createOrganizationWithLateOwner("leave");

		const response = await post(
			"/organization/leave",
			{ organizationId },
			cookie,
		);

		expect(response.status).toBe(200);
	});

	it("lets an owner give up the owner role when another owner is listed after the first 100 members", async () => {
		const { cookie, organizationId, ownMemberId } =
			await createOrganizationWithLateOwner("demote");

		const response = await post(
			"/organization/update-member-role",
			{ organizationId, memberId: ownMemberId, role: "admin" },
			cookie,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ role: "admin" });
	});
});
