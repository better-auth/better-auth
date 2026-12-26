import type { GenericEndpointContext } from "@better-auth/core";
import { describe, expect, it } from "vitest";
import { generateGenericState, parseGenericState, StateError } from "./state";

/**
 * Regression test for the read-then-delete race in `parseGenericState`.
 *
 * The database strategy read the verification row with `findVerificationValue`
 * and then deleted it with `deleteVerificationByIdentifier`. Two callbacks
 * carrying the same `state` and state cookie both passed every check before
 * either delete landed, so both completed the flow with one single-use state.
 * `consumeVerificationValue` pops the row atomically, so exactly one caller can
 * fulfil and the other has to report `state_mismatch`.
 */

interface VerificationRow {
	id: string;
	identifier: string;
	value: string;
	expiresAt: Date;
	createdAt: Date;
	updatedAt: Date;
}

/**
 * In-memory stand-in for the `InternalAdapter` verification methods, following
 * the contract `consumeVerificationValue` documents: the first caller takes the
 * row, every later caller receives `null`.
 */
function createVerificationStore() {
	const rows = new Map<string, VerificationRow>();
	const consumed: string[] = [];
	let created = 0;

	return {
		rows,
		consumed,
		createVerificationValue: async (data: {
			identifier: string;
			value: string;
			expiresAt: Date;
		}) => {
			const row: VerificationRow = {
				...data,
				id: `verification-${++created}`,
				createdAt: new Date(),
				updatedAt: new Date(),
			};
			rows.set(row.identifier, row);
			return row;
		},
		findVerificationValue: async (identifier: string) =>
			rows.get(identifier) ?? null,
		deleteVerificationByIdentifier: async (identifier: string) => {
			rows.delete(identifier);
		},
		consumeVerificationValue: async (identifier: string) => {
			consumed.push(identifier);
			const row = rows.get(identifier);
			if (!row) return null;
			rows.delete(identifier);
			return row;
		},
	};
}

/**
 * Builds the pieces `parseGenericState` reads off a `GenericEndpointContext`.
 *
 * The cookie map stands for the cookie header a callback request carries, so it
 * is only written by `generateGenericState`: clearing the cookie in one response
 * does not change what another in-flight callback already received, which is why
 * `setCookie` is a no-op here.
 */
function createStateHarness() {
	const adapter = createVerificationStore();
	const requestCookies = new Map<string, string>();

	function endpoint() {
		return {
			context: {
				secret: "test-secret",
				oauthConfig: { storeStateStrategy: "database" },
				internalAdapter: adapter,
				createAuthCookie: (
					name: string,
					attributes?: Record<string, unknown>,
				) => ({ name, attributes: { ...attributes } }),
			},
			getCookie: (name: string) => requestCookies.get(name) ?? null,
			setCookie: () => {},
			getSignedCookie: async (name: string) => requestCookies.get(name) ?? null,
			setSignedCookie: async (name: string, value: string) => {
				requestCookies.set(name, value);
			},
		} as unknown as GenericEndpointContext;
	}

	return { adapter, endpoint };
}

/** Resolves to the rejection reason, and fails the test if nothing rejects. */
async function rejectionOf(promise: Promise<unknown>) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Expected parseGenericState to reject");
}

function assertStateError(error: unknown): asserts error is StateError {
	expect(error).toBeInstanceOf(StateError);
	if (!(error instanceof StateError)) {
		throw new Error("Expected a StateError");
	}
}

describe("parseGenericState", () => {
	it("lets exactly one of two concurrent callbacks consume the state", async () => {
		const harness = createStateHarness();
		const { state } = await generateGenericState(harness.endpoint(), {
			callbackURL: "/dashboard",
			codeVerifier: "code-verifier",
			errorURL: "/error?from=oauth",
			expiresAt: Date.now() + 60_000,
		});

		const settled = await Promise.allSettled([
			parseGenericState(harness.endpoint(), state),
			parseGenericState(harness.endpoint(), state),
		]);

		const fulfilled = settled.flatMap((result) =>
			result.status === "fulfilled" ? [result.value] : [],
		);
		const rejected = settled.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);

		expect(fulfilled).toHaveLength(1);
		expect(fulfilled[0]?.callbackURL).toBe("/dashboard");

		expect(rejected).toHaveLength(1);
		const error = rejected[0];
		assertStateError(error);
		expect(error.message).toBe("State mismatch: verification not found");
		expect(error.code).toBe("state_mismatch");
		expect(error.errorURL).toBe("/error?from=oauth");

		// Both callbacks reached the consume gate, and the state is now spent.
		expect(harness.adapter.consumed).toHaveLength(2);
		expect(harness.adapter.rows.size).toBe(0);
	});

	it("still reports an expired state as `request expired` without consuming it", async () => {
		const harness = createStateHarness();
		const { state } = await generateGenericState(harness.endpoint(), {
			callbackURL: "/dashboard",
			codeVerifier: "code-verifier",
			errorURL: "/error?from=oauth",
			expiresAt: Date.now() - 1_000,
		});

		const error = await rejectionOf(
			parseGenericState(harness.endpoint(), state),
		);

		assertStateError(error);
		expect(error.message).toBe("Invalid state: request expired");
		expect(error.code).toBe("state_mismatch");
		expect(error.errorURL).toBe("/error?from=oauth");
		expect(error.details).toEqual({ expiresAt: expect.any(Number) });

		// Expiry is gated before consuming, so nothing was popped.
		expect(harness.adapter.consumed).toEqual([]);
	});
});
