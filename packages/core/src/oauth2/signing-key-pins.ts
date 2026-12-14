import { __getBetterAuthGlobal } from "../context/global";
import { getCurrentAdapter } from "../context/transaction";
import type { Where } from "../db/adapter";
import type { GenericEndpointContext } from "../types/context";

type MatchesKey = (pin: string) => Promise<boolean>;

type SigningKeyPinCheck = (
	ctx: GenericEndpointContext,
	keyId: string,
	matchesKey: MatchesKey,
) => Promise<boolean>;

function pinCheckRegistry(): WeakMap<object, SigningKeyPinCheck> {
	const shared = __getBetterAuthGlobal();
	shared.signingKeyPinChecks ??= new WeakMap();
	return shared.signingKeyPinChecks as WeakMap<object, SigningKeyPinCheck>;
}

/**
 * Registers a check indicating whether a plugin pins a JWKS key by `id`.
 * The shared registry lets separately bundled copies of core look up the
 * same plugin without extending `BetterAuthPlugin`.
 *
 * @internal
 */
export function registerSigningKeyPinCheck(
	plugin: object,
	check: SigningKeyPinCheck,
): void {
	pinCheckRegistry().set(plugin, check);
}

/** @internal */
export async function hasOAuthResourcePin(
	ctx: GenericEndpointContext,
	keyId: string,
	matchesKey: MatchesKey,
	model = "oauthResource",
): Promise<boolean> {
	const adapter = await getCurrentAdapter(ctx.context.adapter);
	const idFormat = ctx.context.options.advanced?.database?.generateId;
	if (
		idFormat !== "serial" &&
		idFormat !== "uuid" &&
		adapter.id !== "mongodb-adapter"
	) {
		const row = await adapter.findOne<{ id: string }>({
			model,
			where: [{ field: "signingKeyId", value: keyId }],
			select: ["id"],
		});
		return row !== null;
	}
	const configuredLimit =
		ctx.context.options.advanced?.database?.defaultFindManyLimit;
	const limit =
		configuredLimit &&
		Number.isSafeInteger(configuredLimit) &&
		configuredLimit > 0
			? Math.min(configuredLimit, 100)
			: 100;

	const seen = new Set<string>();
	let cursor: string | undefined;
	// Native IDs can have several string representations. Follow the
	// identifier cursor so removing a resource cannot skip the next pin.
	for (;;) {
		const where: Where[] = [
			{ field: "signingKeyId", operator: "ne", value: null },
		];
		if (cursor !== undefined)
			where.push({ field: "identifier", operator: "gt", value: cursor });
		const page = await adapter.findMany<{
			identifier: string;
			signingKeyId: string;
		}>({
			model,
			where,
			select: ["identifier", "signingKeyId"],
			sortBy: { field: "identifier", direction: "asc" },
			limit,
		});
		for (const resource of page) {
			const pin = resource.signingKeyId;
			if (!pin || seen.has(pin)) continue;
			if (await matchesKey(pin)) return true;
			seen.add(pin);
		}
		const last = page.at(-1);
		if (!last || page.length < limit) return false;
		if (last.identifier === cursor)
			throw new Error("OAuth resource pin lookup did not advance");
		cursor = last.identifier;
	}
}

/**
 * Returns `true` if any plugin installed on `ctx.context.options.plugins`
 * reports that `keyId` is explicitly pinned.
 *
 * @internal
 */
export async function isSigningKeyPinned(
	ctx: GenericEndpointContext,
	keyId: string,
	matchesKey: MatchesKey,
): Promise<boolean> {
	const plugins = ctx.context.options?.plugins;
	if (!plugins?.length) {
		return false;
	}
	const registry = pinCheckRegistry();
	for (const plugin of plugins) {
		const check = registry.get(plugin);
		if (check) {
			if (await check(ctx, keyId, matchesKey)) return true;
			continue;
		}
		// During a rolling upgrade, 1.7.30 providers expose the resource
		// schema but do not register a pin check.
		if (plugin.id !== "oauth-provider") continue;
		const resource = plugin.schema?.oauthResource;
		if (!resource?.fields.signingKeyId) return true;
		if (await hasOAuthResourcePin(ctx, keyId, matchesKey, resource.modelName))
			return true;
	}
	return false;
}
