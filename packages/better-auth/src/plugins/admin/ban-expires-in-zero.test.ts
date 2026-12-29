import { afterEach, describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { admin } from "./admin";
import { adminClient } from "./client";

afterEach(() => {
	vi.useRealTimers();
});

describe("admin banExpiresIn of 0", () => {
	it("treats a zero-second ban as already expired instead of permanent", async () => {
		const { auth, client, signInWithUser } = await getTestInstance(
			{
				plugins: [admin()],
			},
			{
				clientOptions: {
					plugins: [adminClient()],
				},
				testUser: {
					name: "Admin",
				},
			},
		);

		await auth.api.createUser({
			body: {
				name: "Zero Ban",
				email: "zero-ban@test.com",
				password: "password123",
				role: "admin",
			},
		});
		const { headers } = await signInWithUser(
			"zero-ban@test.com",
			"password123",
		);
		const created = await client.admin.createUser(
			{
				name: "Banned User",
				email: "zero-ban-target@test.com",
				password: "password123",
				role: "user",
			},
			{ headers },
		);
		const userId = created.data?.user.id;
		expect(userId).toBeTruthy();

		const banned = await client.admin.banUser(
			{
				userId: userId!,
				banExpiresIn: 0,
			},
			{ headers },
		);
		expect(banned.error).toBeNull();
		expect(banned.data?.user.banned).toBe(true);
		expect(banned.data?.user.banExpires).toBeTruthy();

		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(1000);
		const signIn = await client.signIn.email({
			email: "zero-ban-target@test.com",
			password: "password123",
		});
		expect(signIn.error).toBeNull();
		expect(signIn.data?.user.email).toBe("zero-ban-target@test.com");
	});

	it("treats defaultBanExpiresIn of 0 as an immediate expiry", async () => {
		const { auth, client, signInWithUser } = await getTestInstance(
			{
				plugins: [admin({ defaultBanExpiresIn: 0 })],
			},
			{
				clientOptions: {
					plugins: [adminClient()],
				},
			},
		);

		await auth.api.createUser({
			body: {
				name: "Default Zero Admin",
				email: "default-zero-admin@test.com",
				password: "password123",
				role: "admin",
			},
		});
		const { headers } = await signInWithUser(
			"default-zero-admin@test.com",
			"password123",
		);
		const created = await client.admin.createUser(
			{
				name: "Default Zero Target",
				email: "default-zero-target@test.com",
				password: "password123",
				role: "user",
			},
			{ headers },
		);
		const banned = await client.admin.banUser(
			{ userId: created.data!.user.id },
			{ headers },
		);
		expect(banned.error).toBeNull();
		expect(banned.data?.user.banned).toBe(true);
		expect(banned.data?.user.banExpires).toBeTruthy();

		vi.useFakeTimers();
		await vi.advanceTimersByTimeAsync(1000);
		const signIn = await client.signIn.email({
			email: "default-zero-target@test.com",
			password: "password123",
		});
		expect(signIn.error).toBeNull();
		expect(signIn.data?.user.email).toBe("default-zero-target@test.com");
	});
});
