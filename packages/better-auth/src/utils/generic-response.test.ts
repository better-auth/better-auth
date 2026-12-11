import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { describe, expect, it } from "vitest";
import {
	applyGenericResponseFloor,
	encodeCallbackURL,
	GENERIC_RESPONSE_FLOOR_MS,
	isWellFormedURIString,
} from "./generic-response";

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
		expect(fake.sleeps).toEqual([GENERIC_RESPONSE_FLOOR_MS - 120]);
	});

	it("does not sleep when work already meets or exceeds the floor", async () => {
		const fake = createFakeClock(100);
		const value = await applyGenericResponseFloor(
			async () => {
				fake.advance(GENERIC_RESPONSE_FLOOR_MS + 25);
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
		expect(fake.sleeps).toEqual([GENERIC_RESPONSE_FLOOR_MS - 50]);
	});

	it("does not double-sleep on nested calls within the same async context", async () => {
		const fake = createFakeClock(0);
		const value = await applyGenericResponseFloor(
			async () => {
				fake.advance(40);
				return applyGenericResponseFloor(async () => {
					fake.advance(60);
					return "nested";
				});
			},
			{ clock: fake.clock },
		);
		expect(value).toBe("nested");
		expect(fake.sleeps).toEqual([GENERIC_RESPONSE_FLOOR_MS - 100]);
	});

	it("validates well-formed Unicode including surrogate pairs and rejects lone surrogates", () => {
		expect(isWellFormedURIString("/callback?emoji=🚀")).toBe(true);
		expect(isWellFormedURIString("/callback?\uD800")).toBe(false);
		expect(isWellFormedURIString("https://example.com/\uDFFF")).toBe(false);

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
