import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { reservationTable } from "@better-auth/core/db";
import { expect } from "vitest";
import { createTestSuite } from "../create-test-suite";

const reservingPlugin = {
	id: "reserving-plugin",
	schema: reservationTable,
} satisfies BetterAuthPlugin;

const customGenerateId = () => crypto.randomUUID();

type GenerateId = NonNullable<
	NonNullable<BetterAuthOptions["advanced"]>["database"]
>["generateId"];

const CONTENDERS = 10;

/**
 * Reservations are the first-writer-wins gate for replay markers and short
 * locks. The unique index on the reservation key, not the primary key, must
 * pick exactly one winner, whatever the id strategy.
 */
export const reservationTestSuite = createTestSuite(
	"reservation",
	{
		defaultBetterAuthOptions: { plugins: [reservingPlugin] },
		alwaysMigrate: true,
		prefixTests: "reservation",
	},
	({ getAuth }) => {
		const race = async (key: string, expiresAt: Date) => {
			const { internalAdapter } = await (await getAuth()).$context;
			return Promise.all(
				Array.from({ length: CONTENDERS }, () =>
					internalAdapter.acquireReservation({ key, expiresAt }),
				),
			);
		};

		const winnerTest = (generateId: GenerateId) => ({
			migrateBetterAuth: {
				plugins: [reservingPlugin],
				advanced: { database: { generateId } },
			},
			test: async () => {
				const key = `race:${crypto.randomUUID()}`;
				const results = await race(key, new Date(Date.now() + 60_000));

				expect(results.filter(Boolean)).toHaveLength(1);
				const { internalAdapter } = await (await getAuth()).$context;
				expect(
					await internalAdapter.acquireReservation({
						key,
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(false);
			},
		});

		return {
			"acquireReservation - one winner among concurrent callers (default ids)":
				winnerTest(undefined),
			"acquireReservation - one winner among concurrent callers (uuid ids)":
				winnerTest("uuid"),
			"acquireReservation - one winner among concurrent callers (serial ids)":
				winnerTest("serial"),
			"acquireReservation - one winner among concurrent callers (custom ids)":
				winnerTest(customGenerateId),
			"acquireReservation - one winner when an expired reservation is taken over":
				async () => {
					const key = `expired:${crypto.randomUUID()}`;
					const { adapter, internalAdapter } = await (await getAuth()).$context;
					// The first acquire runs the throttled sweep, so the expired row
					// below survives until the race reclaims it.
					await internalAdapter.acquireReservation({
						key: `live:${crypto.randomUUID()}`,
						expiresAt: new Date(Date.now() + 60_000),
					});
					const before = await adapter.count({ model: "reservation" });
					expect(
						await internalAdapter.acquireReservation({
							key,
							expiresAt: new Date(Date.now() - 1000),
						}),
					).toBe(true);
					expect(await adapter.count({ model: "reservation" })).toBe(
						before + 1,
					);

					const results = await race(key, new Date(Date.now() + 60_000));

					expect(results.filter(Boolean)).toHaveLength(1);
					expect(await internalAdapter.hasReservation(key)).toBe(true);
				},
			"releaseReservation - frees the key": async () => {
				const key = `lock:${crypto.randomUUID()}`;
				const { internalAdapter } = await (await getAuth()).$context;
				const acquire = () =>
					internalAdapter.acquireReservation({
						key,
						expiresAt: new Date(Date.now() + 60_000),
					});

				expect(await acquire()).toBe(true);
				expect(await acquire()).toBe(false);
				await internalAdapter.releaseReservation(key);
				expect(await internalAdapter.hasReservation(key)).toBe(false);
				expect(await acquire()).toBe(true);
			},
		};
	},
);
