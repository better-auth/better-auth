import type { BetterAuthOptions } from "@better-auth/core";

export const getNow = (options?: Pick<BetterAuthOptions, "advanced">): Date => {
	const clock = options?.advanced?.clock;
	return clock ? new Date(clock.now().getTime()) : new Date();
};

export const getDate = (
	span: number,
	unit: "sec" | "ms",
	now: Date = new Date(),
) => {
	return new Date(now.getTime() + (unit === "sec" ? span * 1000 : span));
};
