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
	getResource,
	getResourceAllowedScopes,
	getResourceCustomClaims,
	invalidateResourceCache,
	isAudienceClaimAllowed,
	isClientResourceServerForAnyAudience,
	lookupConfiguredResource,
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

	it("marks a removed configManaged row as disabled while leaving unmarked rows unchanged", () => {
		const placeholderRow = makeRow({
			configManaged: true,
			disabled: false,
			allowedScopes: [],
		});
		const removedManaged = combineResource(placeholderRow, null);
		expect(removedManaged).toMatchObject({
			identifier: placeholderRow.identifier,
			configManaged: true,
			disabled: true,
		});

		const legacyRow = makeRow({
			configManaged: false,
			disabled: false,
			allowedScopes: ["read"],
			policyVersion: 1,
		});
		const removedLegacy = combineResource(legacyRow, null);
		expect(removedLegacy).toEqual(legacyRow);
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
			(await lookupConfiguredResource(opts, "https://arbitrary-1.example.com"))
				.status,
		).toBe("missing");
		expect(
			(await lookupConfiguredResource(opts, "https://arbitrary-2.example.com"))
				.status,
		).toBe("missing");
		expect(validator).not.toHaveBeenCalled();

		// Bad identifier warns once and skips on repeat lookups.
		expect(
			(await lookupConfiguredResource(opts, "https://rejected.example.com"))
				.status,
		).toBe("invalid");
		expect(
			(await lookupConfiguredResource(opts, "https://rejected.example.com"))
				.status,
		).toBe("invalid");
		expect(validator).toHaveBeenCalledTimes(1);

		// Bad accessTokenFormat warns once and skips.
		expect(
			(await lookupConfiguredResource(opts, "https://bad-format.example.com"))
				.status,
		).toBe("invalid");
		expect(
			(await lookupConfiguredResource(opts, "https://bad-format.example.com"))
				.status,
		).toBe("invalid");

		// Bad signingAlgorithm warns once and strips only signingAlgorithm.
		const stripped1 = await lookupConfiguredResource(
			opts,
			"https://bad-alg.example.com",
		);
		const stripped2 = await lookupConfiguredResource(
			opts,
			"https://bad-alg.example.com",
		);
		expect(stripped1).toEqual({
			status: "valid",
			entry: {
				identifier: "https://bad-alg.example.com",
				accessTokenTtl: 180,
			},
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

	it("invalid config entry resolves to null even when a placeholder row exists (no fail-open)", async () => {
		const formatId = "https://api.example.com/invalid-format-with-row";
		const validatorId = "https://api.example.com/invalid-id-with-row";
		const algId = "https://api.example.com/invalid-alg-with-row";
		const { ctx } = await bootWithResourcesOption({
			enforcePerClientResources: false,
		});

		const initialOpts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			enforcePerClientResources: false,
			resources: [
				{ identifier: formatId, allowedScopes: ["read"] },
				{ identifier: validatorId, allowedScopes: ["read"] },
				{ identifier: algId, allowedScopes: ["read"] },
			],
		};

		// Create placeholder rows as client linking does, and add stored customClaims on formatId.
		await ensureResourceRow(
			{ context: ctx } as unknown as GenericEndpointContext,
			initialOpts,
			formatId,
		);
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: formatId }],
			update: { customClaims: { leaked: true } },
		});
		await ensureResourceRow(
			{ context: ctx } as unknown as GenericEndpointContext,
			initialOpts,
			validatorId,
		);
		await ensureResourceRow(
			{ context: ctx } as unknown as GenericEndpointContext,
			initialOpts,
			algId,
		);

		// Redeploy with invalid accessTokenFormat + disabled: true, rejected identifierValidator,
		// and unsupported signingAlgorithm.
		const redeployedOpts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			enforcePerClientResources: false,
			identifierValidator: async (id) => id !== validatorId,
			resources: [
				{
					identifier: formatId,
					accessTokenFormat: "bogus" as never,
					disabled: true,
				},
				{
					identifier: validatorId,
					allowedScopes: ["read"],
				},
				{
					identifier: algId,
					signingAlgorithm: "HS256" as never,
					allowedScopes: ["read"],
				},
			],
		};
		const epCtx = { context: ctx } as unknown as GenericEndpointContext;

		// Invalid accessTokenFormat fails closed to null / invalid_target despite stored row.
		expect(await getResource(epCtx, redeployedOpts, formatId)).toBeNull();
		await expect(
			resolveResourcePolicy(epCtx, redeployedOpts, {
				resource: formatId,
				clientId: "client-1",
				requestedScopes: ["write"],
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_target" }),
		});
		expect(await isAudienceClaimAllowed(epCtx, redeployedOpts, formatId)).toBe(
			false,
		);
		expect(
			await getResourceCustomClaims(epCtx, redeployedOpts, [formatId]),
		).toEqual({});

		// Rejected identifierValidator fails closed to null / invalid_target despite stored row.
		expect(await getResource(epCtx, redeployedOpts, validatorId)).toBeNull();
		await expect(
			resolveResourcePolicy(epCtx, redeployedOpts, {
				resource: validatorId,
				clientId: "client-1",
				requestedScopes: ["read"],
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_target" }),
		});
		expect(
			await isAudienceClaimAllowed(epCtx, redeployedOpts, validatorId),
		).toBe(false);

		// Unsupported signingAlgorithm still strips-and-warns and resolves normally.
		const algPolicy = await resolveResourcePolicy(epCtx, redeployedOpts, {
			resource: algId,
			clientId: "client-1",
			requestedScopes: ["read"],
		});
		expect(algPolicy.signingAlgorithm).toBeNull();
		expect(algPolicy.effectiveScopes).toEqual(["read"]);

		// Warn-once still holds across repeat lookups.
		await getResource(epCtx, redeployedOpts, formatId);
		await getResource(epCtx, redeployedOpts, validatorId);
		await getResource(epCtx, redeployedOpts, algId);
		expect(warnSpy).toHaveBeenCalledTimes(3);
	});

	it("removing a configured entry disables its configManaged placeholder, re-adding restores config overlay, and unmarked 1.7 / admin rows keep their stored policy", async () => {
		const removedId = "https://api.example.com/removed-object";
		const disabledId = "https://api.example.com/removed-disabled";
		const legacyId = "https://api.example.com/legacy-1-7-row";
		const adminId = "https://api.example.com/admin-created-row";
		const { ctx } = await bootWithResourcesOption({
			enforcePerClientResources: false,
		});
		const epCtx = { context: ctx } as unknown as GenericEndpointContext;

		const initialOpts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			enforcePerClientResources: false,
			resources: [
				{ identifier: removedId, allowedScopes: ["read"], accessTokenTtl: 180 },
				{ identifier: disabledId, disabled: true },
			],
		};

		// Create placeholder rows for both configured entries.
		const removedPlaceholder = await ensureResourceRow(
			epCtx,
			initialOpts,
			removedId,
		);
		expect(removedPlaceholder?.configManaged).toBe(true);
		const disabledPlaceholder = await ensureResourceRow(
			epCtx,
			initialOpts,
			disabledId,
		);
		expect(disabledPlaceholder?.configManaged).toBe(true);

		// Insert an unmarked 1.7 row (policyVersion: 1, allowedScopes: ["read"])
		// and an admin-created row (configManaged: false).
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: legacyId,
				name: "Legacy 1.7",
				allowedScopes: ["read"],
				policyVersion: 1,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: adminId,
				name: "Admin Created",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		// Redeploy with all configured entries removed.
		const removedOpts: OAuthOptions<Scope[]> = {
			loginPage: "/login",
			consentPage: "/consent",
			enforcePerClientResources: false,
			resources: [],
		};

		// Removed object entry with placeholder: invalid_target for read and write.
		for (const scope of ["read", "write"]) {
			await expect(
				resolveResourcePolicy(epCtx, removedOpts, {
					resource: removedId,
					clientId: "client-1",
					requestedScopes: [scope],
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: expect.objectContaining({ error: "invalid_target" }),
			});
		}

		// Config set disabled: true, then entry removed: still disabled.
		await expect(
			resolveResourcePolicy(epCtx, removedOpts, {
				resource: disabledId,
				clientId: "client-1",
				requestedScopes: ["read"],
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_target" }),
		});

		// Unmarked 1.7 row with policyVersion: 1 and ["read"]: enabled and restricted to "read".
		const legacyPolicy = await resolveResourcePolicy(epCtx, removedOpts, {
			resource: legacyId,
			clientId: "client-1",
			requestedScopes: ["read", "write"],
		});
		expect(legacyPolicy.effectiveScopes).toEqual(["read"]);
		await expect(
			resolveResourcePolicy(epCtx, removedOpts, {
				resource: legacyId,
				clientId: "client-1",
				requestedScopes: ["write"],
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: expect.objectContaining({ error: "invalid_scope" }),
		});

		// Admin-created row stays enabled.
		const adminPolicy = await resolveResourcePolicy(epCtx, removedOpts, {
			resource: adminId,
			clientId: "client-1",
			requestedScopes: ["read", "write"],
		});
		expect(adminPolicy.effectiveScopes).toEqual(["read", "write"]);

		// Re-adding the entry to resources restores the config overlay with configManaged kept.
		const readdedPolicy = await resolveResourcePolicy(epCtx, initialOpts, {
			resource: removedId,
			clientId: "client-1",
			requestedScopes: ["read", "write"],
		});
		expect(readdedPolicy.effectiveScopes).toEqual(["read"]);
		expect(readdedPolicy.accessTokenTtl).toBe(180);
		const storedAfterReadd = await ctx.adapter.findOne<OAuthResource>({
			model: "oauthResource",
			where: [{ field: "identifier", value: removedId }],
		});
		expect(storedAfterReadd?.configManaged).toBe(true);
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

	it("caches found rows only (never misses) when identifier is in cachedResources and invalidates per adapter", async () => {
		const configuredId = "https://api.example.com/cached";
		const externalId = "https://api.example.com/created-elsewhere";
		const cachedResources = new Set([configuredId, externalId]);
		const { ctx, opts } = await bootWithResourcesOption({
			resources: [configuredId],
			cachedResources,
		});
		const epCtx = { context: ctx } as unknown as GenericEndpointContext;

		// Non-configured miss is NOT cached: when another instance creates the row,
		// the next lookup sees it immediately instead of staying null (invalid_target).
		expect(await getResource(epCtx, opts, externalId)).toBeNull();
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: externalId,
				name: "Created On Another Instance",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const foundExternal = await getResource(epCtx, opts, externalId);
		expect(foundExternal?.name).toBe("Created On Another Instance");

		// Configured miss is also NOT cached: first lookup returns config-only,
		// and an externally inserted row is visible on the very next lookup.
		const first = await getResource(epCtx, opts, configuredId);
		expect(first?.name).toBe(configuredId);

		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: configuredId,
				name: "Created externally",
				allowedScopes: [],
				policyVersion: RESOURCE_POLICY_VERSION,
				disabled: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const second = await getResource(epCtx, opts, configuredId);
		expect(second?.name).toBe("Created externally");

		// Now that the row was found and cached, an external update is masked until invalidated.
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: configuredId }],
			update: { name: "Updated externally" },
		});
		const third = await getResource(epCtx, opts, configuredId);
		expect(third?.name).toBe("Created externally");

		invalidateResourceCache(ctx.adapter, configuredId);
		const fourth = await getResource(epCtx, opts, configuredId);
		expect(fourth?.name).toBe("Updated externally");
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

describe("isClientResourceServerForAnyAudience", () => {
	const identifier = "https://api.example.com/served";
	const cachedResources = new Set([identifier]);

	it("authorizes a configured resource with serverClientIds and no stored row, and rejects a string entry", async () => {
		const designated = await bootWithResourcesOption({
			resources: [{ identifier, serverClientIds: ["rs-client"] }],
			cachedResources,
		});
		const other = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});
		const designatedCtx = {
			context: designated.ctx,
		} as unknown as GenericEndpointContext;
		const otherCtx = {
			context: other.ctx,
		} as unknown as GenericEndpointContext;

		// Neither instance has a stored oauthResource row.
		expect(
			await designated.ctx.adapter.findOne({
				model: "oauthResource",
				where: [{ field: "identifier", value: identifier }],
			}),
		).toBeNull();
		expect(
			await other.ctx.adapter.findOne({
				model: "oauthResource",
				where: [{ field: "identifier", value: identifier }],
			}),
		).toBeNull();

		// Populate the cache on the designating provider.
		const cached = await getResource(
			designatedCtx,
			designated.opts,
			identifier,
		);
		expect(cached?.serverClientIds).toEqual(["rs-client"]);

		await expect(
			isClientResourceServerForAnyAudience(
				designatedCtx,
				designated.opts,
				"rs-client",
				[identifier],
			),
		).resolves.toBe(true);
		await expect(
			isClientResourceServerForAnyAudience(otherCtx, other.opts, "rs-client", [
				identifier,
			]),
		).resolves.toBe(false);
	});

	it("applies a removal from stored serverClientIds immediately while the resource is cached", async () => {
		const instance = await bootWithResourcesOption({
			resources: [identifier],
			cachedResources,
		});
		const ctx = instance.ctx;
		const endpointCtx = { context: ctx } as unknown as GenericEndpointContext;
		const { headers } = await instance.signInWithTestUser();

		await instance.auth.api.adminUpdateOAuthResource({
			headers,
			params: { identifier },
			body: { serverClientIds: ["rs-client"] },
		});

		await getResource(endpointCtx, instance.opts, identifier);
		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"rs-client",
				[identifier],
			),
		).resolves.toBe(true);

		// Change the row without invalidating the cache, as another process would.
		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: identifier }],
			update: { serverClientIds: [] },
		});
		const stale = await getResource(endpointCtx, instance.opts, identifier);
		expect(stale?.serverClientIds).toEqual(["rs-client"]);

		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"rs-client",
				[identifier],
			),
		).resolves.toBe(false);
	});

	it("overlays config-set serverClientIds over a different stored value", async () => {
		const instance = await bootWithResourcesOption({
			resources: [{ identifier, serverClientIds: ["config-rs"] }],
		});
		const ctx = instance.ctx;
		const endpointCtx = { context: ctx } as unknown as GenericEndpointContext;

		// Insert a stored row naming a different server client.
		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier,
				name: "Stored",
				allowedScopes: [],
				serverClientIds: ["stored-rs"],
				disabled: false,
				policyVersion: RESOURCE_POLICY_VERSION,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});

		const combined = await getResource(endpointCtx, instance.opts, identifier);
		expect(combined?.serverClientIds).toEqual(["config-rs"]);

		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"config-rs",
				[identifier],
			),
		).resolves.toBe(true);
		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"stored-rs",
				[identifier],
			),
		).resolves.toBe(false);
	});

	it("denies authorization for an invalid configured resource even with a stored row, and still grants for a removed configManaged row", async () => {
		const invalidId = "https://api.example.com/invalid-rs";
		const removedId = "https://api.example.com/removed-rs";
		const configuredResources: Array<
			string | { identifier: string; accessTokenFormat?: string }
		> = [{ identifier: invalidId, accessTokenFormat: "bogus" }, removedId];
		const instance = await bootWithResourcesOption({
			resources: configuredResources as OAuthOptions<Scope[]>["resources"],
		});
		const ctx = instance.ctx;
		const endpointCtx = { context: ctx } as unknown as GenericEndpointContext;
		const { headers } = await instance.signInWithTestUser();

		await ctx.adapter.create({
			model: "oauthResource",
			data: {
				identifier: invalidId,
				name: "Invalid",
				allowedScopes: [],
				serverClientIds: ["rs-client"],
				disabled: false,
				policyVersion: RESOURCE_POLICY_VERSION,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		await instance.auth.api.adminUpdateOAuthResource({
			headers,
			params: { identifier: removedId },
			body: { serverClientIds: ["rs-client"] },
		});

		// Remove `removedId` from config; its configManaged row now resolves disabled.
		configuredResources.splice(1, 1);
		const removedResource = await getResource(
			endpointCtx,
			instance.opts,
			removedId,
		);
		expect(removedResource?.disabled).toBe(true);

		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"rs-client",
				[invalidId],
			),
		).resolves.toBe(false);
		await expect(
			isClientResourceServerForAnyAudience(
				endpointCtx,
				instance.opts,
				"rs-client",
				[removedId],
			),
		).resolves.toBe(true);
	});

	it("returns false without a query when there are no audiences", async () => {
		const instance = await bootWithResourcesOption();
		const ctx = instance.ctx;
		const findMany = vi.spyOn(ctx.adapter, "findMany");
		await expect(
			isClientResourceServerForAnyAudience(
				{ context: ctx } as unknown as GenericEndpointContext,
				instance.opts,
				"rs-client",
				[],
			),
		).resolves.toBe(false);
		expect(findMany).not.toHaveBeenCalled();
		findMany.mockRestore();
	});
});
