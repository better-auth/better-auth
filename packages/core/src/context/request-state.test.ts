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

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10658
		 */
		it("awaits async callbacks directly so rejections do not incur an extra adoption microtask", async () => {
			const store: RequestStateWeakMap = new WeakMap();

			let caught: Error | undefined;
			try {
				await runWithRequestState(store, async () => {
					await Promise.resolve();
					throw new Error("request-state-boom");
				});
			} catch (error) {
				caught = error as Error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect(caught?.message).toBe("request-state-boom");
			expect(caught?.stack).toContain("runWithRequestState");

			const measureTicks = async (
				invoke: (fn: () => Promise<never>) => Promise<unknown>,
			) => {
				let ticks = 0;
				let settled = false;
				const p = invoke(() => {
					const step = () => {
						if (!settled) {
							ticks += 1;
							if (ticks < 10) queueMicrotask(step);
						}
					};
					queueMicrotask(step);
					return Promise.reject(new Error("sync-reject"));
				}).catch(() => {
					settled = true;
				});
				await p;
				return ticks;
			};

			const baseline = await measureTicks(async (fn) => {
				await Promise.resolve();
				return await fn();
			});
			const actual = await measureTicks((fn) => runWithRequestState(store, fn));
			expect(actual).toBeLessThanOrEqual(baseline);
		});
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
