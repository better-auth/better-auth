import { describe, expect, it } from "vitest";
import { createSessionTokenTracker } from "./session-token-tracker";

const state = { userId: "user", createdAt: 1, expiresAt: 2, revocation: null };

describe("session token tracking capacity", () => {
	it("retains a token until its last pending update settles", () => {
		const tracker = createSessionTokenTracker(2);
		const session = tracker.track("updating", state, true)!;
		tracker.track("updating", state, true);
		tracker.finishUpdate("updating", session);
		tracker.track("first", state);
		tracker.track("second", state);
		expect(tracker.get("updating")).toBe(session);
		expect(tracker.get("first")).toBeUndefined();

		tracker.finishUpdate("updating", session);
		tracker.track("third", state);
		tracker.track("fourth", state);
		expect(tracker.get("updating")).toBeUndefined();
	});

	it("releases a deleted token's slot after its last update settles", () => {
		const tracker = createSessionTokenTracker(1);
		const session = tracker.track("active", state, true)!;
		tracker.track("active", state, true);
		tracker.delete("active");
		tracker.delete("active");
		expect(tracker.get("active")).toBeUndefined();

		tracker.finishUpdate("active", session);
		expect(() => tracker.track("next", state, true)).toThrow(
			expect.objectContaining({ status: "SERVICE_UNAVAILABLE" }),
		);
		tracker.finishUpdate("active", session);
		expect(tracker.track("next", state, true)?.pendingUpdates).toBe(1);
	});

	it("leaves pending updates intact when all slots are occupied", () => {
		const tracker = createSessionTokenTracker(1);
		const session = tracker.track("active", state, true)!;
		expect(tracker.track("idle", state)).toBeUndefined();
		expect(() => tracker.track("next", state, true)).toThrow(
			expect.objectContaining({ status: "SERVICE_UNAVAILABLE" }),
		);
		expect(tracker.get("active")).toBe(session);
		expect([...tracker.entries()]).toHaveLength(1);
		tracker.finishUpdate("active", session);
		expect(tracker.track("next", state, true)?.pendingUpdates).toBe(1);
	});
});
