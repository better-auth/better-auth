import type {
	BetterAuthOptions,
	SecondaryStorage,
	Session,
	User,
} from "better-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, expectTypeOf, it } from "vitest";
import type {
	SCIMConnectionOptions,
	SCIMIdentity,
	SCIMIdentityState,
	SCIMSessionRevocationContext,
	SCIMSessionRevocationPolicy,
} from ".";
import { scim } from ".";
import type {
	SCIMConnectionBinding,
	SCIMIdentityTombstone,
	SCIMSubject,
	SCIMUser,
} from "./persistence";
import { createSCIMError } from "./scim-error";

const BASE_URL = "http://localhost:3000";
const CONNECTION_A = {
	id: "workforce-a",
	provisioningDomainId: "org-a",
	credentials: [
		{ type: "bearer", id: "connection-a-token", token: "connection-a-token" },
	],
} as const satisfies SCIMConnectionOptions;
const CONNECTION_B = {
	id: "workforce-b",
	provisioningDomainId: "org-b",
	credentials: [
		{ type: "bearer", id: "connection-b-token", token: "connection-b-token" },
	],
} as const satisfies SCIMConnectionOptions;

interface ScopedSession extends Session {
	activeOrganizationId?: string | null;
}

function authorization(token: string) {
	return { authorization: `Bearer ${token}` };
}

function createBackingUser(id = "existing-user"): User {
	const now = new Date();
	return {
		id,
		name: "Original Profile",
		email: "original@example.com",
		emailVerified: true,
		image: null,
		createdAt: now,
		updatedAt: now,
	};
}

function createScopedSession(
	userId: string,
	id: string,
	activeOrganizationId: string | null = null,
): ScopedSession {
	const now = new Date();
	return {
		id,
		userId,
		token: `${id}-token`,
		expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
		ipAddress: null,
		userAgent: null,
		activeOrganizationId,
		createdAt: now,
		updatedAt: now,
	};
}

function createStringSecondaryStorage(
	store: Map<string, string>,
): SecondaryStorage {
	return {
		get: (key) => store.get(key) ?? null,
		getAndDelete(key) {
			const value = store.get(key) ?? null;
			store.delete(key);
			return value;
		},
		increment(key) {
			const next = Number(store.get(key) ?? 0) + 1;
			store.set(key, String(next));
			return next;
		},
		set(key, value) {
			store.set(key, value);
		},
		delete(key) {
			store.delete(key);
		},
	};
}

function createFixture(
	options: {
		connections?: readonly SCIMConnectionOptions[];
		identity?: SCIMIdentity;
		secondaryStorage?: SecondaryStorage;
		databaseHooks?: BetterAuthOptions["databaseHooks"];
		storeSessionInDatabase?: boolean;
		sessions?: readonly ScopedSession[];
		users?: readonly User[];
	} = {},
) {
	const data = {
		user: [...(options.users ?? [])],
		session: [...(options.sessions ?? [])],
		verification: [] as { id: string }[],
		account: [] as { id: string }[],
		scimConnectionBinding: [] as SCIMConnectionBinding[],
		scimIdentityTombstone: [] as SCIMIdentityTombstone[],
		scimSubject: [] as SCIMSubject[],
		scimUser: [] as SCIMUser[],
		scimGroupMember: [] as { id: string }[],
		scimProjectionGrant: [] as { id: string }[],
	};
	const auth = betterAuth({
		baseURL: BASE_URL,
		database: memoryAdapter(data),
		...(options.databaseHooks ? { databaseHooks: options.databaseHooks } : {}),
		...(options.secondaryStorage
			? { secondaryStorage: options.secondaryStorage }
			: {}),
		session: {
			...(options.secondaryStorage
				? { storeSessionInDatabase: options.storeSessionInDatabase ?? true }
				: {}),
			additionalFields: {
				activeOrganizationId: {
					type: "string",
					required: false,
				},
			},
		},
		plugins: [
			scim({
				connections: options.connections ?? [CONNECTION_A],
				...(options.identity ? { identity: options.identity } : {}),
			}),
		],
	});
	return { auth, data };
}

function linkExistingUser(userId: string): Pick<SCIMIdentity, "resolveUser"> {
	return {
		resolveUser: () => ({
			action: "link",
			userId,
			profile: "preserve",
		}),
	};
}

describe("SCIM session revocation policy", () => {
	describe("configuration validation", () => {
		it("exposes discriminated session revocation policy types", () => {
			const globalPolicy: SCIMSessionRevocationPolicy = { mode: "global" };
			const customPolicy: SCIMSessionRevocationPolicy = {
				mode: "custom",
				revokeSessions(state, context) {
					expectTypeOf(state).toEqualTypeOf<SCIMIdentityState>();
					expectTypeOf(context).toEqualTypeOf<SCIMSessionRevocationContext>();
					expectTypeOf(context.deleteUserSessions).toEqualTypeOf<
						() => Promise<void>
					>();
				},
			};
			expect(globalPolicy.mode).toBe("global");
			expect(customPolicy.mode).toBe("custom");
		});

		it("rejects non-object identity or sessionRevocation values", () => {
			expect(() =>
				scim({
					connections: [CONNECTION_A],
					identity: null as unknown as SCIMIdentity,
				}),
			).toThrow("SCIM identity options must be an object.");

			for (const invalid of [null, "global", [], false]) {
				expect(() =>
					scim({
						connections: [CONNECTION_A],
						identity: {
							sessionRevocation:
								invalid as unknown as SCIMSessionRevocationPolicy,
						},
					}),
				).toThrow(
					'SCIM identity.sessionRevocation must be an object with mode "global" or "custom".',
				);
			}
		});

		it("rejects unsupported sessionRevocation modes", () => {
			for (const mode of [undefined, "none", "disabled", "noop"]) {
				expect(() =>
					scim({
						connections: [CONNECTION_A],
						identity: {
							sessionRevocation: {
								mode,
							} as unknown as SCIMSessionRevocationPolicy,
						},
					}),
				).toThrow(
					'SCIM identity.sessionRevocation.mode must be "global" or "custom".',
				);
			}
		});

		it("rejects custom mode without a callable revokeSessions handler", () => {
			for (const revokeSessions of [undefined, null, "handler", {}]) {
				expect(() =>
					scim({
						connections: [CONNECTION_A],
						identity: {
							sessionRevocation: {
								mode: "custom",
								revokeSessions,
							} as unknown as SCIMSessionRevocationPolicy,
						},
					}),
				).toThrow(
					"SCIM custom session revocation requires a callable revokeSessions handler.",
				);
			}
		});

		it("rejects global mode when revokeSessions is also supplied", () => {
			expect(() =>
				scim({
					connections: [CONNECTION_A],
					identity: {
						sessionRevocation: {
							mode: "global",
							revokeSessions: () => {},
						} as unknown as SCIMSessionRevocationPolicy,
					},
				}),
			).toThrow(
				"SCIM global session revocation cannot specify revokeSessions.",
			);
		});
	});

	it("preserves global session deletion when sessionRevocation is explicitly set to global", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: { mode: "global" },
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "global-mode@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(data.session).toEqual([]);
	});

	it("delegates session revocation on PATCH deactivation and preserves unrelated org sessions", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const events: string[] = [];
		const observedStates: SCIMIdentityState[] = [];
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				...linkExistingUser(target.id),
				reconcileUser(state) {
					events.push(`reconcile:${state.active}`);
				},
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						events.push(`revoke:${state.active}`);
						observedStates.push(state);
						const domainIds = state.sources.map(
							(source) => source.provisioningDomainId,
						);
						for (const domainId of domainIds) {
							await database.deleteMany({
								model: "session",
								where: [
									{ field: "userId", value: state.userId },
									{ field: "activeOrganizationId", value: domainId },
								],
							});
						}
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "patch-custom@example.com",
			},
			headers: authorization("connection-a-token"),
		});
		expect(events).toEqual(["reconcile:true"]);

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(events).toEqual([
			"reconcile:true",
			"reconcile:false",
			"revoke:false",
		]);
		expect(observedStates).toEqual([
			{
				userId: target.id,
				active: false,
				sources: [
					{
						id: source.id,
						connectionId: CONNECTION_A.id,
						provisioningDomainId: CONNECTION_A.provisioningDomainId,
						active: false,
					},
				],
			},
		]);
		expect(data.session).toEqual([orgBSession]);

		// Reactivating does not invoke revokeSessions.
		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: true }],
			},
			headers: authorization("connection-a-token"),
		});
		expect(events).toEqual([
			"reconcile:true",
			"reconcile:false",
			"revoke:false",
			"reconcile:true",
		]);
	});

	it("delegates session revocation on PUT replacement setting active to false", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						await database.deleteMany({
							model: "session",
							where: [
								{ field: "userId", value: state.userId },
								{ field: "activeOrganizationId", value: "org-a" },
							],
						});
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "put-custom@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.replaceSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "put-custom@example.com",
				active: false,
			},
			headers: authorization("connection-a-token"),
		});

		expect(data.session).toEqual([orgBSession]);
	});

	it("delegates session revocation on DELETE removing the final active source", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const observedStates: SCIMIdentityState[] = [];
		const observedAffected: SCIMIdentityState["sources"][] = [];
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database, affectedSources }) {
						observedStates.push(state);
						observedAffected.push(affectedSources);
						const domainIds = affectedSources.map(
							(source) => source.provisioningDomainId,
						);
						for (const domainId of domainIds) {
							await database.deleteMany({
								model: "session",
								where: [
									{ field: "userId", value: state.userId },
									{ field: "activeOrganizationId", value: domainId },
								],
							});
						}
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "delete-custom@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.deleteSCIMUser({
			params: { userId: source.id },
			headers: authorization("connection-a-token"),
		});

		expect(observedStates).toEqual([
			{
				userId: target.id,
				active: false,
				sources: [],
			},
		]);
		expect(observedAffected).toEqual([
			[
				{
					id: source.id,
					connectionId: CONNECTION_A.id,
					provisioningDomainId: CONNECTION_A.provisioningDomainId,
					active: true,
				},
			],
		]);
		expect(data.session).toEqual([orgBSession]);
	});

	it("delegates session revocation when decommissioning the final active connection", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const observedStates: SCIMIdentityState[] = [];
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						observedStates.push(state);
						await database.deleteMany({
							model: "session",
							where: [
								{ field: "userId", value: state.userId },
								{ field: "activeOrganizationId", value: "org-a" },
							],
						});
					},
				},
			},
		});

		await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "decomm-custom@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		const result = await auth.api.decommissionSCIMConnection({
			body: { connectionId: CONNECTION_A.id },
		});

		expect(result.status).toBe("complete");
		expect(observedStates).toEqual([
			{
				userId: target.id,
				active: false,
				sources: [],
			},
		]);
		expect(data.session).toEqual([orgBSession]);
	});

	it("only invokes custom revokeSessions when the final linked SCIM source becomes inactive", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-shared", "org-a");
		let revocationCalls = 0;
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			connections: [CONNECTION_A, CONNECTION_B],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					revokeSessions() {
						revocationCalls += 1;
					},
				},
			},
		});

		const sourceA = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "multi-a@example.com",
			},
			headers: authorization("connection-a-token"),
		});
		const sourceB = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "multi-b@example.com",
			},
			headers: authorization("connection-b-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: sourceA.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});
		expect(revocationCalls).toBe(0);
		expect(data.session).toEqual([session]);

		await auth.api.deleteSCIMUser({
			params: { userId: sourceB.id },
			headers: authorization("connection-b-token"),
		});
		expect(revocationCalls).toBe(1);
		expect(data.session).toEqual([session]);
	});

	it("allows custom revokeSessions to fall back to context.deleteUserSessions including secondaryStorage", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-cached", "org-a");
		const cache = new Map<string, string>();
		cache.set(
			`active-sessions-${target.id}`,
			JSON.stringify([
				{ token: session.token, expiresAt: session.expiresAt.getTime() },
			]),
		);
		cache.set(session.token, JSON.stringify({ session, user: target }));
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			secondaryStorage: createStringSecondaryStorage(cache),
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(_state, context) {
						await context.deleteUserSessions();
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "fallback-global@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(data.session).toEqual([]);
		expect(cache.get(session.token)).toBeUndefined();
	});

	it("isolates custom revokeSessions from mutations made in identity.reconcileUser", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-isolated", "org-a");
		const observedStates: SCIMIdentityState[] = [];
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			identity: {
				...linkExistingUser(target.id),
				reconcileUser(state) {
					const mutable = state as unknown as {
						active: boolean;
						userId: string;
						sources: { active: boolean }[];
					};
					mutable.active = true;
					mutable.userId = "different-user";
					if (mutable.sources[0]) {
						mutable.sources[0].active = true;
					}
				},
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, context) {
						observedStates.push(state);
						await context.deleteUserSessions();
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "isolated@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(observedStates).toEqual([
			{
				userId: target.id,
				active: false,
				sources: [
					{
						id: source.id,
						connectionId: CONNECTION_A.id,
						provisioningDomainId: CONNECTION_A.provisioningDomainId,
						active: false,
					},
				],
			},
		]);
		expect(data.session).toEqual([]);
	});

	it("does not invoke revokeSessions and rolls back when identity.reconcileUser fails", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-keep", "org-a");
		let shouldFail = false;
		let revokeCalls = 0;
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			identity: {
				...linkExistingUser(target.id),
				reconcileUser() {
					if (shouldFail) {
						throw new Error("Reconciliation boom");
					}
				},
				sessionRevocation: {
					mode: "custom",
					revokeSessions() {
						revokeCalls += 1;
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "reconcile-fail@example.com",
			},
			headers: authorization("connection-a-token"),
		});
		shouldFail = true;

		await expect(
			auth.api.patchSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [{ op: "replace", path: "active", value: false }],
				},
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrow("SCIM identity reconciliation failed");

		expect(revokeCalls).toBe(0);
		expect(data.scimUser[0]?.active).toBe(true);
		expect(data.session).toEqual([session]);
	});

	it("rolls back SCIM state, reconcileUser writes, and session changes when revokeSessions throws", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const rootCause = new Error("Custom revocation store unavailable");
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				resolveUser: () => ({
					action: "link",
					userId: target.id,
					profile: "manage",
				}),
				async reconcileUser(state, { database }) {
					if (!state.active) {
						await database.update({
							model: "user",
							where: [{ field: "id", value: state.userId }],
							update: { name: "Disabled In Transaction" },
						});
					}
				},
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						await database.deleteMany({
							model: "session",
							where: [
								{ field: "userId", value: state.userId },
								{ field: "activeOrganizationId", value: "org-a" },
							],
						});
						throw rootCause;
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "revoke-fail@example.com",
				displayName: "Before Failure",
			},
			headers: authorization("connection-a-token"),
		});
		const revisionBefore = data.scimSubject[0]?.revision;

		let caught: unknown;
		try {
			await auth.api.patchSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [
						{
							op: "replace",
							value: {
								active: false,
								displayName: "After Failure",
							},
						},
					],
				},
				headers: authorization("connection-a-token"),
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toMatchObject({
			statusCode: 500,
			message: "SCIM session revocation failed",
			cause: rootCause,
		});
		expect(data.scimUser[0]).toMatchObject({
			id: source.id,
			active: true,
			displayName: "Before Failure",
		});
		expect(data.user[0]).toMatchObject({ name: "Before Failure" });
		expect(data.session).toEqual([orgASession, orgBSession]);
		expect(data.scimSubject[0]?.revision).toBe(revisionBefore);
	});

	it("preserves an APIError thrown by revokeSessions and rolls back DELETE", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-delete", "org-a");
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					revokeSessions() {
						throw createSCIMError("SERVICE_UNAVAILABLE", {
							detail: "Session revocation service unavailable",
						});
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "delete-api-error@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await expect(
			auth.api.deleteSCIMUser({
				params: { userId: source.id },
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrowError(
			expect.objectContaining({
				statusCode: 503,
				body: expect.objectContaining({
					status: "503",
					detail: "Session revocation service unavailable",
				}),
			}),
		);
		expect(data.scimUser).toHaveLength(1);
		expect(data.session).toEqual([session]);
	});

	it("rolls back context.deleteUserSessions() including secondaryStorage when revokeSessions throws", async () => {
		const target = createBackingUser();
		const session = createScopedSession(
			target.id,
			"session-rollback-cache",
			"org-a",
		);
		const cache = new Map<string, string>();
		cache.set(
			`active-sessions-${target.id}`,
			JSON.stringify([
				{ token: session.token, expiresAt: session.expiresAt.getTime() },
			]),
		);
		cache.set(session.token, JSON.stringify({ session, user: target }));
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			secondaryStorage: createStringSecondaryStorage(cache),
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(_state, context) {
						await context.deleteUserSessions();
						throw new Error("Failure after deleteUserSessions");
					},
				},
			},
		});

		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "rollback-cache@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await expect(
			auth.api.patchSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [{ op: "replace", path: "active", value: false }],
				},
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrow("SCIM session revocation failed");

		expect(data.scimUser[0]?.active).toBe(true);
		expect(data.session).toEqual([session]);
		expect(cache.get(session.token)).toBeDefined();
	});

	it("reports the decommissioned source in affectedSources", async () => {
		const target = createBackingUser();
		const observedAffected: SCIMIdentityState["sources"][] = [];
		let createdSourceId = "";
		const { auth } = createFixture({
			users: [target],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					revokeSessions(_state, { affectedSources }) {
						observedAffected.push(affectedSources);
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "decomm-affected@example.com",
			},
			headers: authorization("connection-a-token"),
		});
		createdSourceId = source.id;

		await auth.api.decommissionSCIMConnection({
			body: { connectionId: CONNECTION_A.id },
		});

		expect(observedAffected).toEqual([
			[
				{
					id: createdSourceId,
					connectionId: CONNECTION_A.id,
					provisioningDomainId: CONNECTION_A.provisioningDomainId,
					active: true,
				},
			],
		]);
	});

	it("invokes a method-style revokeSessions with its policy object as this", async () => {
		const target = createBackingUser();
		const receivers: unknown[] = [];
		const policy = {
			mode: "custom" as const,
			marker: "session-revocation-policy",
			revokeSessions() {
				receivers.push(this);
			},
		};
		const { auth } = createFixture({
			users: [target],
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: policy,
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "method-this@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(receivers).toEqual([policy]);
	});

	it("fails closed when a session.delete.before hook vetoes context.deleteUserSessions", async () => {
		const target = createBackingUser();
		const session = createScopedSession(target.id, "session-veto", "org-a");
		const { auth, data } = createFixture({
			users: [target],
			sessions: [session],
			databaseHooks: {
				session: {
					delete: {
						before: async () => false,
					},
				},
			},
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(_state, context) {
						await context.deleteUserSessions();
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "veto@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await expect(
			auth.api.patchSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [{ op: "replace", path: "active", value: false }],
				},
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrow(
			"SCIM session revocation did not remove every active session",
		);

		expect(data.scimUser[0]?.active).toBe(true);
		expect(data.session).toEqual([session]);
	});

	it("rolls back PUT replacement when revokeSessions throws", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				resolveUser: () => ({
					action: "link",
					userId: target.id,
					profile: "manage",
				}),
				async reconcileUser(state, { database }) {
					if (!state.active) {
						await database.update({
							model: "user",
							where: [{ field: "id", value: state.userId }],
							update: { name: "Disabled In Transaction" },
						});
					}
				},
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						await database.deleteMany({
							model: "session",
							where: [
								{ field: "userId", value: state.userId },
								{ field: "activeOrganizationId", value: "org-a" },
							],
						});
						throw new Error("PUT revocation failed");
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "put-rollback@example.com",
				displayName: "Before Failure",
			},
			headers: authorization("connection-a-token"),
		});
		const revisionBefore = data.scimSubject[0]?.revision;

		await expect(
			auth.api.replaceSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
					userName: "put-rollback@example.com",
					displayName: "After Failure",
					active: false,
				},
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrow("SCIM session revocation failed");

		expect(data.scimUser[0]).toMatchObject({
			id: source.id,
			active: true,
			displayName: "Before Failure",
		});
		expect(data.user[0]).toMatchObject({ name: "Before Failure" });
		expect(data.session).toEqual([orgASession, orgBSession]);
		expect(data.scimSubject[0]?.revision).toBe(revisionBefore);
	});

	it("rolls back connection decommissioning when revokeSessions throws", async () => {
		const target = createBackingUser();
		const orgASession = createScopedSession(
			target.id,
			"session-org-a",
			"org-a",
		);
		const orgBSession = createScopedSession(
			target.id,
			"session-org-b",
			"org-b",
		);
		const { auth, data } = createFixture({
			users: [target],
			sessions: [orgASession, orgBSession],
			identity: {
				resolveUser: () => ({
					action: "link",
					userId: target.id,
					profile: "manage",
				}),
				async reconcileUser(state, { database }) {
					if (!state.active) {
						await database.update({
							model: "user",
							where: [{ field: "id", value: state.userId }],
							update: { name: "Disabled In Transaction" },
						});
					}
				},
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(state, { database }) {
						await database.deleteMany({
							model: "session",
							where: [
								{ field: "userId", value: state.userId },
								{ field: "activeOrganizationId", value: "org-a" },
							],
						});
						throw new Error("Decommission revocation failed");
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "decomm-rollback@example.com",
				displayName: "Before Failure",
			},
			headers: authorization("connection-a-token"),
		});
		const revisionBefore = data.scimSubject[0]?.revision;

		await expect(
			auth.api.decommissionSCIMConnection({
				body: { connectionId: CONNECTION_A.id },
			}),
		).rejects.toThrow("SCIM session revocation failed");

		const binding = data.scimConnectionBinding[0];
		expect(binding).toMatchObject({
			connectionId: CONNECTION_A.id,
			decommissionReconciledUserCount: 0,
			decommissionBatchCount: 0,
		});
		expect(binding?.decommissionCursorUserId ?? null).toBeNull();
		expect(binding?.decommissionStatus).not.toBe("complete");
		expect(data.scimUser[0]).toMatchObject({
			id: source.id,
			active: true,
			displayName: "Before Failure",
		});
		expect(data.user[0]).toMatchObject({ name: "Before Failure" });
		expect(data.session).toEqual([orgASession, orgBSession]);
		expect(data.scimSubject[0]?.revision).toBe(revisionBefore);
	});

	it("falls back to context.deleteUserSessions when sessions live only in secondaryStorage", async () => {
		const target = createBackingUser();
		const session = createScopedSession(
			target.id,
			"session-cache-only",
			"org-a",
		);
		const cache = new Map<string, string>();
		cache.set(
			`active-sessions-${target.id}`,
			JSON.stringify([
				{ token: session.token, expiresAt: session.expiresAt.getTime() },
			]),
		);
		cache.set(session.token, JSON.stringify({ session, user: target }));
		const { auth, data } = createFixture({
			users: [target],
			secondaryStorage: createStringSecondaryStorage(cache),
			storeSessionInDatabase: false,
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(_state, context) {
						await context.deleteUserSessions();
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "cache-only@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await auth.api.patchSCIMUser({
			params: { userId: source.id },
			body: {
				schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: authorization("connection-a-token"),
		});

		expect(data.scimUser[0]?.active).toBe(false);
		expect(cache.get(session.token)).toBeUndefined();
	});

	it("keeps cache-only secondaryStorage sessions when revokeSessions throws after the fallback", async () => {
		const target = createBackingUser();
		const session = createScopedSession(
			target.id,
			"session-cache-only-rollback",
			"org-a",
		);
		const cache = new Map<string, string>();
		cache.set(
			`active-sessions-${target.id}`,
			JSON.stringify([
				{ token: session.token, expiresAt: session.expiresAt.getTime() },
			]),
		);
		cache.set(session.token, JSON.stringify({ session, user: target }));
		const { auth, data } = createFixture({
			users: [target],
			secondaryStorage: createStringSecondaryStorage(cache),
			storeSessionInDatabase: false,
			identity: {
				...linkExistingUser(target.id),
				sessionRevocation: {
					mode: "custom",
					async revokeSessions(_state, context) {
						await context.deleteUserSessions();
						throw new Error("Failure after cache-only deleteUserSessions");
					},
				},
			},
		});
		const source = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "cache-only-rollback@example.com",
			},
			headers: authorization("connection-a-token"),
		});

		await expect(
			auth.api.patchSCIMUser({
				params: { userId: source.id },
				body: {
					schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
					Operations: [{ op: "replace", path: "active", value: false }],
				},
				headers: authorization("connection-a-token"),
			}),
		).rejects.toThrow("SCIM session revocation failed");

		expect(data.scimUser[0]?.active).toBe(true);
		expect(cache.get(session.token)).toBeDefined();
	});
});
