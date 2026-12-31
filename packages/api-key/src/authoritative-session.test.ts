import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import { apiKey } from ".";
import { apiKeyClient } from "./client";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("api-key authoritative session reads", () => {
	async function setupWithRevokedCachedSession(options?: {
		primeContextSessionInBeforeHook?: boolean;
	}) {
		const instance = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				hooks: options?.primeContextSessionInBeforeHook
					? {
							before: createAuthMiddleware(async (ctx) => {
								await getSessionFromCtx(ctx);
							}),
						}
					: undefined,
				plugins: [apiKey()],
			},
			{
				clientOptions: {
					plugins: [apiKeyClient()],
				},
			},
		);

		const headers = new Headers();
		const signInRes = await instance.client.signIn.email(
			{
				email: instance.testUser.email,
				password: instance.testUser.password,
			},
			{
				onSuccess: instance.cookieSetter(headers),
			},
		);
		const userId = signInRes.data!.user.id;

		const created = await instance.auth.api.createApiKey({
			body: {
				name: "initial-key",
			},
			headers,
		});

		// Revoke all server-side sessions while the signed session_data cookie
		// cache remains valid on the client.
		await instance.db.deleteMany({
			model: "session",
			where: [{ field: "userId", value: userId }],
		});

		return {
			...instance,
			headers,
			userId,
			created,
		};
	}

	it("rejects stale cached sessions on POST /api-key/delete without deleting the key", async () => {
		const { auth, client, headers, created } =
			await setupWithRevokedCachedSession();

		const deleteRes = await client.apiKey.delete(
			{ keyId: created.id },
			{ headers },
		);
		expect(deleteRes.error?.status).toBe(401);

		const verified = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(verified.valid).toBe(true);
	});

	it("rejects stale cached sessions on GET /api-key/get", async () => {
		const { client, headers, created } = await setupWithRevokedCachedSession();

		const getRes = await client.apiKey.get({
			query: { id: created.id },
			fetchOptions: { headers },
		});
		expect(getRes.data).toBeNull();
		expect(getRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on GET /api-key/list", async () => {
		const { client, headers } = await setupWithRevokedCachedSession();

		const listRes = await client.apiKey.list({
			fetchOptions: { headers },
		});
		expect(listRes.data).toBeNull();
		expect(listRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on POST /api-key/create even when a before hook primes ctx.context.session", async () => {
		const { client, headers } = await setupWithRevokedCachedSession({
			primeContextSessionInBeforeHook: true,
		});

		const createRes = await client.apiKey.create(
			{ name: "minted-after-revocation" },
			{ headers },
		);
		expect(createRes.data).toBeNull();
		expect(createRes.error?.status).toBe(401);
	});

	it("rejects stale cached sessions on POST /api-key/update even when a before hook primes ctx.context.session", async () => {
		const { auth, client, headers, created } =
			await setupWithRevokedCachedSession({
				primeContextSessionInBeforeHook: true,
			});

		const updateRes = await client.apiKey.update(
			{ keyId: created.id, name: "renamed-after-revocation" },
			{ headers },
		);
		expect(updateRes.data).toBeNull();
		expect(updateRes.error?.status).toBe(401);

		const verified = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(verified.key?.name).toBe("initial-key");
	});

	it("preserves API-key-only requests across all management routes when enableSessionForAPIKeys is enabled", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
					},
				},
				plugins: [
					apiKey({
						enableSessionForAPIKeys: true,
					}),
				],
			},
			{
				clientOptions: {
					plugins: [apiKeyClient()],
				},
			},
		);

		const { headers } = await signInWithTestUser();
		const adminKey = await auth.api.createApiKey({
			body: {
				name: "automation-key",
			},
			headers,
		});

		const apiKeyHeaders = new Headers({
			"x-api-key": adminKey.key,
		});

		const createdRes = await client.apiKey.create(
			{ name: "created-via-api-key" },
			{ headers: apiKeyHeaders },
		);
		expect(createdRes.error).toBeNull();
		const managedKeyId = createdRes.data!.id;

		const getRes = await client.apiKey.get({
			query: { id: managedKeyId },
			fetchOptions: { headers: apiKeyHeaders },
		});
		expect(getRes.error).toBeNull();
		expect(getRes.data?.name).toBe("created-via-api-key");

		const listRes = await client.apiKey.list({
			fetchOptions: { headers: apiKeyHeaders },
		});
		expect(listRes.error).toBeNull();
		expect(
			listRes.data?.apiKeys.some((entry) => entry.id === managedKeyId),
		).toBe(true);

		const updateRes = await client.apiKey.update(
			{ keyId: managedKeyId, name: "updated-via-api-key" },
			{ headers: apiKeyHeaders },
		);
		expect(updateRes.error).toBeNull();
		expect(updateRes.data?.name).toBe("updated-via-api-key");

		const deleteRes = await client.apiKey.delete(
			{ keyId: managedKeyId },
			{ headers: apiKeyHeaders },
		);
		expect(deleteRes.error).toBeNull();
		expect(deleteRes.data?.success).toBe(true);
	});
});
