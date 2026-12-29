import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AuthEndpointContext } from "./endpoint-context";
import { __getBetterAuthGlobal } from "./global";

function removeEndpointContextStorage() {
	const globalContext = __getBetterAuthGlobal().context;
	const previousStorageDescriptor = Object.getOwnPropertyDescriptor(
		globalContext,
		"endpointContextAsyncStorage",
	);
	onTestFinished(() => {
		if (previousStorageDescriptor) {
			Object.defineProperty(
				globalContext,
				"endpointContextAsyncStorage",
				previousStorageDescriptor,
			);
		} else {
			Reflect.deleteProperty(globalContext, "endpointContextAsyncStorage");
		}
	});
	Reflect.deleteProperty(globalContext, "endpointContextAsyncStorage");
	return globalContext;
}

describe("runWithEndpointContext", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/10832
	 */
	it("preserves each endpoint context across concurrent first calls", async () => {
		vi.resetModules();
		removeEndpointContextStorage();
		const mod = await import("./endpoint-context");

		const contexts = Array.from(
			{ length: 32 },
			() => ({}) as AuthEndpointContext,
		);
		const currentContexts = await Promise.all(
			contexts.map((context) =>
				mod.runWithEndpointContext(context, async () => {
					await Promise.resolve();
					const currentContext = mod.getCurrentAuthEndpointContext();
					expect(await mod.getCurrentAuthContext()).toBe(currentContext);
					return currentContext;
				}),
			),
		);

		const matchingContextCount = currentContexts.filter(
			(currentContext, index) => currentContext === contexts[index],
		).length;
		expect(matchingContextCount).toBe(contexts.length);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10658
	 */
	it("awaits async callbacks directly so rejections do not incur an extra adoption microtask", async () => {
		const mod = await import("./endpoint-context");
		const context = {} as AuthEndpointContext;

		let caught: Error | undefined;
		try {
			await mod.runWithEndpointContext(context, async () => {
				await Promise.resolve();
				throw new Error("endpoint-boom");
			});
		} catch (error) {
			caught = error as Error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught?.message).toBe("endpoint-boom");
		expect(caught?.stack).toContain("runWithEndpointContext");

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
		const actual = await measureTicks((fn) =>
			mod.runWithEndpointContext(context, fn),
		);
		expect(actual).toBeLessThanOrEqual(baseline);
	});
});

describe("getCurrentAuthEndpointContext", () => {
	it("does not initialize async storage when no context exists", async () => {
		vi.resetModules();
		const globalContext = removeEndpointContextStorage();
		const mod = await import("./endpoint-context");

		expect(mod.tryGetCurrentAuthEndpointContext()).toBeUndefined();
		expect(() => mod.getCurrentAuthEndpointContext()).toThrow(
			"No auth context found",
		);
		await expect(mod.getCurrentAuthContext()).rejects.toThrow(
			"No auth context found",
		);
		expect(globalContext.endpointContextAsyncStorage).toBeUndefined();
	});

	it("keeps the deprecated async storage accessor compatible", async () => {
		vi.resetModules();
		removeEndpointContextStorage();
		const mod = await import("./endpoint-context");
		const storage = await mod.getCurrentAuthContextAsyncLocalStorage();
		const context = {} as AuthEndpointContext;

		await mod.runWithEndpointContext(context, () => {
			expect(storage.getStore()).toBe(context);
		});
	});
});
