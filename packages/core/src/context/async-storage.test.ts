import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DBAdapter } from "../db/adapter";
import type { AuthEndpointContext } from "./endpoint-context";
import type { RequestStateWeakMap } from "./request-state";

const betterAuthGlobalKey = Symbol.for("better-auth:global");
const isolationError =
	"AsyncLocalStorage is required to keep concurrent requests separate";

let previousBetterAuthGlobal: PropertyDescriptor | undefined;

beforeEach(() => {
	previousBetterAuthGlobal = Object.getOwnPropertyDescriptor(
		globalThis,
		betterAuthGlobalKey,
	);
	Reflect.deleteProperty(globalThis, betterAuthGlobalKey);
	vi.stubGlobal("AsyncLocalStorage", undefined);
	Reflect.deleteProperty(globalThis, "AsyncLocalStorage");
});

afterEach(() => {
	vi.doUnmock("@better-auth/core/async_hooks");
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	Reflect.deleteProperty(globalThis, betterAuthGlobalKey);
	if (previousBetterAuthGlobal) {
		Object.defineProperty(
			globalThis,
			betterAuthGlobalKey,
			previousBetterAuthGlobal,
		);
	}
});

/**
 * Loads the context modules on the `edge` and `browser` entry of
 * `@better-auth/core/async_hooks`, with an empty shared context.
 */
async function loadContextWithPureAsyncHooks() {
	vi.resetModules();
	vi.doMock(
		"@better-auth/core/async_hooks",
		() => import("../async_hooks/pure.index"),
	);
	const context = await import("./index");
	const { __getBetterAuthGlobal } = await import("./global");
	return { ...context, sharedContext: __getBetterAuthGlobal().context };
}

function hideBuiltinAsyncLocalStorage() {
	if (typeof process.getBuiltinModule !== "function") return;
	const getBuiltinModule = process.getBuiltinModule.bind(process);
	vi.spyOn(process, "getBuiltinModule").mockImplementation((id) =>
		id === "node:async_hooks" ? undefined : getBuiltinModule(id),
	);
}

/**
 * @see https://nodejs.org/api/async_context.html#asynchronous-context-tracking
 */
describe("request context without a runtime AsyncLocalStorage", () => {
	beforeEach(() => {
		hideBuiltinAsyncLocalStorage();
	});

	it("refuses request-scoped operations and shares no storage", async () => {
		const context = await loadContextWithPureAsyncHooks();
		const callback = vi.fn();

		await expect(
			context.runWithRequestState(new WeakMap(), callback),
		).rejects.toThrow(isolationError);
		await expect(context.hasRequestState()).rejects.toThrow(isolationError);
		await expect(context.getRequestStateAsyncLocalStorage()).rejects.toThrow(
			isolationError,
		);
		await expect(
			context.runWithEndpointContext({} as AuthEndpointContext, callback),
		).rejects.toThrow(isolationError);
		await expect(
			context.getCurrentAuthContextAsyncLocalStorage(),
		).rejects.toThrow(isolationError);
		await expect(
			context.getCurrentDBAdapterAsyncLocalStorage(),
		).rejects.toThrow(isolationError);

		expect(callback).not.toHaveBeenCalled();
		expect(context.sharedContext).toEqual({});
	});

	it("does not run adapter work or hooks if storage initialization fails", async () => {
		const context = await loadContextWithPureAsyncHooks();
		const adapter = { transaction: vi.fn() } as unknown as DBAdapter;
		const callback = vi.fn();

		await expect(context.getCurrentAdapter(adapter)).rejects.toThrow(
			isolationError,
		);
		await expect(context.runWithAdapter(adapter, callback)).rejects.toThrow(
			isolationError,
		);
		await expect(context.runWithTransaction(adapter, callback)).rejects.toThrow(
			isolationError,
		);
		await expect(context.queueAfterTransactionHook(callback)).rejects.toThrow(
			isolationError,
		);
		expect(adapter.transaction).not.toHaveBeenCalled();
		expect(callback).not.toHaveBeenCalled();
	});
});

/**
 * @see https://nodejs.org/api/async_context.html#asynclocalstoragerunstore-callback-args
 */
describe("request context with a runtime AsyncLocalStorage on the pure entry", () => {
	const isolatesOverlappingRequests = async () => {
		const context = await loadContextWithPureAsyncHooks();
		const { get, set } = context.defineRequestState(() => "");
		const run = (store: RequestStateWeakMap, id: string) =>
			context.runWithRequestState(store, async () => {
				await set(id);
				await Promise.resolve();
				const endpointContext = { path: id } as AuthEndpointContext;
				return context.runWithEndpointContext(endpointContext, async () => {
					await Promise.resolve();
					return {
						state: await get(),
						path: context.getCurrentAuthEndpointContext().path,
					};
				});
			});

		await expect(
			Promise.all([run(new WeakMap(), "first"), run(new WeakMap(), "second")]),
		).resolves.toEqual([
			{ state: "first", path: "first" },
			{ state: "second", path: "second" },
		]);
	};

	it("uses globalThis.AsyncLocalStorage", async () => {
		hideBuiltinAsyncLocalStorage();
		vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
		await isolatesOverlappingRequests();
	});

	it.runIf(typeof process.getBuiltinModule === "function")(
		"uses the runtime builtin",
		async () => {
			await isolatesOverlappingRequests();
		},
	);
});
