import type { BetterAuthOptions } from "@better-auth/core";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { symmetricEncrypt } from "../crypto";
import { admin } from "../plugins/admin";
import { adminClient } from "../plugins/admin/client";
import type { AnonymousOptions } from "../plugins/anonymous";
import { anonymous } from "../plugins/anonymous";
import type { GenericOAuthConfig } from "../plugins/generic-oauth";
import { genericOAuth } from "../plugins/generic-oauth";
import { getTestInstance } from "../test-utils/test-instance";

const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const ACME_REVOKE_URL = "https://acme.test/oauth/revoke";
const REFRESH_TOKEN = "stored-refresh-token";
const ACCESS_TOKEN = "stored-access-token";

type RevocationRequest = {
	url: string;
	body: Record<string, string>;
	headers: Headers;
};

let requests: RevocationRequest[] = [];
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
	server.resetHandlers();
	requests = [];
});
afterAll(() => server.close());

/** Records each revocation request, then answers with `respond`. */
function onRevoke(
	url: string,
	respond: (
		body: Record<string, string>,
	) => Response | Promise<Response> = () => new HttpResponse(null),
) {
	server.use(
		http.post(url, async ({ request }) => {
			const body = Object.fromEntries(
				new URLSearchParams(await request.text()),
			);
			requests.push({ url, body, headers: request.headers });
			return respond(body);
		}),
	);
}

const acme = {
	providerId: "acme",
	clientId: "acme-id",
	clientSecret: "acme-secret",
	authorizationUrl: "https://acme.test/oauth/authorize",
	tokenUrl: "https://acme.test/oauth/token",
	revocationUrl: ACME_REVOKE_URL,
} satisfies GenericOAuthConfig;

async function setup({
	account = { revokeTokensOnUnlink: true },
	anonymousOptions,
	config = acme,
	databaseHooks,
	user,
}: {
	account?: BetterAuthOptions["account"];
	anonymousOptions?: AnonymousOptions;
	config?: GenericOAuthConfig;
	databaseHooks?: BetterAuthOptions["databaseHooks"];
	user?: BetterAuthOptions["user"];
} = {}) {
	const logs: string[] = [];
	const instance = await getTestInstance(
		{
			account,
			databaseHooks,
			user: { deleteUser: { enabled: true }, ...user },
			socialProviders: {
				google: { clientId: "google-id", clientSecret: "google-secret" },
				github: { clientId: "github-id", clientSecret: "github-secret" },
			},
			plugins: [
				genericOAuth({ config: [config] }),
				admin(),
				anonymous(anonymousOptions),
			],
			logger: {
				level: "debug",
				log: (level, message, ...args) => {
					logs.push(`${level} ${message} ${JSON.stringify(args)}`);
				},
			},
		},
		{ clientOptions: { plugins: [adminClient()] } },
	);
	const { headers, user: testUser } = await instance.signInWithTestUser();
	const context = await instance.auth.$context;
	const addAccount = (
		providerId: string,
		tokens: { refreshToken?: string | null; accessToken?: string | null } = {
			refreshToken: REFRESH_TOKEN,
			accessToken: ACCESS_TOKEN,
		},
		userId = testUser.id,
	) =>
		context.internalAdapter.createAccount({
			providerId,
			accountId: `${providerId}-subject`,
			userId,
			...tokens,
		});
	return {
		...instance,
		headers,
		context,
		userId: testUser.id,
		addAccount,
		/** Messages this feature logged. */
		revocationLogs: () => logs.filter((l) => l.includes("OAuth token")),
		unlink: (accountId: string) =>
			instance.client.unlinkAccount({ accountId }, { headers }),
		providerIds: async () =>
			(await context.internalAdapter.findAccounts(testUser.id))
				.map((a) => a.providerId)
				.sort(),
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/11562
 */
describe("account.revokeTokensOnUnlink", () => {
	it("sends nothing on unlink or user deletion when the option is off", async () => {
		const t = await setup({ account: {} });
		onRevoke(ACME_REVOKE_URL);
		onRevoke(GOOGLE_REVOKE_URL);
		const linked = await t.addAccount("acme");
		await t.addAccount("google");

		const unlinked = await t.unlink(linked.id);
		expect(unlinked.data?.status).toBe(true);
		expect(await t.providerIds()).toEqual(["credential", "google"]);

		const deleted = await t.client.deleteUser({}, { headers: t.headers });
		expect(deleted.data?.success).toBe(true);
		expect(await t.providerIds()).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("revokes the refresh token, then the access token, before deleting the row", async () => {
		const t = await setup();
		const rowsDuringRevoke: string[][] = [];
		onRevoke(ACME_REVOKE_URL, async () => {
			rowsDuringRevoke.push(await t.providerIds());
			return new HttpResponse(null);
		});
		const linked = await t.addAccount("acme");

		const res = await t.unlink(linked.id);

		expect(res.data?.status).toBe(true);
		expect(requests.map((r) => r.body)).toEqual([
			{
				token: REFRESH_TOKEN,
				token_type_hint: "refresh_token",
				client_id: "acme-id",
				client_secret: "acme-secret",
			},
			{
				token: ACCESS_TOKEN,
				token_type_hint: "access_token",
				client_id: "acme-id",
				client_secret: "acme-secret",
			},
		]);
		expect(rowsDuringRevoke).toEqual([
			["acme", "credential"],
			["acme", "credential"],
		]);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([]);
	});

	it("skips a provider that cannot revoke tokens without logging", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "github");
		expect(provider).toBeDefined();
		expect(provider?.revokeToken).toBeUndefined();
		const linked = await t.addAccount("github");
		const unknown = await t.addAccount("no-longer-configured");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect((await t.unlink(unknown.id)).data?.status).toBe(true);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([]);
	});

	it("sends nothing for an account without tokens, and only the token it has otherwise", async () => {
		const t = await setup();
		onRevoke(ACME_REVOKE_URL);
		const empty = await t.addAccount("acme", {
			refreshToken: null,
			accessToken: null,
		});
		expect((await t.unlink(empty.id)).data?.status).toBe(true);
		expect(requests).toEqual([]);

		const accessOnly = await t.addAccount("acme", {
			accessToken: ACCESS_TOKEN,
		});
		expect((await t.unlink(accessOnly.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.body.token)).toEqual([ACCESS_TOKEN]);
		expect(await t.providerIds()).toEqual(["credential"]);
	});

	it("decrypts stored tokens before revoking them", async () => {
		const t = await setup({
			account: { revokeTokensOnUnlink: true, encryptOAuthTokens: true },
		});
		onRevoke(ACME_REVOKE_URL);
		const encrypt = (data: string) =>
			symmetricEncrypt({ key: t.context.secretConfig, data });
		const refreshToken = await encrypt(REFRESH_TOKEN);
		expect(refreshToken).not.toContain(REFRESH_TOKEN);
		const linked = await t.addAccount("acme", {
			refreshToken,
			accessToken: await encrypt(ACCESS_TOKEN),
		});

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.body.token)).toEqual([
			REFRESH_TOKEN,
			ACCESS_TOKEN,
		]);
	});

	it("logs a token it cannot decrypt, skips it, and still revokes the other one", async () => {
		const t = await setup({
			account: { revokeTokensOnUnlink: true, encryptOAuthTokens: true },
		});
		onRevoke(ACME_REVOKE_URL);
		// The `$ba$` prefix marks ciphertext, here from a key that is not configured.
		const undecryptable = `$ba$9$${"abcdef".repeat(20)}`;
		const linked = await t.addAccount("acme", {
			refreshToken: undecryptable,
			accessToken: await symmetricEncrypt({
				key: t.context.secretConfig,
				data: ACCESS_TOKEN,
			}),
		});

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.body.token)).toEqual([ACCESS_TOKEN]);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([
			expect.stringContaining('"tokenType":"refresh_token"'),
		]);
		expect(t.revocationLogs().join()).not.toContain(undecryptable);
	});

	it.each([
		{ kind: "short", token: "0123456789abcdef".repeat(4), warnings: 0 },
		{ kind: "ciphertext-length", token: "abcdef".repeat(20), warnings: 1 },
	])(
		"revokes a $kind hex token stored before encryption was enabled",
		async ({ token, warnings }) => {
			const t = await setup({
				account: { revokeTokensOnUnlink: true, encryptOAuthTokens: true },
			});
			onRevoke(ACME_REVOKE_URL);
			const linked = await t.addAccount("acme", { accessToken: token });

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests.map((r) => r.body.token)).toEqual([token]);
			expect(await t.providerIds()).toEqual(["credential"]);
			const logs = t.revocationLogs();
			expect(logs).toHaveLength(warnings);
			expect(logs.join()).not.toContain(token);
		},
	);

	it.each([400, 503])(
		"unlinks and logs the status when the endpoint answers %i",
		async (status) => {
			const t = await setup();
			// Providers may echo the token back; it must not reach the logs.
			onRevoke(ACME_REVOKE_URL, ({ token }) =>
				HttpResponse.json(
					{ error: "invalid_request", error_description: token },
					{ status },
				),
			);
			const linked = await t.addAccount("acme");

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests).toHaveLength(2);
			expect(await t.providerIds()).toEqual(["credential"]);
			const logs = t.revocationLogs();
			expect(logs).toHaveLength(2);
			for (const log of logs) {
				expect(log).toContain('"providerId":"acme"');
				expect(log).toContain(`"reason":"status ${status}"`);
				expect(log).not.toContain(REFRESH_TOKEN);
				expect(log).not.toContain(ACCESS_TOKEN);
			}
		},
	);

	it("does not wait for a revocation that never settles", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "acme")!;
		const signals: (AbortSignal | undefined)[] = [];
		// Ignores the signal, as a user-written provider might.
		provider.revokeToken = (_token, options) => {
			signals.push(options?.signal);
			return new Promise(() => {});
		};
		const linked = await t.addAccount("acme");

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const pending = t.unlink(linked.id);
			await vi.waitFor(() => expect(signals).toHaveLength(1));
			await vi.advanceTimersByTimeAsync(5_000);
			await vi.waitFor(() => expect(signals).toHaveLength(2));
			await vi.advanceTimersByTimeAsync(5_000);
			expect((await pending).data?.status).toBe(true);
		} finally {
			vi.useRealTimers();
		}
		expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([
			expect.stringContaining('"reason":"TimeoutError"'),
			expect.stringContaining('"reason":"TimeoutError"'),
		]);
	});

	it("unlinks when the provider's revokeToken throws, without logging the message", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "acme")!;
		provider.revokeToken = (token) => {
			throw new TypeError(`failed for ${token}`);
		};
		const linked = await t.addAccount("acme");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toHaveLength(2);
		expect(t.revocationLogs()[0]).toContain('"reason":"TypeError"');
		expect(t.revocationLogs().join()).not.toContain(REFRESH_TOKEN);
	});

	it("does not log an unknown error name, which could contain the token", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "acme")!;
		provider.revokeToken = (token) => {
			const error = new Error("failed");
			error.name = `RevokeError ${token}`;
			throw error;
		};
		const linked = await t.addAccount("acme");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(t.revocationLogs()).toHaveLength(2);
		for (const log of t.revocationLogs()) {
			expect(log).toContain('"reason":"unknown"');
			expect(log).not.toContain(REFRESH_TOKEN);
			expect(log).not.toContain(ACCESS_TOKEN);
		}
	});

	it("calls revokeToken as a method of its provider", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "acme")!;
		const receivers: unknown[] = [];
		provider.revokeToken = async function (this: unknown) {
			receivers.push(this);
		};
		const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(receivers).toHaveLength(1);
		expect(receivers[0]).toBe(provider);
	});

	it("unlinks when the provider cannot be resolved", async () => {
		const t = await setup();
		const resolveProvider = vi.fn(async () => {
			throw new TypeError("provider config unavailable");
		});
		// Providers can be configured as functions that resolve on each use.
		(t.context.socialProviders as unknown[]).unshift(resolveProvider);
		const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(resolveProvider).toHaveBeenCalledTimes(1);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([
			expect.stringContaining('"reason":"TypeError"'),
		]);
	});

	it("does not wait for a provider that never resolves, nor revoke after the deadline", async () => {
		const t = await setup();
		const provider = t.context.socialProviders.find((p) => p.id === "acme")!;
		const revokeToken = vi.fn(async () => {});
		provider.revokeToken = revokeToken;
		let release = () => {};
		const resolveProvider = vi.fn(
			() =>
				new Promise((resolve) => {
					release = () => resolve(provider);
				}),
		);
		(t.context.socialProviders as unknown[]).unshift(resolveProvider);
		const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const pending = t.unlink(linked.id);
			await vi.waitFor(() => expect(resolveProvider).toHaveBeenCalledTimes(1));
			await vi.advanceTimersByTimeAsync(5_000);
			expect((await pending).data?.status).toBe(true);
		} finally {
			vi.useRealTimers();
		}
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([
			expect.stringContaining('"reason":"TimeoutError"'),
		]);

		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(revokeToken).not.toHaveBeenCalled();
	});

	it("revokes tokens a concurrent refresh stores while the old ones are revoked", async () => {
		const t = await setup();
		const linked = await t.addAccount("acme");
		onRevoke(ACME_REVOKE_URL, async ({ token }) => {
			if (token === REFRESH_TOKEN) {
				await t.context.internalAdapter.updateAccount(linked.id, {
					refreshToken: "rotated-refresh-token",
					accessToken: "rotated-access-token",
				});
			}
			return new HttpResponse(null);
		});

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.body.token)).toEqual([
			REFRESH_TOKEN,
			ACCESS_TOKEN,
			"rotated-refresh-token",
			"rotated-access-token",
		]);
		expect(await t.providerIds()).toEqual(["credential"]);
	});

	it("stops reading the account again when its tokens keep changing", async () => {
		const t = await setup();
		const linked = await t.addAccount("acme", { accessToken: "access-0" });
		onRevoke(ACME_REVOKE_URL, async () => {
			await t.context.internalAdapter.updateAccount(linked.id, {
				accessToken: `access-${requests.length}`,
			});
			return new HttpResponse(null);
		});

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.body.token)).toEqual([
			"access-0",
			"access-1",
			"access-2",
		]);
		expect(await t.providerIds()).toEqual(["credential"]);
	});

	it("logs only the access token when the refresh token was revoked", async () => {
		const t = await setup();
		onRevoke(ACME_REVOKE_URL, ({ token_type_hint }) =>
			token_type_hint === "access_token"
				? HttpResponse.json(
						{ error: "unsupported_token_type" },
						{ status: 400 },
					)
				: new HttpResponse(null),
		);
		const linked = await t.addAccount("acme");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests).toHaveLength(2);
		expect(await t.providerIds()).toEqual(["credential"]);
		expect(t.revocationLogs()).toEqual([
			expect.stringContaining('"tokenType":"access_token"'),
		]);
	});

	it("revokes nothing when unlinking the last account is refused", async () => {
		const t = await setup();
		onRevoke(ACME_REVOKE_URL);
		const linked = await t.addAccount("acme");
		const credential = await t.context.internalAdapter.findCredentialAccount(
			t.userId,
		);
		await t.context.internalAdapter.deleteAccount(credential!.id);

		const res = await t.unlink(linked.id);

		expect(res.error?.code).toBe(
			BASE_ERROR_CODES.FAILED_TO_UNLINK_LAST_ACCOUNT.code,
		);
		expect(requests).toEqual([]);
		expect(await t.providerIds()).toEqual(["acme"]);
	});

	it("revokes only the account being unlinked", async () => {
		const t = await setup();
		onRevoke(ACME_REVOKE_URL);
		onRevoke(GOOGLE_REVOKE_URL);
		const linked = await t.addAccount("acme");
		await t.addAccount("google");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(requests.map((r) => r.url)).toEqual([
			ACME_REVOKE_URL,
			ACME_REVOKE_URL,
		]);
		expect(await t.providerIds()).toEqual(["credential", "google"]);
	});

	it("never sends the credential account anywhere", async () => {
		// A provider that shares the id, so only the explicit guard protects it.
		const t = await setup({ config: { ...acme, providerId: "credential" } });
		onRevoke(ACME_REVOKE_URL);
		await t.addAccount("google", {});
		const credential = await t.context.internalAdapter.findCredentialAccount(
			t.userId,
		);
		await t.context.internalAdapter.updateAccount(credential!.id, {
			accessToken: ACCESS_TOKEN,
		});

		expect((await t.unlink(credential!.id)).data?.status).toBe(true);
		expect(requests).toEqual([]);
		expect(await t.providerIds()).toEqual(["google"]);
	});

	it("runs the account delete hook after revoking, with the full row", async () => {
		const seen: { refreshToken: unknown; revoked: number }[] = [];
		const t = await setup({
			databaseHooks: {
				account: {
					delete: {
						before: async (account) => {
							seen.push({
								refreshToken: account.refreshToken,
								revoked: requests.length,
							});
						},
					},
				},
			},
		});
		onRevoke(ACME_REVOKE_URL);
		const linked = await t.addAccount("acme");

		expect((await t.unlink(linked.id)).data?.status).toBe(true);
		expect(seen).toEqual([{ refreshToken: REFRESH_TOKEN, revoked: 2 }]);
	});

	describe("user deletion", () => {
		const revokedTokens = () =>
			requests.map((r) => `${r.url} ${r.body.token}`).sort();

		it("revokes every linked account once, then deletes the rows", async () => {
			const t = await setup();
			onRevoke(ACME_REVOKE_URL);
			// One failing provider must not affect the others or the deletion.
			onRevoke(
				GOOGLE_REVOKE_URL,
				() => new HttpResponse(null, { status: 500 }),
			);
			await t.addAccount("acme", {
				refreshToken: "acme-refresh",
				accessToken: "acme-access",
			});
			await t.addAccount("google", {
				refreshToken: "google-refresh",
				accessToken: "google-access",
			});

			const res = await t.client.deleteUser({}, { headers: t.headers });

			expect(res.data?.success).toBe(true);
			expect(revokedTokens()).toEqual([
				`${ACME_REVOKE_URL} acme-access`,
				`${ACME_REVOKE_URL} acme-refresh`,
				`${GOOGLE_REVOKE_URL} google-access`,
				`${GOOGLE_REVOKE_URL} google-refresh`,
			]);
			expect(await t.providerIds()).toEqual([]);
			expect(await t.context.internalAdapter.findUserById(t.userId)).toBeNull();
		});

		it("revokes accounts past the first page", async () => {
			const t = await setup();
			onRevoke(ACME_REVOKE_URL);
			const tokens = Array.from({ length: 205 }, (_, i) => `access-${i}`);
			for (const accessToken of tokens) {
				await t.addAccount("acme", { accessToken });
			}

			const res = await t.client.deleteUser({}, { headers: t.headers });

			expect(res.data?.success).toBe(true);
			expect(requests).toHaveLength(tokens.length);
			expect(new Set(requests.map((r) => r.body.token))).toEqual(
				new Set(tokens),
			);
			expect(
				await t.context.adapter.count({
					model: "account",
					where: [{ field: "userId", value: t.userId }],
				}),
			).toBe(0);
		});

		it("revokes nothing when beforeDelete stops the deletion", async () => {
			const t = await setup({
				user: {
					deleteUser: {
						enabled: true,
						beforeDelete: async () => {
							throw new Error("not allowed");
						},
					},
				},
			});
			onRevoke(ACME_REVOKE_URL);
			await t.addAccount("acme");

			const res = await t.client.deleteUser({}, { headers: t.headers });

			expect(res.error).not.toBeNull();
			expect(requests).toEqual([]);
			expect(await t.providerIds()).toEqual(["acme", "credential"]);
		});

		it("revokes and deletes the signed-in user when beforeDelete changes the ID", async () => {
			let otherId = "";
			const t = await setup({
				user: {
					deleteUser: {
						enabled: true,
						beforeDelete: async (user) => {
							user.id = otherId;
						},
					},
				},
			});
			onRevoke(ACME_REVOKE_URL);
			const other = await t.context.internalAdapter.createUser(
				{ name: "Other", email: "other@example.com" },
				{ method: "test" },
			);
			otherId = other.id;
			await t.addAccount("acme");
			await t.addAccount("acme", { accessToken: "other-access" }, other.id);

			const res = await t.client.deleteUser({}, { headers: t.headers });

			expect(res.data?.success).toBe(true);
			expect(requests.map((r) => r.body.token)).toEqual([
				REFRESH_TOKEN,
				ACCESS_TOKEN,
			]);
			expect(await t.context.internalAdapter.findUserById(t.userId)).toBeNull();
			expect(
				await t.context.internalAdapter.findUserById(other.id),
			).not.toBeNull();
			expect(
				await t.context.internalAdapter.findAccounts(other.id),
			).toHaveLength(1);
		});

		it("deletes the user when the accounts cannot be loaded", async () => {
			const t = await setup();
			await t.addAccount("acme");
			const findMany = t.context.adapter.findMany;
			let failedReads = 0;
			vi.spyOn(t.context.adapter, "findMany").mockImplementation((data) => {
				if (data.model === "account" && failedReads === 0) {
					failedReads++;
					return Promise.reject(new Error("read failed"));
				}
				return findMany(data);
			});

			const res = await t.client.deleteUser({}, { headers: t.headers });

			expect(failedReads).toBe(1);
			expect(res.data?.success).toBe(true);
			expect(t.revocationLogs()).toHaveLength(1);
			expect(await t.context.internalAdapter.findUserById(t.userId)).toBeNull();
		});

		it("revokes the tokens of a user an admin removes", async () => {
			const t = await setup();
			onRevoke(ACME_REVOKE_URL);
			await t.context.internalAdapter.updateUser(t.userId, { role: "admin" });
			const target = await t.context.internalAdapter.createUser(
				{ name: "Target", email: "target@example.com" },
				{ method: "test" },
			);
			await t.addAccount("acme", undefined, target.id);

			const res = await t.client.admin.removeUser(
				{ userId: target.id },
				{ headers: t.headers },
			);

			expect(res.data?.success).toBe(true);
			expect(requests.map((r) => r.body.token)).toEqual([
				REFRESH_TOKEN,
				ACCESS_TOKEN,
			]);
			expect(
				await t.context.internalAdapter.findUserById(target.id),
			).toBeNull();
		});

		it("revokes an account linked while an admin removes the user", async () => {
			const t = await setup();
			await t.context.internalAdapter.updateUser(t.userId, { role: "admin" });
			const target = await t.context.internalAdapter.createUser(
				{ name: "Target", email: "target@example.com" },
				{ method: "test" },
			);
			await t.addAccount("acme", { accessToken: ACCESS_TOKEN }, target.id);
			onRevoke(GOOGLE_REVOKE_URL);
			onRevoke(ACME_REVOKE_URL, async () => {
				await t.addAccount(
					"google",
					{ accessToken: "linked-meanwhile" },
					target.id,
				);
				return new HttpResponse(null);
			});

			const res = await t.client.admin.removeUser(
				{ userId: target.id },
				{ headers: t.headers },
			);

			expect(res.data?.success).toBe(true);
			expect(revokedTokens()).toEqual([
				`${ACME_REVOKE_URL} ${ACCESS_TOKEN}`,
				`${GOOGLE_REVOKE_URL} linked-meanwhile`,
			]);
			expect(await t.context.internalAdapter.findAccounts(target.id)).toEqual(
				[],
			);
		});

		it("revokes the tokens of an anonymous user that deletes itself", async () => {
			const t = await setup();
			onRevoke(ACME_REVOKE_URL);
			await t.context.internalAdapter.updateUser(t.userId, {
				isAnonymous: true,
			});
			await t.addAccount("acme");

			const res = await t.auth.api.deleteAnonymousUser({ headers: t.headers });

			expect(res?.success).toBe(true);
			expect(requests.map((r) => r.body.token)).toEqual([
				REFRESH_TOKEN,
				ACCESS_TOKEN,
			]);
			expect(await t.providerIds()).toEqual([]);
		});

		describe("anonymous user that links to a new user", () => {
			async function linkAnonymousUser(anonymousOptions?: AnonymousOptions) {
				const t = await setup({ anonymousOptions });
				onRevoke(ACME_REVOKE_URL);
				await t.context.internalAdapter.updateUser(t.userId, {
					isAnonymous: true,
				});
				await t.addAccount("acme");

				const signedUp = await t.client.signUp.email(
					{ name: "New", email: "new@test.com", password: "password123" },
					{ headers: t.headers },
				);
				const newUserId = signedUp.data!.user.id;
				expect(newUserId).not.toBe(t.userId);
				return { ...t, newUserId };
			}

			it("revokes its tokens when it is deleted", async () => {
				const t = await linkAnonymousUser();

				expect(requests.map((r) => r.body.token)).toEqual([
					REFRESH_TOKEN,
					ACCESS_TOKEN,
				]);
				expect(await t.providerIds()).toEqual([]);
				expect(
					await t.context.internalAdapter.findUserById(t.userId),
				).toBeNull();
			});

			it("keeps the tokens of an account that onLinkAccount moves", async () => {
				const t = await linkAnonymousUser({
					onLinkAccount: async ({ anonymousUser, newUser, ctx }) => {
						await ctx.context.adapter.updateMany({
							model: "account",
							where: [
								{ field: "userId", value: anonymousUser.user.id },
								{ field: "providerId", value: "acme" },
							],
							update: { userId: newUser.user.id },
						});
					},
				});

				expect(requests).toEqual([]);
				const accounts = await t.context.internalAdapter.findAccounts(
					t.newUserId,
				);
				expect(accounts.map((a) => a.providerId).sort()).toEqual([
					"acme",
					"credential",
				]);
				expect(
					await t.context.internalAdapter.findUserById(t.userId),
				).toBeNull();
			});

			it("revokes nothing when disableDeleteAnonymousUser keeps it", async () => {
				const t = await linkAnonymousUser({ disableDeleteAnonymousUser: true });

				expect(requests).toEqual([]);
				expect(await t.providerIds()).toEqual(["acme", "credential"]);
			});
		});
	});

	describe("google", () => {
		it("posts only the token to Google's revocation endpoint", async () => {
			const t = await setup();
			onRevoke(GOOGLE_REVOKE_URL);
			const linked = await t.addAccount("google");

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests.map((r) => r.body)).toEqual([
				{ token: REFRESH_TOKEN },
				{ token: ACCESS_TOKEN },
			]);
			expect(requests[0]!.headers.get("content-type")).toContain(
				"application/x-www-form-urlencoded",
			);
		});

		it("treats the access token already revoked with its grant as done", async () => {
			const t = await setup();
			onRevoke(GOOGLE_REVOKE_URL, ({ token }) =>
				token === ACCESS_TOKEN
					? HttpResponse.json({ error: "invalid_token" }, { status: 400 })
					: HttpResponse.json({}),
			);
			const linked = await t.addAccount("google");

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests).toHaveLength(2);
			expect(t.revocationLogs()).toEqual([]);
		});
	});

	describe("generic-oauth", () => {
		it("sends nothing without revocationUrl", async () => {
			const t = await setup({ config: { ...acme, revocationUrl: undefined } });
			const provider = t.context.socialProviders.find((p) => p.id === "acme");
			expect(provider).toBeDefined();
			expect(provider?.revokeToken).toBeUndefined();
			const linked = await t.addAccount("acme");

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(await t.providerIds()).toEqual(["credential"]);
			expect(t.revocationLogs()).toEqual([]);
		});

		it("authenticates with basic credentials and sends authorizationHeaders", async () => {
			const t = await setup({
				config: {
					...acme,
					// Reserved characters must be form-encoded before base64 (RFC 6749 section 2.3.1).
					clientId: "acme+id:1/a",
					clientSecret: "s+cr:e/t",
					authentication: "basic",
					authorizationHeaders: { "X-Acme": "staging" },
				},
			});
			onRevoke(ACME_REVOKE_URL);
			const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests).toHaveLength(1);
			expect(requests[0]!.body).toEqual({
				token: ACCESS_TOKEN,
				token_type_hint: "access_token",
			});
			expect(requests[0]!.headers.get("authorization")).toBe(
				`Basic ${btoa("acme%2Bid%3A1%2Fa:s%2Bcr%3Ae%2Ft")}`,
			);
			expect(requests[0]!.headers.get("x-acme")).toBe("staging");
		});

		it("signs the client assertion for the token endpoint", async () => {
			const getClientAssertion = vi.fn(async () => "signed-assertion");
			const t = await setup({
				config: {
					...acme,
					clientSecret: undefined,
					tokenEndpointAuth: { method: "private_key_jwt", getClientAssertion },
				},
			});
			onRevoke(ACME_REVOKE_URL);
			const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(getClientAssertion).toHaveBeenCalledWith(
				expect.objectContaining({ tokenEndpoint: acme.tokenUrl }),
			);
			expect(requests.map((r) => r.body)).toEqual([
				{
					token: ACCESS_TOKEN,
					token_type_hint: "access_token",
					client_id: "acme-id",
					client_assertion: "signed-assertion",
					client_assertion_type:
						"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
				},
			]);
		});

		it("tells a custom auth hook that the request is a revocation", async () => {
			const seen: unknown[] = [];
			const t = await setup({
				config: {
					...acme,
					tokenEndpointAuth: {
						method: "custom",
						customizeRequest: ({ endpointType, tokenEndpoint, headers }) => {
							seen.push({ endpointType, tokenEndpoint });
							headers.Authorization = "Acme signed";
						},
					},
				},
			});
			onRevoke(ACME_REVOKE_URL);
			const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(seen).toEqual([
				{ endpointType: "revocation", tokenEndpoint: acme.tokenUrl },
			]);
			expect(requests).toHaveLength(1);
			expect(requests[0]!.headers.get("authorization")).toBe("Acme signed");
		});

		it("does not follow a redirect from the revocation endpoint", async () => {
			const t = await setup();
			const elsewhere = "https://elsewhere.test/revoke";
			onRevoke(elsewhere);
			onRevoke(ACME_REVOKE_URL, () => HttpResponse.redirect(elsewhere, 307));
			const linked = await t.addAccount("acme", { accessToken: ACCESS_TOKEN });

			expect((await t.unlink(linked.id)).data?.status).toBe(true);
			expect(requests.map((r) => r.url)).toEqual([ACME_REVOKE_URL]);
			expect(t.revocationLogs()).toHaveLength(1);
		});
	});
});
