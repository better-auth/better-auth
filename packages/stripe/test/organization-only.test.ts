import type { BetterAuthOptions } from "better-auth";
import { organizationClient } from "better-auth/client/plugins";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import type Stripe from "stripe";
import { describe, expect, expectTypeOf, vi } from "vitest";
import { stripe } from "../src";
import { stripeClient } from "../src/client";
import { getSchema } from "../src/schema";
import type { StripeOptions, Subscription } from "../src/types";
import {
	createPrice,
	createSubscriptionEvent,
	createSubscriptionItem,
} from "./_factories";
import type { StripeMock } from "./_fixtures";
import { TEST_PRICES, TEST_WEBHOOK_SECRET, test } from "./_fixtures";

const authorizeReference = vi.fn(async () => true);

const buildOptions = (mock: StripeMock) =>
	({
		stripeClient: mock as unknown as Stripe,
		stripeWebhookSecret: TEST_WEBHOOK_SECRET,
		user: { enabled: false as const },
		organization: { enabled: true as const },
		subscription: {
			enabled: true as const,
			plans: [{ priceId: TEST_PRICES.starter, name: "starter" }],
			authorizeReference,
		},
	}) satisfies StripeOptions;

async function setup(
	options: StripeOptions,
	logger?: BetterAuthOptions["logger"],
) {
	const instance = await getTestInstance(
		{ logger, plugins: [organization(), stripe(options)] },
		{
			clientOptions: {
				plugins: [organizationClient(), stripeClient({ subscription: true })],
			},
		},
	);
	const { headers, user } = await instance.signInWithTestUser();
	// Creating an organization also makes it the active one.
	const org = await instance.client.organization.create({
		name: "Acme",
		slug: "acme",
		fetchOptions: { headers, throw: true },
	});
	const ctx = await instance.auth.$context;
	return { ...instance, ctx, headers, orgId: org.id, userId: user.id };
}

const createdEvent = (customer: string) =>
	createSubscriptionEvent("customer.subscription.created", {
		id: "sub_dashboard",
		customer,
		items: {
			object: "list",
			data: [
				createSubscriptionItem({
					price: createPrice({ id: TEST_PRICES.starter }),
					quantity: 3,
				}),
			],
			has_more: false,
			url: "/v1/subscription_items",
		},
	});

const webhookRequest = () =>
	new Request("http://localhost:3000/api/auth/stripe/webhook", {
		method: "POST",
		headers: { "stripe-signature": "test_signature" },
		body: "{}",
	});

/**
 * @see https://github.com/better-auth/better-auth/issues/13051
 */
describe("stripe - organization-only customers", () => {
	test("should leave the user table out of the schema", ({ stripeMock }) => {
		const options = buildOptions(stripeMock);
		const schema = getSchema({
			...options,
			schema: { user: { fields: { stripeCustomerId: "stripe_id" } } },
		});

		expect(schema).not.toHaveProperty("user");
		expect(schema.organization.fields).toHaveProperty("stripeCustomerId");
		expect(schema.subscription.fields).toHaveProperty("stripeCustomerId");
		expectTypeOf(schema).not.toHaveProperty("user");
	});

	test("should keep the user table when the option is enabled or not set", ({
		stripeMock,
	}) => {
		const { user: _user, ...options } = buildOptions(stripeMock);

		const byDefault = getSchema(options);
		const enabled = getSchema({ ...options, user: { enabled: true } });
		expect(byDefault.user.fields).toHaveProperty("stripeCustomerId");
		expect(enabled.user.fields).toHaveProperty("stripeCustomerId");
	});

	test("should reject a config with no customer type", ({ stripeMock }) => {
		const { organization: _organization, ...options } =
			buildOptions(stripeMock);

		expect(() => stripe(options)).toThrow("at least one customer type");
	});

	test("should create the customer for the active organization by default", async ({
		stripeMock,
	}) => {
		authorizeReference.mockClear();
		const { client, ctx, headers, orgId } = await setup(
			buildOptions(stripeMock),
		);

		const res = await client.subscription.upgrade({
			plan: "starter",
			fetchOptions: { headers },
		});

		expect(res.error).toBeNull();
		expect(authorizeReference).toHaveBeenCalledWith(
			expect.objectContaining({
				referenceId: orgId,
				action: "upgrade-subscription",
			}),
			expect.anything(),
		);
		expect(stripeMock.customers.create).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				metadata: expect.objectContaining({
					organizationId: orgId,
					customerType: "organization",
				}),
			}),
		);
		const subscriptions = await ctx.adapter.findMany<Subscription>({
			model: "subscription",
		});
		expect(subscriptions).toMatchObject([
			{ referenceId: orgId, stripeCustomerId: "cus_mock123" },
		]);
	});

	test("should list and open the billing portal for the active organization by default", async ({
		stripeMock,
	}) => {
		const { client, ctx, headers, orgId } = await setup(
			buildOptions(stripeMock),
		);
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org" },
			where: [{ field: "id", value: orgId }],
		});
		await ctx.adapter.create({
			model: "subscription",
			data: {
				plan: "starter",
				referenceId: orgId,
				stripeCustomerId: "cus_org",
				status: "active",
			},
		});

		const list = await client.subscription.list({ fetchOptions: { headers } });
		expect(list.data).toMatchObject([{ referenceId: orgId, plan: "starter" }]);

		const portal = await client.subscription.billingPortal({
			fetchOptions: { headers },
		});
		expect(portal.error).toBeNull();
		expect(stripeMock.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({ customer: "cus_org" }),
		);
	});

	test("should reject the user customer type on every subscription endpoint", async ({
		stripeMock,
	}) => {
		const { client, headers } = await setup(buildOptions(stripeMock));
		const shared = { customerType: "user", fetchOptions: { headers } } as const;

		const responses = await Promise.all([
			client.subscription.upgrade({ ...shared, plan: "starter" }),
			client.subscription.cancel({ ...shared, returnUrl: "/" }),
			client.subscription.restore(shared),
			client.subscription.billingPortal(shared),
			client.subscription.list({
				query: { customerType: "user" },
				fetchOptions: { headers },
			}),
		]);

		expect(responses.map((res) => res.error?.code)).toEqual(
			Array(5).fill("USER_SUBSCRIPTION_NOT_ENABLED"),
		);
		expect(stripeMock.customers.create).not.toHaveBeenCalled();
	});

	test("should authorize the user's own id like any other reference", async ({
		stripeMock,
	}) => {
		const { client, headers, userId } = await setup(buildOptions(stripeMock));
		authorizeReference.mockClear();
		authorizeReference.mockResolvedValueOnce(false);

		const res = await client.subscription.upgrade({
			plan: "starter",
			referenceId: userId,
			fetchOptions: { headers },
		});

		expect(res.error?.status).toBe(401);
		expect(authorizeReference).toHaveBeenCalledWith(
			expect.objectContaining({ referenceId: userId }),
			expect.anything(),
		);
	});

	test("should save a dashboard subscription without a user lookup", async ({
		stripeMock,
	}) => {
		const { auth, ctx, orgId } = await setup(buildOptions(stripeMock));
		await ctx.adapter.update({
			model: "organization",
			update: { stripeCustomerId: "cus_org" },
			where: [{ field: "id", value: orgId }],
		});
		stripeMock.webhooks.constructEventAsync.mockResolvedValue(
			createdEvent("cus_org"),
		);
		const findMany = vi.spyOn(ctx.adapter, "findMany");

		const response = await auth.handler(webhookRequest());

		expect(response.status).toBe(200);
		const customerLookups = findMany.mock.calls.map(([query]) => query.model);
		expect(customerLookups).toEqual(["organization"]);
		const subscription = await ctx.adapter.findOne<Subscription>({
			model: "subscription",
			where: [{ field: "stripeSubscriptionId", value: "sub_dashboard" }],
		});
		expect(subscription).toMatchObject({
			referenceId: orgId,
			plan: "starter",
			seats: 3,
		});
	});

	test("should skip a shared customer that names a user as its owner", async ({
		stripeMock,
	}) => {
		const log = vi.fn();
		const { auth, client, ctx, headers, userId } = await setup(
			buildOptions(stripeMock),
			{ level: "warn", log },
		);
		await client.organization.create({
			name: "Other",
			slug: "other",
			fetchOptions: { headers, throw: true },
		});
		await ctx.adapter.updateMany({
			model: "organization",
			update: { stripeCustomerId: "cus_shared" },
			where: [{ field: "slug", operator: "in", value: ["acme", "other"] }],
		});
		stripeMock.customers.retrieve.mockResolvedValue({
			id: "cus_shared",
			metadata: { customerType: "user", userId },
		});
		stripeMock.webhooks.constructEventAsync.mockResolvedValue(
			createdEvent("cus_shared"),
		);

		const response = await auth.handler(webhookRequest());

		expect(response.status).toBe(200);
		expect(log).toHaveBeenCalledWith(
			"warn",
			expect.stringContaining("does not hold that customer id"),
		);
		expect(log).not.toHaveBeenCalledWith("error", expect.anything());
		expect(await ctx.adapter.count({ model: "subscription" })).toBe(0);
	});

	test("should ignore createCustomerOnSignUp and log a warning", async ({
		stripeMock,
	}) => {
		const log = vi.fn();
		const { client } = await setup(
			{ ...buildOptions(stripeMock), createCustomerOnSignUp: true },
			{ level: "warn", log },
		);

		await client.signUp.email(
			{ email: "new@email.com", password: "password", name: "New User" },
			{ throw: true },
		);

		expect(stripeMock.customers.search).not.toHaveBeenCalled();
		expect(stripeMock.customers.create).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledWith(
			"warn",
			expect.stringContaining("`createCustomerOnSignUp` has no effect"),
		);
	});
});
