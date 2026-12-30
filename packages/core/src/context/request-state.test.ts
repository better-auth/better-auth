import { describe, expect, it, onTestFinished, vi } from "vitest";
import { __getBetterAuthGlobal } from "./global";
import type { RequestStateWeakMap } from "./request-state";
import {
	defineRequestState,
	getCurrentRequestState,
	hasRequestState,
	runWithRequestState,
} from "./request-state";

describe("request-state", () => {
	describe("runWithRequestState", () => {
		it("should execute function within request state context", async () => {
			const store: RequestStateWeakMap = new WeakMap();
			const result = await runWithRequestState(store, async () => {
				const hasStore = await hasRequestState();
				expect(hasStore).toBe(true);
				return "success";
			});
			expect(result).toBe("success");
		});

		it("should isolate request states between concurrent requests", async () => {
			const store1: RequestStateWeakMap = new WeakMap();
			const store2: RequestStateWeakMap = new WeakMap();

			const { get, set } = defineRequestState(() => ({}) as { id: string });

			const [result1, result2] = await Promise.all([
				runWithRequestState(store1, async () => {
					await set({ id: "store1" });
					// Simulate some async work
					await new Promise((resolve) => setTimeout(resolve, 10));
					return await get();
				}),
				runWithRequestState(store2, async () => {
					await set({ id: "store2" });
					// Simulate some async work
					await new Promise((resolve) => setTimeout(resolve, 5));
					return await get();
				}),
			]);

			expect(result1).toEqual({ id: "store1" });
			expect(result2).toEqual({ id: "store2" });
		});

		it("should support nested async operations", async () => {
			const store: RequestStateWeakMap = new WeakMap();
			const { get, set } = defineRequestState(() => ({ value: 1 }));

			await runWithRequestState(store, async () => {
				const nestedResult = await (async () => {
					const current = await get();
					await set({ value: (current?.value || 0) + 1 });
					return await get();
				})();

				expect(nestedResult).toEqual({ value: 2 });
				expect(await get()).toEqual({ value: 2 });
			});
		});

		it("initializes a shared value once for parallel reads in one request", async () => {
			const init = vi.fn(() => new Map<string, number>());
			const state = defineRequestState(init);
			await runWithRequestState(new WeakMap(), async () => {
				const [first, second] = await Promise.all([state.get(), state.get()]);
				expect(first).toBe(second);
				expect(init).toHaveBeenCalledTimes(1);
			});
		});

		it("keeps an explicit value set while initialization is pending", async () => {
			let finish!: (value: string) => void;
			let started!: () => void;
			const initializing = new Promise<void>((resolve) => {
				started = resolve;
			});
			const state = defineRequestState(
				() =>
					new Promise<string>((resolve) => {
						finish = resolve;
						started();
					}),
			);
			await runWithRequestState(new WeakMap(), async () => {
				const first = state.get();
				await initializing;
				await state.set("explicit");
				finish("initial");
				expect(await first).toBe("initial");
				expect(await state.get()).toBe("explicit");
			});
		});

		it.each(["throws", "rejects"] as const)(
			"shares the error when initialization %s and retries on the next read",
			async (failure) => {
				const error = new Error("unavailable");
				const init = vi
					.fn<() => string | Promise<string>>(() => "ready")
					.mockImplementationOnce(() => {
						if (failure === "throws") throw error;
						return Promise.reject(error);
					});
				const state = defineRequestState(init);
				await runWithRequestState(new WeakMap(), async () => {
					const results = await Promise.allSettled([state.get(), state.get()]);
					expect(results).toEqual([
						{ status: "rejected", reason: error },
						{ status: "rejected", reason: error },
					]);
					expect(init).toHaveBeenCalledTimes(1);
					await expect(state.get()).resolves.toBe("ready");
					expect(init).toHaveBeenCalledTimes(2);
				});
			},
		);
	});

	describe("hasRequestState", () => {
		it("should return false when not in request state context", async () => {
			const hasStore = await hasRequestState();
			expect(hasStore).toBe(false);
		});

		it("should return true when in request state context", async () => {
			const store: RequestStateWeakMap = new WeakMap();
			await runWithRequestState(store, async () => {
				const hasStore = await hasRequestState();
				expect(hasStore).toBe(true);
			});
		});
	});

	describe("getCurrentRequestState", () => {
		it("should throw error when not in request state context", async () => {
			await expect(getCurrentRequestState()).rejects.toThrow(
				"No request state found",
			);
		});

		it("should return the current store when in context", async () => {
			const store: RequestStateWeakMap = new WeakMap();
			await runWithRequestState(store, async () => {
				const currentStore = await getCurrentRequestState();
				expect(currentStore).toBe(store);
			});
		});
	});

	describe("concurrent first calls", () => {
		/**
		 * @see https://github.com/better-auth/better-auth/issues/10832
		 */
		it("preserves each request state", async () => {
			vi.resetModules();
			const globalContext = __getBetterAuthGlobal().context;
			const previousStorageDescriptor = Object.getOwnPropertyDescriptor(
				globalContext,
				"requestStateAsyncStorage",
			);
			onTestFinished(() => {
				if (previousStorageDescriptor) {
					Object.defineProperty(
						globalContext,
						"requestStateAsyncStorage",
						previousStorageDescriptor,
					);
				} else {
					Reflect.deleteProperty(globalContext, "requestStateAsyncStorage");
				}
			});
			Reflect.deleteProperty(globalContext, "requestStateAsyncStorage");
			const mod = await import("./request-state");

			const stores: RequestStateWeakMap[] = Array.from(
				{ length: 32 },
				() => new WeakMap<object, unknown>(),
			);
			const currentStores = await Promise.all(
				stores.map((store) =>
					mod.runWithRequestState(store, async () => {
						await Promise.resolve();
						return mod.getCurrentRequestState();
					}),
				),
			);

			const matchingStoreCount = currentStores.filter(
				(currentStore, index) => currentStore === stores[index],
			).length;
			expect(matchingStoreCount).toBe(stores.length);
		});
	});
});
