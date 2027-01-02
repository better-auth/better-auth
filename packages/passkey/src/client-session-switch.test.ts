import { createAuthClient } from "better-auth/client";
import { adminClient, multiSessionClient } from "better-auth/client/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passkeyClient } from "./client";

function setup() {
	const listCalls: string[] = [];
	const customFetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = new URL(
			input instanceof Request ? input.url : input.toString(),
		);
		if (url.pathname.endsWith("/passkey/list-user-passkeys")) {
			listCalls.push(url.pathname);
			return Response.json([]);
		}
		return Response.json({
			session: { id: "session", token: "token", userId: "user" },
			user: { id: "user", email: "user@example.com" },
		});
	});
	const client = createAuthClient({
		baseURL: "http://localhost:3000",
		plugins: [passkeyClient(), multiSessionClient(), adminClient()],
		fetchOptions: { customFetchImpl },
	});
	const unsubscribe = client.$store.atoms.listPasskeys!.subscribe(() => {});
	return { client, listCalls, unsubscribe };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("passkey list after a session change", () => {
	// useAuthQuery only fetches in a browser, which it detects by `window`.
	beforeEach(() => {
		vi.stubGlobal("window", globalThis);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each([
		{
			name: "multiSession.setActive",
			change: (client: ReturnType<typeof setup>["client"]) =>
				client.multiSession.setActive({ sessionToken: "other-token" }),
		},
		{
			name: "admin.impersonateUser",
			change: (client: ReturnType<typeof setup>["client"]) =>
				client.admin.impersonateUser({ userId: "other-user" }),
		},
		{
			name: "admin.stopImpersonating",
			change: (client: ReturnType<typeof setup>["client"]) =>
				client.admin.stopImpersonating(),
		},
	])("refetches the passkey list after $name", async ({ change }) => {
		const { client, listCalls, unsubscribe } = setup();
		await settle();
		expect(listCalls).toHaveLength(1);

		await change(client);
		await settle();
		expect(listCalls).toHaveLength(2);
		unsubscribe();
	});

	it("refetches the passkey list once after signing out", async () => {
		const { client, listCalls, unsubscribe } = setup();
		await settle();
		expect(listCalls).toHaveLength(1);

		await client.signOut();
		await settle();
		expect(listCalls).toHaveLength(2);
		unsubscribe();
	});
});
