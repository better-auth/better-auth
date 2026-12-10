import type { GenericEndpointContext } from "@better-auth/core";
import { logger } from "@better-auth/core/env";
import { jwt } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";
import {
	collectResourceInputs,
	combineResource,
	ensureResourceRow,
	findConfiguredResource,
	getResource,
	getResourceAllowedScopes,
	getResourceCustomClaims,
	invalidateResourceCache,
	RESOURCE_POLICY_VERSION,
	resolveResourcePolicy,
} from "./resources";
import type {
	OAuthOptions,
	OAuthResource,
	OAuthResourceInput,
	Scope,
} from "./types";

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

	it("preserves null allowedScopes on object-form resources", () => {
		const inputs = collectResourceInputs({
			resources: [
				{ identifier: "https://a", allowedScopes: null },
				{ identifier: "https://b", allowedScopes: [" read ", "write"] },
			],
		});
		expect(inputs).toEqual([
			{ identifier: "https://a", allowedScopes: null },
			{ identifier: "https://b", allowedScopes: [" read ", "write"] },
		]);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11725
 */
describe("combineResource precedence", () => {
	const makeRow = (overrides: Partial<OAuthResource> = {}): OAuthResource => ({
		id: "row-id-1",
		identifier: "https://api.example.com",
		name: "Stored Name",
		accessTokenTtl: 600,
		refreshTokenTtl: 3600,
		accessTokenFormat: "opaque",
		signingAlgorithm: "RS256",
		signingKeyId: "kid-stored",
		allowedScopes: ["stored:read"],
		customClaims: { tier: "stored" },
		dpopBoundAccessTokensRequired: false,
		disabled: false,
		policyVersion: RESOURCE_POLICY_VERSION,
		metadata: { source: "db" },
		createdAt: new Date("2025-01-01T00:00:00.000Z"),
		updatedAt: new Date("2025-01-02T00:00:00.000Z"),
		...overrides,
	});

	it("returns null when neither row nor config exists", () => {
		expect(combineResource(null, null)).toBeNull();
	});

	it("returns a copy of the row when only the row exists", () => {
		const row = makeRow();
		const combined = combineResource(row, null);
		expect(combined).toEqual(row);
		expect(combined).not.toBe(row);
	});

	it("builds a deterministic resource from config when no row exists", () => {
		const configured: OAuthResourceInput = {
			identifier: "https://api.example.com/admin",
			name: "Admin API",
			accessTokenTtl: 300,
			allowedScopes: ["admin:read"],
		};
		const combined = combineResource(null, configured);
		expect(combined).toMatchObject({
			id: configured.identifier,
			identifier: configured.identifier,
			name: "Admin API",
			accessTokenTtl: 300,
			allowedScopes: ["admin:read"],
			disabled: false,
			policyVersion: RESOURCE_POLICY_VERSION,
		});
		expect(combined?.createdAt).toEqual(new Date(0));
		expect(combined?.updatedAt).toEqual(new Date(0));
	});

	it("config fields win over stored values while omitted fields inherit from the row", () => {
		const row = makeRow({
			name: "Stored Name",
			accessTokenTtl: 600,
			refreshTokenTtl: 3600,
			allowedScopes: ["stored:read"],
			disabled: true,
		});
		const combined = combineResource(row, {
			identifier: row.identifier,
			accessTokenTtl: 120,
			customClaims: { tier: "config" },
		});
		expect(combined).toMatchObject({
			id: "row-id-1",
			name: "Stored Name",
			accessTokenTtl: 120,
			refreshTokenTtl: 3600,
			allowedScopes: ["stored:read"],
			customClaims: { tier: "config" },
			disabled: true,
			policyVersion: RESOURCE_POLICY_VERSION,
		});
	});

	it("string entry (identifier-only) preserves stored allowedScopes restriction (1.7 mcp() upgrade)", () => {
		const row = makeRow({
			identifier: "https://api.example.com/mcp",
			allowedScopes: ["mcp:tools"],
			policyVersion: 1,
		});
		const combined = combineResource(row, {
			identifier: "https://api.example.com/mcp",
		});
		expect(combined?.allowedScopes).toEqual(["mcp:tools"]);
		expect(combined?.policyVersion).toBe(1);
		expect(getResourceAllowedScopes(combined!)).toEqual(["mcp:tools"]);
	});

	it("legacy row with allowedScopes: [] at policyVersion 1 keeps denying when config omits allowedScopes", () => {
		const row = makeRow({
			allowedScopes: [],
			policyVersion: 1,
		});
		const combined = combineResource(row, {
			identifier: row.identifier,
			accessTokenTtl: 120,
		});
		expect(combined?.allowedScopes).toEqual([]);
		expect(combined?.policyVersion).toBe(1);
		expect(getResourceAllowedScopes(combined!)).toEqual([]);
	});

	it("config allowedScopes: null over a legacy empty-list row becomes unrestricted at policyVersion 2", () => {
		const row = makeRow({
			allowedScopes: [],
			policyVersion: 1,
		});
		const combined = combineResource(row, {
			identifier: row.identifier,
			allowedScopes: null,
		});
		expect(combined?.allowedScopes).toEqual([]);
		expect(combined?.policyVersion).toBe(RESOURCE_POLICY_VERSION);
		expect(getResourceAllowedScopes(combined!)).toBeNull();
	});
});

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
	const ctx = await instance.auth.$context;
	return { ...instance, ctx, opts: resolvedOpts };
};

describe("config-at-read validation and placeholder behavior", () => {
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

	it("warns once per bad configured entry, skips bad identifier and accessTokenFormat, and strips bad signingAlgorithm", async () => {
		const validator = vi.fn(
			async (id: string) => id !== "https://rejected.example.com",
		);
		const opts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			identifierValidator: validator,
			resources: [
				"https://rejected.example.com",
				{
					identifier: "https://bad-format.example.com",
					accessTokenFormat: "ref" as never,
				},
				{
					identifier: "https://bad-alg.example.com",
					signingAlgorithm: "HS256" as never,
					accessTokenTtl: 180,
				},
			],
		};

		// Unknown request identifiers never invoke the validator or warn.
		expect(
			await findConfiguredResource(opts, "https://arbitrary-1.example.com"),
		).toBeNull();
		expect(
			await findConfiguredResource(opts, "https://arbitrary-2.example.com"),
		).toBeNull();
		expect(validator).not.toHaveBeenCalled();

		// Bad identifier warns once and skips on repeat lookups.
		expect(
			await findConfiguredResource(opts, "https://rejected.example.com"),
		).toBeNull();
		expect(
			await findConfiguredResource(opts, "https://rejected.example.com"),
		).toBeNull();
		expect(validator).toHaveBeenCalledTimes(1);

		// Bad accessTokenFormat warns once and skips.
		expect(
			await findConfiguredResource(opts, "https://bad-format.example.com"),
		).toBeNull();
		expect(
			await findConfiguredResource(opts, "https://bad-format.example.com"),
		).toBeNull();

		// Bad signingAlgorithm warns once and strips only signingAlgorithm.
		const stripped1 = await findConfiguredResource(
			opts,
			"https://bad-alg.example.com",
		);
		const stripped2 = await findConfiguredResource(
			opts,
			"https://bad-alg.example.com",
		);
		expect(stripped1).toEqual({
			identifier: "https://bad-alg.example.com",
			accessTokenTtl: 180,
		});
		expect(stripped2).toEqual(stripped1);

		expect(warnSpy).toHaveBeenCalledTimes(3);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("after a placeholder row exists, editing or removing a config field still takes effect", async () => {
		const identifier = "https://api.example.com/editable-config";
		const { ctx } = await bootWithResourcesOption({
			enforcePerClientResources: false,
			resources: [
				{
					identifier,
					accessTokenTtl: 300,
					allowedScopes: ["read"],
				},
			],
		});
		const initialOpts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			enforcePerClientResources: false,
			resources: [
				{
					identifier,
					accessTokenTtl: 300,
					allowedScopes: ["read"],
				},
			],
		};

		const placeholder = await ensureResourceRow(
			{ context: ctx } as unknown as GenericEndpointContext,
			initialOpts,
			identifier,
		);
		expect(placeholder).toMatchObject({
			identifier,
			accessTokenTtl: null,
			allowedScopes: [],
			policyVersion: RESOURCE_POLICY_VERSION,
			disabled: false,
		});

		// Simulate redeploy with edited TTL and removed allowedScopes.
		const updatedOpts: OAuthOptions<Scope[]> = {
			...initialOpts,
			resources: [{ identifier, accessTokenTtl: 90 }],
		};
		const policy = await resolveResourcePolicy(
			{ context: ctx } as unknown as GenericEndpointContext,
			updatedOpts,
			{
				resource: identifier,
				clientId: "client-1",
				requestedScopes: ["read", "write"],
			},
		);
		expect(policy.accessTokenTtl).toBe(90);
		expect(policy.effectiveScopes).toEqual(["read", "write"]);
	});

	it("getResourceCustomClaims combines stored rows and config-only entries in audience order", async () => {
		const firstId = "https://api.example.com/claims-1";
		const secondId = "https://api.example.com/claims-2";
		const { ctx } = await bootWithResourcesOption();
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: firstId,
				name: "First",
				customClaims: { shared: "from-db-1", onlyDb: true },
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const opts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			resources: [
				{
					identifier: firstId,
					customClaims: { shared: "from-config-1", fromFirst: 1 },
				},
				{
					identifier: secondId,
					customClaims: { shared: "from-config-2", fromSecond: 2 },
				},
			],
		};

		const claims = await getResourceCustomClaims(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			[firstId, secondId],
		);
		expect(claims).toEqual({
			shared: "from-config-2",
			fromFirst: 1,
			fromSecond: 2,
		});
	});
});

describe("getResource + per-adapter cache", () => {
	it("returns the combined resource when cache is not opt-in", async () => {
		const identifier = "https://api.example.com/uncached";
		const { ctx, opts } = await bootWithResourcesOption({
			resources: [identifier],
		});

		const resource = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(resource?.identifier).toBe(identifier);
	});

	it("caches raw rows (including misses) when identifier is in cachedResources and invalidates per adapter", async () => {
		const identifier = "https://api.example.com/cached";
		const cachedResources = new Set([identifier]);
		const { ctx, opts } = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});

		// First lookup misses the DB row and caches `null`, returning config-only.
		const first = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(first?.name).toBe(identifier);

		// Insert a row directly in the DB while cached.
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Created externally",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		// Cached null lookup still wins until invalidated.
		const second = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(second?.name).toBe(identifier);

		// After invalidation for this adapter, lookup reads the DB row.
		invalidateResourceCache(ctx.adapter, identifier);
		const third = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(third?.name).toBe("Created externally");

		// Mutate externally again; cache holds previous row.
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { name: "Updated externally" },
		});
		const fourth = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(fourth?.name).toBe("Created externally");

		invalidateResourceCache(ctx.adapter, identifier);
		const fifth = await getResource(
			{ context: ctx } as unknown as GenericEndpointContext,
			opts,
			identifier,
		);
		expect(fifth?.name).toBe("Updated externally");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 */
	it("isolates cached rows per adapter across separate instances", async () => {
		const identifier = "https://api.example.com/shared-id";
		const cachedResources = new Set([identifier]);

		const firstInstance = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});
		const secondInstance = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});

		await firstInstance.ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Instance One",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		await secondInstance.ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Instance Two",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const fromFirst = await getResource(
			{ context: firstInstance.ctx } as unknown as GenericEndpointContext,
			firstInstance.opts,
			identifier,
		);
		const fromSecond = await getResource(
			{ context: secondInstance.ctx } as unknown as GenericEndpointContext,
			secondInstance.opts,
			identifier,
		);

		expect(fromFirst?.name).toBe("Instance One");
		expect(fromSecond?.name).toBe("Instance Two");
	});
});
