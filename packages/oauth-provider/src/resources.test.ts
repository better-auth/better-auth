import type { AuthContext } from "@better-auth/core";
import { logger } from "@better-auth/core/env";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";
import {
	collectResourceInputs,
	getResource,
	invalidateResourceCache,
	resetSeedStateForTests,
	seedResources,
	seedResourcesOnce,
} from "./resources";
import type { OAuthOptions, OAuthResource, Scope } from "./types";

describe("collectResourceInputs", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
	});

	afterEach(() => {
		warnSpy.mockRestore();
	});

	it("does not warn when resources is used", () => {
		collectResourceInputs({ resources: ["https://api.example.com"] });
		expect(warnSpy).not.toHaveBeenCalled();
	});

	it("converts string entries in resources to identifier-only inputs", () => {
		const inputs = collectResourceInputs({
			resources: ["https://a", { identifier: "https://b", accessTokenTtl: 60 }],
		});
		expect(inputs).toEqual([
			{ identifier: "https://a" },
			{ identifier: "https://b", accessTokenTtl: 60 },
		]);
	});

	it("preserves configured resource order", () => {
		const inputs = collectResourceInputs({
			resources: [
				"https://first",
				{ identifier: "https://second", accessTokenTtl: 300 },
			],
		});
		expect(inputs).toEqual([
			{ identifier: "https://first" },
			{ identifier: "https://second", accessTokenTtl: 300 },
		]);
	});

	it("returns empty array when no resource config is provided", () => {
		expect(collectResourceInputs({})).toEqual([]);
	});
});

/**
 * Helper that boots a fresh in-memory auth instance with the given
 * `oauthProvider` options. Each test gets a clean DB. `loginPage` /
 * `consentPage` are filled with sensible defaults so resource tests only
 * state what's relevant.
 *
 * Better Auth's test harness runs `runMigrations()` AFTER plugin init,
 * so seeding at init silently defers (table doesn't exist yet). The helper
 * runs `seedResources()` explicitly post-migration to give tests the same
 * end state they'd see in production after the first resource request.
 */
type ResourceTestOptions = Partial<OAuthOptions<Scope[]>>;

const bootWithResourcesOption = async (options: ResourceTestOptions = {}) => {
	const resolvedOpts = {
		loginPage: "/login",
		consentPage: "/consent",
		...options,
	} as OAuthOptions<Scope[]>;
	const instance = await getTestInstance({
		plugins: [jwt(), oauthProvider(resolvedOpts)],
	});
	resetSeedStateForTests();
	const ctx = await instance.auth.$context;
	await seedResourcesOnce(ctx as unknown as AuthContext, resolvedOpts);
	return { ...instance, opts: resolvedOpts };
};

const readResource = async (
	auth: Awaited<ReturnType<typeof bootWithResourcesOption>>["auth"],
	identifier: string,
) =>
	auth.$context.then((ctx) =>
		ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
		}),
	);

describe("seedResources (integration via plugin init)", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>;
	let infoSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
	});

	afterEach(() => {
		warnSpy.mockRestore();
		infoSpy.mockRestore();
	});

	it("seeds nothing when no resource config is set", async () => {
		const { auth } = await bootWithResourcesOption({});
		const row = await readResource(auth, "https://nope.example.com");
		expect(row).toBeNull();
	});

	it("seeds string-form `resources` entries with plugin defaults", async () => {
		const { auth } = await bootWithResourcesOption({
			resources: ["https://api.example.com"],
		});
		const row = await readResource(auth, "https://api.example.com");
		expect(row).toMatchObject({
			identifier: "https://api.example.com",
			name: "https://api.example.com",
			disabled: false,
			policyVersion: 1,
			accessTokenTtl: null,
			signingAlgorithm: null,
			allowedScopes: null,
		});
	});

	it("seeds object-form `resources` entries with explicit policy", async () => {
		const { auth } = await bootWithResourcesOption({
			resources: [
				{
					identifier: "https://api.example.com/admin",
					name: "Admin API",
					accessTokenTtl: 300,
					allowedScopes: ["admin:read", "admin:write"],
					signingAlgorithm: "EdDSA",
				},
			],
		});
		const row = await readResource(auth, "https://api.example.com/admin");
		expect(row).toMatchObject({
			identifier: "https://api.example.com/admin",
			name: "Admin API",
			accessTokenTtl: 300,
			allowedScopes: ["admin:read", "admin:write"],
			signingAlgorithm: "EdDSA",
		});
	});

	it("logs the enforcePerClientResources resolution at init", async () => {
		await bootWithResourcesOption({
			resources: ["https://api.example.com"],
		});
		const allCalls = infoSpy.mock.calls
			.map((call: unknown[]) => String(call[0] ?? ""))
			.join("\n");
		expect(allCalls).toMatch(/enforcePerClientResources resolved to true/);
		expect(allCalls).toMatch(/default/);
	});

	it("insertOnly (default) preserves existing rows when re-seeded", async () => {
		const identifier = "https://api.example.com/insert-only";

		// First boot creates the row.
		const first = await bootWithResourcesOption({
			resources: [{ identifier, name: "Original" }],
		});
		const firstCtx = await first.auth.$context;
		await firstCtx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { name: "Admin edited" },
		});

		// Simulate a reboot by re-running seedResources against the same context
		// with a renamed value — insertOnly should leave the admin edit intact.
		await seedResources(
			firstCtx as unknown as AuthContext,
			{
				loginPage: "/login",
				consentPage: "/consent",
				resources: [{ identifier, name: "Config rename attempt" }],
			} as OAuthOptions<Scope[]>,
		);

		const row = await readResource(first.auth, identifier);
		expect(row?.name).toBe("Admin edited");
	});

	it("merge mode updates only specified fields on existing rows", async () => {
		const identifier = "https://api.example.com/merge";

		const first = await bootWithResourcesOption({
			resources: [
				{
					identifier,
					name: "Original",
					accessTokenTtl: 600,
					allowedScopes: ["a", "b"],
				},
			],
		});
		const firstCtx = await first.auth.$context;

		await seedResources(
			firstCtx as unknown as AuthContext,
			{
				loginPage: "/login",
				consentPage: "/consent",
				resources: [{ identifier, accessTokenTtl: 120 }],
				resourceSeedMode: "merge",
			} as OAuthOptions<Scope[]>,
		);

		const row = await readResource(first.auth, identifier);
		expect(row).toMatchObject({
			name: "Original", // untouched
			accessTokenTtl: 120, // updated
			allowedScopes: ["a", "b"], // untouched
		});
	});

	it("overwrite mode replaces every field on existing rows", async () => {
		const identifier = "https://api.example.com/overwrite";

		const first = await bootWithResourcesOption({
			resources: [
				{
					identifier,
					name: "Original",
					accessTokenTtl: 600,
					allowedScopes: ["a", "b"],
				},
			],
		});
		const firstCtx = await first.auth.$context;

		await seedResources(
			firstCtx as unknown as AuthContext,
			{
				loginPage: "/login",
				consentPage: "/consent",
				resources: [{ identifier, accessTokenTtl: 120 }],
				resourceSeedMode: "overwrite",
			} as OAuthOptions<Scope[]>,
		);

		const row = await readResource(first.auth, identifier);
		expect(row).toMatchObject({
			name: identifier, // overwrite uses identifier as default name
			accessTokenTtl: 120,
			allowedScopes: null, // cleared
		});
	});
});

describe("getResource + cache", () => {
	afterEach(() => {
		invalidateResourceCache();
	});

	it("returns the row from the DB when cache is not opt-in", async () => {
		const { auth } = await bootWithResourcesOption({
			resources: ["https://api.example.com/uncached"],
		});
		const ctx = await auth.$context;

		const row = await getResource(
			{ context: ctx } as never,
			{ resources: ["https://api.example.com/uncached"] } as never,
			"https://api.example.com/uncached",
		);
		expect(row?.identifier).toBe("https://api.example.com/uncached");
	});

	it("caches when identifier is in cachedResources", async () => {
		const identifier = "https://api.example.com/cached";
		const cachedResources = new Set([identifier]);
		const { auth } = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});
		const ctx = await auth.$context;
		const opts = { resources: [identifier], cachedResources } as never;

		// First lookup populates the cache.
		const first = await getResource(
			{ context: ctx } as never,
			opts,
			identifier,
		);
		expect(first?.identifier).toBe(identifier);

		// Mutate the row directly in the DB.
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { name: "Mutated externally" },
		});

		// Cached lookup still returns the old name (cache wins until invalidation).
		const second = await getResource(
			{ context: ctx } as never,
			opts,
			identifier,
		);
		expect(second?.name).toBe(identifier); // pre-mutation value

		// After invalidation the next lookup hits the DB.
		invalidateResourceCache(opts, identifier);
		const third = await getResource(
			{ context: ctx } as never,
			opts,
			identifier,
		);
		expect(third?.name).toBe("Mutated externally");
	});

	it("isolates cached resources between separate oauthProvider instances", async () => {
		const identifier = "https://api.example.com/shared-identifier";

		const first = await bootWithResourcesOption({
			resources: [
				{ identifier, name: "Instance A Resource", accessTokenTtl: 60 },
			],
			cachedResources: new Set([identifier]),
		});
		const second = await bootWithResourcesOption({
			resources: [
				{ identifier, name: "Instance B Resource", accessTokenTtl: 600 },
			],
			cachedResources: new Set([identifier]),
		});

		const firstCtx = await first.auth.$context;
		const secondCtx = await second.auth.$context;

		const rowA = await getResource(
			{ context: firstCtx } as never,
			first.opts,
			identifier,
		);
		const rowB = await getResource(
			{ context: secondCtx } as never,
			second.opts,
			identifier,
		);

		expect(rowA?.name).toBe("Instance A Resource");
		expect(rowA?.accessTokenTtl).toBe(60);
		expect(rowB?.name).toBe("Instance B Resource");
		expect(rowB?.accessTokenTtl).toBe(600);

		// Invalidating instance A does not affect instance B's cache.
		await firstCtx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { name: "Instance A Updated" },
		});
		await secondCtx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { name: "Instance B Updated" },
		});

		invalidateResourceCache(first.opts, identifier);

		const rowAAfter = await getResource(
			{ context: firstCtx } as never,
			first.opts,
			identifier,
		);
		const rowBAfter = await getResource(
			{ context: secondCtx } as never,
			second.opts,
			identifier,
		);

		expect(rowAAfter?.name).toBe("Instance A Updated");
		expect(rowBAfter?.name).toBe("Instance B Resource");
	});

	it("does not cache stale data when an in-flight read races with invalidateResourceCache", async () => {
		const identifier = "https://api.example.com/raced";
		const cachedResources = new Set([identifier]);
		const { auth, opts } = await bootWithResourcesOption({
			resources: [{ identifier, name: "Initial Name" }],
			cachedResources,
		});
		const ctx = await auth.$context;

		const originalFindOne = ctx.adapter.findOne.bind(ctx.adapter);
		let releaseFirstRead!: () => void;
		const firstReadBlocked = new Promise<void>((resolve) => {
			releaseFirstRead = resolve;
		});
		let firstReadStarted!: () => void;
		const firstReadInFlight = new Promise<void>((resolve) => {
			firstReadStarted = resolve;
		});

		let readCount = 0;
		const findOneSpy = vi
			.spyOn(ctx.adapter, "findOne")
			.mockImplementation(async (args) => {
				readCount += 1;
				const currentRead = readCount;
				const result = await originalFindOne(args);
				if (currentRead === 1) {
					firstReadStarted();
					await firstReadBlocked;
				}
				return result;
			});

		try {
			// Start read #1 and pause it after it fetches the pre-update row.
			const inFlightRead = getResource(
				{ context: ctx } as never,
				opts,
				identifier,
			);
			await firstReadInFlight;

			// While read #1 is in flight, update the DB row and invalidate the cache.
			await ctx.adapter.update({
				model: "oauthResource",
				where: [{ field: "identifier", value: identifier }],
				update: { name: "Updated Name", disabled: true },
			});
			invalidateResourceCache(opts, identifier);

			// Allow read #1 to complete; it returns its pre-update snapshot but must
			// not repopulate the cache with stale data.
			releaseFirstRead();
			const staleResult = await inFlightRead;
			expect(staleResult?.name).toBe("Initial Name");

			// The next lookup must read the updated row from the DB instead of
			// returning the stale snapshot from cache.
			const freshResult = await getResource(
				{ context: ctx } as never,
				opts,
				identifier,
			);
			expect(freshResult?.name).toBe("Updated Name");
			expect(freshResult?.disabled).toBe(true);
			expect(readCount).toBe(2);
		} finally {
			findOneSpy.mockRestore();
		}
	});
});

/**
 * A later release reads an empty `allowedScopes` as no restriction only at a
 * newer `policyVersion`. Writing the list must record the version it was
 * written in, so an empty list stays a denial for every reader.
 *
 * @see https://github.com/better-auth/better-auth/issues/11725
 */
describe("seedResources merge mode records the policy version of allowedScopes", () => {
	const identifier = "https://api.example.com/merge-policy-version";

	const bootAtNewerPolicyVersion = async () => {
		const instance = await bootWithResourcesOption({
			resources: [{ identifier, allowedScopes: ["a"] }],
		});
		const ctx = await instance.auth.$context;
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { policyVersion: 2 },
		});
		return { ...instance, ctx };
	};

	const mergeSeed = (ctx: AuthContext, allowedScopes?: string[]) =>
		seedResources(ctx, {
			loginPage: "/login",
			consentPage: "/consent",
			resources: [{ identifier, name: "Merged", allowedScopes }],
			resourceSeedMode: "merge",
		} as OAuthOptions<Scope[]>);

	it("writes policy version 1 with the allowlist", async () => {
		const { auth, ctx } = await bootAtNewerPolicyVersion();

		await mergeSeed(ctx as unknown as AuthContext, []);

		expect(await readResource(auth, identifier)).toMatchObject({
			allowedScopes: [],
			policyVersion: 1,
		});
	});

	it("keeps the stored policy version when allowedScopes is omitted", async () => {
		const { auth, ctx } = await bootAtNewerPolicyVersion();

		await mergeSeed(ctx as unknown as AuthContext);

		expect(await readResource(auth, identifier)).toMatchObject({
			name: "Merged",
			allowedScopes: ["a"],
			policyVersion: 2,
		});
	});
});
