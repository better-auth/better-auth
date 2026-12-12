import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal("AsyncLocalStorage", undefined);
	Reflect.deleteProperty(globalThis, "AsyncLocalStorage");
	// Simulate a runtime without Node's builtin.
	if (typeof process.getBuiltinModule === "function") {
		const getBuiltinModule = process.getBuiltinModule.bind(process);
		vi.spyOn(process, "getBuiltinModule").mockImplementation((id) =>
			id === "node:async_hooks" ? undefined : getBuiltinModule(id),
		);
	}
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("pure getAsyncLocalStorage", () => {
	it("selects the runtime constructor on first use and keeps the successful result", async () => {
		const { getAsyncLocalStorage } = await import("./pure.index");
		vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
		const result = getAsyncLocalStorage();
		expect(result).toBeInstanceOf(Promise);
		await expect(result).resolves.toBe(AsyncLocalStorage);
		vi.stubGlobal("AsyncLocalStorage", undefined);
		await expect(getAsyncLocalStorage()).resolves.toBe(AsyncLocalStorage);
	});

	it.each([
		{ name: "null", value: null, expectedType: "object" },
		{ name: "undefined", value: undefined, expectedType: "undefined" },
		{ name: "object", value: {}, expectedType: "object" },
	])(
		"reports an invalid runtime constructor ($name) and recovers when it is replaced",
		async ({ value, expectedType }) => {
			vi.stubGlobal("AsyncLocalStorage", value);
			const { getAsyncLocalStorage } = await import("./pure.index");
			await expect(getAsyncLocalStorage()).rejects.toThrow(
				`Invalid globalThis.AsyncLocalStorage: expected a function, received ${expectedType}.`,
			);
			vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
			await expect(getAsyncLocalStorage()).resolves.toBe(AsyncLocalStorage);
		},
	);

	/**
	 * @see https://nodejs.org/api/async_context.html#asynchronous-context-tracking
	 */
	it("rejects without runtime storage and retries when it becomes available", async () => {
		const { getAsyncLocalStorage } = await import("./pure.index");
		await expect(getAsyncLocalStorage()).rejects.toThrow(
			"AsyncLocalStorage is required",
		);
		vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
		await expect(getAsyncLocalStorage()).resolves.toBe(AsyncLocalStorage);
	});

	/**
	 * @see https://nodejs.org/api/async_context.html#asynclocalstoragerunstore-callback-args
	 */
	it.runIf(typeof process.getBuiltinModule === "function")(
		"uses the runtime builtin so overlapping callbacks keep their own stores",
		async () => {
			vi.spyOn(process, "getBuiltinModule").mockReturnValue({
				AsyncLocalStorage,
			});
			const { getAsyncLocalStorage } = await import("./pure.index");
			const Storage = await getAsyncLocalStorage();
			expect(Storage).toBe(AsyncLocalStorage);
			const storage = new Storage<string>();
			const read = (store: string, delay: number) =>
				storage.run(store, async () => {
					await new Promise((resolve) => setTimeout(resolve, delay));
					return storage.getStore();
				});
			await expect(
				Promise.all([read("first", 0), read("second", 10)]),
			).resolves.toEqual(["first", "second"]);
		},
	);
});
