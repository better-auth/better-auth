import { betterFetch } from "@better-fetch/fetch";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getTestInstance } from "better-auth/test";
import { exportJWK, generateKeyPair } from "jose";
import { OAuth2Server } from "oauth2-mock-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sso } from ".";
import { ssoClient } from "./client";
import type { SSOOptions } from "./types";

const PORT = 8096;
const server = new OAuth2Server();
const issuer = `http://localhost:${PORT}`;
let tokenRequestSecrets: string[] = [];
// The mock IdP signs an access token and an ID token per token request.
const seenTokenRequests = new WeakSet<object>();

server.service.on("beforeTokenSigning", (token, req) => {
	token.payload.sub = "client-secret-storage";
	token.payload.email = "storage-user@client-secret.test";
	token.payload.email_verified = true;
	token.payload.name = "Storage User";
	const authorization = req.headers.authorization;
	if (!seenTokenRequests.has(req) && authorization?.startsWith("Basic ")) {
		seenTokenRequests.add(req);
		const decoded = atob(authorization.slice("Basic ".length));
		const secret = decoded.slice(decoded.indexOf(":") + 1);
		tokenRequestSecrets.push(decodeURIComponent(secret));
	}
});

server.service.on("beforeUserinfo", (userInfoResponse) => {
	userInfoResponse.body = {
		sub: "client-secret-storage",
		email: "storage-user@client-secret.test",
		email_verified: true,
		name: "Storage User",
	};
	userInfoResponse.statusCode = 200;
});

beforeAll(async () => {
	await server.issuer.keys.generate("RS256");
	await server.start(PORT, "localhost");
});

afterAll(async () => {
	await server.stop().catch(() => {});
});

function oidcConfig(clientSecret: string) {
	return {
		clientId: "storage-client",
		clientSecret,
		authorizationEndpoint: `${issuer}/authorize`,
		tokenEndpoint: `${issuer}/token`,
		jwksEndpoint: `${issuer}/jwks`,
		discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
		mapping: {
			email: "email",
			emailVerified: "email_verified",
			name: "name",
		},
	};
}

function createDatabase() {
	return {
		user: [],
		session: [],
		account: [],
		verification: [],
		ssoProvider: [],
		ssoDomainClaim: [],
	} as Record<string, Record<string, unknown>[]>;
}

async function createInstance(
	db: Record<string, Record<string, unknown>[]>,
	options: SSOOptions,
	config: {
		disableTestUser?: boolean;
		log?: (level: string, message: string, ...args: unknown[]) => void;
		secrets?: Array<{ version: number; value: string }>;
	} = {},
) {
	return getTestInstance(
		{
			database: memoryAdapter(db),
			trustedOrigins: [issuer],
			plugins: [sso(options)],
			...(config.log && { logger: { log: config.log } }),
			...(config.secrets && { secrets: config.secrets }),
		},
		{
			disableTestUser: config.disableTestUser,
			clientOptions: { plugins: [ssoClient()] },
		},
	);
}

function storedOIDCConfig(
	db: Record<string, Record<string, unknown>[]>,
	providerId: string,
) {
	const row = db.ssoProvider!.find((p) => p.providerId === providerId);
	return row?.oidcConfig as string;
}

async function signInThroughProvider(
	instance: Awaited<ReturnType<typeof createInstance>>,
	providerId: string,
) {
	const headers = new Headers();
	const res = await instance.client.signIn.sso({
		providerId,
		callbackURL: "/dashboard",
		fetchOptions: { throw: true, onSuccess: instance.cookieSetter(headers) },
	});
	let location: string | null = null;
	await betterFetch(res.url, {
		method: "GET",
		redirect: "manual",
		onError(context) {
			location = context.response.headers.get("location");
		},
	});
	if (!location) throw new Error("No redirect location from the IdP");
	let callbackURL = "";
	await betterFetch(location, {
		method: "GET",
		customFetchImpl: instance.customFetchImpl,
		headers,
		onError(context) {
			callbackURL = context.response.headers.get("location") || "";
		},
	});
	return callbackURL;
}

/**
 * @see https://github.com/better-auth/better-auth/issues/4291
 */
describe("storeClientSecret", () => {
	it("stores an encrypted secret and sends the original one to the token endpoint", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		const instance = await createInstance(db, {
			storeClientSecret: "encrypted",
		});
		const { headers } = await instance.signInWithTestUser();
		const registered = await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "encrypted-provider",
				oidcConfig: oidcConfig("plaintext-client-secret"),
			},
			headers,
		});

		expect(registered.oidcConfig?.clientSecret).toBe("plaintext-client-secret");
		const stored = storedOIDCConfig(db, "encrypted-provider");
		expect(stored).not.toContain("plaintext-client-secret");
		expect(JSON.parse(stored).clientSecret).toEqual({
			v: 1,
			codec: "better-auth",
			value: expect.any(String),
		});

		const callbackURL = await signInThroughProvider(
			instance,
			"encrypted-provider",
		);
		expect(callbackURL).toContain("/dashboard");
		expect(tokenRequestSecrets).toEqual(["plaintext-client-secret"]);
	});

	it("reads a plaintext secret stored before encryption was enabled and encrypts it on the next update", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		const plain = await createInstance(db, {});
		const { headers } = await plain.signInWithTestUser();
		// A plaintext secret that looks like a Better Auth ciphertext is still plaintext.
		const legacySecret = "$ba$1$legacy-plaintext-secret";
		await plain.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "legacy-provider",
				oidcConfig: oidcConfig(legacySecret),
			},
			headers,
		});
		expect(
			JSON.parse(storedOIDCConfig(db, "legacy-provider")).clientSecret,
		).toBe(legacySecret);

		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		expect(await signInThroughProvider(encrypted, "legacy-provider")).toContain(
			"/dashboard",
		);
		expect(
			JSON.parse(storedOIDCConfig(db, "legacy-provider")).clientSecret,
		).toBe(legacySecret);

		await encrypted.auth.api.updateSSOProvider({
			body: {
				providerId: "legacy-provider",
				oidcConfig: { scopes: ["openid", "email", "profile"] },
			},
			headers,
		});
		const stored = storedOIDCConfig(db, "legacy-provider");
		expect(stored).not.toContain("legacy-plaintext-secret");
		expect(JSON.parse(stored).clientSecret).toMatchObject({
			v: 1,
			codec: "better-auth",
		});

		expect(await signInThroughProvider(encrypted, "legacy-provider")).toContain(
			"/dashboard",
		);
		expect(tokenRequestSecrets).toEqual([legacySecret, legacySecret]);
	});

	it("uses custom encrypt and decrypt functions and keeps their output apart from built-in ciphertext", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		let decryptCalls = 0;
		const custom: SSOOptions["storeClientSecret"] = {
			encrypt: (secret) => `kms:${[...secret].reverse().join("")}`,
			decrypt: (stored) => {
				decryptCalls++;
				return [...stored.slice("kms:".length)].reverse().join("");
			},
		};
		const instance = await createInstance(db, { storeClientSecret: custom });
		const { headers } = await instance.signInWithTestUser();
		await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "custom-provider",
				oidcConfig: oidcConfig("custom-client-secret"),
			},
			headers,
		});
		expect(
			JSON.parse(storedOIDCConfig(db, "custom-provider")).clientSecret,
		).toEqual({ v: 1, codec: "custom", value: "kms:terces-tneilc-motsuc" });

		expect(await signInThroughProvider(instance, "custom-provider")).toContain(
			"/dashboard",
		);
		expect(tokenRequestSecrets).toEqual(["custom-client-secret"]);
		// Only the token exchange in the callback needs the secret.
		expect(decryptCalls).toBe(1);

		// Without the custom decryptor, the old secret cannot be read, but it can
		// still be replaced with a new one.
		const withoutDecryptor = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		expect(
			await signInThroughProvider(withoutDecryptor, "custom-provider"),
		).toContain(
			"error=server_error&error_description=client_secret_unreadable",
		);
		await expect(
			withoutDecryptor.auth.api.updateSSOProvider({
				body: {
					providerId: "custom-provider",
					oidcConfig: { scopes: ["openid", "email"] },
				},
				headers,
			}),
		).rejects.toThrow("could not be read");
		await withoutDecryptor.auth.api.updateSSOProvider({
			body: {
				providerId: "custom-provider",
				oidcConfig: { clientSecret: "rotated-client-secret" },
			},
			headers,
		});
		expect(
			JSON.parse(storedOIDCConfig(db, "custom-provider")).clientSecret,
		).toMatchObject({ v: 1, codec: "better-auth" });
		expect(
			await signInThroughProvider(withoutDecryptor, "custom-provider"),
		).toContain("/dashboard");
		expect(tokenRequestSecrets).toEqual([
			"custom-client-secret",
			"rotated-client-secret",
		]);
	});

	it("logs only the name of an error thrown by a custom decryptor", async () => {
		const db = createDatabase();
		const encrypt = (secret: string) => `kms:${secret}`;
		const instance = await createInstance(db, {
			storeClientSecret: { encrypt, decrypt: (stored) => stored },
		});
		const { headers } = await instance.signInWithTestUser();
		await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "failing-decrypt-provider",
				oidcConfig: oidcConfig("failing-decrypt-secret"),
			},
			headers,
		});

		const logged: unknown[][] = [];
		const failing = await createInstance(
			db,
			{
				storeClientSecret: {
					encrypt,
					decrypt: (stored) => {
						throw new TypeError(`KMS rejected ${stored}`);
					},
				},
			},
			{
				disableTestUser: true,
				log: (_level, message, ...args) => logged.push([message, ...args]),
			},
		);
		expect(
			await signInThroughProvider(failing, "failing-decrypt-provider"),
		).toContain("error_description=client_secret_unreadable");

		const unreadable = logged.find(([message]) =>
			String(message).includes("Failed to read the OIDC client secret"),
		);
		expect(unreadable?.[0]).toContain('"failing-decrypt-provider"');
		expect(unreadable?.[0]).toContain("(TypeError)");
		const loggedText = logged
			.flat()
			.map((value) =>
				value instanceof Error
					? `${value.message} ${value.stack}`
					: String(value),
			)
			.join("\n");
		expect(loggedText).not.toContain("KMS rejected");
		expect(loggedText).not.toContain("failing-decrypt-secret");
	});

	it("logs the built-in decryption error message, not only its name", async () => {
		const db = createDatabase();
		const instance = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ secrets: [{ version: 1, value: "a".repeat(32) }] },
		);
		const { headers } = await instance.signInWithTestUser();
		await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "retired-key-provider",
				oidcConfig: oidcConfig("retired-key-secret"),
			},
			headers,
		});

		const logged: unknown[][] = [];
		const rotated = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{
				disableTestUser: true,
				secrets: [{ version: 2, value: "b".repeat(32) }],
				log: (_level, message, ...args) => logged.push([message, ...args]),
			},
		);
		expect(
			await signInThroughProvider(rotated, "retired-key-provider"),
		).toContain("error_description=client_secret_unreadable");

		const unreadable = logged.find(([message]) =>
			String(message).includes("Failed to read the OIDC client secret"),
		);
		expect(unreadable?.[0]).toContain('"retired-key-provider"');
		// An error name has no spaces; the logged cause must be the message.
		expect(unreadable?.[0]).toMatch(/\(\S+ .+\)$/);
	});

	it("keeps a secret left from client_secret_basic stored but unread at private_key_jwt sign-in", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		const { privateKey } = await generateKeyPair("RS256", {
			extractable: true,
		});
		const privateKeyJwk = await exportJWK(privateKey);
		let resolvedKeys = 0;
		const resolvePrivateKey: SSOOptions["resolvePrivateKey"] = async ({
			keyId,
		}) => {
			resolvedKeys++;
			return { privateKeyJwk, kid: keyId, algorithm: "RS256" };
		};
		const encrypt = (secret: string) => `kms:${secret}`;
		const instance = await createInstance(db, {
			storeClientSecret: {
				encrypt,
				decrypt: (stored) => stored.slice("kms:".length),
			},
			resolvePrivateKey,
		});
		const { headers } = await instance.signInWithTestUser();
		await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "switched-provider",
				oidcConfig: oidcConfig("unused-client-secret"),
			},
			headers,
		});
		await instance.auth.api.updateSSOProvider({
			body: {
				providerId: "switched-provider",
				oidcConfig: {
					tokenEndpointAuthentication: "private_key_jwt",
					privateKeyId: "switched-key",
					privateKeyAlgorithm: "RS256",
				},
			},
			headers,
		});
		expect(
			JSON.parse(storedOIDCConfig(db, "switched-provider")).clientSecret,
		).toMatchObject({ codec: "custom" });

		const failing = await createInstance(
			db,
			{
				storeClientSecret: {
					encrypt,
					decrypt: () => {
						throw new Error("KMS key removed");
					},
				},
				resolvePrivateKey,
			},
			{ disableTestUser: true },
		);
		expect(await signInThroughProvider(failing, "switched-provider")).toContain(
			"/dashboard",
		);
		expect(resolvedKeys).toBe(1);
		expect(tokenRequestSecrets).toEqual([]);

		await instance.auth.api.updateSSOProvider({
			body: {
				providerId: "switched-provider",
				oidcConfig: { scopes: ["openid", "email"] },
			},
			headers,
		});
		expect(
			JSON.parse(storedOIDCConfig(db, "switched-provider")).clientSecret,
		).toEqual({ v: 1, codec: "custom", value: "kms:unused-client-secret" });
	});

	it("keeps encrypted secrets readable after encryption is turned off", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		const encrypted = await createInstance(db, {
			storeClientSecret: "encrypted",
		});
		const { headers } = await encrypted.signInWithTestUser();
		await encrypted.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "disabled-provider",
				oidcConfig: oidcConfig("still-readable-secret"),
			},
			headers,
		});

		const plain = await createInstance(
			db,
			{ storeClientSecret: "plain" },
			{ disableTestUser: true },
		);
		expect(await signInThroughProvider(plain, "disabled-provider")).toContain(
			"/dashboard",
		);
		expect(tokenRequestSecrets).toEqual(["still-readable-secret"]);
	});
	it("keeps rejecting updates of a malformed stored OIDC config with a client error", async () => {
		const db = createDatabase();
		const instance = await createInstance(db, {
			storeClientSecret: "encrypted",
		});
		const { headers } = await instance.signInWithTestUser();
		await instance.auth.api.registerSSOProvider({
			body: {
				issuer,
				domain: "client-secret.test",
				providerId: "malformed-provider",
				oidcConfig: oidcConfig("malformed-client-secret"),
			},
			headers,
		});
		const row = db.ssoProvider!.find(
			(p) => p.providerId === "malformed-provider",
		)!;
		row.oidcConfig = "{not json";

		await expect(
			instance.auth.api.updateSSOProvider({
				body: {
					providerId: "malformed-provider",
					oidcConfig: { scopes: ["openid"] },
				},
				headers,
			}),
		).rejects.toMatchObject({ status: "BAD_REQUEST" });
	});
});

describe("migrateSSOClientSecrets", () => {
	async function registerProviders(
		db: Record<string, Record<string, unknown>[]>,
		options: SSOOptions,
		providers: Array<{ providerId: string; clientSecret: string }>,
	) {
		const instance = await createInstance(db, options);
		const { headers } = await instance.signInWithTestUser();
		for (const { providerId, clientSecret } of providers) {
			await instance.auth.api.registerSSOProvider({
				body: {
					issuer,
					domain: `${providerId}.client-secret.test`,
					providerId,
					oidcConfig: oidcConfig(clientSecret),
				},
				headers,
			});
		}
	}

	it("encrypts plaintext secrets of every owner without a session, once", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "plain" }, [
			{ providerId: "first-provider", clientSecret: "first-secret" },
			{ providerId: "second-provider", clientSecret: "second-secret" },
		]);
		db.ssoProvider![1]!.userId = "another-owner";

		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		const result = await encrypted.auth.api.migrateSSOClientSecrets({
			body: {},
		});
		expect(result).toEqual({
			scanned: 2,
			migrated: 2,
			unchanged: 0,
			failed: [],
			nextCursor: null,
		});
		for (const providerId of ["first-provider", "second-provider"]) {
			expect(JSON.parse(storedOIDCConfig(db, providerId)).clientSecret).toEqual(
				{ v: 1, codec: "better-auth", value: expect.any(String) },
			);
		}

		const rerun = await encrypted.auth.api.migrateSSOClientSecrets({
			body: {},
		});
		expect(rerun).toMatchObject({ migrated: 0, unchanged: 2 });

		expect(await signInThroughProvider(encrypted, "second-provider")).toContain(
			"/dashboard",
		);
		expect(tokenRequestSecrets).toEqual(["second-secret"]);
	});

	it("reports unreadable secrets and pages with a cursor", async () => {
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "plain" }, [
			{ providerId: "a-custom-provider", clientSecret: "custom-secret" },
			{ providerId: "b-plain-provider", clientSecret: "plain-secret" },
		]);
		const customRow = db.ssoProvider!.find(
			(row) => row.providerId === "a-custom-provider",
		)!;
		customRow.oidcConfig = JSON.stringify({
			...JSON.parse(customRow.oidcConfig as string),
			clientSecret: { v: 1, codec: "custom", value: "kms:custom-secret" },
		});
		const before = db.ssoProvider!.map((row) => row.oidcConfig);

		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		const firstPage = await encrypted.auth.api.migrateSSOClientSecrets({
			body: { limit: 1 },
		});
		expect(firstPage).toMatchObject({
			scanned: 1,
			migrated: 0,
			failed: [
				{ providerId: "a-custom-provider", reason: "client_secret_unreadable" },
			],
			nextCursor: expect.any(String),
		});
		const secondPage = await encrypted.auth.api.migrateSSOClientSecrets({
			body: { limit: 1, cursor: firstPage.nextCursor! },
		});
		expect(secondPage).toMatchObject({
			scanned: 1,
			migrated: 1,
			failed: [],
			nextCursor: expect.any(String),
		});
		expect(secondPage.nextCursor).not.toBe(firstPage.nextCursor);
		expect(storedOIDCConfig(db, "b-plain-provider")).not.toContain(
			"plain-secret",
		);
		expect(storedOIDCConfig(db, "a-custom-provider")).toBe(before[0]);
		expect(
			await encrypted.auth.api.migrateSSOClientSecrets({
				body: { limit: 1, cursor: secondPage.nextCursor! },
			}),
		).toMatchObject({ scanned: 0, nextCursor: null });

		for (const invalidCursor of [
			"",
			"1",
			"a-custom-provider",
			"WzEsIjEiLCJhIl0=",
			"WzAsIjEiLCJhIl0",
			"WzEsIiIsImEiXQ",
			"WzEsIjEiLDFd",
			"WzEsIjEiXQ",
			"WyAxLCIxIiwiYSJd",
			`${firstPage.nextCursor!} `,
			Buffer.from(JSON.stringify([Number.MAX_SAFE_INTEGER, "1", "a"])).toString(
				"base64url",
			),
		]) {
			await expect(
				encrypted.auth.api.migrateSSOClientSecrets({
					body: { cursor: invalidCursor },
				}),
			).rejects.toMatchObject({
				status: 400,
				message: expect.stringContaining("Invalid cursor"),
			});
		}
	});

	it("visits every provider across empty, mixed-case, and punctuated IDs when paging with limit 1", async () => {
		const db = createDatabase();
		const providers = [
			{ providerId: "", clientSecret: "secret-empty" },
			{ providerId: "a-provider", clientSecret: "secret-a" },
			{ providerId: "B-provider", clientSecret: "secret-B" },
			{ providerId: "acme_eu", clientSecret: "secret-underscore" },
			{ providerId: "acme-eu", clientSecret: "secret-hyphen" },
			{ providerId: "c-provider", clientSecret: "secret-c" },
		];
		await registerProviders(db, { storeClientSecret: "plain" }, providers);

		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);

		let cursor: string | undefined;
		let totalScanned = 0;
		let totalMigrated = 0;
		do {
			const result = await encrypted.auth.api.migrateSSOClientSecrets({
				body: { limit: 1, cursor },
			});
			totalScanned += result.scanned;
			totalMigrated += result.migrated;
			expect(result.failed).toEqual([]);
			cursor = result.nextCursor ?? undefined;
		} while (cursor !== undefined);

		expect(totalScanned).toBe(providers.length);
		expect(totalMigrated).toBe(providers.length);
		for (const { providerId, clientSecret } of providers) {
			const config = storedOIDCConfig(db, providerId);
			expect(config).not.toContain(clientSecret);
			expect(JSON.parse(config).clientSecret).toEqual({
				v: 1,
				codec: "better-auth",
				value: expect.any(String),
			});
		}
	});

	it("rejects with a stale cursor conflict if an earlier provider is deleted between pages and migrates the surviving provider on restart", async () => {
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "plain" }, [
			{ providerId: "a-deleted-provider", clientSecret: "deleted-secret" },
			{ providerId: "b-victim-provider", clientSecret: "victim-secret" },
		]);

		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);

		const firstPage = await encrypted.auth.api.migrateSSOClientSecrets({
			body: { limit: 1 },
		});
		expect(firstPage).toMatchObject({
			scanned: 1,
			migrated: 1,
			failed: [],
			nextCursor: expect.any(String),
		});

		// Delete the already-scanned provider before requesting the next page.
		db.ssoProvider = db.ssoProvider!.filter(
			(row) => row.providerId !== "a-deleted-provider",
		);

		await expect(
			encrypted.auth.api.migrateSSOClientSecrets({
				body: { limit: 1, cursor: firstPage.nextCursor! },
			}),
		).rejects.toMatchObject({
			status: "CONFLICT",
			body: {
				code: "SSO_CLIENT_SECRET_MIGRATION_CURSOR_STALE",
			},
		});
		expect(storedOIDCConfig(db, "b-victim-provider")).toContain(
			"victim-secret",
		);

		// Restarting with cursor unset visits and migrates the surviving provider.
		let cursor: string | undefined;
		let totalMigrated = 0;
		do {
			const result = await encrypted.auth.api.migrateSSOClientSecrets({
				body: { limit: 1, cursor },
			});
			totalMigrated += result.migrated;
			expect(result.failed).toEqual([]);
			cursor = result.nextCursor ?? undefined;
		} while (cursor !== undefined);

		expect(totalMigrated).toBe(1);
		expect(storedOIDCConfig(db, "b-victim-provider")).not.toContain(
			"victim-secret",
		);
		expect(
			JSON.parse(storedOIDCConfig(db, "b-victim-provider")).clientSecret,
		).toEqual({
			v: 1,
			codec: "better-auth",
			value: expect.any(String),
		});
	});

	it("stores encrypted secrets as plain text again when encryption is turned off", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "encrypted" }, [
			{ providerId: "decrypted-provider", clientSecret: "decrypted-secret" },
		]);

		const plain = await createInstance(
			db,
			{ storeClientSecret: "plain" },
			{ disableTestUser: true },
		);
		expect(
			await plain.auth.api.migrateSSOClientSecrets({ body: {} }),
		).toMatchObject({ migrated: 1, failed: [] });
		expect(
			JSON.parse(storedOIDCConfig(db, "decrypted-provider")).clientSecret,
		).toBe("decrypted-secret");
		expect(await signInThroughProvider(plain, "decrypted-provider")).toContain(
			"/dashboard",
		);
		expect(tokenRequestSecrets).toEqual(["decrypted-secret"]);
	});

	it("refuses to write without native transactions", async () => {
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "plain" }, [
			{ providerId: "untransacted-provider", clientSecret: "plain-secret" },
		]);
		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		const context = await encrypted.auth.$context;
		if (!context.adapter.options) throw new Error("Missing adapter options");
		(
			context.adapter.options.adapterConfig as { transaction?: unknown }
		).transaction = false;

		await expect(
			encrypted.auth.api.migrateSSOClientSecrets({ body: {} }),
		).rejects.toMatchObject({
			status: "NOT_IMPLEMENTED",
			body: {
				code: "SSO_CLIENT_SECRET_MIGRATION_REQUIRES_NATIVE_TRANSACTIONS",
			},
		});
		expect(storedOIDCConfig(db, "untransacted-provider")).toContain(
			"plain-secret",
		);
	});

	it("keeps a secret updated after the provider page was read", async () => {
		tokenRequestSecrets = [];
		const db = createDatabase();
		await registerProviders(db, { storeClientSecret: "plain" }, [
			{ providerId: "updated-provider", clientSecret: "stale-secret" },
		]);
		const encrypted = await createInstance(
			db,
			{ storeClientSecret: "encrypted" },
			{ disableTestUser: true },
		);
		const context = await encrypted.auth.$context;
		const findMany = context.adapter.findMany;
		context.adapter.findMany = async <T>(
			args: Parameters<typeof findMany>[0],
		) => {
			const rows = await findMany<T>(args);
			if (args.model === "ssoProvider") {
				// A concurrent update lands after the page is read.
				const row = db.ssoProvider![0]!;
				db.ssoProvider![0] = {
					...row,
					oidcConfig: storedOIDCConfig(db, "updated-provider").replace(
						"stale-secret",
						"updated-secret",
					),
				};
			}
			return rows;
		};

		expect(
			await encrypted.auth.api.migrateSSOClientSecrets({ body: {} }),
		).toMatchObject({ migrated: 1 });
		context.adapter.findMany = findMany;
		expect(
			await signInThroughProvider(encrypted, "updated-provider"),
		).toContain("/dashboard");
		expect(tokenRequestSecrets).toEqual(["updated-secret"]);
	});

	it("leaves secrets stored by custom functions to the key service", async () => {
		const db = createDatabase();
		const custom = {
			storeClientSecret: {
				encrypt: (secret: string) => `kms:${secret}`,
				decrypt: vi.fn((stored: string) => stored.slice("kms:".length)),
			},
		};
		await registerProviders(db, custom, [
			{ providerId: "custom-provider", clientSecret: "custom-secret" },
		]);
		const instance = await createInstance(db, custom, {
			disableTestUser: true,
		});
		expect(
			await instance.auth.api.migrateSSOClientSecrets({ body: {} }),
		).toMatchObject({ migrated: 0, unchanged: 1 });
		expect(custom.storeClientSecret.decrypt).not.toHaveBeenCalled();
	});
});
