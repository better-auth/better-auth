import type { GenericEndpointContext } from "@better-auth/core";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { describe, expect, it } from "vitest";
import { oauthProvider } from "./oauth";
import { resolveResourcePolicy } from "./resources";
import type { OAuthOptions, OAuthResourceInput, Scope } from "./types";

type Row = Record<string, unknown>;

const createDatabase = () => ({
	account: [] as Row[],
	jwks: [] as Row[],
	oauthAccessToken: [] as Row[],
	oauthClient: [] as Row[],
	oauthClientAssertion: [] as Row[],
	oauthClientResource: [] as Row[],
	oauthConsent: [] as Row[],
	oauthRefreshToken: [] as Row[],
	oauthResource: [] as Row[],
	session: [] as Row[],
	user: [] as Row[],
	verification: [] as Row[],
});

interface RecordedAdapterCall {
	method: string;
	model?: string;
}

const ADAPTER_METHODS = new Set([
	"create",
	"findOne",
	"findMany",
	"update",
	"updateMany",
	"delete",
	"deleteMany",
	"count",
	"transaction",
]);

function createSpyDatabase(
	database: ReturnType<typeof createDatabase>,
	options?: {
		onCall?: (
			method: string,
			args: unknown[],
			adapter: DBAdapter,
		) => Promise<void> | void;
		enforceResourceUnique?: boolean;
	},
) {
	const calls: RecordedAdapterCall[] = [];
	const baseFactory = memoryAdapter(database);
	const inFlightCreates = new Map<string, Promise<unknown>>();
	const wrapAdapter = (adapter: DBAdapter): DBAdapter =>
		new Proxy(adapter, {
			get(target, property, receiver) {
				const value: unknown = Reflect.get(target, property, receiver);
				if (
					typeof property === "string" &&
					ADAPTER_METHODS.has(property) &&
					typeof value === "function"
				) {
					if (property === "transaction") {
						return async (callback: (trx: DBAdapter) => Promise<unknown>) => {
							calls.push({ method: "transaction" });
							await options?.onCall?.("transaction", [], adapter);
							return (
								value as (
									cb: (trx: DBAdapter) => Promise<unknown>,
								) => Promise<unknown>
							).call(target, (trx) => callback(wrapAdapter(trx)));
						};
					}
					return async (...args: unknown[]) => {
						const first = args[0] as
							| { model?: string; data?: Record<string, unknown> }
							| undefined;
						calls.push({ method: property, model: first?.model });
						await options?.onCall?.(property, args, adapter);
						if (
							options?.enforceResourceUnique &&
							property === "create" &&
							first?.model === "oauthResource" &&
							typeof first.data?.identifier === "string"
						) {
							const identifier = first.data.identifier;
							const pending = inFlightCreates.get(identifier);
							const duplicate =
								pending !== undefined ||
								database.oauthResource.some(
									(row) => row.identifier === identifier,
								);
							if (duplicate) {
								if (pending !== undefined) {
									await pending.catch(() => undefined);
								}
								throw new Error(
									'Failed query: insert into "oauth_resource" ...',
									{
										cause: Object.assign(new Error("duplicate key value"), {
											code: "23505",
										}),
									},
								);
							}
							const createPromise = Promise.resolve(
								(value as (...fnArgs: unknown[]) => unknown).apply(
									target,
									args,
								),
							);
							inFlightCreates.set(identifier, createPromise);
							try {
								return await createPromise;
							} finally {
								inFlightCreates.delete(identifier);
							}
						}
						return (value as (...fnArgs: unknown[]) => unknown).apply(
							target,
							args,
						);
					};
				}
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return {
		calls,
		database: (adapterOptions: Parameters<typeof baseFactory>[0]) =>
			wrapAdapter(baseFactory(adapterOptions)),
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/11725
 */
describe("oauth-provider startup without database access", () => {
	it("makes zero adapter calls during init, resolves configured policy with an empty table, and creates one placeholder row on client registration", async () => {
		const stringResource = "https://api.example.com/mcp";
		const objectResource: OAuthResourceInput = {
			identifier: "https://api.example.com/admin",
			name: "Admin API",
			accessTokenTtl: 300,
			allowedScopes: ["admin:read"],
		};
		const store = createDatabase();
		const spy = createSpyDatabase(store);
		const oauthOptions: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			allowDynamicClientRegistration: true,
			allowUnauthenticatedClientRegistration: true,
			enforcePerClientResources: false,
			resources: [stringResource, objectResource],
			clientRegistrationDefaultResources: [objectResource.identifier],
		};

		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "test-secret-that-is-at-least-32-characters-long",
			database: spy.database,
			plugins: [jwt(), oauthProvider(oauthOptions)],
		});

		const ctx = await auth.$context;
		expect(spy.calls).toEqual([]);
		expect(store.oauthResource).toEqual([]);

		// Prove the spy is live and config policy resolves while oauthResource is empty.
		const policy = await resolveResourcePolicy(
			{ context: ctx } as unknown as GenericEndpointContext,
			oauthOptions,
			{
				resource: objectResource.identifier,
				clientId: "client-1",
				requestedScopes: ["admin:read", "admin:write"],
			},
		);
		expect(policy.accessTokenTtl).toBe(300);
		expect(policy.effectiveScopes).toEqual(["admin:read"]);
		expect(store.oauthResource).toEqual([]);
		expect(
			spy.calls.some(
				(call) => call.method === "findOne" && call.model === "oauthResource",
			),
		).toBe(true);

		const callsBeforeRegister = spy.calls.length;
		const registered = (await auth.api.registerOAuthClient({
			body: {
				redirect_uris: ["https://app.example.com/callback"],
			},
		})) as { client_id: string; resources?: string[] };

		expect(registered.resources).toEqual([objectResource.identifier]);
		expect(spy.calls.length).toBeGreaterThan(callsBeforeRegister);
		expect(store.oauthResource).toHaveLength(1);
		expect(store.oauthResource[0]).toMatchObject({
			identifier: objectResource.identifier,
			name: objectResource.identifier,
			accessTokenTtl: null,
			allowedScopes: [],
			disabled: false,
			policyVersion: 2,
		});
		expect(store.oauthClientResource).toHaveLength(1);
	});

	it("two concurrent first registrations against a configured resource with no row produce one row and two links", async () => {
		const resource = "https://api.example.com/concurrent";
		const store = createDatabase();

		// Synchronize both registrations across both `oauthResource` `findOne`
		// calls (`getResource` then `ensureResourceRow`) so both miss the row and
		// race into `create`, triggering the unique-violation recovery path.
		let findCount = 0;
		let releaseBarrier1: (() => void) | undefined;
		const barrier1 = new Promise<void>((resolve) => {
			releaseBarrier1 = resolve;
		});
		let releaseBarrier2: (() => void) | undefined;
		const barrier2 = new Promise<void>((resolve) => {
			releaseBarrier2 = resolve;
		});
		let createAttempts = 0;

		const spy = createSpyDatabase(store, {
			enforceResourceUnique: true,
			onCall: async (method, args) => {
				const first = args[0] as { model?: string } | undefined;
				if (first?.model !== "oauthResource") return;
				if (method === "create") {
					createAttempts += 1;
					return;
				}
				if (method === "findOne") {
					findCount += 1;
					if (findCount === 1) {
						await barrier1;
					} else if (findCount === 2) {
						releaseBarrier1?.();
					} else if (findCount === 3) {
						await barrier2;
					} else if (findCount === 4) {
						releaseBarrier2?.();
					}
				}
			},
		});

		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "test-secret-that-is-at-least-32-characters-long",
			database: spy.database,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					allowUnauthenticatedClientRegistration: true,
					resources: [resource],
					clientRegistrationDefaultResources: [resource],
				}),
			],
		});

		await auth.$context;
		expect(store.oauthResource).toEqual([]);

		const [firstClient, secondClient] = await Promise.all([
			auth.api.registerOAuthClient({
				body: { redirect_uris: ["https://app-1.example.com/callback"] },
			}) as Promise<{ client_id: string; resources?: string[] }>,
			auth.api.registerOAuthClient({
				body: { redirect_uris: ["https://app-2.example.com/callback"] },
			}) as Promise<{ client_id: string; resources?: string[] }>,
		]);

		expect(createAttempts).toBe(2);
		expect(firstClient.resources).toEqual([resource]);
		expect(secondClient.resources).toEqual([resource]);
		expect(store.oauthResource).toHaveLength(1);
		expect(store.oauthResource[0]).toMatchObject({
			identifier: resource,
			configManaged: true,
		});
		expect(store.oauthClientResource).toHaveLength(2);
		expect(
			store.oauthClientResource.map((link) => link.clientId).sort(),
		).toEqual([firstClient.client_id, secondClient.client_id].sort());
	});

	it("rethrows non-unique-violation errors during placeholder creation", async () => {
		const resource = "https://api.example.com/storage-error";
		const store = createDatabase();
		const spy = createSpyDatabase(store, {
			onCall: (method, args) => {
				const first = args[0] as { model?: string } | undefined;
				if (method === "create" && first?.model === "oauthResource") {
					throw new Error("connection reset by peer");
				}
			},
		});

		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			secret: "test-secret-that-is-at-least-32-characters-long",
			database: spy.database,
			plugins: [
				jwt(),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					allowDynamicClientRegistration: true,
					allowUnauthenticatedClientRegistration: true,
					resources: [resource],
					clientRegistrationDefaultResources: [resource],
				}),
			],
		});

		await auth.$context;
		await expect(
			auth.api.registerOAuthClient({
				body: { redirect_uris: ["https://app.example.com/callback"] },
			}),
		).rejects.toThrow("connection reset by peer");
		expect(store.oauthResource).toEqual([]);
	});
});
