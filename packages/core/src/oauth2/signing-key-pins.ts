import { __getBetterAuthGlobal } from "../context/global";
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
 * Stored in a shared `WeakMap` keyed by plugin object so `jwt` can avoid
 * retiring pinned keys without coupling to `oauth-provider` or extending
 * `BetterAuthPlugin`.
 *
 * @internal
 */
export function registerSigningKeyPinCheck(
	plugin: object,
	check: SigningKeyPinCheck,
): void {
	pinCheckRegistry().set(plugin, check);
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
		if (check && (await check(ctx, keyId))) {
			return true;
		}
	}
	return false;
}
