import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { getSessionFromCtx, markSessionOutsideStore } from "better-auth/api";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it } from "vitest";
import type { Passkey } from ".";
import { passkey } from ".";
import { passkeyClient } from "./client";

/**
 * @see https://github.com/better-auth/better-auth/issues/10232
 */
describe("passkey management authoritative session reads", () => {
	async function setupSignedInPasskey(options?: {
		extraPlugins?: BetterAuthPlugin[];
	}) {
		const instance = await getTestInstance(
			{
				session: {
					cookieCache: {
						enabled: true,
						maxAge: 60 * 5,
					},
				},
				plugins: [passkey(), ...(options?.extraPlugins ?? [])],
			},
			{
				clientOptions: {
					plugins: [passkeyClient()],
				},
			},
		);

		const headers = new Headers();
		await instance.client.signIn.email(
			{
				email: instance.testUser.email,
				password: instance.testUser.password,
			},
			{
				onSuccess: instance.cookieSetter(headers),
			},
		);
		const current = await instance.client.getSession({
			fetchOptions: {
				headers,
				onSuccess: instance.cookieSetter(headers),
			},
		});
		expect(current.data?.session.token).toBeDefined();
		expect(headers.get("cookie")).toContain("session_data");

		const ctx = await instance.auth.$context;
		const record = await ctx.adapter.create<Omit<Passkey, "id">, Passkey>({
			model: "passkey",
			data: {
				userId: current.data!.user.id,
				publicKey: "mockPublicKey",
				name: "Primary Key",
				counter: 0,
				deviceType: "singleDevice",
				credentialID: "cred-authoritative-test",
				createdAt: new Date(),
				backedUp: false,
				transports: "internal",
				aaguid: "mockAAGUID",
			} satisfies Omit<Passkey, "id">,
		});

		return {
			...instance,
			ctx,
			headers,
			session: current.data!,
			passkeyRecord: record,
		};
	}

	it("rejects listPasskeys with a revoked cookie-cached session even when a before hook resolved it", async () => {
		const sessionReadingPlugin = {
			id: "session-reading-hook",
			hooks: {
				before: [
					{
						matcher: (c) => c.path === "/passkey/list-user-passkeys",
						handler: createAuthMiddleware(async (c) => {
							await getSessionFromCtx(c);
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, headers, session, passkeyRecord } =
			await setupSignedInPasskey({ extraPlugins: [sessionReadingPlugin] });

		const beforeRevoke = await client.$fetch<Passkey[]>(
			"/passkey/list-user-passkeys",
			{ method: "GET", headers },
		);
		expect(beforeRevoke.error).toBeNull();
		expect(beforeRevoke.data?.map((p) => p.id)).toContain(passkeyRecord.id);

		await ctx.internalAdapter.deleteSession(session.session.token);

		const afterRevoke = await client.$fetch<Passkey[]>(
			"/passkey/list-user-passkeys",
			{ method: "GET", headers },
		);
		expect(afterRevoke.data).toBeNull();
		expect(afterRevoke.error?.status).toBe(401);
	});

	it("rejects updatePasskey with a revoked cookie-cached session and preserves the stored name", async () => {
		const { client, ctx, headers, session, passkeyRecord } =
			await setupSignedInPasskey();

		await ctx.internalAdapter.deleteSession(session.session.token);

		const res = await client.$fetch("/passkey/update-passkey", {
			method: "POST",
			headers,
			body: {
				id: passkeyRecord.id,
				name: "Hijacked Key Name",
			},
		});
		expect(res.data).toBeNull();
		expect(res.error?.status).toBe(401);

		const persisted = await ctx.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "id", value: passkeyRecord.id }],
		});
		expect(persisted?.name).toBe("Primary Key");
	});

	it("rejects deletePasskey with a revoked cookie-cached session and keeps the passkey intact", async () => {
		const { client, ctx, headers, session, passkeyRecord } =
			await setupSignedInPasskey();

		await ctx.internalAdapter.deleteSession(session.session.token);

		const res = await client.$fetch("/passkey/delete-passkey", {
			method: "POST",
			headers,
			body: {
				id: passkeyRecord.id,
			},
		});
		expect(res.data).toBeNull();
		expect(res.error?.status).toBe(401);

		const persisted = await ctx.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "id", value: passkeyRecord.id }],
		});
		expect(persisted?.id).toBe(passkeyRecord.id);
	});

	it("does not expose allowCredentials on generate-authenticate-options for a revoked cookie-cached session", async () => {
		const { client, ctx, headers, session, passkeyRecord } =
			await setupSignedInPasskey();

		const activeOptions = await client.$fetch<{
			allowCredentials?: { id: string }[];
		}>("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
		});
		expect(activeOptions.error).toBeNull();
		expect(activeOptions.data?.allowCredentials?.map((c) => c.id)).toContain(
			passkeyRecord.credentialID,
		);

		await ctx.internalAdapter.deleteSession(session.session.token);

		const revokedOptions = await client.$fetch<{
			allowCredentials?: { id: string }[];
		}>("/passkey/generate-authenticate-options", {
			method: "GET",
			headers,
		});
		expect(revokedOptions.error).toBeNull();
		expect(revokedOptions.data?.allowCredentials).toBeUndefined();
	});

	it("preserves explicitly marked outside-store sessions on passkey management and auth option routes", async () => {
		let outsideUser: {
			id: string;
			email: string;
			name: string;
			emailVerified: boolean;
			createdAt: Date;
			updatedAt: Date;
		} | null = null;

		const outsideStoreSessionPlugin = {
			id: "outside-store-session-test",
			hooks: {
				before: [
					{
						matcher: (c) => Boolean(c.path?.startsWith("/passkey/")),
						handler: createAuthMiddleware(async (c) => {
							if (
								c.headers?.get("x-outside-session") !== "valid" ||
								!outsideUser
							) {
								return;
							}
							const token = "synthetic-outside-store-token";
							await markSessionOutsideStore(token);
							c.context.session = {
								user: outsideUser,
								session: {
									id: "synthetic-session-id",
									token,
									userId: outsideUser.id,
									createdAt: new Date(),
									updatedAt: new Date(),
									expiresAt: new Date(Date.now() + 60 * 60 * 1000),
								},
							};
							return { context: c };
						}),
					},
				],
			},
		} satisfies BetterAuthPlugin;

		const { client, ctx, session, passkeyRecord } = await setupSignedInPasskey({
			extraPlugins: [outsideStoreSessionPlugin],
		});
		outsideUser = session.user;

		const apiKeyHeaders = new Headers({ "x-outside-session": "valid" });

		const listed = await client.$fetch<Passkey[]>(
			"/passkey/list-user-passkeys",
			{ method: "GET", headers: apiKeyHeaders },
		);
		expect(listed.error).toBeNull();
		expect(listed.data?.map((p) => p.id)).toContain(passkeyRecord.id);

		const authOpts = await client.$fetch<{
			allowCredentials?: { id: string }[];
		}>("/passkey/generate-authenticate-options", {
			method: "GET",
			headers: apiKeyHeaders,
		});
		expect(authOpts.error).toBeNull();
		expect(authOpts.data?.allowCredentials?.map((c) => c.id)).toContain(
			passkeyRecord.credentialID,
		);

		const updated = await client.$fetch<{ passkey: Passkey }>(
			"/passkey/update-passkey",
			{
				method: "POST",
				headers: apiKeyHeaders,
				body: { id: passkeyRecord.id, name: "Renamed via Outside Session" },
			},
		);
		expect(updated.error).toBeNull();
		expect(updated.data?.passkey.name).toBe("Renamed via Outside Session");

		const deleted = await client.$fetch<{ status: boolean }>(
			"/passkey/delete-passkey",
			{
				method: "POST",
				headers: apiKeyHeaders,
				body: { id: passkeyRecord.id },
			},
		);
		expect(deleted.error).toBeNull();
		expect(deleted.data?.status).toBe(true);

		const gone = await ctx.adapter.findOne<Passkey>({
			model: "passkey",
			where: [{ field: "id", value: passkeyRecord.id }],
		});
		expect(gone).toBeNull();
	});
});
