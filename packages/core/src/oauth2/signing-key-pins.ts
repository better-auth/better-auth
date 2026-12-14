import { __getBetterAuthGlobal } from "../context/global";
import { getCurrentAdapter } from "../context/transaction";
import type { GenericEndpointContext } from "../types/context";

type SigningKeyPinCheck = (
	ctx: GenericEndpointContext,
	keyId: string,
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
	model = "oauthResource",
): Promise<boolean> {
	const adapter = await getCurrentAdapter(ctx.context.adapter);
	const row = await adapter.findOne<{ id: string }>({
		model,
		where: [{ field: "signingKeyId", value: keyId }],
		select: ["id"],
	});
	return row !== null;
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
): Promise<boolean> {
	const plugins = ctx.context.options?.plugins;
	if (!plugins?.length) {
		return false;
	}
	const registry = pinCheckRegistry();
	for (const plugin of plugins) {
		const check = registry.get(plugin);
		if (check) {
			if (await check(ctx, keyId)) return true;
			continue;
		}
		// During a rolling upgrade, 1.7.30 providers expose the resource
		// schema but do not register a pin check.
		if (plugin.id !== "oauth-provider") continue;
		const resource = plugin.schema?.oauthResource;
		if (
			resource?.fields.signingKeyId &&
			(await hasOAuthResourcePin(ctx, keyId, resource.modelName))
		) {
			return true;
		}
	}
	return false;
}
