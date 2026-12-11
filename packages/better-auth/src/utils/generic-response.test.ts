import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { describe, expect, it } from "vitest";
import {
	applyGenericResponseFloor,
	encodeCallbackURL,
} from "./generic-response";

const FLOOR_MS = 500;

describe("generic-response helpers", () => {
	const createFakeClock = (initial = 0) => {
		let now = initial;
		const sleeps: number[] = [];
		return {
			clock: {
				now: () => now,
				sleep: async (ms: number) => {
					sleeps.push(ms);
					now += ms;
				},
			},
			advance: (ms: number) => {
				now += ms;
			},
			sleeps,
		};
	};

	it("pads fast work to the floor", async () => {
		const fake = createFakeClock(100);
		const value = await applyGenericResponseFloor(
			async () => {
				fake.advance(120);
				return "ok";
			},
			{ clock: fake.clock },
		);
		expect(value).toBe("ok");
		expect(fake.sleeps).toEqual([FLOOR_MS - 120]);
	});

	it("does not sleep when work already meets or exceeds the floor", async () => {
		const fake = createFakeClock(100);
		const value = await applyGenericResponseFloor(
			async () => {
				fake.advance(FLOOR_MS + 25);
				return "slow";
			},
			{ clock: fake.clock },
		);
		expect(value).toBe("slow");
		expect(fake.sleeps).toEqual([]);
	});

	it("enforces the floor and rethrows errors unchanged", async () => {
		const fake = createFakeClock(0);
		const boom = new Error("downstream failure");
		await expect(
			applyGenericResponseFloor(
				async () => {
					fake.advance(50);
					throw boom;
				},
				{ clock: fake.clock },
			),
		).rejects.toBe(boom);
		expect(fake.sleeps).toEqual([FLOOR_MS - 50]);
	});

	it("enforces the floor independently for overlapping concurrent requests", async () => {
		const fakeA = createFakeClock(0);
		const fakeB = createFakeClock(0);
		const [resA, resB] = await Promise.all([
			applyGenericResponseFloor(
				async () => {
					fakeA.advance(40);
					return "a";
				},
				{ clock: fakeA.clock },
			),
			applyGenericResponseFloor(
				async () => {
					fakeB.advance(60);
					return "b";
				},
				{ clock: fakeB.clock },
			),
		]);
		expect(resA).toBe("a");
		expect(resB).toBe("b");
		expect(fakeA.sleeps).toEqual([FLOOR_MS - 40]);
		expect(fakeB.sleeps).toEqual([FLOOR_MS - 60]);
	});

	it("validates well-formed Unicode including surrogate pairs and rejects lone surrogates", () => {
		expect(
			encodeCallbackURL(undefined, "/", BASE_ERROR_CODES.INVALID_CALLBACK_URL),
		).toBe("%2F");
		expect(
			encodeCallbackURL("/cb?q=🚀", "/", BASE_ERROR_CODES.INVALID_CALLBACK_URL),
		).toBe(encodeURIComponent("/cb?q=🚀"));

		expect(() =>
			encodeCallbackURL(
				"/cb?\uD800",
				"/",
				BASE_ERROR_CODES.INVALID_CALLBACK_URL,
			),
		).toThrow(/Invalid callbackURL/i);
		expect(() =>
			encodeCallbackURL(
				"/reset?\uDFFF",
				"",
				BASE_ERROR_CODES.INVALID_REDIRECT_URL,
			),
		).toThrow(/Invalid redirectURL/i);
	});
});
