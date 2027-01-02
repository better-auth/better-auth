import { defineRequestState } from "@better-auth/core/context";
import type { ActiveSpan } from "@better-auth/core/instrumentation";

interface HttpSpanState {
	span: ActiveSpan | null;
	request: Request | null;
	readyToClaim: boolean;
}

const { get } = defineRequestState<HttpSpanState>(() => ({
	span: null,
	request: null,
	readyToClaim: false,
}));

/**
 * Registers the root OpenTelemetry span for the active HTTP router request.
 *
 * @internal
 */
export async function setActiveHttpSpan(
	span: ActiveSpan | null,
	request: Request | null = null,
) {
	const state = await get();
	state.span = span;
	state.request = request;
	state.readyToClaim = false;
}

/**
 * Updates the active `Request` reference if an `onRequest` hook replaced it.
 *
 * @internal
 */
export async function updateActiveHttpRequest(request: Request) {
	const state = await get().catch(() => null);
	if (state && state.span) {
		state.request = request;
	}
}

/**
 * Arms or disarms top-level HTTP span claiming around the router's direct
 * endpoint invocation so earlier `onRequest` / middleware calls to `auth.api.*`
 * cannot consume or mislabel the root request span.
 *
 * @internal
 */
export async function setRouterDispatchActive(active: boolean) {
	const state = await get().catch(() => null);
	if (state) {
		state.readyToClaim = active && state.span !== null;
	}
}

/**
 * Claims the root HTTP span for the top-level router dispatch matching
 * `request`, clearing it so any nested `auth.api.*` calls create child spans.
 *
 * @internal
 */
export async function claimActiveHttpSpan(
	request: Request | undefined,
): Promise<ActiveSpan | null> {
	if (!request) return null;
	const state = await get().catch(() => null);
	if (
		!state ||
		!state.readyToClaim ||
		!state.span ||
		state.request !== request
	) {
		return null;
	}
	const span = state.span;
	state.span = null;
	state.request = null;
	state.readyToClaim = false;
	return span;
}
