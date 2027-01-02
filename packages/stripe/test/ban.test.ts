import { admin } from "better-auth/plugins/admin";
import { getTestInstance } from "better-auth/test";
import { describe, expect } from "vitest";
import { stripe } from "../src";
import { subscriptionMetadata } from "../src/metadata";
import { asyncList, test } from "./_fixtures";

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
			const { auth, signInWithTestUser } = await getTestInstance({
				database: memory,
				plugins: [
					admin({ defaultRole: "admin" }),
					stripe({
						...stripeOptions,
						subscription: {
							...stripeOptions.subscription,
							...(enabled && { cancelOnBan: true }),
						},
					}),
				],
			});
			const { headers } = await signInWithTestUser();
			const { user } = await auth.api.signUpEmail({
				body: {
					name: "Member",
					email: "member@example.com",
					password: "password",
				},
			});
			const body = { userId: user.id };
			const sub = {
				id: "sub_active",
				status: "active",
				metadata: { referenceId: user.id },
				cancel_at_period_end: false,
			};
			const others = [
				{ ...sub, id: "sub_pending", cancel_at_period_end: true },
				{ ...sub, id: "sub_custom", cancel_at: 2000000000 },
				{ ...sub, id: "sub_org", metadata: { referenceId: "org" } },
				{ ...sub, id: "sub_ended", status: "canceled" },
			];
			const { list, update } = stripeMock.subscriptions;
			list.mockReturnValue(asyncList([sub, ...others]));
			await auth.api.banUser({ headers, body });
			if (!enabled) {
				await auth.api.unbanUser({ headers, body });
				expect(list).not.toHaveBeenCalled();
				return;
			}
			expect(list).toHaveBeenCalledWith(
				expect.objectContaining({ customer: "cus_mock123" }),
			);
			expect(update).toHaveBeenCalledExactlyOnceWith(sub.id, {
				cancel_at_period_end: true,
				metadata: { better_auth_banned_user: user.id },
			});
			list.mockReturnValue(
				asyncList([
					{
						...sub,
						cancel_at_period_end: true,
						metadata: { ...sub.metadata, better_auth_banned_user: user.id },
					},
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
			expect(update).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenLastCalledWith(sub.id, {
				cancel_at_period_end: false,
				metadata: { better_auth_banned_user: "" },
			});
		},
	);
});
