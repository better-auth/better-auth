import type { BetterFetchError } from "@better-fetch/fetch";
import type { Accessor, FromSource, SourceAccessor } from "solid-js";
import { action, affects, createMemo, from } from "solid-js";
import type { AuthQueryAtom, AuthQueryState } from "../query";
import type { SessionQueryParams } from "../types";

/**
 * Optional query parameters forwarded to an auth query's refetch.
 */
export type AuthQueryRefetchParams = { query?: SessionQueryParams };

/**
 * An async accessor over a Better Auth query (the session, the active
 * organization, …).
 *
 * - Calling it returns the data, or `null` when there is none (for the
 *   session: signed out). Before the first answer the read suspends to the
 *   nearest `<Loading>` boundary.
 * - A request that fails before the query's first answer throws to the
 *   nearest `<Errored>` boundary; resetting the boundary retries the request.
 *   After an answer (data or `null`), a failed request keeps that answer.
 * - `refetch()` re-requests the data; `isPending(() => accessor())` is `true`
 *   until it settles. The promise always resolves: a failed request shows up
 *   as the previous answer being kept, never as a rejection.
 * - The accessor is the source itself, so `refresh(accessor)` (for example
 *   inside an `action` after a mutation) re-requests the data once and
 *   resolves with the new answer.
 */
export type AuthQueryAccessor<T> = SourceAccessor<T | null> & {
	refetch: (queryParams?: AuthQueryRefetchParams) => Promise<void>;
};

/**
 * Options for {@link createAuthQueryAccessor}.
 */
export type AuthQueryAccessorOptions<T> = {
	/**
	 * The value to render on the server, usually the request's session read
	 * by a server function or route data. The browser adopts it during
	 * hydration and then follows the client's own request.
	 *
	 * Without it only the browser knows the answer: the server renders the
	 * nearest `<Loading>` fallback and the browser's first request decides
	 * what shows, including `<Errored>` when that request fails.
	 */
	serverValue?: Accessor<T | null> | undefined;
};

const isServer = () => typeof window === "undefined";

/**
 * On the server the client is a module-level singleton with no request
 * context, so it never fetches. A source that stayed pending would hold a
 * streaming render open; answering once lets the render settle.
 */
function serverSource<T>(value: T | null): FromSource<T | null> {
	return (next) => {
		next(value);
	};
}

type AuthQueryOutcome<T> =
	| { kind: "pending" }
	| { kind: "value"; value: T | null }
	| { kind: "error"; error: BetterFetchError };

function toOutcome<T>(state: AuthQueryState<T>): AuthQueryOutcome<T> {
	// A 401 means there is nothing to show (signed out), not a failure.
	if (state.error?.status === 401) {
		return { kind: "value", value: null };
	}
	if (state.error && state.data === null) {
		return { kind: "error", error: state.error };
	}
	if (state.isPending && state.data === null) {
		return { kind: "pending" };
	}
	return { kind: "value", value: state.data };
}

/**
 * Subscribes to an auth-query atom as a `from()` source.
 *
 * @param store - The auth-query atom.
 * @param initial - The answer the reader already holds, such as the server's
 * answer adopted during hydration. A failed request then keeps that answer
 * instead of reaching `<Errored>`.
 * @param isRefresh - Whether this subscription re-asks the source
 * (`refresh()`) rather than mounting it.
 */
function authQuerySource<T>(
	store: AuthQueryAtom<T>,
	initial: { value: T | null } | undefined,
	isRefresh: () => boolean,
): FromSource<T | null> {
	return (next, error) => {
		// `refresh()`, or an `<Errored>` reset while the query is failed:
		// re-request, and hold back the cached state until the first settled
		// answer after a request starts, even one a newer request (an
		// organization switch) wrote.
		let isHeld = isRefresh() || toOutcome(store.get()).kind === "error";
		let hasRequestStarted = false;
		let isClosed = false;
		// Once the query has answered (data or `null`), a later failed request
		// keeps showing that answer: only a failure before any answer reaches
		// `<Errored>`. Erroring here would also close the subscription.
		let answer = initial;
		const emit = (state: AuthQueryState<T>) => {
			const outcome = toOutcome(state);
			switch (outcome.kind) {
				case "value":
					answer = { value: outcome.value };
					next(outcome.value);
					return;
				case "error":
					// Re-emit the kept answer: a source that has not emitted since
					// hydration would otherwise leave the read pending.
					if (answer) {
						next(answer.value);
					} else {
						error(outcome.error);
					}
					return;
				case "pending":
					return;
			}
		};
		if (isHeld) {
			// Fallback for a request that never reports itself in flight. Also
			// release on a rejection, so a misbehaving refetch cannot freeze the
			// source.
			const release = () => {
				if (!isHeld) {
					return;
				}
				isHeld = false;
				if (!isClosed) {
					emit(store.get());
				}
			};
			void store.get().refetch().then(release, release);
		}
		const unsubscribe = store.subscribe((state) => {
			if (isHeld) {
				if (state.isRefetching) {
					hasRequestStarted = true;
					return;
				}
				if (!hasRequestStarted) {
					return;
				}
				isHeld = false;
			}
			emit(state);
		});
		return () => {
			isClosed = true;
			unsubscribe();
		};
	};
}

/**
 * Bridges a Better Auth query atom into Solid 2's async model.
 *
 * Call it in a component body or another primitive: the subscription belongs
 * to the current owner and is released with it.
 *
 * @param store - An auth-query atom created by `useAuthQuery` or the session atom.
 * @param options - See {@link AuthQueryAccessorOptions}.
 * @returns An async accessor with a `refetch` action.
 */
function createAuthQueryAccessor<T>(
	store: AuthQueryAtom<T>,
	options: AuthQueryAccessorOptions<T> = {},
): AuthQueryAccessor<T> {
	// The first subscription mounts the source (or claims the server's
	// answer); every later one is a `refresh()` or an `<Errored>` reset.
	let hasSubscribed = false;
	const isRefresh = () => {
		const again = hasSubscribed;
		hasSubscribed = true;
		return again;
	};
	// `prev` is the reader's current answer. After hydration Solid re-runs this
	// with the server's adopted answer, which must survive a failed request.
	// Without a server value, only the browser knows the answer: the server
	// suspends to `<Loading>` rather than render `null` ("signed out").
	const data = createMemo<T | null>(
		(prev) => {
			if (isServer()) {
				return from(serverSource(options.serverValue?.() ?? null));
			}
			return from(
				authQuerySource(
					store,
					prev === undefined ? undefined : { value: prev },
					isRefresh,
				),
			);
		},
		options.serverValue ? undefined : { ssrSource: "client" },
	);
	const refetch = action(function* (queryParams?: AuthQueryRefetchParams) {
		affects(data);
		yield store.get().refetch(queryParams);
	});
	return Object.assign(data, { refetch });
}

/**
 * Creates the `use*` hook for an auth-query atom.
 *
 * @param store - The auth-query atom.
 * @returns A hook that accepts an optional server value.
 */
export function createAuthQueryHook<T>(store: AuthQueryAtom<T>) {
	return (serverValue?: Accessor<T | null>): AuthQueryAccessor<T> =>
		createAuthQueryAccessor(store, { serverValue });
}
