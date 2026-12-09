import type { GenericEndpointContext } from "@better-auth/core";
import { isUniqueViolation } from "@better-auth/core/db/internal";
import { APIError, getSessionFromCtx } from "better-auth/api";
import {
	assertIdentifierValid,
	buildResourceRow,
	combineResource,
	ensureResourceRow,
	getResourceAllowedScopes,
	invalidateResourceCache,
	listConfiguredResources,
	lookupConfiguredResource,
	RESOURCE_POLICY_VERSION,
} from "../resources";
import type {
	OAuthOptions,
	OAuthResource,
	OAuthResourceInput,
	Scope,
} from "../types";
import { assertResourcePrivileges } from "./privileges";

const resourceModel = (opts: OAuthOptions<Scope[]>) =>
	opts.schema?.oauthResource?.modelName ?? "oauthResource";

const linkModel = (opts: OAuthOptions<Scope[]>) =>
	opts.schema?.oauthClientResource?.modelName ?? "oauthClientResource";

const clientModel = (opts: OAuthOptions<Scope[]>) =>
	opts.schema?.oauthClient?.modelName ?? "oauthClient";

/**
 * Decode a URL path-segment parameter.
 *
 * better-call's router (better-call@1.3.5) does NOT decode path params —
 * `tryDecode` is wired into cookie parsing only. So a raw HTTP caller hitting
 * `/admin/oauth2/resources/https%3A%2F%2Fapi.example.com` lands here with
 * `ctx.params.identifier === "https%3A%2F%2Fapi.example.com"`, which never
 * matches the stored `https://api.example.com` row. Decode every path
 * segment that holds a URI-valued identifier so the admin handlers behave
 * identically to in-process `auth.api.*` calls (which pass already-decoded
 * JS strings).
 *
 * Falls back to the raw string when decode fails so a malformed identifier
 * surfaces as a clean NOT_FOUND from the row lookup rather than a 500.
 *
 * @internal
 */
function decodePathParam(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

// `validateIdentifier` is shared with the seed path — see
// {@link assertIdentifierValid} in `../resources.ts`.

function toWireResource(row: OAuthResource): OAuthResource {
	return {
		...row,
		allowedScopes: getResourceAllowedScopes(row),
		configManaged: row.configManaged ?? false,
		// Rows written before the column existed hold `null`; report `[]` so a
		// response can be sent back through PATCH unchanged.
		serverClientIds: row.serverClientIds ?? [],
	};
}

export async function createResourceEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const session = await getSessionFromCtx(ctx);
	await assertResourcePrivileges(ctx, session, opts, "create");

	const input = ctx.body as OAuthResourceInput;
	if (!input?.identifier) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: "identifier is required",
		});
	}
	await assertIdentifierValid(opts, input.identifier);

	const configured = await lookupConfiguredResource(opts, input.identifier);
	if (configured.status !== "missing") {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: `resource ${input.identifier} is configured in plugin resources and cannot be created through the admin API`,
		});
	}

	const now = new Date();
	let created: OAuthResource;
	try {
		created = await ctx.context.adapter.create<
			ReturnType<typeof buildResourceRow>,
			OAuthResource
		>({
			model: resourceModel(opts),
			data: buildResourceRow(input, now),
		});
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_request",
				error_description: `resource ${input.identifier} already exists`,
			});
		}
		throw err;
	}
	if (!created) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: `resource ${input.identifier} could not be created`,
		});
	}
	invalidateResourceCache(ctx.context.adapter, created.identifier);
	return ctx.json(toWireResource(created), { status: 201 });
}

export async function listResourcesEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const session = await getSessionFromCtx(ctx);
	await assertResourcePrivileges(ctx, session, opts, "list");
	const [rows, { valid: configuredEntries, invalid: invalidIdentifiers }] =
		await Promise.all([
			ctx.context.adapter.findMany<OAuthResource>({
				model: resourceModel(opts),
			}),
			listConfiguredResources(opts),
		]);
	const configuredByIdentifier = new Map(
		configuredEntries.map((entry) => [entry.identifier, entry]),
	);
	const seenIdentifiers = new Set<string>();
	const combined: OAuthResource[] = [];
	for (const row of rows ?? []) {
		seenIdentifiers.add(row.identifier);
		if (invalidIdentifiers.has(row.identifier)) continue;
		const resolved = combineResource(
			row,
			configuredByIdentifier.get(row.identifier) ?? null,
		);
		if (resolved) combined.push(resolved);
	}
	// The unfiltered query is capped by the adapter's default limit, so look up
	// configured identifiers it missed before treating them as config-only.
	const unseen = configuredEntries.filter(
		(entry) => !seenIdentifiers.has(entry.identifier),
	);
	const unseenRows = unseen.length
		? await ctx.context.adapter.findMany<OAuthResource>({
				model: resourceModel(opts),
				where: [
					{
						field: "identifier",
						operator: "in",
						value: unseen.map((entry) => entry.identifier),
					},
				],
			})
		: [];
	const unseenRowByIdentifier = new Map(
		(unseenRows ?? []).map((row) => [row.identifier, row]),
	);
	for (const entry of unseen) {
		const resolved = combineResource(
			unseenRowByIdentifier.get(entry.identifier) ?? null,
			entry,
		);
		if (resolved) combined.push(resolved);
	}
	return ctx.json(combined.map(toWireResource));
}

export async function getResourceByIdentifierEndpoint(
	ctx: GenericEndpointContext & { params: { identifier: string } },
	opts: OAuthOptions<Scope[]>,
) {
	const identifier = decodePathParam(ctx.params.identifier);
	const session = await getSessionFromCtx(ctx);
	await assertResourcePrivileges(ctx, session, opts, "read", identifier);
	const [row, configured] = await Promise.all([
		ctx.context.adapter.findOne<OAuthResource>({
			model: resourceModel(opts),
			where: [{ field: "identifier", value: identifier }],
		}),
		lookupConfiguredResource(opts, identifier),
	]);
	const combined =
		configured.status === "invalid"
			? null
			: combineResource(
					row ?? null,
					configured.status === "valid" ? configured.entry : null,
				);
	if (!combined) {
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `resource ${identifier} not found`,
		});
	}
	return ctx.json(toWireResource(combined));
}

export async function updateResourceEndpoint(
	ctx: GenericEndpointContext & {
		params: { identifier: string };
		body: Partial<OAuthResourceInput>;
	},
	opts: OAuthOptions<Scope[]>,
) {
	const identifier = decodePathParam(ctx.params.identifier);
	const session = await getSessionFromCtx(ctx);
	await assertResourcePrivileges(ctx, session, opts, "update", identifier);

	const allowed: Array<Exclude<keyof OAuthResourceInput, "identifier">> = [
		"name",
		"accessTokenTtl",
		"refreshTokenTtl",
		"accessTokenFormat",
		"signingAlgorithm",
		"signingKeyId",
		"allowedScopes",
		"customClaims",
		"dpopBoundAccessTokensRequired",
		"serverClientIds",
		"disabled",
		"metadata",
	];
	const configured = await lookupConfiguredResource(opts, identifier);
	const configuredEntry =
		configured.status === "valid" ? configured.entry : null;
	if (configuredEntry) {
		const conflictingFields = allowed.filter(
			(key) =>
				Object.hasOwn(ctx.body, key) &&
				ctx.body[key] !== undefined &&
				configuredEntry[key] !== undefined,
		);
		if (conflictingFields.length > 0) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_request",
				error_description: `cannot update ${conflictingFields.join(", ")} for resource ${identifier} because these fields are configured in plugin resources`,
			});
		}
	}

	const existing = await ensureResourceRow(ctx, opts, identifier);
	if (!existing) {
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `resource ${identifier} not found`,
		});
	}

	// Build a minimal PATCH payload — only fields explicitly present in the
	// request body are touched. Identifier is immutable (it's the key).
	const update: Record<string, unknown> = { updatedAt: new Date() };
	for (const key of allowed) {
		if (!Object.hasOwn(ctx.body, key)) continue;
		if (ctx.body[key] === undefined) continue;
		if (key === "allowedScopes") {
			update[key] = ctx.body.allowedScopes ?? [];
			update.policyVersion = RESOURCE_POLICY_VERSION;
			continue;
		}
		update[key] = ctx.body[key];
	}
	if (
		configured.status === "missing" &&
		existing.configManaged === true &&
		ctx.body.disabled === false
	) {
		update.configManaged = false;
	}

	await ctx.context.adapter.update<OAuthResource>({
		model: resourceModel(opts),
		where: [{ field: "identifier", value: identifier }],
		update,
	});
	invalidateResourceCache(ctx.context.adapter, identifier);
	// `adapter.update` may return `null` or non-fresh data (see the Adapter
	// contract). Re-fetch the row so the response always reflects what was
	// persisted rather than serializing a `null` body for a row that exists.
	const refreshed = await ctx.context.adapter.findOne<OAuthResource>({
		model: resourceModel(opts),
		where: [{ field: "identifier", value: identifier }],
	});
	if (!refreshed) {
		// Row vanished between the update and the re-read (concurrent delete).
		// Surface a clean 404 instead of a null body.
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `resource ${identifier} not found`,
		});
	}
	return ctx.json(toWireResource(combineResource(refreshed, configuredEntry)!));
}

export async function deleteResourceEndpoint(
	ctx: GenericEndpointContext & { params: { identifier: string } },
	opts: OAuthOptions<Scope[]>,
) {
	const identifier = decodePathParam(ctx.params.identifier);
	const session = await getSessionFromCtx(ctx);
	await assertResourcePrivileges(ctx, session, opts, "delete", identifier);

	const configured = await lookupConfiguredResource(opts, identifier);
	if (configured.status !== "missing") {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_request",
			error_description: `resource ${identifier} is configured in plugin resources and cannot be deleted; remove it from resources first, or set disabled: true`,
		});
	}

	// Verify the row exists so we can return a clean 404 (vs. an opaque
	// "0 rows affected" result from the adapter).
	const existing = await ctx.context.adapter.findOne<OAuthResource>({
		model: resourceModel(opts),
		where: [{ field: "identifier", value: identifier }],
	});
	if (!existing) {
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `resource ${identifier} not found`,
		});
	}

	await ctx.context.adapter.delete({
		model: resourceModel(opts),
		where: [{ field: "identifier", value: identifier }],
	});
	// Hard-invalidate the cache on delete — RFC open question §1 says
	// existing tokens for a deleted resource should be cascade-rejected on
	// next verify, which depends on `getResource` returning null promptly.
	invalidateResourceCache(ctx.context.adapter, identifier);
	return ctx.json({ deleted: true });
}

/**
 * Link a client to a resource.
 *
 * Route: `POST /admin/oauth2/resources/:identifier/clients/:client_id`.
 * Path params carry the identifiers (RESTful linkage) — no body required.
 * Used by admins when {@link OAuthOptions.enforcePerClientResources} is on.
 */
export async function linkClientResourceEndpoint(
	ctx: GenericEndpointContext & {
		params: { identifier: string; client_id: string };
	},
	opts: OAuthOptions<Scope[]>,
) {
	const session = await getSessionFromCtx(ctx);
	const resourceId = decodePathParam(ctx.params.identifier);
	const clientId = decodePathParam(ctx.params.client_id);
	await assertResourcePrivileges(ctx, session, opts, "link", resourceId);

	// Confirm the client exists first so a missing client does not create a
	// placeholder row in `oauthResource`.
	const client = await ctx.context.adapter.findOne({
		model: clientModel(opts),
		where: [{ field: "clientId", value: clientId }],
	});
	if (!client) {
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `client ${clientId} not found`,
		});
	}
	const resource = await ensureResourceRow(ctx, opts, resourceId);
	if (!resource) {
		throw new APIError("NOT_FOUND", {
			error: "not_found",
			error_description: `resource ${resourceId} not found`,
		});
	}

	// The compound unique index makes this optimistic insert race-safe.
	try {
		await ctx.context.adapter.create({
			model: linkModel(opts),
			data: {
				clientId,
				resourceId,
				createdAt: new Date(),
			} as never,
		});
	} catch (err) {
		if (isUniqueViolation(err)) {
			return ctx.json({ linked: true, alreadyLinked: true });
		}
		throw err;
	}
	return ctx.json({ linked: true });
}

/**
 * Unlink a client from a resource.
 *
 * Route: `DELETE /admin/oauth2/resources/:identifier/clients/:client_id`.
 * Path params carry the identifiers (RESTful linkage) — no body required.
 */
export async function unlinkClientResourceEndpoint(
	ctx: GenericEndpointContext & {
		params: { identifier: string; client_id: string };
	},
	opts: OAuthOptions<Scope[]>,
) {
	const session = await getSessionFromCtx(ctx);
	const resourceId = decodePathParam(ctx.params.identifier);
	const clientId = decodePathParam(ctx.params.client_id);
	await assertResourcePrivileges(ctx, session, opts, "unlink", resourceId);

	await ctx.context.adapter.deleteMany({
		model: linkModel(opts),
		where: [
			{ field: "clientId", value: clientId },
			{ field: "resourceId", value: resourceId },
		],
	});
	return ctx.json({ unlinked: true });
}
