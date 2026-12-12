import { logger } from "@better-auth/core/env";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProvider } from "../oauth";
import {
	buildResourceRow,
	getResource,
	resolveResourcePolicy,
} from "../resources";
import type {
	OAuthClientResource,
	OAuthOptions,
	OAuthResource,
	Scope,
} from "../types";
import { adminCreateOAuthResource, adminUpdateOAuthResource } from "./index";

beforeEach(() => {
	vi.spyOn(logger, "warn").mockImplementation(() => undefined);
	vi.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
});

const boot = async (options: Partial<OAuthOptions<Scope[]>> = {}) => {
	const opts = {
		loginPage: "/login",
		consentPage: "/consent",
		...options,
	} as OAuthOptions<Scope[]>;
	const instance = await getTestInstance({
		plugins: [jwt(), oauthProvider(opts)],
	});
	const ctx = await instance.auth.$context;
	return { ...instance, ctx, opts };
};

const signedInHeaders = async (
	instance: Awaited<ReturnType<typeof boot>>,
): Promise<Headers> => {
	const { headers } = await instance.signInWithTestUser();
	return headers;
};

describe("resource admin CRUD", () => {
	it("create + read round-trips", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const created = await instance.auth.api.adminCreateOAuthResource({
			body: {
				identifier: "https://api.example.com/created",
				name: "Created Resource",
				accessTokenTtl: 300,
			},
			headers,
		});
		expect((created as OAuthResource).identifier).toBe(
			"https://api.example.com/created",
		);

		const fetched = await instance.auth.api.adminGetOAuthResource({
			params: { identifier: "https://api.example.com/created" },
			headers,
		});
		expect((fetched as OAuthResource).name).toBe("Created Resource");
		expect((fetched as OAuthResource).accessTokenTtl).toBe(300);
	});

	it("rejects identifiers that aren't absolute URIs", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: "not-a-uri" },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "invalid_target" }),
		});
	});

	it("rejects identifiers with a fragment", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: "https://api.example.com/x#fragment" },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "invalid_target" }),
		});
	});

	it.each([
		"https://api.example.com/x#",
		"javascript:alert(1)",
		"data:text/plain,hello",
		"vbscript:msgbox(1)",
	])(
		"rejects a resource identifier disallowed by the shared URI schema: %s",
		async (identifier) => {
			const instance = await boot();
			const headers = await signedInHeaders(instance);
			await expect(
				instance.auth.api.adminCreateOAuthResource({
					body: { identifier },
					headers,
				}),
			).rejects.toMatchObject({
				body: expect.objectContaining({ error: "invalid_target" }),
			});
		},
	);

	it("rejects duplicate identifiers", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/dup" },
			headers,
		});
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: "https://api.example.com/dup" },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "invalid_request" }),
		});
	});

	it("update only touches specified fields", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: {
				identifier: "https://api.example.com/update-me",
				name: "Original",
				accessTokenTtl: 600,
				allowedScopes: ["read"],
			},
			headers,
		});
		// The update endpoint re-fetches after `adapter.update` (which may
		// return null/non-fresh data), so its response body must reflect the
		// persisted row rather than a null body.
		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: "https://api.example.com/update-me" },
			body: { accessTokenTtl: 60 },
			headers,
		})) as OAuthResource;
		expect(updated).not.toBeNull();
		expect(updated.accessTokenTtl).toBe(60);
		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier: "https://api.example.com/update-me" },
			headers,
		})) as OAuthResource;
		expect(fetched.accessTokenTtl).toBe(60);
		expect(fetched.name).toBe("Original"); // untouched
		expect(fetched.allowedScopes).toEqual(["read"]); // untouched
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("rejects allowedScopes: [] in admin create schema and HTTP endpoint", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/admin-create-empty";

		const createEndpoint = adminCreateOAuthResource(instance.opts);
		const parseResult = createEndpoint.options.body.safeParse({
			identifier,
			allowedScopes: [],
		});
		expect(parseResult.success).toBe(false);
		if (!parseResult.success) {
			expect(parseResult.error.issues[0]?.message).toMatch(/disabled: true/);
			expect(parseResult.error.issues[0]?.message).toMatch(/null/);
		}

		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier, allowedScopes: [] },
				headers,
			}),
		).rejects.toThrow(/disabled: true/);

		const createdNull = (await instance.auth.api.adminCreateOAuthResource({
			body: { identifier, allowedScopes: null },
			headers,
		})) as OAuthResource;
		expect(createdNull.allowedScopes).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("rejects allowedScopes: [] in admin update schema and HTTP endpoint", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/admin-update-empty";

		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier, allowedScopes: ["read"] },
			headers,
		});

		const updateEndpoint = adminUpdateOAuthResource(instance.opts);
		const parseResult = updateEndpoint.options.body.safeParse({
			allowedScopes: [],
		});
		expect(parseResult.success).toBe(false);
		if (!parseResult.success) {
			expect(parseResult.error.issues[0]?.message).toMatch(/disabled: true/);
			expect(parseResult.error.issues[0]?.message).toMatch(/null/);
		}

		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier },
				body: { allowedScopes: [] },
				headers,
			}),
		).rejects.toThrow(/disabled: true/);

		const updatedNull = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { allowedScopes: null },
			headers,
		})) as OAuthResource;
		expect(updatedNull.allowedScopes).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("unrestricted resource with stored allowedScopes: [] updates by omitting the field", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/round-trip-unrestricted";

		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier, name: "Unrestricted Resource" },
			headers,
		});

		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		})) as OAuthResource;
		expect(fetched.allowedScopes).toBeNull();

		// An explicit `[]` is rejected even though storage holds `[]` —
		// clients must omit the field (or pass `null`) instead.
		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier },
				body: {
					name: "Updated Name",
					allowedScopes: [],
				},
				headers,
			}),
		).rejects.toThrow(/disabled: true/);

		// The fetched `null` echoes back cleanly.
		const echoed = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: {
				name: "Updated Name",
				allowedScopes: fetched.allowedScopes,
			},
			headers,
		})) as OAuthResource;
		expect(echoed.allowedScopes).toBeNull();

		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { name: "Updated Name" },
			headers,
		})) as OAuthResource;
		expect(updated.name).toBe("Updated Name");
		expect(updated.allowedScopes).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("admin update with allowedScopes: undefined does not modify existing allowedScopes", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/scope-preserve-undefined";

		await instance.auth.api.adminCreateOAuthResource({
			body: {
				identifier,
				name: "Original Name",
				allowedScopes: ["read", "write"],
			},
			headers,
		});

		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: {
				name: "Updated Name",
				allowedScopes: undefined,
			},
			headers,
		})) as OAuthResource;

		expect(updated.name).toBe("Updated Name");
		expect(updated.allowedScopes).toEqual(["read", "write"]);

		const ctx = await instance.auth.$context;
		const row = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(row?.name).toBe("Updated Name");
		expect(row?.allowedScopes).toEqual(["read", "write"]);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("admin create with omitted allowedScopes stores [] and admin update with allowedScopes: null stores []", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/scope-storable-admin";
		const created = (await instance.auth.api.adminCreateOAuthResource({
			body: {
				identifier,
				name: "Scope Storable Admin",
			},
			headers,
		})) as OAuthResource;
		expect(created.allowedScopes).toBeNull();

		const ctx = await instance.auth.$context;
		const rowAfterCreate = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(rowAfterCreate).toMatchObject({
			allowedScopes: [],
			policyVersion: 2,
		});

		await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { allowedScopes: ["read", "write"] },
			headers,
		});
		const rowWithScopes = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(rowWithScopes?.allowedScopes).toEqual(["read", "write"]);

		const cleared = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { allowedScopes: null },
			headers,
		})) as OAuthResource;
		expect(cleared.allowedScopes).toBeNull();

		const rowAfterClear = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(rowAfterClear?.allowedScopes).toEqual([]);
	});

	it("update on a missing identifier returns 404", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier: "https://api.example.com/missing" },
				body: { accessTokenTtl: 120 },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});

	it("delete removes the row and 404s on subsequent reads", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/delete-me" },
			headers,
		});
		await instance.auth.api.adminDeleteOAuthResource({
			params: { identifier: "https://api.example.com/delete-me" },
			headers,
		});
		await expect(
			instance.auth.api.adminGetOAuthResource({
				params: { identifier: "https://api.example.com/delete-me" },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});

	it("list returns all resources", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/a" },
			headers,
		});
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/b" },
			headers,
		});
		const list = (await instance.auth.api.adminListOAuthResources({
			headers,
		})) as OAuthResource[];
		const ids = list.map((a) => a.identifier).sort();
		expect(ids).toContain("https://api.example.com/a");
		expect(ids).toContain("https://api.example.com/b");
	});
});

describe("resourcePrivileges gate", () => {
	it("blocks create when resourcePrivileges returns false", async () => {
		const instance = await boot({
			resourcePrivileges: async ({ action }) => action !== "create",
		});
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: "https://api.example.com/gated" },
				headers,
			}),
		).rejects.toMatchObject({ status: "UNAUTHORIZED" });
	});

	it("allows actions the callback approves", async () => {
		const instance = await boot({
			resourcePrivileges: async ({ action }) =>
				action === "create" || action === "read",
		});
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/approved" },
			headers,
		});
		await expect(
			instance.auth.api.adminGetOAuthResource({
				params: { identifier: "https://api.example.com/approved" },
				headers,
			}),
		).resolves.toBeDefined();
	});

	it("blocks list independently of read", async () => {
		const instance = await boot({
			resourcePrivileges: async ({ action }) => action !== "list",
		});
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminListOAuthResources({ headers }),
		).rejects.toMatchObject({ status: "UNAUTHORIZED" });
	});
});

describe("client/resource linking", () => {
	const seedClient = async (
		instance: Awaited<ReturnType<typeof boot>>,
		clientId: string,
	) => {
		await instance.ctx.adapter.create({
			model: instance.opts.schema?.oauthClient?.modelName ?? "oauthClient",
			data: {
				clientId,
				redirectUris: ["https://example.com/callback"],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never,
		});
	};

	it("link creates the join row and unlink removes it", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await seedClient(instance, "test-client");
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/linked" },
			headers,
		});

		await instance.auth.api.adminLinkClientResource({
			params: {
				identifier: "https://api.example.com/linked",
				client_id: "test-client",
			},
			headers,
		});
		const links = await instance.ctx.adapter.findMany<OAuthClientResource>({
			model: "oauthClientResource",
			where: [{ field: "clientId", value: "test-client" }],
		});
		expect(links?.length).toBe(1);
		expect(links?.[0]?.resourceId).toBe("https://api.example.com/linked");

		await instance.auth.api.adminUnlinkClientResource({
			params: {
				identifier: "https://api.example.com/linked",
				client_id: "test-client",
			},
			headers,
		});
		const afterUnlink =
			await instance.ctx.adapter.findMany<OAuthClientResource>({
				model: "oauthClientResource",
				where: [{ field: "clientId", value: "test-client" }],
			});
		expect(afterUnlink?.length ?? 0).toBe(0);
	});

	it("link is idempotent on repeat calls", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await seedClient(instance, "idempotent-client");
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/idempotent" },
			headers,
		});
		await instance.auth.api.adminLinkClientResource({
			params: {
				identifier: "https://api.example.com/idempotent",
				client_id: "idempotent-client",
			},
			headers,
		});
		const second = await instance.auth.api.adminLinkClientResource({
			params: {
				identifier: "https://api.example.com/idempotent",
				client_id: "idempotent-client",
			},
			headers,
		});
		expect((second as { alreadyLinked?: boolean }).alreadyLinked).toBe(true);
	});

	it("link rejects an unknown resource", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await seedClient(instance, "client-x");
		await expect(
			instance.auth.api.adminLinkClientResource({
				params: {
					identifier: "https://api.example.com/nope",
					client_id: "client-x",
				},
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});

	it("link rejects an unknown client", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/orphan" },
			headers,
		});
		await expect(
			instance.auth.api.adminLinkClientResource({
				params: {
					identifier: "https://api.example.com/orphan",
					client_id: "no-such-client",
				},
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});

	// Compound uniqueness on (clientId, resourceId) makes concurrent link
	// attempts for the same pair produce exactly one row.
	it("concurrent link attempts for the same pair produce exactly one row", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await seedClient(instance, "race-client");
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/race" },
			headers,
		});

		// Fire many parallel link calls. With the compound unique index only
		// one insert wins; the rest catch the UNIQUE conflict and return
		// `alreadyLinked: true`.
		const results = await Promise.all(
			Array.from({ length: 5 }).map(() =>
				instance.auth.api.adminLinkClientResource({
					params: {
						identifier: "https://api.example.com/race",
						client_id: "race-client",
					},
					headers,
				}),
			),
		);
		// At least one should have succeeded as "first" link, and all calls
		// must have returned a non-error response.
		expect(results.length).toBe(5);

		const links = await instance.ctx.adapter.findMany<OAuthClientResource>({
			model: "oauthClientResource",
			where: [{ field: "clientId", value: "race-client" }],
		});
		expect(links?.length).toBe(1);
		expect(links?.[0]?.resourceId).toBe("https://api.example.com/race");
	});

	// The link endpoint's client lookup must resolve through the configured
	// `schema.oauthClient.modelName` (like the shared `getClient` helper and the
	// resource/link model helpers) rather than assuming a fixed model name, so a
	// deployment that remaps the client model can still link resources.
	it("link resolves the client through a custom oauthClient model name", async () => {
		const instance = await boot({
			schema: { oauthClient: { modelName: "customOauthClient" } },
		});
		const headers = await signedInHeaders(instance);
		await seedClient(instance, "remapped-client");
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/remapped" },
			headers,
		});

		await instance.auth.api.adminLinkClientResource({
			params: {
				identifier: "https://api.example.com/remapped",
				client_id: "remapped-client",
			},
			headers,
		});

		const links = await instance.ctx.adapter.findMany<OAuthClientResource>({
			model: "oauthClientResource",
			where: [{ field: "clientId", value: "remapped-client" }],
		});
		expect(links?.length).toBe(1);
		expect(links?.[0]?.resourceId).toBe("https://api.example.com/remapped");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12357
 * @see https://github.com/better-auth/better-auth/issues/12314
 */
describe("ORM-wrapped database errors", () => {
	// Drizzle wraps the driver error and puts the query params in its own
	// message, so the driver's error code lives on `cause`.
	const wrappedError = (params: string, cause: Error) =>
		new Error(
			`Failed query: insert into "oauth_resource" ("identifier") values ($1)\nparams: ${params}`,
			{ cause },
		);
	const uniqueViolation = () =>
		Object.assign(
			new Error('duplicate key value violates unique constraint "pk"'),
			{ code: "23505" },
		);

	const seedLinkTargets = async (
		instance: Awaited<ReturnType<typeof boot>>,
		headers: Headers,
		identifier: string,
		clientId: string,
	) => {
		await instance.ctx.adapter.create({
			model: "oauthClient",
			data: {
				clientId,
				redirectUris: ["https://example.com/callback"],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never,
		});
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier },
			headers,
		});
	};

	it("create maps a unique violation on the error cause to already exists", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/wrapped-dup";
		vi.spyOn(instance.ctx.adapter, "create").mockRejectedValueOnce(
			wrappedError(identifier, uniqueViolation()),
		);

		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: `resource ${identifier} already exists`,
			}),
		});
	});

	it("create rethrows a non-unique failure whose query params contain collision words", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/duplicate-key";
		const failure = wrappedError(
			identifier,
			new Error("Connection terminated unexpectedly"),
		);
		vi.spyOn(instance.ctx.adapter, "create").mockRejectedValueOnce(failure);

		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier },
				headers,
			}),
		).rejects.toBe(failure);
	});

	it("link maps a unique violation on the error cause to alreadyLinked", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/wrapped-link";
		await seedLinkTargets(instance, headers, identifier, "wrapped-client");
		vi.spyOn(instance.ctx.adapter, "create").mockRejectedValueOnce(
			wrappedError(`wrapped-client,${identifier}`, uniqueViolation()),
		);

		const result = await instance.auth.api.adminLinkClientResource({
			params: { identifier, client_id: "wrapped-client" },
			headers,
		});
		expect(result).toEqual({ linked: true, alreadyLinked: true });
	});

	it("link rethrows a non-unique failure whose query params contain collision words", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/unique-link";
		await seedLinkTargets(instance, headers, identifier, "duplicate-client");
		const failure = wrappedError(
			`duplicate-client,${identifier}`,
			new Error("Connection terminated unexpectedly"),
		);
		vi.spyOn(instance.ctx.adapter, "create").mockRejectedValueOnce(failure);

		await expect(
			instance.auth.api.adminLinkClientResource({
				params: { identifier, client_id: "duplicate-client" },
				headers,
			}),
		).rejects.toBe(failure);
	});
});

describe("resource admin CRUD — signingAlgorithm validation (bug #10)", () => {
	it("rejects bad signingAlgorithm at create time, not at sign time", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: {
					identifier: "https://api.example.com/bad-alg",
					// HS256 is symmetric and not a supported JWS asymmetric alg
					// for the JWT plugin — must be rejected at admin-CRUD time
					// before the row is persisted.
					signingAlgorithm: "HS256",
				} as never,
				headers,
			}),
		).rejects.toBeDefined();
	});

	it("rejects unknown signingAlgorithm at create time", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: {
					identifier: "https://api.example.com/bogus-alg",
					signingAlgorithm: "not-an-alg",
				} as never,
				headers,
			}),
		).rejects.toBeDefined();
	});

	it("accepts every supported JWS asymmetric algorithm", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const algs = ["EdDSA", "ES256", "ES512", "PS256", "RS256"] as const;
		for (const alg of algs) {
			const id = `https://api.example.com/alg-${alg.toLowerCase()}`;
			await expect(
				instance.auth.api.adminCreateOAuthResource({
					body: { identifier: id, signingAlgorithm: alg },
					headers,
				}),
			).resolves.toBeDefined();
		}
	});

	it("rejects bad signingAlgorithm at update time too", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: "https://api.example.com/upd-alg" },
			headers,
		});
		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier: "https://api.example.com/upd-alg" },
				body: { signingAlgorithm: "HS256" } as never,
				headers,
			}),
		).rejects.toBeDefined();
	});
});

describe("path-param decoding for URI-valued identifiers", () => {
	// better-call 1.3.5 does NOT decode URL path params (tryDecode is only
	// wired into cookie parsing). Even though the admin endpoints are
	// SERVER_ONLY today, callers that wrap them (for example a hand-rolled
	// HTTP exposure that forwards raw URL segments, or a UI router that
	// pre-encodes) should not lose rows just because the identifier traveled
	// through a percent-encoded path. We drive auth.api.* with explicitly
	// encoded params to exercise the handler-side decode without depending
	// on the HTTP router.

	const raw = "https://api.example.com/path-decode";

	it("read endpoint decodes a percent-encoded URI identifier", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: raw, name: "Path Decode" },
			headers,
		});

		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier: encodeURIComponent(raw) },
			headers,
		})) as OAuthResource;
		expect(fetched.identifier).toBe(raw);
		expect(fetched.name).toBe("Path Decode");
	});

	it("update endpoint decodes a percent-encoded URI identifier", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: raw, accessTokenTtl: 600 },
			headers,
		});

		await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: encodeURIComponent(raw) },
			body: { accessTokenTtl: 90 },
			headers,
		});

		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier: raw },
			headers,
		})) as OAuthResource;
		expect(fetched.accessTokenTtl).toBe(90);
	});

	it("delete endpoint decodes a percent-encoded URI identifier", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: raw },
			headers,
		});

		await instance.auth.api.adminDeleteOAuthResource({
			params: { identifier: encodeURIComponent(raw) },
			headers,
		});

		await expect(
			instance.auth.api.adminGetOAuthResource({
				params: { identifier: raw },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});

	it("link / unlink endpoints decode both percent-encoded path segments", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: raw },
			headers,
		});
		const client = (await instance.auth.api.adminCreateOAuthClient({
			body: { redirect_uris: ["https://app.example.com/cb"] },
			headers,
		})) as { client_id: string };

		await instance.auth.api.adminLinkClientResource({
			params: {
				identifier: encodeURIComponent(raw),
				client_id: encodeURIComponent(client.client_id),
			},
			headers,
		});

		const ctx = await instance.auth.$context;
		const after = await ctx.adapter.findMany<OAuthClientResource>({
			model: "oauthClientResource",
			where: [{ field: "resourceId", value: raw }],
		});
		expect(after.length).toBe(1);
		expect(after[0]?.clientId).toBe(client.client_id);

		await instance.auth.api.adminUnlinkClientResource({
			params: {
				identifier: encodeURIComponent(raw),
				client_id: encodeURIComponent(client.client_id),
			},
			headers,
		});

		const afterUnlink = await ctx.adapter.findMany<OAuthClientResource>({
			model: "oauthClientResource",
			where: [{ field: "resourceId", value: raw }],
		});
		expect(afterUnlink.length).toBe(0);
	});

	it("falls back to raw identifier when decodeURIComponent throws (malformed escape)", async () => {
		// A malformed percent-escape (single %25 → %, %ZZ → URIError) should
		// not 500. The handler swallows the URIError and treats the input
		// as-is; the row lookup then returns NOT_FOUND. This pins the
		// fallback so the next refactor doesn't accidentally rethrow.
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await expect(
			instance.auth.api.adminGetOAuthResource({
				params: { identifier: "%ZZ-not-valid" },
				headers,
			}),
		).rejects.toMatchObject({
			body: expect.objectContaining({ error: "not_found" }),
		});
	});
});

describe("resource allowedScopes — legacy rows and explicit null", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("shows a legacy empty allowlist until an admin explicitly replaces it", async () => {
		const { auth, ctx, opts, signInWithTestUser } = await boot({
			enforcePerClientResources: false,
		});
		const { headers } = await signInWithTestUser();
		const identifier = "https://api.example.com/legacy-admin-empty";
		const request = { params: { identifier }, headers };
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Legacy resource",
				allowedScopes: [],
				policyVersion: 1,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const listed = await auth.api.adminListOAuthResources({ headers });
		expect(listed).toContainEqual(
			expect.objectContaining({
				identifier,
				allowedScopes: [],
				policyVersion: 1,
			}),
		);
		const fetched = await auth.api.adminGetOAuthResource(request);
		expect(fetched).toMatchObject({ allowedScopes: [], policyVersion: 1 });

		const renamed = await auth.api.adminUpdateOAuthResource({
			...request,
			body: { name: "Renamed resource" },
		});
		expect(renamed).toMatchObject({
			name: "Renamed resource",
			allowedScopes: [],
			policyVersion: 1,
		});
		await expect(
			resolveResourcePolicy({ context: ctx, body: {} } as never, opts, {
				resource: identifier,
				clientId: "client-1",
				requestedScopes: ["read"],
			}),
		).rejects.toMatchObject({
			body: { error: "invalid_scope" },
		});

		const unrestricted = await auth.api.adminUpdateOAuthResource({
			...request,
			body: { allowedScopes: null },
		});
		expect(unrestricted).toMatchObject({
			allowedScopes: null,
			policyVersion: 2,
		});
		const policy = await resolveResourcePolicy(
			{ context: ctx, body: {} } as never,
			opts,
			{
				resource: identifier,
				clientId: "client-1",
				requestedScopes: ["read", "write"],
			},
		);
		expect(policy.effectiveScopes).toEqual(["read", "write"]);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("serializes a null-policyVersion empty allowlist as [] in admin GET and LIST", async () => {
		const { auth, ctx, signInWithTestUser } = await boot();
		const { headers } = await signInWithTestUser();
		const identifier = "https://api.example.com/null-version-admin-empty";
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Null version resource",
				allowedScopes: [],
				policyVersion: null,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const listed = await auth.api.adminListOAuthResources({ headers });
		expect(listed).toContainEqual(
			expect.objectContaining({
				identifier,
				allowedScopes: [],
			}),
		);
		const fetched = await auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		});
		expect(fetched).toMatchObject({ allowedScopes: [] });
	});

	/**
	 * Explicit `null` on create is the storable-unrestricted insert path:
	 * the admin schema accepts it, storage persists `[]`, and the wire
	 * contract returns `null`.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("explicit null on create stores [] and returns null on the wire", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/null-create-stores-empty";

		const created = (await instance.auth.api.adminCreateOAuthResource({
			body: { identifier, allowedScopes: null },
			headers,
		})) as OAuthResource;
		expect(created.allowedScopes).toBeNull();

		const ctx = await instance.auth.$context;
		const row = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(row?.allowedScopes).toEqual([]);
	});

	/**
	 * Pre-migration rows may hold SQL `NULL` in `allowedScopes`. The admin
	 * read path must surface those as unrestricted (`null` on the wire),
	 * never as `[]` or a crash. Runs against the in-memory SQLite adapter,
	 * so no docker-gated PG run is needed for this pin.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("legacy NULL row reads as unrestricted (null on the wire)", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const identifier = "https://api.example.com/legacy-null-row";

		const ctx = await instance.auth.$context;
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Legacy Null",
				allowedScopes: null,
				disabled: false,
				policyVersion: 1,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const raw = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(raw?.allowedScopes).toBeNull();

		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		})) as OAuthResource;
		expect(fetched.allowedScopes).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11725
 */
describe("configured resources in admin endpoints", () => {
	it("list and get include configured entries without stored rows and get reads the DB fresh", async () => {
		const configuredId = "https://api.example.com/config-only";
		const storedId = "https://api.example.com/db-only";
		const instance = await boot({
			resources: [
				{
					identifier: configuredId,
					name: "Config API",
					accessTokenTtl: 180,
					allowedScopes: ["read"],
				},
			],
			cachedResources: new Set([configuredId]),
		});
		const headers = await signedInHeaders(instance);

		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier: storedId, name: "Stored API" },
			headers,
		});

		const listed = (await instance.auth.api.adminListOAuthResources({
			headers,
		})) as OAuthResource[];
		expect(listed).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ identifier: storedId, name: "Stored API" }),
				expect.objectContaining({
					id: configuredId,
					identifier: configuredId,
					name: "Config API",
					accessTokenTtl: 180,
					allowedScopes: ["read"],
				}),
			]),
		);

		// Insert a row and populate the found-row cache with disabled: false.
		await instance.ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: configuredId,
				name: "Row Name",
				disabled: false,
				allowedScopes: [],
				policyVersion: 2,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const cachedBeforeUpdate = await getResource(
			{ context: instance.ctx } as never,
			instance.opts,
			configuredId,
		);
		expect(cachedBeforeUpdate?.disabled).toBe(false);

		// Mutate the DB directly to disabled: true while cache still holds disabled: false.
		await instance.ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
			update: { disabled: true },
		});
		const cachedAfterUpdate = await getResource(
			{ context: instance.ctx } as never,
			instance.opts,
			configuredId,
		);
		expect(cachedAfterUpdate?.disabled).toBe(false);

		// Admin get reads the DB fresh (bypassing the cache) and overlays config fields.
		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier: configuredId },
			headers,
		})) as OAuthResource;
		expect(fetched).toMatchObject({
			identifier: configuredId,
			name: "Config API",
			accessTokenTtl: 180,
			allowedScopes: ["read"],
			disabled: true,
		});
	});

	it("list reads stored policy for configured resources beyond the default page", async () => {
		const configuredId = "https://api.example.com/late-row";
		const instance = await boot({ resources: [configuredId] });
		const headers = await signedInHeaders(instance);
		for (let i = 0; i < 100; i++) {
			await instance.ctx.adapter.create({
				model: "oauthResource",
				data: buildResourceRow(
					{ identifier: `https://filler-${i}.example.com` },
					new Date(),
				),
			});
		}
		await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: configuredId },
			body: { disabled: true, allowedScopes: ["read"] },
			headers,
		});

		const listed = (await instance.auth.api.adminListOAuthResources({
			headers,
		})) as OAuthResource[];
		expect(listed.find((r) => r.identifier === configuredId)).toMatchObject({
			disabled: true,
			allowedScopes: ["read"],
		});
	});

	it("create and delete reject configured identifiers with 400 invalid_request", async () => {
		const configuredId = "https://api.example.com/configured";
		const instance = await boot({
			resources: [configuredId],
		});
		const headers = await signedInHeaders(instance);

		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: configuredId },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_request" }),
		});

		await expect(
			instance.auth.api.adminDeleteOAuthResource({
				params: { identifier: configuredId },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: expect.stringMatching(/disabled: true/),
			}),
		});
	});

	it("update rejects fields set in config (naming them) and creates a placeholder row for omitted fields", async () => {
		const configuredId = "https://api.example.com/partial-config";
		const instance = await boot({
			resources: [
				{
					identifier: configuredId,
					accessTokenTtl: 300,
					allowedScopes: ["read"],
				},
			],
		});
		const headers = await signedInHeaders(instance);

		// Reject updating config-set fields without inserting a placeholder row.
		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier: configuredId },
				body: { accessTokenTtl: 60, allowedScopes: ["write"] },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: expect.stringMatching(
					/accessTokenTtl.*allowedScopes/,
				),
			}),
		});
		const rowAfterReject = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
		});
		expect(rowAfterReject).toBeNull();

		// Updating an omitted field creates the placeholder, persists the edit,
		// and returns the combined resource.
		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: configuredId },
			body: { disabled: true, name: "Custom Label" },
			headers,
		})) as OAuthResource;
		expect(updated).toMatchObject({
			identifier: configuredId,
			name: "Custom Label",
			disabled: true,
			accessTokenTtl: 300,
			allowedScopes: ["read"],
		});

		// The stored placeholder row does NOT copy config-set fields.
		const storedRow = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
		});
		expect(storedRow).toMatchObject({
			identifier: configuredId,
			name: "Custom Label",
			disabled: true,
			accessTokenTtl: null,
			allowedScopes: [],
			policyVersion: 2,
			configManaged: true,
		});

		// Re-enabling while the entry is still configured keeps the marker, so a
		// later removal from `resources` still disables the row.
		await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: configuredId },
			body: { disabled: false },
			headers,
		});
		const reenabledRow = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
		});
		expect(reenabledRow).toMatchObject({
			disabled: false,
			configManaged: true,
		});
	});

	it("link creates a placeholder row for a configured resource only when the client exists", async () => {
		const configuredId = "https://api.example.com/link-placeholder";
		const instance = await boot({
			resources: [{ identifier: configuredId, accessTokenTtl: 240 }],
		});
		const headers = await signedInHeaders(instance);

		// Missing client returns 404 and leaves oauthResource empty.
		await expect(
			instance.auth.api.adminLinkClientResource({
				params: { identifier: configuredId, client_id: "missing-client" },
				headers,
			}),
		).rejects.toMatchObject({
			status: "NOT_FOUND",
			body: expect.objectContaining({ error: "not_found" }),
		});
		const rowBeforeClient = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
		});
		expect(rowBeforeClient).toBeNull();

		// Existing client succeeds and creates the placeholder row.
		const client = (await instance.auth.api.adminCreateOAuthClient({
			body: { redirect_uris: ["https://app.example.com/cb"] },
			headers,
		})) as { client_id: string };
		await instance.auth.api.adminLinkClientResource({
			params: { identifier: configuredId, client_id: client.client_id },
			headers,
		});

		const rowAfterLink = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
		});
		expect(rowAfterLink).toMatchObject({
			identifier: configuredId,
			accessTokenTtl: null,
			allowedScopes: [],
			disabled: false,
			policyVersion: 2,
		});
	});

	it("treats an invalid configured entry as configured for create/delete and resolves to missing for get/list/registration even with a stored row", async () => {
		const invalidId = "https://api.example.com/invalid-configured";
		const instance = await boot({
			allowDynamicClientRegistration: true,
			allowUnauthenticatedClientRegistration: true,
			resources: [
				{
					identifier: invalidId,
					accessTokenFormat: "bogus" as never,
					disabled: true,
				},
			],
			clientRegistrationDefaultResources: [invalidId],
		});
		const headers = await signedInHeaders(instance);

		// Insert an existing placeholder row as if a client was linked before the bad deploy.
		await instance.ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: invalidId,
				name: invalidId,
				allowedScopes: [],
				disabled: false,
				policyVersion: 2,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		// Admin create and delete still treat it as configured (400 invalid_request).
		await expect(
			instance.auth.api.adminCreateOAuthResource({
				body: { identifier: invalidId },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: expect.stringMatching(
					/configured in plugin resources/,
				),
			}),
		});
		await expect(
			instance.auth.api.adminDeleteOAuthResource({
				params: { identifier: invalidId },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: expect.stringMatching(
					/configured in plugin resources/,
				),
			}),
		});

		// Admin get returns 404 and admin list omits the invalid configured resource.
		await expect(
			instance.auth.api.adminGetOAuthResource({
				params: { identifier: invalidId },
				headers,
			}),
		).rejects.toMatchObject({
			status: "NOT_FOUND",
			body: expect.objectContaining({ error: "not_found" }),
		});
		const listed = (await instance.auth.api.adminListOAuthResources({
			headers,
		})) as OAuthResource[];
		expect(listed.find((r) => r.identifier === invalidId)).toBeUndefined();

		// Client registration targeting the invalid resource rejects with invalid_target.
		await expect(
			instance.auth.api.registerOAuthClient({
				body: { redirect_uris: ["https://app.example.com/cb"] },
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_target" }),
		});
	});

	it("disables an admin-edited placeholder after config removal and hands over to admin management on disabled: false", async () => {
		const configuredId = "https://api.example.com/handover-resource";
		const configuredList: Array<
			| string
			| {
					identifier: string;
					allowedScopes?: string[];
					accessTokenTtl?: number;
			  }
		> = [
			{
				identifier: configuredId,
				allowedScopes: ["read"],
				accessTokenTtl: 180,
			},
		];
		const instance = await boot({
			enforcePerClientResources: false,
			resources: configuredList,
		});
		const headers = await signedInHeaders(instance);

		// Admin edits an omitted field (`name` only), creating a configManaged placeholder row.
		const edited = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: configuredId },
			body: { name: "Admin Label" },
			headers,
		})) as OAuthResource;
		expect(edited).toMatchObject({
			identifier: configuredId,
			name: "Admin Label",
			disabled: false,
			configManaged: true,
			allowedScopes: ["read"],
		});

		// Remove the entry from plugin `resources`.
		configuredList.length = 0;

		// Admin get & list show disabled: true, configManaged: true; issuance rejects.
		const afterRemove = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier: configuredId },
			headers,
		})) as OAuthResource;
		expect(afterRemove).toMatchObject({
			identifier: configuredId,
			name: "Admin Label",
			disabled: true,
			configManaged: true,
		});
		await expect(
			resolveResourcePolicy(
				{ context: instance.ctx, body: {} } as never,
				instance.opts,
				{
					resource: configuredId,
					clientId: "client-1",
					requestedScopes: ["read"],
				},
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_target" }),
		});

		// Any other admin update (without disabled: false) keeps configManaged: true and disabled: true.
		const renamedWhileDisabled =
			(await instance.auth.api.adminUpdateOAuthResource({
				params: { identifier: configuredId },
				body: { name: "Still Disabled" },
				headers,
			})) as OAuthResource;
		expect(renamedWhileDisabled).toMatchObject({
			name: "Still Disabled",
			disabled: true,
			configManaged: true,
		});

		// Explicit hand-over with disabled: false enables the row with its stored policy and clears configManaged.
		const handedOver = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier: configuredId },
			body: { disabled: false },
			headers,
		})) as OAuthResource;
		expect(handedOver).toMatchObject({
			identifier: configuredId,
			name: "Still Disabled",
			disabled: false,
			configManaged: false,
		});

		const storedAfterHandover =
			await instance.ctx.adapter.findOne<OAuthResource>({
				model: "oauthResource",
				where: [{ field: "identifier", value: configuredId }],
			});
		expect(storedAfterHandover).toMatchObject({
			identifier: configuredId,
			disabled: false,
			configManaged: false,
		});

		const policyAfterHandover = await resolveResourcePolicy(
			{ context: instance.ctx, body: {} } as never,
			instance.opts,
			{
				resource: configuredId,
				clientId: "client-1",
				requestedScopes: ["read", "write"],
			},
		);
		expect(policyAfterHandover.effectiveScopes).toEqual(["read", "write"]);
	});
});

describe("resource serverClientIds", () => {
	const identifier = "https://api.example.com/served";

	it("stores [] by default and updates through the admin endpoints", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const created = (await instance.auth.api.adminCreateOAuthResource({
			body: { identifier },
			headers,
		})) as OAuthResource;
		expect(created.serverClientIds).toEqual([]);

		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { serverClientIds: ["rs-client"] },
			headers,
		})) as OAuthResource;
		expect(updated.serverClientIds).toEqual(["rs-client"]);
	});

	it("reads serverClientIds from the resources option and rejects admin updates to it", async () => {
		const instance = await boot({
			resources: [{ identifier, serverClientIds: ["rs-client"] }],
		});
		const headers = await signedInHeaders(instance);
		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		})) as OAuthResource;
		expect(fetched.serverClientIds).toEqual(["rs-client"]);

		await expect(
			instance.auth.api.adminUpdateOAuthResource({
				params: { identifier },
				body: { serverClientIds: ["other-client"] },
				headers,
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({
				error: "invalid_request",
				error_description: expect.stringMatching(/serverClientIds/),
			}),
		});
	});

	it("is not changed by linking a client to the resource", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		await instance.ctx.adapter.create({
			model: "oauthClient",
			data: {
				clientId: "consumer-client",
				redirectUris: ["https://example.com/callback"],
				createdAt: new Date(),
				updatedAt: new Date(),
			} as never,
		});
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier },
			headers,
		});
		await instance.auth.api.adminLinkClientResource({
			params: { identifier, client_id: "consumer-client" },
			headers,
		});
		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		})) as OAuthResource;
		expect(fetched.serverClientIds).toEqual([]);
	});

	it("stores policyVersion 2 and keeps scopes unrestricted when created with serverClientIds and no allowedScopes", async () => {
		const instance = await boot({
			scopes: ["openid", "read", "write"],
			clientPrivileges: () => true,
		});
		const headers = await signedInHeaders(instance);
		await instance.auth.api.adminCreateOAuthResource({
			body: { identifier, serverClientIds: ["rs-client"] },
			headers,
		});

		const stored = await instance.ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(stored).toMatchObject({
			identifier,
			serverClientIds: ["rs-client"],
			allowedScopes: [],
			policyVersion: 2,
		});

		const caller = (await instance.auth.api.adminCreateOAuthClient({
			headers,
			body: {
				grant_types: ["client_credentials"],
				redirect_uris: ["https://app.example.com/cb"],
				token_endpoint_auth_method: "client_secret_post",
				scope: "read write",
				client_credentials_scopes: ["read", "write"],
				resources: [identifier],
			},
		})) as { client_id: string; client_secret: string };

		const tokenRes = await instance.client.$fetch<{
			access_token: string;
			scope: string;
		}>("/oauth2/token", {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: caller.client_id,
				client_secret: caller.client_secret,
				scope: "read write",
				resource: identifier,
			}).toString(),
		});
		expect(tokenRes.error).toBeNull();
		expect(tokenRes.data?.scope).toBe("read write");
	});

	it("reads a legacy row without the column as [] and accepts it back through PATCH", async () => {
		const instance = await boot();
		const headers = await signedInHeaders(instance);
		const ctx = await instance.auth.$context;
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Legacy",
				allowedScopes: [],
				disabled: false,
				policyVersion: 1,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const raw = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		});
		expect(raw?.serverClientIds ?? null).toBeNull();

		const fetched = (await instance.auth.api.adminGetOAuthResource({
			params: { identifier },
			headers,
		})) as OAuthResource;
		expect(fetched.serverClientIds).toEqual([]);

		const updated = (await instance.auth.api.adminUpdateOAuthResource({
			params: { identifier },
			body: { serverClientIds: fetched.serverClientIds ?? undefined },
			headers,
		})) as OAuthResource;
		expect(updated.serverClientIds).toEqual([]);
	});
});
