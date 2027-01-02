import type { memoryAdapter } from "better-auth/adapters/memory";
import { admin } from "better-auth/plugins/admin";
import { getTestInstance } from "better-auth/test";
import { describe, expect } from "vitest";
import type { StripeOptions } from "../src";
import { stripe } from "../src";
import { subscriptionMetadata } from "../src/metadata";
import { asyncList, test } from "./_fixtures";

async function setup(
	memory: ReturnType<typeof memoryAdapter>,
	stripeOptions: StripeOptions,
	enabled = true,
) {
	const { auth, signInWithTestUser } = await getTestInstance({
		database: memory,
		plugins: [
			admin({ defaultRole: "admin" }),
			stripe({
				...stripeOptions,
				subscription: {
					enabled: true,
					plans: [],
					...(enabled && { cancelOnBan: true }),
				},
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const { user } = await auth.api.signUpEmail({
		body: { name: "Member", email: "member@example.com", password: "password" },
	});
	const body = { userId: user.id };
	const sub = {
		id: "sub_active",
		status: "active",
		metadata: { referenceId: user.id },
		cancel_at_period_end: false,
	};
	return { auth, headers, user, body, sub };
}

/** @see https://github.com/better-auth/better-auth/issues/13787 */
describe("cancelOnBan", () => {
	test("ignores the ban marker in checkout metadata", () => {
		expect(
			subscriptionMetadata.set(
				{ userId: "u1", referenceId: "u1", subscriptionId: "s1" },
				{ better_auth_banned_user: "u1" },
			),
		).not.toHaveProperty("better_auth_banned_user");
	});

	test.for(["manual unban", "expired ban", "disabled"])(
		"syncs only cancellations scheduled by the ban (%s)",
		async (mode, { stripeOptions, stripeMock, memory }) => {
			const enabled = mode !== "disabled";
			const { auth, headers, user, body, sub } = await setup(
				memory,
				stripeOptions,
				enabled,
			);
			const trial = { ...sub, id: "sub_trial", status: "trialing" };
			const others = [
				{ ...sub, id: "sub_pending", cancel_at_period_end: true },
				{ ...sub, id: "sub_custom", cancel_at: 2000000000 },
				{ ...sub, id: "sub_org", metadata: { referenceId: "org" } },
				{ ...sub, id: "sub_ended", status: "canceled" },
			];
			const { list, update } = stripeMock.subscriptions;
			list.mockReturnValue(asyncList([sub, trial, ...others]));
			await auth.api.banUser({ headers, body });
			if (!enabled) {
				await auth.api.unbanUser({ headers, body });
				expect(list).not.toHaveBeenCalled();
				return;
			}
			expect(list).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_mock123" }),
			);
			expect(update).toHaveBeenCalledTimes(2);
			for (const { id } of [sub, trial])
				expect(update).toHaveBeenCalledWith(id, {
					cancel_at_period_end: true,
					metadata: { better_auth_banned_user: user.id },
				});
			list.mockReturnValue(
				asyncList([
					...[sub, trial].map((item) => ({
						...item,
						cancel_at_period_end: true,
						metadata: { ...sub.metadata, better_auth_banned_user: user.id },
					})),
					...others,
				]),
			);
			if (mode === "expired ban") {
				const ctx = await auth.$context;
				await ctx.adapter.update({
					model: "user",
					where: [{ field: "id", value: user.id }],
					update: { banExpires: new Date(Date.now() - 1000) },
				});
				await auth.api.signInEmail({
					body: { email: user.email, password: "password" },
				});
			} else {
				await auth.api.unbanUser({ headers, body });
			}
			expect(update).toHaveBeenCalledTimes(4);
			for (const { id } of [sub, trial])
				expect(update).toHaveBeenCalledWith(id, {
					cancel_at_period_end: false,
					metadata: { better_auth_banned_user: "" },
				});
		},
	);

	test("uses the saved owner for Dashboard subscriptions without metadata", async ({
		memory,
		stripeOptions,
		stripeMock,
	}) => {
		const { auth, headers, user, body, sub } = await setup(
			memory,
			stripeOptions,
		);
		const { adapter } = await auth.$context;
		for (const [id, owner] of [
			["personal", user.id],
			["team", "org"],
		]) {
			await adapter.create({
				model: "subscription",
				data: {
					plan: "starter",
					status: "active",
					referenceId: owner,
					stripeCustomerId: "cus_mock123",
					stripeSubscriptionId: id,
				},
			});
		}
		const { list, update } = stripeMock.subscriptions;
		list.mockReturnValue(
			asyncList(
				["personal", "team", "unknown"].map((id) => ({
					...sub,
					id,
					metadata: {},
				})),
			),
		);
		await auth.api.banUser({ headers, body });
		expect(update).toHaveBeenCalledExactlyOnceWith("personal", {
			cancel_at_period_end: true,
			metadata: { better_auth_banned_user: user.id },
		});
		list.mockReturnValue(
			asyncList([
				{
					...sub,
					id: "personal",
					metadata: { better_auth_banned_user: user.id },
					cancel_at_period_end: true,
				},
			]),
		);
		await auth.api.unbanUser({ headers, body });
		expect(update).toHaveBeenLastCalledWith("personal", {
			cancel_at_period_end: false,
			metadata: { better_auth_banned_user: "" },
		});
	});

	test("releases only plugin schedules before stopping renewal", async ({
		memory,
		stripeOptions,
		stripeMock,
	}) => {
		const { auth, headers, body, sub } = await setup(memory, stripeOptions);
		const { list, update } = stripeMock.subscriptions;
		const { retrieve, release } = stripeMock.subscriptionSchedules;
		retrieve.mockResolvedValue({
			id: "sched",
			status: "active",
			metadata: { source: "@better-auth/stripe" },
		});
		list.mockReturnValue(
			asyncList([
				{ ...sub, schedule: "sched" },
				{
					...sub,
					id: "other",
					schedule: { id: "external", status: "active", metadata: {} },
				},
			]),
		);
		await auth.api.banUser({ headers, body });
		expect(release).toHaveBeenCalledExactlyOnceWith("sched");
		expect(release).toHaveBeenCalledBefore(update);
		expect(update).toHaveBeenCalledExactlyOnceWith(
			sub.id,
			expect.objectContaining({ cancel_at_period_end: true }),
		);
	});

	test("restores renewal if the ban is lifted during the Stripe update", async ({
		memory,
		stripeOptions,
		stripeMock,
	}) => {
		const { auth, headers, body, sub, user } = await setup(
			memory,
			stripeOptions,
		);
		const { list, update } = stripeMock.subscriptions;
		list.mockReturnValue(asyncList([sub]));
		update.mockImplementationOnce(async () => {
			await auth.api.unbanUser({ headers, body });
			list.mockReturnValue(
				asyncList([
					{
						...sub,
						cancel_at_period_end: true,
						metadata: { ...sub.metadata, better_auth_banned_user: user.id },
					},
				]),
			);
		});
		await auth.api.banUser({ headers, body });
		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith(sub.id, {
			cancel_at_period_end: false,
			metadata: { better_auth_banned_user: "" },
		});
	});
});
