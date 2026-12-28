import {
	authorizationCodeRequest,
	createAuthorizationURL,
	refreshAccessTokenRequest,
} from "@better-auth/core/oauth2";
import { memoryAdapter } from "better-auth/adapters/memory";
import { generateRandomString } from "better-auth/crypto";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { oauthProviderClient } from "./client";
import { oauthProvider } from "./oauth";
import type { OAuthOptions, Scope } from "./types";

/** Lets a test fail the next replay record encryption. */
const encryption = vi.hoisted(() => ({ failNext: false }));
vi.mock("better-auth/crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("better-auth/crypto")>();
	return {
		...actual,
		symmetricEncrypt: (...args: Parameters<typeof actual.symmetricEncrypt>) => {
			if (!encryption.failNext) return actual.symmetricEncrypt(...args);
			encryption.failNext = false;
			return Promise.reject(new Error("encryption failed"));
		},
	};
});

const baseURL = "http://localhost:3000";
const redirectURI = "http://localhost:5000/api/auth/callback/test";
const resource = "https://api.example.com";

type TokenResponse = {
	access_token?: string;
	refresh_token?: string;
};

type RefreshRow = {
	id: string;
	authorizationCodeId?: string | null;
	revoked?: Date | null;
	rotationReplayResponse?: string | null;
	rotationReplayExpiresAt?: Date | null;
};

async function setup(options: Partial<OAuthOptions<Scope[]>> = {}) {
	const database: Record<string, Record<string, unknown>[]> = {
		account: [],
		jwks: [],
		oauthAccessToken: [],
		oauthClient: [],
		oauthClientAssertion: [],
		oauthClientResource: [],
		oauthConsent: [],
		oauthRefreshToken: [],
		oauthResource: [],
		session: [],
		user: [],
		verification: [],
	};
	const { auth, client, signInWithTestUser } = await getTestInstance(
		{
			baseURL,
			database: memoryAdapter(database),
			plugins: [
				jwt({ jwt: { issuer: baseURL } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resource],
					enforcePerClientResources: false,
					...options,
				}),
			],
		},
		{ clientOptions: { plugins: [oauthProviderClient()] } },
	);
	const { headers } = await signInWithTestUser();
	const oauthClient = await auth.api.adminCreateOAuthClient({
		headers,
		body: {
			token_endpoint_auth_method: "client_secret_post",
			grant_types: ["authorization_code", "refresh_token"],
			redirect_uris: [redirectURI],
			application_type: "native",
			skip_consent: true,
		},
	});
	const clientOptions = {
		clientId: oauthClient.client_id,
		clientSecret: oauthClient.client_secret!,
		redirectURI,
	};
	const context = await auth.$context;

	/** Completes an authorization code grant and returns its refresh token. */
	async function authorize() {
		const codeVerifier = generateRandomString(32);
		const url = await createAuthorizationURL({
			id: "test",
			options: clientOptions,
			redirectURI: "",
			authorizationEndpoint: `${baseURL}/api/auth/oauth2/authorize`,
			state: "123",
			scopes: ["openid", "offline_access"],
			codeVerifier,
		});
		let location = "";
		await client.$fetch(url.toString(), {
			headers,
			onError(response) {
				location = response.response.headers.get("Location") || "";
			},
		});
		const request = await authorizationCodeRequest({
			code: new URL(location).searchParams.get("code")!,
			codeVerifier,
			redirectURI,
			options: clientOptions,
		});
		const tokens = await client.$fetch<TokenResponse>("/oauth2/token", {
			method: "POST",
			...request,
		});
		expect(tokens.data?.refresh_token).toBeDefined();
		return tokens.data!.refresh_token!;
	}

	async function refresh(
		refreshToken: string,
		params: { resource?: string; clientSecret?: string } = {},
	) {
		const request = await refreshAccessTokenRequest({
			refreshToken,
			options: {
				...clientOptions,
				clientSecret: params.clientSecret ?? clientOptions.clientSecret,
			},
			resource: params.resource,
		});
		return client.$fetch<TokenResponse>("/oauth2/token", {
			method: "POST",
			...request,
		});
	}

	/** Refreshes and returns the new refresh token. */
	async function rotate(refreshToken: string) {
		const rotated = await refresh(refreshToken);
		expect(rotated.error).toBeNull();
		return rotated.data!.refresh_token!;
	}

	return {
		auth,
		client,
		context,
		database,
		oauthClient,
		authorize,
		refresh,
		rotate,
		refreshRows: () => database.oauthRefreshToken as unknown as RefreshRow[],
	};
}

type Adapter = Awaited<ReturnType<typeof setup>>["context"]["adapter"];

/** Fails the next insert into `model`. */
function failNextInsert(adapter: Adapter, model: string) {
	const create = adapter.create.bind(adapter);
	let failed = false;
	const spy = vi.spyOn(adapter, "create");
	spy.mockImplementation((async (...args: Parameters<typeof create>) => {
		if (!failed && args[0].model === model) {
			failed = true;
			throw new Error("insert failed");
		}
		return create(...args);
	}) as never);
	onTestFinished(() => spy.mockRestore());
	return { hasFailed: () => failed };
}

/** Holds reads of `model` until released, and records the models read. */
function holdReads(adapter: Adapter, model: string) {
	const findOne = adapter.findOne.bind(adapter);
	const reads: string[] = [];
	const released = Promise.withResolvers<void>();
	const spy = vi.spyOn(adapter, "findOne");
	spy.mockImplementation((async (...args: Parameters<typeof findOne>) => {
		reads.push(args[0].model);
		if (args[0].model === model) await released.promise;
		return findOne(...args);
	}) as never);
	onTestFinished(() => {
		released.resolve();
		spy.mockRestore();
	});
	return { reads, release: released.resolve };
}

/**
 * @see https://github.com/better-auth/better-auth/issues/12168
 */
describe("refresh_token grant reads", () => {
	it("looks up the refresh token while the client is still being read", async () => {
		const { context, authorize, refresh } = await setup();
		const token = await authorize();
		const held = holdReads(context.adapter, "oauthClient");

		const refreshing = refresh(token);
		await vi.waitFor(() => expect(held.reads).toContain("oauthClient"));
		await vi.waitFor(() => expect(held.reads).toContain("oauthRefreshToken"));
		held.release();

		expect((await refreshing).error).toBeNull();
	});

	it("reports a client error before a refresh token error", async () => {
		const decrypt = vi.fn(async () => {
			throw new Error("cannot decode");
		});
		const { refresh } = await setup({
			formatRefreshToken: { encrypt: (token) => token, decrypt },
		});

		const result = await refresh("unknown", { clientSecret: "wrong" });

		expect(decrypt).toHaveBeenCalledOnce();
		expect(result.error).toMatchObject({
			error: "invalid_client",
		});
	});

	it("resolves the resource policy while the user is still being read", async () => {
		const { context, authorize, refresh } = await setup();
		const token = await authorize();
		const findUserById = context.internalAdapter.findUserById;
		const userRead = Promise.withResolvers<void>();
		const spy = vi
			.spyOn(context.internalAdapter, "findUserById")
			.mockImplementation(async (id) => {
				await userRead.promise;
				return findUserById(id);
			});
		onTestFinished(() => {
			userRead.resolve();
			spy.mockRestore();
		});
		const { reads } = holdReads(context.adapter, "none");

		const refreshing = refresh(token, { resource });
		await vi.waitFor(() => expect(reads).toContain("oauthResource"));
		userRead.resolve();

		expect((await refreshing).error).toBeNull();
		// Issuance reuses the policy instead of resolving it again.
		expect(reads.filter((model) => model === "oauthResource")).toHaveLength(1);
	});

	it("reports a missing user before a resource policy error", async () => {
		const { context, authorize, refresh } = await setup();
		const token = await authorize();
		const spy = vi
			.spyOn(context.internalAdapter, "findUserById")
			.mockResolvedValue(null);
		onTestFinished(() => spy.mockRestore());

		const missingUser = await refresh(token, {
			resource: "https://unknown.example.com",
		});
		expect(missingUser.error).toMatchObject({
			error_description: "user not found",
		});

		spy.mockRestore();
		const policyError = await refresh(token, {
			resource: "https://unknown.example.com",
		});
		expect(policyError.error).toMatchObject({ error: "invalid_target" });
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12168
 */
describe("refresh token rotation write", () => {
	it("consumes the token and stores its replay record in one write", async () => {
		const { context, authorize, refresh, refreshRows } = await setup({
			refreshTokenReuseInterval: 30,
		});
		const token = await authorize();
		const incrementOne = vi.spyOn(context.adapter, "incrementOne");
		const update = vi.spyOn(context.adapter, "update");
		onTestFinished(() => {
			incrementOne.mockRestore();
			update.mockRestore();
		});

		expect((await refresh(token)).error).toBeNull();

		const rotations = incrementOne.mock.calls.filter(
			([call]) => call.model === "oauthRefreshToken",
		);
		expect(rotations).toHaveLength(1);
		expect(rotations[0]![0].set).toMatchObject({
			revoked: expect.any(Date),
			rotatedAt: expect.any(Date),
			rotationReplayExpiresAt: expect.any(Date),
			rotationReplayResponse: expect.any(String),
		});
		expect(
			update.mock.calls.filter(([call]) => call.model === "oauthRefreshToken"),
		).toHaveLength(0);
		expect(refreshRows()).toHaveLength(2);
	});

	it("keeps the presented token usable when storing its replacement fails", async () => {
		const { context, authorize, refresh, refreshRows } = await setup();
		const token = await authorize();
		const insert = failNextInsert(context.adapter, "oauthRefreshToken");

		expect((await refresh(token)).error).toMatchObject({ status: 500 });
		expect(insert.hasFailed()).toBe(true);
		expect(refreshRows()).toHaveLength(1);
		expect(refreshRows()[0]!.revoked ?? null).toBeNull();

		expect((await refresh(token)).error).toBeNull();
	});

	it("removes the replacement when storing the access token fails", async () => {
		const { context, database, authorize, refresh, refreshRows } =
			await setup();
		const token = await authorize();
		const accessTokenCount = database.oauthAccessToken!.length;
		const insert = failNextInsert(context.adapter, "oauthAccessToken");

		expect((await refresh(token)).error).toMatchObject({ status: 500 });
		expect(insert.hasFailed()).toBe(true);
		expect(refreshRows()).toHaveLength(1);
		expect(database.oauthAccessToken).toHaveLength(accessTokenCount);

		expect((await refresh(token)).error).toBeNull();
	});

	it("removes a replacement still being stored when signing the access token fails", async () => {
		let failClaims = false;
		const { context, authorize, refresh, refreshRows } = await setup({
			// Not serializable, so signing the JWT access token throws.
			customAccessTokenClaims: () => (failClaims ? { broken: 1n } : {}),
		});
		const token = await authorize();
		const create = context.adapter.create.bind(context.adapter);
		let stored = false;
		const spy = vi.spyOn(context.adapter, "create");
		spy.mockImplementation((async (...args: Parameters<typeof create>) => {
			if (args[0].model !== "oauthRefreshToken") return create(...args);
			await new Promise((resolve) => setTimeout(resolve, 50));
			const row = await create(...args);
			stored = true;
			return row;
		}) as never);
		onTestFinished(() => spy.mockRestore());

		failClaims = true;
		expect((await refresh(token, { resource })).error).toMatchObject({
			status: 500,
		});
		expect(stored).toBe(true);
		expect(refreshRows()).toHaveLength(1);

		failClaims = false;
		expect((await refresh(token, { resource })).error).toBeNull();
	});

	it("removes the tokens of a rotation that loses the race", async () => {
		const { context, database, authorize, refresh, refreshRows } =
			await setup();
		const token = await authorize();
		const incrementOne = context.adapter.incrementOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const spy = vi.spyOn(context.adapter, "incrementOne");
		spy.mockImplementationOnce((async (
			...args: Parameters<typeof incrementOne>
		) => {
			reached.resolve();
			await released.promise;
			return incrementOne(...args);
		}) as never);
		onTestFinished(() => {
			released.resolve();
			spy.mockRestore();
		});

		const losing = refresh(token);
		await reached.promise;
		const won = await refresh(token);
		// The loser's replacement is stored but not issued.
		expect(refreshRows()).toHaveLength(3);
		released.resolve();

		expect((await losing).error).toMatchObject({ error: "invalid_grant" });
		expect(refreshRows()).toHaveLength(2);
		const ids = refreshRows().map((row) => row.id);
		for (const accessToken of database.oauthAccessToken!) {
			expect(ids).toContain(accessToken.refreshId);
		}
		expect((await refresh(won.data!.refresh_token!)).error).toBeNull();
	});

	it("removes the replacement when the rotation write fails before it applies", async () => {
		const { context, database, authorize, refresh, refreshRows } =
			await setup();
		const token = await authorize();
		const accessTokenCount = database.oauthAccessToken!.length;
		const spy = vi.spyOn(context.adapter, "incrementOne");
		spy.mockImplementationOnce((async () => {
			throw new Error("connection lost");
		}) as never);
		onTestFinished(() => spy.mockRestore());

		expect((await refresh(token)).error).toMatchObject({ status: 500 });
		expect(spy).toHaveBeenCalled();
		expect(refreshRows()).toHaveLength(1);
		expect(database.oauthAccessToken).toHaveLength(accessTokenCount);

		expect((await refresh(token)).error).toBeNull();
	});

	it("removes the tokens of a race loser whose replay record could not be encrypted", async () => {
		const { context, database, authorize, refresh, refreshRows } = await setup({
			refreshTokenReuseInterval: 30,
		});
		const token = await authorize();
		encryption.failNext = true;
		const incrementOne = context.adapter.incrementOne.bind(context.adapter);
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const spy = vi.spyOn(context.adapter, "incrementOne");
		spy.mockImplementationOnce((async (
			...args: Parameters<typeof incrementOne>
		) => {
			reached.resolve();
			await released.promise;
			return incrementOne(...args);
		}) as never);
		const error = vi
			.spyOn(context.logger, "error")
			.mockImplementation(() => undefined);
		onTestFinished(() => {
			released.resolve();
			spy.mockRestore();
			error.mockRestore();
			encryption.failNext = false;
		});

		const losing = refresh(token);
		await reached.promise;
		expect(encryption.failNext).toBe(false);
		expect(error).toHaveBeenCalledWith(
			"failed to encrypt refresh token rotation replay",
			expect.anything(),
		);
		const won = await refresh(token);
		expect(won.error).toBeNull();
		expect(refreshRows()).toHaveLength(3);
		released.resolve();

		expect((await losing).error).toMatchObject({ error: "invalid_grant" });
		expect(refreshRows()).toHaveLength(2);
		const ids = refreshRows().map((row) => row.id);
		for (const accessToken of database.oauthAccessToken!) {
			expect(ids).toContain(accessToken.refreshId);
		}
	});

	it("keeps a replayable replacement when the rotation write fails after it applied", async () => {
		const { context, authorize, refresh } = await setup({
			refreshTokenReuseInterval: 30,
		});
		const token = await authorize();
		const incrementOne = context.adapter.incrementOne.bind(context.adapter);
		const spy = vi.spyOn(context.adapter, "incrementOne");
		spy.mockImplementationOnce((async (
			...args: Parameters<typeof incrementOne>
		) => {
			await incrementOne(...args);
			throw new Error("connection lost");
		}) as never);
		const error = vi
			.spyOn(context.logger, "error")
			.mockImplementation(() => undefined);
		onTestFinished(() => {
			spy.mockRestore();
			error.mockRestore();
		});

		expect((await refresh(token)).error).toMatchObject({
			error: "invalid_grant",
		});
		const replayed = await refresh(token);
		expect(replayed.error).toBeNull();
		expect((await refresh(replayed.data!.refresh_token!)).error).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12168
 */
describe("onRefreshTokenReuse", () => {
	it("receives the client and the reused token", async () => {
		const onRefreshTokenReuse = vi.fn(() => false);
		const { oauthClient, authorize, refresh, rotate, refreshRows } =
			await setup({ onRefreshTokenReuse });
		const token = await authorize();
		await rotate(token);
		expect(onRefreshTokenReuse).not.toHaveBeenCalled();
		const reusedRow = refreshRows().find((row) => row.revoked)!;

		expect((await refresh(token)).error).toMatchObject({
			error: "invalid_grant",
		});

		expect(onRefreshTokenReuse).toHaveBeenCalledExactlyOnceWith({
			ctx: expect.objectContaining({ path: "/oauth2/token" }),
			client: expect.objectContaining({ clientId: oauthClient.client_id }),
			refreshToken: expect.objectContaining({ id: reusedRow.id }),
		});
	});

	it("lets the callback revoke only the reused token's grant", async () => {
		const { database, authorize, refresh, rotate } = await setup({
			async onRefreshTokenReuse({ ctx, refreshToken }) {
				if (!refreshToken.authorizationCodeId) return false;
				const where = [
					{
						field: "authorizationCodeId",
						value: refreshToken.authorizationCodeId,
					},
				];
				const { adapter } = ctx.context;
				await adapter.deleteMany({ model: "oauthAccessToken", where });
				await adapter.deleteMany({ model: "oauthRefreshToken", where });
				return true;
			},
		});
		const reused = await authorize();
		const other = await authorize();
		const replacement = await rotate(reused);

		expect((await refresh(reused)).error).toMatchObject({
			error: "invalid_grant",
		});

		expect((await refresh(replacement)).error).toMatchObject({
			error: "invalid_grant",
		});
		expect(database.oauthRefreshToken).toHaveLength(1);
		expect((await refresh(other)).error).toBeNull();
	});

	it.each([
		["returns false", () => false],
		[
			"throws",
			() => {
				throw new Error("hook failed");
			},
		],
	])("revokes the family when the callback %s", async (_, callback) => {
		const onRefreshTokenReuse = vi.fn(callback);
		const { context, authorize, refresh, rotate, refreshRows } = await setup({
			onRefreshTokenReuse,
		});
		const error = vi
			.spyOn(context.logger, "error")
			.mockImplementation(() => undefined);
		onTestFinished(() => error.mockRestore());
		const token = await authorize();
		await rotate(token);

		expect((await refresh(token)).error).toMatchObject({
			error: "invalid_grant",
		});

		expect(onRefreshTokenReuse).toHaveBeenCalledOnce();
		expect(refreshRows()).toHaveLength(0);
	});

	it("runs only after the reuse interval ends", async () => {
		const onRefreshTokenReuse = vi.fn(() => true);
		const { authorize, refresh, rotate, refreshRows } = await setup({
			onRefreshTokenReuse,
			refreshTokenReuseInterval: 30,
		});
		const token = await authorize();
		await rotate(token);

		expect((await refresh(token)).error).toBeNull();
		expect(onRefreshTokenReuse).not.toHaveBeenCalled();

		refreshRows().find((row) => row.revoked)!.rotationReplayExpiresAt =
			new Date(0);
		expect((await refresh(token)).error).toMatchObject({
			error: "invalid_grant",
		});
		expect(onRefreshTokenReuse).toHaveBeenCalledOnce();
		expect(refreshRows()).toHaveLength(2);
	});
});
