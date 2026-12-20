// @vitest-environment happy-dom

import { atom } from "nanostores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalBroadcastChannel } from "./broadcast-channel";
import { getGlobalOnlineManager } from "./online-manager";
import { createSessionRefreshManager } from "./session-refresh";

describe("session-refresh", () => {
	beforeEach(() => {
		const onlineManager = getGlobalOnlineManager();
		onlineManager.setOnline(true);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
		vi.restoreAllMocks();
		delete (globalThis as any)[Symbol.for("better-auth:broadcast-channel")];
		delete (globalThis as any)[Symbol.for("better-auth:focus-manager")];
		delete (globalThis as any)[Symbol.for("better-auth:online-manager")];
	});

	it("should call fetchSession when refetchInterval fires", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchInterval: 5,
				},
			},
		});

		manager.init();
		expect(mockFetchSession).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(5000);
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(5000);
		expect(mockFetchSession).toHaveBeenCalledTimes(2);

		manager.cleanup();
	});

	it("should not poll when shouldPollSession returns false", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			shouldPollSession: () => false,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchInterval: 5,
				},
			},
		});

		manager.init();

		await vi.advanceTimersByTimeAsync(5000);

		expect(mockFetchSession).not.toHaveBeenCalled();

		manager.cleanup();
	});

	it("should rate limit refetch on focus if a session request was made recently", () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchOnWindowFocus: true,
				},
			},
		});

		manager.init();

		// Trigger a poll event to set lastSessionRequest
		manager.triggerRefetch({ event: "poll" });
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		// Immediately trigger a focus event (within rate limit window)
		manager.triggerRefetch({ event: "visibilitychange" });

		// Should be rate-limited
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		manager.cleanup();
	});

	it("should allow refetch on focus after rate limit window expires", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchOnWindowFocus: true,
				},
			},
		});

		manager.init();

		// Trigger a poll event to set lastSessionRequest
		manager.triggerRefetch({ event: "poll" });
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		// Advance time past the rate limit window (5 seconds)
		await vi.advanceTimersByTimeAsync(6000);

		// Now trigger a focus event
		manager.triggerRefetch({ event: "visibilitychange" });
		expect(mockFetchSession).toHaveBeenCalledTimes(2);

		manager.cleanup();
	});

	it("should rate limit refetch on focus even after a visibilitychange fetch", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchOnWindowFocus: true,
				},
			},
		});

		manager.init();

		// Trigger a visibilitychange event
		manager.triggerRefetch({ event: "visibilitychange" });
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		// Immediately trigger another focus event (within rate limit window)
		manager.triggerRefetch({ event: "visibilitychange" });
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		manager.cleanup();
	});

	it("should not refetch when offline unless refetchWhenOffline is true", () => {
		const onlineManager = getGlobalOnlineManager();
		onlineManager.setOnline(true);
		onlineManager.setOnline(false);

		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchWhenOffline: false,
				},
			},
		});

		expect(onlineManager.isOnline).toBe(false);

		manager.triggerRefetch({ event: "visibilitychange" });
		expect(mockFetchSession).not.toHaveBeenCalled();

		manager.cleanup();
		onlineManager.setOnline(true);
	});

	it("should call fetchSession for storage events", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		manager.init();

		manager.triggerRefetch({ event: "storage" });
		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		manager.cleanup();
	});

	it("should call fetchSession when $sessionSignal is flipped", async () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		manager.init();

		// Flip the signal (simulates proxy atomListener after auth action)
		sessionSignal.set(!sessionSignal.get());
		await vi.runAllTimersAsync();

		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		manager.cleanup();
	});

	it("coalesces $sessionSignal refetches while a fetch is in flight", async () => {
		const sessionSignal = atom(false);
		let resolveFetch: (() => void) | undefined;
		const mockFetchSession = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveFetch = resolve;
				}),
		);

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		manager.init();

		sessionSignal.set(true);
		sessionSignal.set(false);
		sessionSignal.set(true);

		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		resolveFetch?.();
		await vi.runAllTimersAsync();

		expect(mockFetchSession).toHaveBeenCalledTimes(2);

		manager.cleanup();
	});

	it("bounds the wait for a stalled signal fetch", async () => {
		const sessionSignal = atom(false);
		const fetchSession = vi.fn(() => new Promise<void>(() => {}));
		const manager = createSessionRefreshManager({
			fetchSession,
			sessionSignal,
		});
		manager.init();

		sessionSignal.set(true);
		sessionSignal.set(false);
		await vi.advanceTimersByTimeAsync(900);
		sessionSignal.set(true);
		expect(fetchSession).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(100);
		expect(fetchSession).toHaveBeenCalledTimes(2);
		manager.cleanup();
	});

	it("drops queued refetches on cleanup and starts fresh on remount", async () => {
		const sessionSignal = atom(false);
		const fetchSession = vi.fn(() => new Promise<void>(() => {}));
		const manager = createSessionRefreshManager({
			fetchSession,
			sessionSignal,
		});
		manager.init();

		sessionSignal.set(true);
		sessionSignal.set(false);
		manager.cleanup();
		await vi.runAllTimersAsync();
		expect(fetchSession).toHaveBeenCalledTimes(1);

		manager.init();
		sessionSignal.set(true);
		expect(fetchSession).toHaveBeenCalledTimes(2);
		manager.cleanup();
	});

	it("should refetch on $sessionSignal even when offline", async () => {
		const onlineManager = getGlobalOnlineManager();
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchWhenOffline: false,
				},
			},
		});

		manager.init();
		onlineManager.setOnline(false);
		expect(onlineManager.isOnline).toBe(false);
		expect(mockFetchSession).not.toHaveBeenCalled();

		sessionSignal.set(!sessionSignal.get());
		await vi.runAllTimersAsync();

		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		manager.cleanup();
	});

	it("should broadcast session update with signout", () => {
		const channel = getGlobalBroadcastChannel();
		const postSpy = vi.spyOn(channel, "post");

		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		manager.init();
		manager.broadcastSessionUpdate("signout");

		expect(postSpy).toHaveBeenCalledWith(
			expect.objectContaining({ data: { trigger: "signout" } }),
		);

		manager.cleanup();
	});

	it("should broadcast session update with updateUser", () => {
		const channel = getGlobalBroadcastChannel();
		const postSpy = vi.spyOn(channel, "post");

		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		manager.init();
		manager.broadcastSessionUpdate("updateUser");

		expect(postSpy).toHaveBeenCalledWith(
			expect.objectContaining({ data: { trigger: "updateUser" } }),
		);

		manager.cleanup();
	});

	it("should clean up all subscriptions", () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});

		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
			options: {
				sessionOptions: {
					refetchInterval: 5,
					refetchOnWindowFocus: true,
				},
			},
		});

		manager.init();
		manager.cleanup();

		// After cleanup, signal flips should not trigger fetchSession
		sessionSignal.set(!sessionSignal.get());
		expect(mockFetchSession).not.toHaveBeenCalled();
	});

	it("should remove global setup listeners on cleanup", () => {
		const sessionSignal = atom(false);
		const mockFetchSession = vi.fn(async () => {});
		const storageEvent = () =>
			new StorageEvent("storage", {
				key: "better-auth.message",
				newValue: JSON.stringify({
					event: "session",
					data: { trigger: "getSession" },
					clientId: "test-client",
					timestamp: 1,
				}),
			});

		const firstManager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		firstManager.init();
		firstManager.cleanup();

		const secondManager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal,
		});

		secondManager.init();
		window.dispatchEvent(storageEvent());

		expect(mockFetchSession).toHaveBeenCalledTimes(1);

		secondManager.cleanup();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11389
	 */
	it("cleans up after the DOM globals are torn down", () => {
		const manager = createSessionRefreshManager({
			fetchSession: vi.fn(async () => {}),
			sessionSignal: atom(false),
		});
		manager.init();
		const removeFromWindow = vi.spyOn(window, "removeEventListener");
		const removeFromDocument = vi.spyOn(document, "removeEventListener");

		// Test environments such as happy-dom remove these globals on teardown.
		vi.stubGlobal("window", undefined);
		vi.stubGlobal("document", undefined);
		Reflect.deleteProperty(globalThis, "window");
		Reflect.deleteProperty(globalThis, "document");

		expect(() => manager.cleanup()).not.toThrow();
		expect(removeFromWindow).toHaveBeenCalledWith(
			"storage",
			expect.any(Function),
		);
		expect(removeFromWindow).toHaveBeenCalledWith(
			"online",
			expect.any(Function),
			false,
		);
		expect(removeFromWindow).toHaveBeenCalledWith(
			"offline",
			expect.any(Function),
			false,
		);
		expect(removeFromDocument).toHaveBeenCalledWith(
			"visibilitychange",
			expect.any(Function),
			false,
		);
	});

	/**
	 * @see https://html.spec.whatwg.org/multipage/system-state.html#dom-navigator-online
	 */
	describe("connectivity on remount", () => {
		const mount = () => {
			const fetchSession = vi.fn(async () => {});
			const manager = createSessionRefreshManager({
				fetchSession,
				sessionSignal: atom(false),
			});
			manager.init();
			return { manager, fetchSession };
		};

		it("reads connectivity again when a client mounts after all clients unmounted", () => {
			const onlineManager = getGlobalOnlineManager();
			const first = mount();
			first.manager.cleanup();

			// The browser went offline while no listener was attached.
			vi.stubGlobal("navigator", { onLine: false });
			const second = mount();

			expect(onlineManager.isOnline).toBe(false);
			second.manager.triggerRefetch({ event: "visibilitychange" });
			expect(second.fetchSession).not.toHaveBeenCalled();

			second.manager.cleanup();
		});

		it("comes back online on remount without fetching during setup", () => {
			const onlineManager = getGlobalOnlineManager();
			const first = mount();
			window.dispatchEvent(new Event("offline"));
			expect(onlineManager.isOnline).toBe(false);
			first.manager.cleanup();

			// The browser came back online while no listener was attached.
			vi.stubGlobal("navigator", { onLine: true });
			const listener = vi.fn();
			const unsubscribe = onlineManager.subscribe(listener);
			const second = mount();

			expect(onlineManager.isOnline).toBe(true);
			expect(listener).not.toHaveBeenCalled();
			expect(second.fetchSession).not.toHaveBeenCalled();
			second.manager.triggerRefetch({ event: "visibilitychange" });
			expect(second.fetchSession).toHaveBeenCalledOnce();

			unsubscribe();
			second.manager.cleanup();
		});

		it("keeps the last known state when the runtime does not report connectivity", () => {
			const onlineManager = getGlobalOnlineManager();
			const first = mount();
			window.dispatchEvent(new Event("offline"));
			first.manager.cleanup();

			vi.stubGlobal("navigator", { product: "ReactNative" });
			const second = mount();

			expect(onlineManager.isOnline).toBe(false);
			second.manager.cleanup();
		});

		it("does not change connectivity or fetch when another client mounts", () => {
			const onlineManager = getGlobalOnlineManager();
			vi.stubGlobal("navigator", { onLine: true });
			const first = mount();
			onlineManager.setOnline(false);
			const listener = vi.fn();
			const unsubscribe = onlineManager.subscribe(listener);

			const second = mount();

			expect(onlineManager.isOnline).toBe(false);
			expect(listener).not.toHaveBeenCalled();
			expect(first.fetchSession).not.toHaveBeenCalled();
			expect(second.fetchSession).not.toHaveBeenCalled();

			unsubscribe();
			second.manager.cleanup();
			first.manager.cleanup();
		});
	});

	/**
	 * @see https://github.com/facebook/react-native/blob/897cca8273c689dfa99568e33aea7bc4baf0e8aa/packages/react-native/Libraries/Core/setUpNavigator.js
	 */
	it("polls when the runtime does not report connectivity", async () => {
		Reflect.deleteProperty(
			globalThis,
			Symbol.for("better-auth:online-manager"),
		);
		// React Native defines navigator without onLine.
		vi.stubGlobal("navigator", {
			product: "ReactNative",
		});
		const mockFetchSession = vi.fn(async () => {});
		const manager = createSessionRefreshManager({
			fetchSession: mockFetchSession,
			sessionSignal: atom(false),
			options: {
				sessionOptions: {
					refetchInterval: 5,
				},
			},
		});
		manager.init();

		await vi.advanceTimersByTimeAsync(5000);
		manager.cleanup();

		expect(mockFetchSession).toHaveBeenCalledOnce();
	});
});
