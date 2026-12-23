import type { AsyncLocalStorage } from "@better-auth/core/async_hooks";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { DBAdapter, DBTransactionAdapter } from "../db/adapter";
import { logger } from "../env";
import { __getBetterAuthGlobal } from "./global";
import {
	getCurrentAdapter,
	getCurrentDBAdapterAsyncLocalStorage,
	queueAfterTransactionHook,
	registerInstanceAdapter,
	runWithAdapter,
	runWithTransaction,
} from "./transaction";

function createTransactionHarness() {
	let transactionCalls = 0;
	const transactionAdapter = {} as DBTransactionAdapter;
	const adapter = {
		transaction: async <R>(
			callback: (trx: DBTransactionAdapter) => Promise<R>,
		) => {
			transactionCalls += 1;
			return callback(transactionAdapter);
		},
	} as DBAdapter;

	return {
		adapter,
		transactionAdapter,
		getTransactionCalls: () => transactionCalls,
	};
}

describe("runWithTransaction", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/9869
	 */
	it("reuses the active transaction for nested calls", async () => {
		const { adapter, transactionAdapter, getTransactionCalls } =
			createTransactionHarness();
		const adapters: DBTransactionAdapter[] = [];

		await runWithTransaction(adapter, async () => {
			adapters.push(await getCurrentAdapter(adapter));

			await runWithTransaction(adapter, async () => {
				adapters.push(await getCurrentAdapter(adapter));
			});
		});

		expect(getTransactionCalls()).toBe(1);
		expect(adapters).toEqual([transactionAdapter, transactionAdapter]);
	});

	it("still opens a transaction from a plain adapter context", async () => {
		const { adapter, transactionAdapter, getTransactionCalls } =
			createTransactionHarness();
		let activeAdapter: DBTransactionAdapter | null = null;

		await runWithAdapter(adapter, () =>
			runWithTransaction(adapter, async () => {
				activeAdapter = await getCurrentAdapter(adapter);
			}),
		);

		expect(getTransactionCalls()).toBe(1);
		expect(activeAdapter).toBe(transactionAdapter);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10390#discussion_r3585595438
	 */
	it("runs after-transaction hooks immediately in a plain adapter context", async () => {
		const { adapter } = createTransactionHarness();
		const events: string[] = [];

		await runWithAdapter(adapter, async () => {
			events.push("before");
			await queueAfterTransactionHook(async () => {
				events.push("hook");
			});
			events.push("after");
		});

		expect(events).toEqual(["before", "hook", "after"]);
	});

	it("runs hooks queued by nested calls after the outer transaction finishes", async () => {
		const { adapter, getTransactionCalls } = createTransactionHarness();
		let hookRuns = 0;
		let hookRunsInsideTransaction = 0;

		await runWithTransaction(adapter, async () => {
			await runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					hookRuns += 1;
				});
			});

			hookRunsInsideTransaction = hookRuns;
		});

		expect(getTransactionCalls()).toBe(1);
		expect(hookRunsInsideTransaction).toBe(0);
		expect(hookRuns).toBe(1);
	});

	it("discards queued hooks when the transaction rolls back", async () => {
		const { adapter } = createTransactionHarness();
		let hookRuns = 0;

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					hookRuns += 1;
				});
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");

		expect(hookRuns).toBe(0);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11639
	 */
	describe("when the adapter's transaction cannot roll back", () => {
		function createAsIsAdapter() {
			const { adapter } = createTransactionHarness();
			return {
				...adapter,
				options: { adapterConfig: { transaction: false } },
			} as unknown as DBAdapter;
		}

		it("runs queued hooks before rethrowing", async () => {
			const adapter = createAsIsAdapter();
			let hookRuns = 0;

			await expect(
				runWithTransaction(adapter, async () => {
					await queueAfterTransactionHook(async () => {
						hookRuns += 1;
					});
					throw new Error("later step failed");
				}),
			).rejects.toThrow("later step failed");

			expect(hookRuns).toBe(1);
		});

		it("logs a failing hook without a handler and still runs later hooks", async () => {
			const adapter = createAsIsAdapter();
			const error = vi.spyOn(logger, "error").mockImplementation(() => {});
			onTestFinished(() => error.mockRestore());
			const events: string[] = [];

			await expect(
				runWithTransaction(adapter, async () => {
					await queueAfterTransactionHook(async () => {
						throw new Error("cache unavailable");
					});
					await queueAfterTransactionHook(async () => {
						events.push("later hook");
					});
					throw new Error("later step failed");
				}),
			).rejects.toThrow("later step failed");

			expect(events).toEqual(["later hook"]);
			expect(error).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ message: "cache unavailable" }),
			);
		});

		it("still runs later hooks when logging a hook failure throws", async () => {
			const adapter = createAsIsAdapter();
			const error = vi.spyOn(logger, "error").mockImplementation(() => {
				throw new Error("logger failed");
			});
			onTestFinished(() => error.mockRestore());
			const events: string[] = [];

			await expect(
				runWithTransaction(adapter, async () => {
					await queueAfterTransactionHook(async () => {
						throw new Error("cache unavailable");
					});
					await queueAfterTransactionHook(async () => {
						events.push("later hook");
					});
					throw new Error("later step failed");
				}),
			).rejects.toThrow("later step failed");

			expect(error).toHaveBeenCalledOnce();
			expect(events).toEqual(["later hook"]);
		});

		it("keeps the original error when a queued hook also fails", async () => {
			const adapter = createAsIsAdapter();
			const onAfterCommitHookError = vi.fn();
			const events: string[] = [];

			await expect(
				runWithTransaction(
					adapter,
					async () => {
						await queueAfterTransactionHook(async () => {
							throw new Error("cache unavailable");
						});
						await queueAfterTransactionHook(async () => {
							events.push("later hook");
						});
						throw new Error("later step failed");
					},
					{ onAfterCommitHookError },
				),
			).rejects.toThrow("later step failed");

			expect(onAfterCommitHookError).toHaveBeenCalledWith(
				expect.objectContaining({ message: "cache unavailable" }),
			);
			expect(events).toEqual(["later hook"]);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11514
	 */
	it("runs only the hooks of the attempt that commits when the adapter retries the callback", async () => {
		const transactionAdapter = {} as DBTransactionAdapter;
		let attempts = 0;
		const adapter = {
			transaction: async <R>(
				callback: (trx: DBTransactionAdapter) => Promise<R>,
			) => {
				try {
					return await callback(transactionAdapter);
				} catch {
					return callback(transactionAdapter);
				}
			},
		} as DBAdapter;
		const hookRuns: number[] = [];

		await runWithTransaction(adapter, async () => {
			attempts += 1;
			const attempt = attempts;
			await queueAfterTransactionHook(async () => {
				hookRuns.push(attempt);
			});
			if (attempt === 1) {
				throw new Error("write conflict");
			}
		});

		expect(attempts).toBe(2);
		expect(hookRuns).toEqual([2]);
	});

	it("reports a handled after-commit hook failure without rejecting committed work", async () => {
		const { adapter } = createTransactionHarness();
		const onError = vi.fn();

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(
					async () => {
						throw new Error("cache unavailable");
					},
					{ onError },
				);
				return "committed";
			}),
		).resolves.toBe("committed");
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: "cache unavailable" }),
		);
	});

	it("runs later hooks when a handled hook rethrows, then rejects with its error", async () => {
		const { adapter } = createTransactionHarness();
		const events: string[] = [];

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(
					async () => {
						throw new Error("cache unavailable");
					},
					{
						onError(error) {
							throw error;
						},
					},
				);
				await queueAfterTransactionHook(async () => {
					events.push("later hook");
				});
			}),
		).rejects.toThrow("cache unavailable");
		expect(events).toEqual(["later hook"]);
	});

	it("reports unhandled after-commit failures and continues later committed hooks", async () => {
		const { adapter } = createTransactionHarness();
		const onAfterCommitHookError = vi.fn(() => {
			throw new Error("custom logger failed");
		});
		const events: string[] = [];

		await expect(
			runWithTransaction(
				adapter,
				async () => {
					await queueAfterTransactionHook(async () => {
						throw new Error("account after-hook failed");
					});
					await queueAfterTransactionHook(async () => {
						events.push("later hook");
					});
					return "committed";
				},
				{ onAfterCommitHookError },
			),
		).resolves.toBe("committed");
		expect(onAfterCommitHookError).toHaveBeenCalledWith(
			expect.objectContaining({ message: "account after-hook failed" }),
		);
		expect(events).toEqual(["later hook"]);
	});

	it("keeps legacy after-commit failures rejecting when no handler is provided", async () => {
		const { adapter } = createTransactionHarness();

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					throw new Error("legacy hook failure");
				});
				return "committed";
			}),
		).rejects.toThrow("legacy hook failure");
	});

	it("still runs hooks with their own error handler after an unhandled failure", async () => {
		const { adapter } = createTransactionHarness();
		const first = new Error("first hook failed");
		const onError = vi.fn();
		const events: string[] = [];

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					throw first;
				});
				await queueAfterTransactionHook(async () => {
					events.push("unhandled hook");
				});
				await queueAfterTransactionHook(
					async () => {
						events.push("handled hook");
						throw new Error("handled hook failed");
					},
					{ onError },
				);
				return "committed";
			}),
		).rejects.toBe(first);
		expect(events).toEqual(["handled hook"]);
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: "handled hook failed" }),
		);
	});

	it("logs later after-commit failures before rethrowing the first", async () => {
		const { adapter } = createTransactionHarness();
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		onTestFinished(() => error.mockRestore());
		const first = new Error("session hook failed");
		const second = new Error("cache eviction failed");

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					throw first;
				});
				await queueAfterTransactionHook(
					async () => {
						throw second;
					},
					{
						onError(hookError) {
							throw hookError;
						},
					},
				);
			}),
		).rejects.toBe(first);
		expect(error).toHaveBeenCalledOnce();
		expect(error).toHaveBeenCalledWith(
			"Failed to run an after-commit hook",
			second,
		);
	});

	it("keeps the first after-commit failure when logging a later one throws", async () => {
		const { adapter } = createTransactionHarness();
		const error = vi.spyOn(logger, "error").mockImplementation(() => {
			throw new Error("logger failed");
		});
		onTestFinished(() => error.mockRestore());
		const first = new Error("session hook failed");
		const rethrow = {
			onError(hookError: unknown) {
				throw hookError;
			},
		};

		await expect(
			runWithTransaction(adapter, async () => {
				await queueAfterTransactionHook(async () => {
					throw first;
				});
				await queueAfterTransactionHook(async () => {
					throw new Error("second hook failed");
				}, rethrow);
				await queueAfterTransactionHook(async () => {
					throw new Error("third hook failed");
				}, rethrow);
			}),
		).rejects.toBe(first);
		expect(error).toHaveBeenCalledTimes(2);
		expect(error).toHaveBeenLastCalledWith(
			"Failed to run an after-commit hook",
			expect.objectContaining({ message: "third hook failed" }),
		);
	});

	/**
	 * Copies of `@better-auth/core` share one adapter store, so a hook queued
	 * by one copy may run in a transaction started by another.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/12869
	 */
	describe("with another copy of core", () => {
		type ForeignHookContext<Hook> = {
			adapter: DBTransactionAdapter;
			pendingHooks: Hook[];
			isTransactionActive: boolean;
		};
		/** The entry shape of releases up to 1.7.27. */
		type FunctionHook = () => Promise<void>;
		/** The entry shape of 1.7.28. */
		type ObjectHook = { run: () => Promise<void>; handled: boolean };

		async function getForeignStorage<Hook = FunctionHook>() {
			const als = await getCurrentDBAdapterAsyncLocalStorage();
			return als as unknown as AsyncLocalStorage<ForeignHookContext<Hook>>;
		}

		it("runs a hook that a copy queued as a plain function", async () => {
			const { adapter } = createTransactionHarness();
			const als = await getForeignStorage();
			const events: string[] = [];

			await expect(
				runWithTransaction(adapter, async () => {
					als.getStore()?.pendingHooks.push(async () => {
						events.push("plain hook");
					});
					return "committed";
				}),
			).resolves.toBe("committed");
			expect(events).toEqual(["plain hook"]);
		});

		it("treats a plain function hook as having no error handler", async () => {
			const { adapter } = createTransactionHarness();
			const als = await getForeignStorage();
			const first = new Error("plain hook failed");
			const events: string[] = [];

			await expect(
				runWithTransaction(adapter, async () => {
					const store = als.getStore();
					store?.pendingHooks.push(async () => {
						throw first;
					});
					store?.pendingHooks.push(async () => {
						events.push("later plain hook");
					});
				}),
			).rejects.toBe(first);
			expect(events).toEqual([]);
		});

		it("queues hooks that a copy running each entry as a function can run", async () => {
			const als = await getForeignStorage();
			const pendingHooks: FunctionHook[] = [];
			const events: string[] = [];

			await als.run(
				{
					adapter: {} as DBTransactionAdapter,
					pendingHooks,
					isTransactionActive: true,
				},
				async () => {
					await queueAfterTransactionHook(async () => {
						events.push("unhandled hook");
					});
					await queueAfterTransactionHook(
						async () => {
							events.push("handled hook");
						},
						{ onError: vi.fn() },
					);
				},
			);
			expect(events).toEqual([]);
			for (const hook of pendingHooks) {
				await hook();
			}

			expect(events).toEqual(["unhandled hook", "handled hook"]);
		});

		it("runs object hooks that a 1.7.28 copy queued, keeping their handled flag", async () => {
			const { adapter } = createTransactionHarness();
			const als = await getForeignStorage<ObjectHook>();
			const first = new Error("object hook failed");
			const events: string[] = [];

			await expect(
				runWithTransaction(adapter, async () => {
					const store = als.getStore();
					store?.pendingHooks.push({
						run: async () => {
							throw first;
						},
						handled: false,
					});
					store?.pendingHooks.push({
						run: async () => {
							events.push("unhandled object hook");
						},
						handled: false,
					});
					store?.pendingHooks.push({
						run: async () => {
							events.push("handled object hook");
						},
						handled: true,
					});
				}),
			).rejects.toBe(first);
			expect(events).toEqual(["handled object hook"]);
		});

		it("runs both entry shapes left in a plain adapter context", async () => {
			const { adapter } = createTransactionHarness();
			const als = await getForeignStorage<FunctionHook | ObjectHook>();
			const events: string[] = [];

			await runWithAdapter(adapter, async () => {
				const store = als.getStore();
				store?.pendingHooks.push(async () => {
					events.push("function hook");
				});
				store?.pendingHooks.push({
					run: async () => {
						events.push("object hook");
					},
					handled: false,
				});
			});

			expect(events).toEqual(["function hook", "object hook"]);
		});

		it("queues hooks that a 1.7.28 copy running each entry's run can run", async () => {
			const als = await getForeignStorage<ObjectHook>();
			const pendingHooks: ObjectHook[] = [];
			const events: string[] = [];

			await als.run(
				{
					adapter: {} as DBTransactionAdapter,
					pendingHooks,
					isTransactionActive: true,
				},
				async () => {
					await queueAfterTransactionHook(async () => {
						events.push("unhandled hook");
					});
					await queueAfterTransactionHook(
						async () => {
							events.push("handled hook");
						},
						{ onError: vi.fn() },
					);
				},
			);
			for (const { run } of pendingHooks) {
				await run();
			}

			expect(events).toEqual(["unhandled hook", "handled hook"]);
			expect(pendingHooks.map(({ handled }) => handled)).toEqual([false, true]);
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13577
	 */
	describe("with two auth instances", () => {
		function createInstance() {
			const harness = createTransactionHarness();
			registerInstanceAdapter(harness.adapter);
			return harness;
		}

		it("does not return the adapter of another instance", async () => {
			const a = createInstance();
			const b = createInstance();

			await runWithAdapter(a.adapter, async () => {
				expect(await getCurrentAdapter(a.adapter)).toBe(a.adapter);
				expect(await getCurrentAdapter(b.adapter)).toBe(b.adapter);
			});
			await runWithTransaction(a.adapter, async () => {
				expect(await getCurrentAdapter(a.adapter)).toBe(a.transactionAdapter);
				expect(await getCurrentAdapter(b.adapter)).toBe(b.adapter);
			});
		});

		it("opens a separate transaction and restores the outer one afterwards", async () => {
			const a = createInstance();
			const b = createInstance();

			await runWithTransaction(a.adapter, async () => {
				await runWithTransaction(b.adapter, async () => {
					expect(await getCurrentAdapter(b.adapter)).toBe(b.transactionAdapter);
				});
				expect(await getCurrentAdapter(a.adapter)).toBe(a.transactionAdapter);
			});

			expect(a.getTransactionCalls()).toBe(1);
			expect(b.getTransactionCalls()).toBe(1);
		});

		it("rejoins the outer transactions when the instances call each other again", async () => {
			const a = createInstance();
			const b = createInstance();
			const events: string[] = [];
			const queue = (name: string) =>
				queueAfterTransactionHook(async () => {
					events.push(name);
				});

			await runWithTransaction(a.adapter, async () => {
				await runWithTransaction(b.adapter, async () => {
					await runWithTransaction(a.adapter, async () => {
						expect(await getCurrentAdapter(a.adapter)).toBe(
							a.transactionAdapter,
						);
						await queue("inner a");
						await runWithTransaction(b.adapter, async () => {
							expect(await getCurrentAdapter(b.adapter)).toBe(
								b.transactionAdapter,
							);
							await queue("inner b");
						});
					});
					events.push("b commits");
				});
				events.push("a commits");
			});

			expect(a.getTransactionCalls()).toBe(1);
			expect(b.getTransactionCalls()).toBe(1);
			expect(events).toEqual(["b commits", "inner b", "a commits", "inner a"]);
		});

		it("keeps the hooks of each instance with its own transaction", async () => {
			const a = createInstance();
			const b = createInstance();
			const events: string[] = [];
			const queue = (name: string) =>
				queueAfterTransactionHook(async () => {
					events.push(name);
				});

			await expect(
				runWithTransaction(a.adapter, async () => {
					await queue("a before");
					await runWithTransaction(b.adapter, () => queue("b"));
					await queue("a after");
					throw new Error("a rolls back");
				}),
			).rejects.toThrow("a rolls back");
			expect(events).toEqual(["b"]);

			events.length = 0;
			await runWithTransaction(a.adapter, async () => {
				await queue("a before");
				await runWithTransaction(b.adapter, async () => {
					await queue("b");
					throw new Error("b rolls back");
				}).catch(() => {});
				await queue("a after");
			});
			expect(events).toEqual(["a before", "a after"]);
		});

		it("queues a hook by the adapter its work was written with", async () => {
			const a = createInstance();
			const b = createInstance();
			const events: string[] = [];
			const queue = (name: string, adapter: DBAdapter) =>
				queueAfterTransactionHook(
					async () => {
						events.push(name);
					},
					{ adapter },
				);

			await runWithTransaction(a.adapter, async () => {
				await queue("b without a transaction", b.adapter);
				await runWithTransaction(b.adapter, async () => {
					await queue("a from inside b", a.adapter);
				});
				events.push("a commits");
			});

			expect(events).toEqual([
				"b without a transaction",
				"a commits",
				"a from inside b",
			]);
		});

		it("treats an adapter replaced during init as the same instance", async () => {
			const a = createInstance();
			const wrapped = createTransactionHarness();
			registerInstanceAdapter(wrapped.adapter, a.adapter);

			await runWithTransaction(wrapped.adapter, async () => {
				await runWithTransaction(a.adapter, async () => {
					expect(await getCurrentAdapter(a.adapter)).toBe(
						wrapped.transactionAdapter,
					);
				});
			});

			expect(a.getTransactionCalls()).toBe(0);
		});

		it("keeps applying a custom adapter that belongs to no instance", async () => {
			const a = createInstance();
			const custom = createTransactionHarness();

			await runWithAdapter(custom.adapter, async () => {
				expect(await getCurrentAdapter(a.adapter)).toBe(custom.adapter);
			});
			await runWithTransaction(custom.adapter, async () => {
				await runWithTransaction(a.adapter, async () => {
					expect(await getCurrentAdapter(a.adapter)).toBe(
						custom.transactionAdapter,
					);
				});
			});

			expect(a.getTransactionCalls()).toBe(0);
		});

		it("joins an entry without an owner from an older copy of core", async () => {
			const a = createInstance();
			const als = await getCurrentDBAdapterAsyncLocalStorage();
			const adapter = {} as DBTransactionAdapter;
			const pendingHooks: Array<() => Promise<void>> = [];

			await als.run(
				{ adapter, pendingHooks, isTransactionActive: true },
				async () => {
					await runWithTransaction(a.adapter, async () => {
						expect(await getCurrentAdapter(a.adapter)).toBe(adapter);
						await queueAfterTransactionHook(async () => {}, {
							adapter: a.adapter,
						});
					});
				},
			);

			expect(a.getTransactionCalls()).toBe(0);
			expect(pendingHooks).toHaveLength(1);
		});

		it("does not reach past another instance to an entry without an owner", async () => {
			const a = createInstance();
			const b = createInstance();
			const custom = createTransactionHarness();

			await runWithTransaction(custom.adapter, async () => {
				await runWithAdapter(b.adapter, async () => {
					expect(await getCurrentAdapter(a.adapter)).toBe(a.adapter);
					await runWithTransaction(a.adapter, async () => {
						expect(await getCurrentAdapter(a.adapter)).toBe(
							a.transactionAdapter,
						);
					});
				});
			});

			expect(a.getTransactionCalls()).toBe(1);
		});
	});

	it("does not retry an immediately executed hook when it fails", async () => {
		const hook = vi.fn(async () => {
			throw new Error("hook failed");
		});

		await expect(queueAfterTransactionHook(hook)).rejects.toThrow(
			"hook failed",
		);
		expect(hook).toHaveBeenCalledOnce();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10832
	 */
	it("preserves each transaction adapter across concurrent first calls", async () => {
		vi.resetModules();
		const globalContext = __getBetterAuthGlobal().context;
		const previousStorageDescriptor = Object.getOwnPropertyDescriptor(
			globalContext,
			"adapterAsyncStorage",
		);
		onTestFinished(() => {
			if (previousStorageDescriptor) {
				Object.defineProperty(
					globalContext,
					"adapterAsyncStorage",
					previousStorageDescriptor,
				);
			} else {
				Reflect.deleteProperty(globalContext, "adapterAsyncStorage");
			}
		});
		Reflect.deleteProperty(globalContext, "adapterAsyncStorage");
		const mod = await import("./transaction");
		const harnesses = Array.from({ length: 32 }, () => {
			const transactionAdapter = {} as DBTransactionAdapter;
			const adapter = {
				transaction: async <R>(
					callback: (trx: DBTransactionAdapter) => Promise<R>,
				) => callback(transactionAdapter),
			} as DBAdapter;
			return { adapter, transactionAdapter };
		});

		const currentAdapters = await Promise.all(
			harnesses.map(({ adapter }) =>
				mod.runWithTransaction(adapter, async () => {
					await Promise.resolve();
					return mod.getCurrentAdapter(adapter);
				}),
			),
		);

		const transactionAdapterCount = currentAdapters.filter(
			(currentAdapter, index) =>
				currentAdapter === harnesses[index]?.transactionAdapter,
		).length;
		expect(transactionAdapterCount).toBe(harnesses.length);
	});
});
