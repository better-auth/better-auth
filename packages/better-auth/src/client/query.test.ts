// @vitest-environment happy-dom

import { createFetch } from "@better-fetch/fetch";
import { atom, STORE_UNMOUNT_DELAY } from "nanostores";
import { act, createElement, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalFocusManager } from "./focus-manager";
import { useAuthQuery } from "./query";
import { createAuthClient as createReactAuthClient } from "./react";
import { getSessionAtom, hydrateSessionAtom } from "./session-atom";
import { createAuthClient } from "./solid";
import { testClientPlugin } from "./test-plugin";

/**
 * @see https://github.com/better-auth/better-auth/issues/8420
 */
describe("useAuthQuery - error handling", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		delete (globalThis as any)[Symbol.for("better-auth:broadcast-channel")];
		delete (globalThis as any)[Symbol.for("better-auth:focus-manager")];
		delete (globalThis as any)[Symbol.for("better-auth:online-manager")];
	});

	it("should preserve stale data on network error (fetch throws)", async () => {
		let shouldFail = false;

		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (_url) => {
					if (shouldFail) {
						throw new TypeError("Failed to fetch");
					}
					return new Response(
						JSON.stringify({
							user: { id: "1", email: "test@test.com" },
							session: { id: "session-1" },
						}),
					);
				},
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});
		expect(session().error).toBeNull();

		// Network failure on refetch
		shouldFail = true;
		await session().refetch();
		await vi.runAllTimersAsync();

		// Stale data should be preserved
		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});
	});

	it("should clear data on 401 unauthorized response", async () => {
		let returnUnauthorized = false;

		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (url) => {
					const urlStr = typeof url === "string" ? url : url.toString();
					if (returnUnauthorized && urlStr.includes("/get-session")) {
						return new Response(JSON.stringify({ message: "Unauthorized" }), {
							status: 401,
						});
					}
					return new Response(
						JSON.stringify({
							user: { id: "1", email: "test@test.com" },
							session: { id: "session-1" },
						}),
					);
				},
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});

		// Refetch with 401
		returnUnauthorized = true;
		await session().refetch();
		await vi.runAllTimersAsync();

		expect(session().data).toBeNull();
	});

	it.each([
		{
			earlier: "unauthorized",
			initialOutcome: () =>
				Response.json({ message: "Unauthorized" }, { status: 401 }),
			refreshedResponse: () => Response.json({ id: "current" }),
			expectedData: { id: "current" },
		},
		{
			earlier: "successful",
			initialOutcome: () => Response.json({ id: "previous" }),
			refreshedResponse: () =>
				Response.json({ message: "Unauthorized" }, { status: 401 }),
			expectedData: null,
		},
		{
			earlier: "network failure",
			initialOutcome: () => new TypeError("Failed to fetch"),
			refreshedResponse: () => Response.json({ id: "current" }),
			expectedData: { id: "current" },
		},
	])(
		"keeps the latest result when an earlier $earlier request finishes last",
		async ({ initialOutcome, refreshedResponse, expectedData }) => {
			const initialRequest = Promise.withResolvers<Response>();
			const fetchImpl = vi
				.fn(async () => refreshedResponse())
				.mockImplementationOnce(() => initialRequest.promise);
			const $fetch = createFetch({
				baseURL: "http://localhost:3000",
				customFetchImpl: fetchImpl,
			});

			const $signal = atom(false);
			const query = useAuthQuery<{ id: string }>($signal, "/test", $fetch, {
				method: "GET",
			});
			const unsubscribe = query.listen(() => {});
			await vi.advanceTimersByTimeAsync(0);
			expect(fetchImpl).toHaveBeenCalledOnce();

			$signal.set(true);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(query.get().data).toEqual(expectedData);
			const latestState = query.get();

			const outcome = initialOutcome();
			if (outcome instanceof Error) {
				initialRequest.reject(outcome);
			} else {
				initialRequest.resolve(outcome);
			}
			await vi.advanceTimersByTimeAsync(0);

			expect(query.get()).toEqual(latestState);
			unsubscribe();
		},
	);

	it("runs fetch callbacks for superseded requests", async () => {
		const initialRequest = Promise.withResolvers<Response>();
		const fetchImpl = vi
			.fn(async () => Response.json({ id: "current" }))
			.mockImplementationOnce(() => initialRequest.promise);
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: fetchImpl,
		});
		const onSuccess = vi.fn();
		const onError = vi.fn();
		const query = useAuthQuery(atom(false), "/test", $fetch, {
			method: "GET",
			onSuccess,
			onError,
		});

		const unsubscribe = query.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchImpl).toHaveBeenCalledOnce();

		await query.get().refetch();
		initialRequest.resolve(
			Response.json({ message: "Unauthorized" }, { status: 401 }),
		);
		await vi.advanceTimersByTimeAsync(0);

		expect(onSuccess).toHaveBeenCalledOnce();
		expect(onError).toHaveBeenCalledOnce();
		unsubscribe();
	});

	it("should normalize null session responses to null data", async () => {
		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async () =>
					new Response(JSON.stringify({ session: null, user: null })),
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		expect(session().data).toBeNull();
	});

	it("should preserve non-null session responses without a session object", async () => {
		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async () =>
					new Response(
						JSON.stringify({
							user: { id: "1", email: "test@test.com" },
						}),
					),
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9077
	 */
	it("should defer remount refetch until the initial fetch resolves", async () => {
		let fetchCount = 0;
		let resolveInitialFetch: ((response: Response) => void) | undefined;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				if (fetchCount === 1) {
					// Keep the first fetch pending to widen the race window.
					return new Promise<Response>((resolve) => {
						resolveInitialFetch = resolve;
					});
				}
				return new Response(JSON.stringify({ data: "fresh" }));
			},
		});

		const $signal = atom(false);
		const queryAtom = useAuthQuery<{ data: string }>($signal, "/test", $fetch, {
			method: "GET",
		});

		const unsubscribe1 = queryAtom.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(1);

		// Wait out the unmount delay so the next listen re-fires mount.
		unsubscribe1();
		await vi.advanceTimersByTimeAsync(1000);

		// Second mount must not fire another fetch while the first is in flight.
		const unsubscribe2 = queryAtom.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(1);

		if (!resolveInitialFetch) throw new Error("Initial fetch did not start");
		resolveInitialFetch(new Response(JSON.stringify({ data: "stale" })));
		await vi.runAllTimersAsync();
		expect(fetchCount).toBe(2);

		unsubscribe2();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10363
	 */
	it("should revalidate and restore signal listeners after remount", async () => {
		let fetchCount = 0;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				return new Response(
					JSON.stringify({
						data: `request-${fetchCount}`,
					}),
				);
			},
		});

		const $signal = atom(false);
		const queryAtom = useAuthQuery<{ data: string }>($signal, "/test", $fetch, {
			method: "GET",
		});

		const unsubscribe1 = queryAtom.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(1);
		expect(queryAtom.get().data).toEqual({ data: "request-1" });

		unsubscribe1();
		await vi.advanceTimersByTimeAsync(1000);

		// Signals emitted while unmounted are recovered by remount revalidation.
		$signal.set(true);
		await vi.runAllTimersAsync();
		expect(fetchCount).toBe(1);

		const unsubscribe2 = queryAtom.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(2);
		expect(queryAtom.get().data).toEqual({ data: "request-2" });

		// The signal listener must be active again after remount.
		$signal.set(false);
		await vi.runAllTimersAsync();
		expect(fetchCount).toBe(3);
		expect(queryAtom.get().data).toEqual({ data: "request-3" });

		unsubscribe2();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9077
	 */
	it("should fire only one initial fetch when signals change around mount", async () => {
		let fetchCount = 0;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				return new Promise<Response>(() => {});
			},
		});

		const $signal = atom(false);
		const queryAtom = useAuthQuery<{ data: string }>($signal, "/test", $fetch, {
			method: "GET",
		});

		// Signals emitted before the query mounts must not create extra initial
		// fetches or lifecycle callbacks.
		$signal.set(true);
		$signal.set(false);
		$signal.set(true);

		const unsubscribe = queryAtom.listen(() => {});
		$signal.set(false);
		await vi.advanceTimersByTimeAsync(0);

		expect(fetchCount).toBe(1);

		unsubscribe();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10015#discussion_r3400409998
	 */
	it("should clean up the equality gate when the query atom unmounts", async () => {
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				return new Promise<Response>(() => {});
			},
		});

		const $signal = atom(false);
		const queryAtom = useAuthQuery<{ data: string }>($signal, "/test", $fetch, {
			method: "GET",
		});

		const unsubscribe = queryAtom.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		const previousState = queryAtom.get();

		unsubscribe();
		await vi.advanceTimersByTimeAsync(1000);

		const equalState = { ...previousState };
		queryAtom.set(equalState);

		expect(queryAtom.get()).toBe(equalState);
	});

	it("should preserve stale data on 500 server error", async () => {
		let returnServerError = false;

		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async (url) => {
					const urlStr = typeof url === "string" ? url : url.toString();
					if (returnServerError && urlStr.includes("/get-session")) {
						return new Response(
							JSON.stringify({ message: "Internal Server Error" }),
							{ status: 500 },
						);
					}
					return new Response(
						JSON.stringify({
							user: { id: "1", email: "test@test.com" },
							session: { id: "session-1" },
						}),
					);
				},
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});

		// Refetch with 500
		returnServerError = true;
		await session().refetch();
		await vi.runAllTimersAsync();

		// Stale data should be preserved on 500
		expect(session().data).toMatchObject({
			user: { id: "1", email: "test@test.com" },
		});
	});

	it("should preserve the session data reference when refetch returns identical data", async () => {
		const getSessionPayload = () => ({
			user: { id: "1", email: "test@test.com" },
			session: { id: "session-1" },
		});

		const client = createAuthClient({
			plugins: [testClientPlugin()],
			fetchOptions: {
				customFetchImpl: async () =>
					new Response(JSON.stringify(getSessionPayload())),
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		const initialData = session().data;
		expect(initialData).not.toBeNull();

		await session().refetch();
		await vi.runAllTimersAsync();

		// Reference should be preserved because data is structurally identical
		expect(session().data).toBe(initialData);
	});

	it("should allow an unmounted session request to settle", async () => {
		let fetchSignal: AbortSignal | undefined;
		let resolveFetch: ((response: Response) => void) | undefined;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (_url, init) => {
				fetchSignal = init?.signal ?? undefined;
				return new Promise<Response>((resolve) => {
					resolveFetch = resolve;
				});
			},
		});
		const { session } = getSessionAtom($fetch);

		const unsubscribe = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);

		expect(session.get().isPending).toBe(true);
		expect(session.get().isRefetching).toBe(true);

		unsubscribe();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);

		expect(fetchSignal?.aborted).toBe(false);
		expect(session.value.isPending).toBe(true);
		expect(session.value.isRefetching).toBe(true);

		if (!resolveFetch) throw new Error("Session fetch did not start");
		resolveFetch(new Response(JSON.stringify({ session: null, user: null })));
		await vi.runAllTimersAsync();

		expect(session.value.isPending).toBe(false);
		expect(session.value.isRefetching).toBe(false);
	});

	it("should abort a session request superseded by refetch", async () => {
		const requests: Array<{
			resolve: (response: Response) => void;
			signal: AbortSignal | null;
		}> = [];
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (_url, init) => {
				return new Promise<Response>((resolve) => {
					requests.push({ resolve, signal: init?.signal ?? null });
				});
			},
		});
		const { session } = getSessionAtom($fetch);
		const unsubscribe = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);

		const refetchPromise = session.value.refetch();
		await vi.advanceTimersByTimeAsync(0);
		expect(requests).toHaveLength(2);
		expect(requests[0]?.signal?.aborted).toBe(true);
		expect(requests[1]?.signal?.aborted).toBe(false);

		for (const request of requests) {
			request.resolve(
				new Response(JSON.stringify({ session: null, user: null })),
			);
		}
		await refetchPromise;
		unsubscribe();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10667
	 */
	it("should let a listener refetch supersede the current session request", async () => {
		const requests: Array<{
			resolve: (response: Response) => void;
			signal: AbortSignal | null;
		}> = [];
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (_url, init) =>
				new Promise<Response>((resolve) => {
					requests.push({ resolve, signal: init?.signal ?? null });
				}),
		});
		const { session } = getSessionAtom($fetch);
		let refetchPromise: Promise<void> | undefined;
		const unsubscribe = session.listen((current) => {
			if (current.isRefetching && !refetchPromise) {
				refetchPromise = current.refetch();
			}
		});

		await vi.advanceTimersByTimeAsync(0);

		expect(requests).toHaveLength(1);
		expect(requests[0]?.signal?.aborted).toBe(false);

		requests[0]?.resolve(
			new Response(JSON.stringify({ session: null, user: null })),
		);
		if (!refetchPromise) throw new Error("Listener refetch was not triggered");
		await refetchPromise;
		unsubscribe();
	});

	it("should revalidate session after a settled request is remounted", async () => {
		let fetchCount = 0;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				return new Response(JSON.stringify({ session: null, user: null }));
			},
		});
		const { session } = getSessionAtom($fetch);

		const unsubscribeFirst = session.listen(() => {});
		await vi.runAllTimersAsync();
		expect(fetchCount).toBe(1);

		unsubscribeFirst();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);
		const unsubscribeSecond = session.listen(() => {});
		await vi.runAllTimersAsync();

		expect(fetchCount).toBe(2);
		unsubscribeSecond();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10667
	 */
	it("should deduplicate the initial session request across Suspense retries", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		let suspended = true;
		let resumeRender: (() => void) | undefined;
		const requests: Array<{
			resolve: (response: Response) => void;
			signal: AbortSignal | null;
		}> = [];
		const client = createReactAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: (_url, init) => {
					return new Promise<Response>((resolve) => {
						requests.push({ resolve, signal: init?.signal ?? null });
					});
				},
			},
		});
		const SessionWatcher = () => {
			client.useSession();
			if (suspended) {
				throw new Promise<void>((resolve) => {
					resumeRender = resolve;
				});
			}
			return null;
		};
		const root = createRoot(document.createElement("div"));

		await act(async () => {
			root.render(
				createElement(
					Suspense,
					{ fallback: null },
					createElement(SessionWatcher),
				),
			);
			await vi.advanceTimersByTimeAsync(0);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);
		});

		const retry = resumeRender;
		if (!retry) throw new Error("Suspense retry was not scheduled");
		suspended = false;
		await act(async () => retry());
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});

		const observedRequests = requests.map(({ signal }) => ({
			aborted: signal?.aborted ?? false,
		}));
		await act(async () => {
			root.unmount();
			for (const request of requests) {
				request.resolve(
					new Response(JSON.stringify({ session: null, user: null })),
				);
			}
			await Promise.resolve();
		});
		expect(observedRequests).toEqual([{ aborted: false }]);
	});

	it("should not refetch a settled session request on a Suspense retry", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		let requestCount = 0;
		let resolveSessionRequest: ((response: Response) => void) | undefined;
		let resumeRender: (() => void) | undefined;
		let suspended = true;
		const suspendedRender = new Promise<void>((resolve) => {
			resumeRender = () => {
				suspended = false;
				resolve();
			};
		});
		const client = createReactAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async () => {
					requestCount++;
					if (requestCount > 1) {
						return new Response(JSON.stringify({ session: null, user: null }));
					}
					return new Promise<Response>((resolve) => {
						resolveSessionRequest = resolve;
					});
				},
			},
		});
		const SessionWatcher = () => {
			client.useSession();
			if (suspended) throw suspendedRender;
			return null;
		};
		const root = createRoot(document.createElement("div"));

		await act(async () => {
			root.render(
				createElement(
					Suspense,
					{ fallback: null },
					createElement(SessionWatcher),
				),
			);
			await vi.advanceTimersByTimeAsync(0);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);
		});

		const settleSessionRequest = resolveSessionRequest;
		if (!settleSessionRequest) throw new Error("Session request did not start");
		await act(async () =>
			settleSessionRequest(
				new Response(JSON.stringify({ session: null, user: null })),
			),
		);
		expect(client.$store.atoms.session!.value.isPending).toBe(false);

		const retrySuspendedRender = resumeRender;
		if (!retrySuspendedRender) {
			throw new Error("Suspense retry was not scheduled");
		}
		await act(async () => retrySuspendedRender());
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});

		expect(requestCount).toBe(1);

		await act(async () => root.unmount());
	});

	it("should retry a failed session request on remount", async () => {
		let fetchCount = 0;
		let resolveSessionRequest: ((response: Response) => void) | undefined;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				if (fetchCount > 1) {
					return new Response(JSON.stringify({ session: null, user: null }));
				}
				return new Promise<Response>((resolve) => {
					resolveSessionRequest = resolve;
				});
			},
		});
		const { session } = getSessionAtom($fetch);

		const unsubscribeFirst = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		unsubscribeFirst();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);

		const settleSessionRequest = resolveSessionRequest;
		if (!settleSessionRequest) throw new Error("Session request did not start");
		settleSessionRequest(
			new Response(JSON.stringify({ message: "Internal Server Error" }), {
				status: 500,
			}),
		);
		await Promise.resolve();

		const unsubscribeSecond = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);

		expect(fetchCount).toBe(2);
		unsubscribeSecond();
	});

	it("should retry an incomplete session refresh on remount", async () => {
		const methods: string[] = [];
		let resolveSessionRequest: ((response: Response) => void) | undefined;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (_url, init) => {
				const method = init?.method ?? "GET";
				methods.push(method);
				if (methods.length === 1) {
					return new Promise<Response>((resolve) => {
						resolveSessionRequest = resolve;
					});
				}
				if (method === "POST") throw new Error("Session refresh failed");
				return new Response(JSON.stringify({ session: null, user: null }));
			},
		});
		const { session } = getSessionAtom($fetch);

		const unsubscribeFirst = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		unsubscribeFirst();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);

		const settleSessionRequest = resolveSessionRequest;
		if (!settleSessionRequest) throw new Error("Session request did not start");
		settleSessionRequest(
			new Response(
				JSON.stringify({
					needsRefresh: true,
					session: {
						id: "session-1",
						expiresAt: new Date(Date.now() + 60_000),
					},
					user: { id: "user-1" },
				}),
			),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(session.value.data?.session.id).toBe("session-1");

		const unsubscribeSecond = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);

		expect(methods).toEqual(["GET", "POST", "GET"]);
		unsubscribeSecond();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10588
	 */
	it("should send the session refresh POST as JSON", async () => {
		const requests: Request[] = [];
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (url, init) => {
				const request = new Request(url, init);
				requests.push(request);
				if (request.method === "POST") {
					return new Response(JSON.stringify({ session: null, user: null }));
				}
				return new Response(
					JSON.stringify({
						needsRefresh: true,
						session: {
							id: "session-1",
							expiresAt: new Date(Date.now() + 60_000),
						},
						user: { id: "user-1" },
					}),
				);
			},
		});
		const { session } = getSessionAtom($fetch);

		const unsubscribe = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		unsubscribe();

		const refresh = requests.find((request) => request.method === "POST");
		expect(refresh?.headers.get("content-type")).toBe("application/json");
		await expect(refresh?.text()).resolves.toBe("{}");
	});

	it("should revalidate after the session signal changes", async () => {
		let fetchCount = 0;
		let resolveSessionRequest: ((response: Response) => void) | undefined;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				if (fetchCount > 1) {
					return new Response(JSON.stringify({ session: null, user: null }));
				}
				return new Promise<Response>((resolve) => {
					resolveSessionRequest = resolve;
				});
			},
		});
		const { $sessionSignal, session } = getSessionAtom($fetch);

		const unsubscribeFirst = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		unsubscribeFirst();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);

		const settleSessionRequest = resolveSessionRequest;
		if (!settleSessionRequest) throw new Error("Session request did not start");
		settleSessionRequest(
			new Response(JSON.stringify({ session: null, user: null })),
		);
		await Promise.resolve();
		$sessionSignal.set(!$sessionSignal.get());

		const unsubscribeSecond = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);

		expect(fetchCount).toBe(2);
		unsubscribeSecond();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/9613
	 */
	it("should avoid an extra post-focus session fetch when the refreshed payload is unchanged", async () => {
		let fetchCallCount = 0;
		const getSessionPayload = () => ({
			user: { id: "1", email: "test@test.com" },
			session: { id: "session-1" },
		});

		const client = createAuthClient({
			plugins: [testClientPlugin()],
			sessionOptions: {
				refetchOnWindowFocus: true,
			},
			fetchOptions: {
				customFetchImpl: async () => {
					fetchCallCount++;
					return new Response(JSON.stringify(getSessionPayload()));
				},
				baseURL: "http://localhost:3000",
			},
		});

		const session = client.useSession();
		await vi.runAllTimersAsync();

		const initialData = session().data;
		expect(fetchCallCount).toBe(1);

		getGlobalFocusManager().setFocused(true);
		await vi.runAllTimersAsync();

		// Only 2 fetches: initial + focus refetch (no double-fetch)
		expect(fetchCallCount).toBe(2);
		expect(session().data).toBe(initialData);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13171
	 */
	it("should not refetch or rerender on first mount after hydrateSession with a fresh session", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		let fetchCount = 0;
		let renders = 0;
		const hydratedSession = {
			user: {
				id: "1",
				name: "Hydrated User",
				email: "hydrated@test.com",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: {
				id: "session-1",
				userId: "1",
				expiresAt: new Date(Date.now() + 60_000),
				token: "token-1",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		};

		const client = createReactAuthClient({
			baseURL: "http://localhost:3000",
			fetchOptions: {
				customFetchImpl: async () => {
					fetchCount++;
					return new Response(JSON.stringify(hydratedSession));
				},
			},
		});

		client.hydrateSession(hydratedSession);

		let observedEmail: string | undefined;
		const Consumer = () => {
			const { data } = client.useSession();
			observedEmail = data?.user.email;
			renders++;
			return null;
		};

		const root = createRoot(document.createElement("div"));
		await act(async () => {
			root.render(createElement(Consumer));
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});

		expect(fetchCount).toBe(0);
		expect(renders).toBe(1);
		expect(observedEmail).toBe("hydrated@test.com");

		await act(async () => root.unmount());
	});

	it("should respect ISO string expiresAt and revalidate expired hydrated sessions on mount", async () => {
		let futureFetchCount = 0;
		const futureFetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				futureFetchCount++;
				return new Response(JSON.stringify({ session: null, user: null }));
			},
		});
		const { session: futureSession } = getSessionAtom(futureFetch);
		hydrateSessionAtom(futureSession, {
			user: { id: "1", email: "future@test.com" },
			session: {
				id: "session-future",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		} as any);

		const unsubFuture = futureSession.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(futureFetchCount).toBe(0);
		unsubFuture();

		let expiredFetchCount = 0;
		const expiredFetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				expiredFetchCount++;
				return new Response(JSON.stringify({ session: null, user: null }));
			},
		});
		const { session: expiredSession } = getSessionAtom(expiredFetch);
		hydrateSessionAtom(expiredSession, {
			user: { id: "1", email: "expired@test.com" },
			session: {
				id: "session-expired",
				expiresAt: new Date(Date.now() - 1_000).toISOString(),
			},
		} as any);

		const unsubExpired = expiredSession.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(expiredFetchCount).toBe(1);
		unsubExpired();
	});

	it("should revalidate a hydrated session on explicit refetch, signal change, or remount after dedupe window", async () => {
		let fetchCount = 0;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				return new Response(
					JSON.stringify({
						user: { id: "1", email: "fresh@test.com" },
						session: {
							id: "session-1",
							expiresAt: new Date(Date.now() + 60_000),
						},
					}),
				);
			},
		});
		const { $sessionSignal, session } = getSessionAtom($fetch);
		hydrateSessionAtom(session, {
			user: { id: "1", email: "hydrated@test.com" },
			session: {
				id: "session-1",
				expiresAt: new Date(Date.now() + 60_000),
			},
		} as any);

		// First mount within dedupe window skips fetch
		const unsub1 = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(0);

		// Explicit refetch still triggers a network request
		await session.value.refetch();
		expect(fetchCount).toBe(1);

		// Unmount past STORE_UNMOUNT_DELAY and remount revalidates
		unsub1();
		await vi.advanceTimersByTimeAsync(STORE_UNMOUNT_DELAY);
		const unsub2 = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(2);

		// Session signal invalidates freshness and triggers refetch
		$sessionSignal.set(!$sessionSignal.get());
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(3);

		unsub2();
	});

	it("should revalidate on first mount if the session signal flips after hydrateSession", async () => {
		let fetchCount = 0;
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async () => {
				fetchCount++;
				return new Response(JSON.stringify({ session: null, user: null }));
			},
		});
		const { $sessionSignal, session } = getSessionAtom($fetch);
		hydrateSessionAtom(session, {
			user: { id: "1", email: "hydrated@test.com" },
			session: {
				id: "session-1",
				expiresAt: new Date(Date.now() + 60_000),
			},
		} as any);

		$sessionSignal.set(!$sessionSignal.get());

		const unsub = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchCount).toBe(1);
		unsub();
	});

	it("should revalidate on first mount when a hydrated session has needsRefresh set", async () => {
		const methods: string[] = [];
		const $fetch = createFetch({
			baseURL: "http://localhost:3000",
			customFetchImpl: async (_url, init) => {
				const method = init?.method ?? "GET";
				methods.push(method);
				if (method === "POST") {
					return new Response(
						JSON.stringify({
							user: { id: "1", email: "renewed@test.com" },
							session: {
								id: "session-1",
								expiresAt: new Date(Date.now() + 120_000),
							},
						}),
					);
				}
				return new Response(
					JSON.stringify({
						needsRefresh: true,
						user: { id: "1", email: "hydrated@test.com" },
						session: {
							id: "session-1",
							expiresAt: new Date(Date.now() + 60_000),
						},
					}),
				);
			},
		});
		const { session } = getSessionAtom($fetch);
		hydrateSessionAtom(session, {
			needsRefresh: true,
			user: { id: "1", email: "hydrated@test.com" },
			session: {
				id: "session-1",
				expiresAt: new Date(Date.now() + 60_000),
			},
		} as any);

		const unsub = session.listen(() => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(methods).toEqual(["GET", "POST"]);
		expect(session.value.data?.user.email).toBe("renewed@test.com");
		unsub();
	});
});
